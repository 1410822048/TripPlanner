// Endpoint-level tests for expense-write.ts. expense-validate.spec
// covers the validators in isolation and firestore-tx.spec covers
// the transaction wrapper at the wire-protocol layer; this file
// stitches them together at the endpoint boundary -- catches
// orchestration bugs that neither lower-level test would notice:
//
//   - wrong tx.get path (e.g. typo in collection segment)
//   - missing tombstone gate on update
//   - patch allowlist enforcement before tx even begins
//   - receipt-deletion via updateMask-without-fields (the post-tx
//     PATCH that used to live here was folded into the commit; this
//     test pins the encoding)
//   - currentDocument preconditions on create (exists: false) and
//     update (exists: true)
//
// Mocking strategy: mock at the `runFirestoreTransaction` boundary
// so the test programs the TxContext directly via per-test response
// maps. This trades wire-protocol coverage (already done in
// firestore-tx.spec) for sharper assertions on the TxResult shape
// that expense-write builds.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createFirestoreTxMock, type MockReadDoc } from './helpers/tx-mock'

vi.mock('../src/admin', () => ({
	getAdminToken:        vi.fn(async () => 'fake-admin-token'),
	getProjectId:         vi.fn(() => 'demo'),
	invalidateAdminToken: vi.fn(),
}))

// R2 metadata/body helpers are programmable per test.
vi.mock('../src/r2-storage', () => ({
	headR2Object:   vi.fn(),
	getR2Object:    vi.fn(),
	deleteR2Object: vi.fn(() => Promise.resolve()),
}))

const assertPdfPageLimitBytesMock = vi.fn()

vi.mock('../src/pdf-page-limit', () => {
	return {
		assertPdfPageLimitBytes: (...args: unknown[]) => assertPdfPageLimitBytesMock(...args),
	}
})

// Programmable transaction. Each test seeds `txGet` with a Map of
// `path → TxReadDoc` and an optional `capturedWrites` array; the body
// runs once against this fake context and we assert on what it
// returned. No actual fetch traffic.
const txGetResponses = new Map<string, MockReadDoc>()
const txQueryResponses = new Map<string, MockReadDoc[]>()
const txQueryCalls: Array<{ parent: string; collection: string; filters?: unknown; limit?: number }> = []
let capturedTxResult: { writes: unknown[]; result: unknown } | null = null

interface MockFieldFilter {
	fieldPath: string
	op:        'EQUAL' | 'ARRAY_CONTAINS'
	value:     { stringValue?: string }
}

function readMockStringField(fields: Record<string, unknown>, fieldPath: string): string | undefined {
	return (fields[fieldPath] as { stringValue?: string } | undefined)?.stringValue
}

function readMockStringArrayField(fields: Record<string, unknown>, fieldPath: string): string[] {
	const values = (fields[fieldPath] as { arrayValue?: { values?: Array<{ stringValue?: string }> } } | undefined)
		?.arrayValue?.values ?? []
	return values
		.map(v => v.stringValue)
		.filter((s): s is string => typeof s === 'string')
}

function matchesMockFilters(
	doc: { fields: Record<string, unknown> },
	filters: unknown,
): boolean {
	if (!Array.isArray(filters)) return true
	for (const filter of filters as MockFieldFilter[]) {
		if (filter.op === 'EQUAL') {
			if (readMockStringField(doc.fields, filter.fieldPath) !== filter.value.stringValue) return false
		} else if (filter.op === 'ARRAY_CONTAINS') {
			if (!readMockStringArrayField(doc.fields, filter.fieldPath).includes(filter.value.stringValue ?? '')) return false
		}
	}
	return true
}

vi.mock('../src/firestore-tx', () => createFirestoreTxMock({
	get: async (path) => {
		const response = txGetResponses.get(path)
		if (!response) throw new Error(`unexpected tx.get('${path}') -- not seeded`)
		return response
	},
	runQuery: async (query) => {
		txQueryCalls.push({
			parent: query.parent,
			collection: query.collection,
			filters: query.filters,
			limit: query.limit,
		})
		return (txQueryResponses.get(`${query.parent}|${query.collection}`) ?? [])
			.filter(doc => matchesMockFilters(doc, query.filters))
	},
	onResult: result => { capturedTxResult = result },
}))

// Pass-through: each test's mocks set up the right tx.get fan-out
// for one attempt. The token-retry layer is exercised in cascade tests.
vi.mock('../src/cascade', async () => {
	const actual = await vi.importActual<typeof import('../src/cascade')>('../src/cascade')
	return {
		...actual,
		withTokenRetry: <T,>(fn: () => Promise<T>) => fn(),
	}
})

// Phase 3b: FX snapshot is fetched by the Worker on foreign-create and
// foreign-update (when date or money group changes). Mock the resolver
// so tests don't hit Frankfurter / Firestore cache. The fraction-digit
// lookup lives in `@tripmate/fx-core` (not mocked) — it's a pure ISO
// 4217 table the Worker uses for materializer math, mirroring it in a
// mock would just duplicate the same lookup.
vi.mock('../src/fx-rate', async () => {
	const actual = await vi.importActual<typeof import('../src/fx-rate')>('../src/fx-rate')
	return {
		...actual,
		// Fixed rate '150' (USD→JPY in tests). The mock fn signature
		// matches the real getFxSnapshot's input/output -- callers
		// override per-test via vi.mocked(...).mockImplementationOnce().
		getFxSnapshot: vi.fn(async (input: import('../src/fx-rate').GetFxSnapshotInput) => ({
			provider:             'frankfurter-v2' as const,
			baseCurrency:         input.sourceCurrency,
			quoteCurrency:        input.tripCurrency,
			requestedDate:        input.requestedDate,
			rateDate:             input.requestedDate,
			rateDecimal:          '150',
			sourceAmountMinor:    input.sourceAmountMinor,
			// 1000 cents USD * 150 / 100 = 1500 yen (JPY fraction 0).
			convertedAmountMinor: Math.round(input.sourceAmountMinor * 150 / 100),
			fetchedAtMs:          1_700_000_000_000,
		})),
	}
})

import { expenseCreate, expenseUpdate, expenseSoftDelete, ExpenseSoftDeleteRequestSchema, ExpenseUpdateRequestSchema } from '../src/expense-write'
import * as storage from '../src/r2-storage'
import * as fxRate from '../src/fx-rate'
import { PdfPageLimitError } from '@tripmate/pdf-page-limit'
import { ExpenseValidationError } from '../src/expense-validate'
import { CascadeError } from '../src/cascade'

const TRIP_ID    = 'trip-1'
const EXPENSE_ID = 'exp-1'
/** The fixture expense's updatedAt, and the version an editor that opened
 *  it sends back (expenseUpdate's version CAS). */
const EXPENSE_UPDATED_AT    = '2026-05-22T00:00:00.123456Z'
const EXPENSE_UPDATED_AT_MS = Date.parse(EXPENSE_UPDATED_AT)
const CALLER_UID = 'editor-uid'
const BUCKET     = {} as R2Bucket
const MEMBERS    = ['owner-uid', 'editor-uid', 'viewer-uid']

/** Standard trip doc TxReadDoc -- caller is an editor, no deletingAt.
 *  `currency` defaults to JPY to match validExpensePayload; tests that
 *  exercise the trip-currency bind pass an override (or `null` to
 *  simulate a malformed trip doc with no currency field). */
function tripReadDoc(overrides: { currency?: string | null; ownerId?: string; ledgerStarted?: boolean } = {}): MockReadDoc {
	const fields: MockReadDoc['fields'] = {
		memberIds: { arrayValue: { values: MEMBERS.map(uid => ({ stringValue: uid })) } },
		ownerId:   { stringValue: overrides.ownerId ?? 'owner-uid' },
	}
	// Default: a trip that already has a ledger (most specs). The first-
	// expense stamping of ledgerStartedAt is covered by its own spec.
	if (overrides.ledgerStarted !== false) {
		fields.ledgerStartedAt = { timestampValue: '2026-05-01T00:00:00Z' }
	}
	if (overrides.currency !== null) {
		fields.currency = { stringValue: overrides.currency ?? 'JPY' }
	}
	return {
		exists: true,
		name:   `projects/demo/databases/(default)/documents/trips/${TRIP_ID}`,
		updateTime: '2026-05-22T00:00:00Z',
		fields,
	}
}

function memberReadDoc(role: 'owner' | 'editor' | 'viewer'): MockReadDoc {
	return {
		exists: true,
		name:   `projects/demo/databases/(default)/documents/trips/${TRIP_ID}/members/${CALLER_UID}`,
		updateTime: '2026-05-22T00:00:00Z',
		fields: { role: { stringValue: role } },
	}
}

function notFoundReadDoc(path: string): MockReadDoc {
	return {
		exists: false,
		name:   `projects/demo/databases/(default)/documents/${path}`,
		fields: {},
		updateTime: null,
	}
}

function tombstonedExpenseReadDoc(): MockReadDoc {
	return {
		exists: true,
		name:   `projects/demo/databases/(default)/documents/trips/${TRIP_ID}/expenses/${EXPENSE_ID}`,
		updateTime: '2026-05-22T00:00:00Z',
		fields: {
			tripId:      { stringValue: TRIP_ID },
			amountMinor: { integerValue: '1000' },
			currency:    { stringValue: 'JPY' },
			paidBy:      { stringValue: 'editor-uid' },
			date:        { stringValue: '2026-05-22' },
			splits:      { arrayValue: { values: [{ mapValue: { fields: {
				memberId:    { stringValue: 'editor-uid' },
				amountMinor: { integerValue: '1000' },
			} } }] } },
			deletedAt: { timestampValue: '2026-05-15T00:00:00Z' },
			updatedAt: { timestampValue: EXPENSE_UPDATED_AT },
		},
	}
}

function aliveExpenseReadDoc(): MockReadDoc {
	return {
		...tombstonedExpenseReadDoc(),
		fields: {
			...tombstonedExpenseReadDoc().fields,
			deletedAt: { nullValue: null },
		},
	}
}

function validExpensePayload(overrides: Record<string, unknown> = {}) {
	return {
		mode:        'TRIP_CURRENCY',
		title:       'Lunch',
		amountMinor: 1000,
		currency:    'JPY',
		category:    'food' as const,
		paidBy:      'editor-uid',
		splits:      [{ memberId: 'editor-uid', amountMinor: 1000 }],
		date:        '2026-05-22',
		adjustments: [],
		...overrides,
	}
}

beforeEach(() => {
	vi.clearAllMocks()
	txGetResponses.clear()
	txQueryResponses.clear()
	// Expense counter: absent by default, so a create initialises it from the
	// (mocked) expense query — 0 docs unless a test seeds some.
	txGetResponses.set(`trips/${TRIP_ID}/_counters/expenses`, notFoundReadDoc(`trips/${TRIP_ID}/_counters/expenses`))
	txQueryCalls.length = 0
	capturedTxResult = null
	assertPdfPageLimitBytesMock.mockReset()
	assertPdfPageLimitBytesMock.mockResolvedValue(1)
	vi.mocked(storage.headR2Object).mockReset()
	vi.mocked(storage.getR2Object).mockReset()
	vi.mocked(storage.deleteR2Object).mockReset()
	vi.mocked(storage.getR2Object).mockResolvedValue({
		size: 4,
		httpMetadata: { contentType: 'application/pdf' },
		arrayBuffer: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer,
	} as R2ObjectBody)
	vi.mocked(storage.deleteR2Object).mockResolvedValue()
})

// ─── expenseCreate ─────────────────────────────────────────────────

describe('expenseCreate endpoint', () => {
	it('happy path: writes expense + returns expenseId + currentDocument.exists=false + REQUEST_TIME transforms', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, notFoundReadDoc(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`))

		const result = await expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload() },
			'{}', BUCKET,
		)

		expect(result.expenseId).toBe(EXPENSE_ID)
		expect(capturedTxResult).not.toBeNull()
		const writes = capturedTxResult!.writes as {
			document: string
			currentDocument?: { exists?: boolean }
			fields: Record<string, unknown>
			updateTransforms?: { fieldPath: string; setToServerValue: string }[]
		}[]
		expect(writes).toHaveLength(2) // expense + per-trip counter
		expect(writes[0].currentDocument).toEqual({ exists: false })
		// Encoded field set must match doc schema (spot-check a few).
		expect(writes[0].fields.tripId).toEqual({ stringValue: TRIP_ID })
		expect(writes[0].fields.createdBy).toEqual({ stringValue: CALLER_UID })
		expect(writes[0].fields.deletedAt).toEqual({ nullValue: null })
		expect(writes[0].fields.receiptPurgedAt).toEqual({ nullValue: null })
		// REGRESSION: audit timestamps must be Firestore REQUEST_TIME
		// transforms, NOT CF Workers' Date.now() in the fields map.
		// Using CF clock would drift relative to Firestore server
		// time and break settlement engine's chronological replay
		// (see encodeExpense docstring + buildOrphanReasonMap).
		expect(writes[0].fields.createdAt).toBeUndefined()
		expect(writes[0].fields.updatedAt).toBeUndefined()
		expect(writes[0].updateTransforms).toEqual([
			{ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
			{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
		])
	})

	it('rejects create payload without explicit mode', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc({ ownerId: CALLER_UID }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		const { mode: _mode, ...payload } = validExpensePayload()

		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: payload },
			'{}', BUCKET,
		)).rejects.toThrow(/mode is required/)
	})

	it('rejects trip-currency create payload polluted by source fields', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))

		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId:    TRIP_ID,
				expenseId: EXPENSE_ID,
				expense:   validExpensePayload({ sourceCurrency: null }),
			},
			'{}', BUCKET,
		)).rejects.toThrow(/source fields require mode=FOREIGN_CURRENCY/)
	})

	it('rejects when caller is not in trip member roster (authorize)', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`, tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,
			notFoundReadDoc(`trips/${TRIP_ID}/members/${CALLER_UID}`),
		)
		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload() },
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(CascadeError)
	})

	it('rejects when trip has deletingAt set (cascade-in-progress)', async () => {
		const trip = tripReadDoc()
		trip.fields = { ...trip.fields, deletingAt: { timestampValue: '2026-05-22T00:00:00Z' } }
		txGetResponses.set(`trips/${TRIP_ID}`, trip)
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload() },
			'{}', BUCKET,
		)).rejects.toThrow(/being deleted/i)
	})

	it('answers 410 before membership for a deleting trip (same order as the other endpoints)', async () => {
		const trip = tripReadDoc()
		trip.fields = { ...trip.fields, deletingAt: { timestampValue: '2026-05-22T00:00:00Z' } }
		txGetResponses.set(`trips/${TRIP_ID}`, trip)
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('viewer'))
		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload() },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 410 })
	})

	it('rejects when caller is viewer (role check)', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('viewer'))
		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload() },
			'{}', BUCKET,
		)).rejects.toThrow(/role/i)
	})

	it('rejects when expense already exists at that id (no overwrite)', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())
		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload() },
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(CascadeError)
	})

	it('rejects payload that fails cross-field validation (paidBy not in roster)', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload({
				paidBy: 'stranger-uid',
				splits: [{ memberId: 'stranger-uid', amountMinor: 1000 }],
			}) },
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})

	it('rejects payload that fails schema (negative amountMinor)', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload({ amountMinor: -100 }) },
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})

	// Trip-currency bind: prevents a raw Worker caller from writing
	// a JPY-trip expense with currency:'USD' (amountMinor would then
	// be encoded under USD-cent semantics, silently corrupting
	// settlement/trip-total math which assume one currency per trip).
	it('rejects when expense.currency does not match trip.currency', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc({ currency: 'JPY' }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, notFoundReadDoc(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`))

		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload({ currency: 'USD' }) },
			'{}', BUCKET,
		)).rejects.toThrowError(/expense currency USD does not match trip currency JPY/)
	})

	it('rejects when trip.currency field is missing (data-integrity guard)', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc({ currency: null }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))

		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload() },
			'{}', BUCKET,
		)).rejects.toThrow(/trip\.currency is missing/)
	})
})

// ─── expenseUpdate ─────────────────────────────────────────────────

describe('expenseUpdate endpoint', () => {
	it("note '' clears the field via updateMask-without-value", async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())

		await expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', note: '' } },
			'{}', BUCKET,
		)

		const writes = capturedTxResult!.writes as { updateMask?: string[]; fields: Record<string, unknown> }[]
		expect(writes[0].updateMask).toContain('note')
		expect(writes[0].fields.note).toBeUndefined()
	})

	it('happy path: writes patch with updateMask + currentDocument.exists=true + REQUEST_TIME transform for updatedAt', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())

		await expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', title: 'Lunch (renamed)' } },
			'{}', BUCKET,
		)

		expect(capturedTxResult).not.toBeNull()
		const writes = capturedTxResult!.writes as {
			updateMask?: string[]
			currentDocument?: { exists?: boolean }
			fields: Record<string, unknown>
			updateTransforms?: { fieldPath: string; setToServerValue: string }[]
		}[]
		expect(writes[0].currentDocument).toEqual({ exists: true })
		expect(writes[0].updateMask).toContain('title')
		expect(writes[0].updateMask).toContain('updatedBy')
		// updatedAt is NOT in updateMask -- it's stamped via REQUEST_TIME transform.
		expect(writes[0].updateMask).not.toContain('updatedAt')
		// receipt only appears in mask when patch.receipt === null.
		expect(writes[0].updateMask).not.toContain('receipt')
		expect(writes[0].fields.title).toEqual({ stringValue: 'Lunch (renamed)' })
		// updatedAt must be present in fields-map-NOT-stamped form
		// elsewhere -- i.e. in updateTransforms, NOT in fields.
		expect(writes[0].fields.updatedAt).toBeUndefined()
		expect(writes[0].updateTransforms).toEqual([
			{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
		])
	})

	// End-to-end guards for the field-level paidBy rule. The unit tests
	// exercise rostersForUpdate + validateExpenseCrossField directly; these
	// pin that the ENDPOINT actually threads the tighter list, which is the
	// part a future refactor would quietly drop.
	describe('departed-member paidBy contract', () => {
		// 'ghost-uid' shares this expense but never paid for it, and has
		// since left the trip: absent from the roster, present in splits.
		function seedSplitOnlyGhost() {
			const alive = aliveExpenseReadDoc()
			txGetResponses.set(`trips/${TRIP_ID}`, tripReadDoc())
			txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
			txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, {
				...alive,
				fields: {
					...alive.fields,
					amountMinor: { integerValue: '1000' },
					splits: { arrayValue: { values: [
						{ mapValue: { fields: {
							memberId:    { stringValue: 'editor-uid' },
							amountMinor: { integerValue: '600' },
						} } },
						{ mapValue: { fields: {
							memberId:    { stringValue: 'ghost-uid' },
							amountMinor: { integerValue: '400' },
						} } },
					] } },
				},
			})
		}

		it('refuses to promote a split-only departed member to payer', async () => {
			seedSplitOnlyGhost()

			await expect(expenseUpdate(
				CALLER_UID,
				{
					tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
					patch: { mode: 'TRIP_CURRENCY', paidBy: 'ghost-uid' },
				},
				'{}', BUCKET,
			)).rejects.toMatchObject({ field: 'paidBy' })
		})

		it('still lets the ghost keep their split while the total changes', async () => {
			seedSplitOnlyGhost()

			await expect(expenseUpdate(
				CALLER_UID,
				{
					tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
					patch: {
						mode: 'TRIP_CURRENCY',
						amountMinor: 2000,
						splits: [
							{ memberId: 'editor-uid', amountMinor: 1200 },
							{ memberId: 'ghost-uid',  amountMinor: 800 },
						],
					},
				},
				'{}', BUCKET,
			)).resolves.toBeDefined()
		})
	})

	it('REGRESSION: receipt deletion goes via updateMask-without-fields (folded into tx commit)', async () => {
		// Headline fold: receipt=null in the patch means "delete the
		// receipt field". The Worker no longer fires a second PATCH
		// after the tx commit; instead the commit's updateMask lists
		// 'receipt' WITHOUT a corresponding 'fields.receipt' entry, and
		// Firestore REST treats that as field-delete. This test pins
		// the encoding so a future refactor can't accidentally fall
		// back to two-step semantics (which had a race with concurrent
		// receipt-swap writers).
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())

		await expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', receipt: null },
				// Deleting the receipt touches it, so the stale-replace
				// snapshot is mandatory. The seeded expense carries none.
				expectedCurrentReceiptPath: null,
			},
			'{}', BUCKET,
		)

		const writes = capturedTxResult!.writes as { updateMask?: string[]; fields: Record<string, unknown> }[]
		expect(writes[0].updateMask).toContain('receipt')
		expect(writes[0].fields.receipt).toBeUndefined()
	})

	it('REGRESSION: rejects update on a tombstoned expense (deletedAt present)', async () => {
		// Tombstone freeze: client-side rules already block content
		// writes on soft-deleted expenses, but the Worker bypasses rules
		// via admin SDK -- needs its own gate. Without this an editor
		// could resurrect a soft-deleted expense's content via the
		// Worker even though the rules layer would have rejected the
		// equivalent client write.
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, tombstonedExpenseReadDoc())

		await expect(expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', title: 'Resurrect' } },
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(CascadeError)
	})

	it('rejects editor update when the expense carries a settlement lock', async () => {
		const lockedExpense = aliveExpenseReadDoc()
		lockedExpense.fields = {
			...lockedExpense.fields,
			settlementLockIds: { arrayValue: { values: [{ stringValue: 'settlement-1' }] } },
		}
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, lockedExpense)

		await expect(expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', amountMinor: 1200, splits: [{ memberId: 'editor-uid', amountMinor: 1200 }] } },
			'{}', BUCKET,
		)).rejects.toThrow(/only the trip owner/i)
		expect(txQueryCalls).toHaveLength(0)
	})

	it('does NOT lock an expense that lacks settlementLockIds even if a settlement names it (single source of truth)', async () => {
		// Post-redesign: the per-expense settlementLockIds set is the SOLE
		// lock source. The old global `appliedExpenseIds ARRAY_CONTAINS`
		// fallback is gone (the set is maintained atomically on create AND
		// delete, so it can't go stale). An expense with no settlementLockIds
		// is editable by an editor regardless of any settlement's lineage —
		// and crucially the Worker runs NO settlements query for the lock.
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())

		await expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', title: 'Editable — not locked' } },
			'{}', BUCKET,
		)
		// No settlements ARRAY_CONTAINS scan for the lock check.
		expect(txQueryCalls.some(q => q.collection === 'settlements')).toBe(false)
	})

	it('allows owner update on a settled expense', async () => {
		const lockedExpense = aliveExpenseReadDoc()
		lockedExpense.fields = {
			...lockedExpense.fields,
			settlementLockIds: { arrayValue: { values: [{ stringValue: 'settlement-1' }] } },
		}
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc({ ownerId: CALLER_UID }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('owner'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, lockedExpense)

		await expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', title: 'Owner correction' } },
			'{}', BUCKET,
		)

		expect(capturedTxResult).not.toBeNull()
		expect(txQueryCalls).toHaveLength(0)
	})

	it('REGRESSION: patch with non-updatable field is rejected via ExpenseValidationError', async () => {
		// tripId / createdBy / createdAt / memberIds / deletedAt /
		// receiptPurgedAt are all owned by other layers (rules /
		// cron). Phase 3b moved the UPDATABLE_FIELDS check inside the
		// tx body (it lives in `buildTripUpdateWrite`, which is only
		// reachable after the in-tx foreign-vs-trip branch decision
		// reads the current doc). The semantic contract — random keys
		// are rejected with ExpenseValidationError — is unchanged; the
		// "before tx begins" timing pin from pre-3b is dropped.
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())
		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', tripId: 'OTHER-TRIP' } as Record<string, unknown>,
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})

	it('rejects update where post-merge fails cross-field (paidBy no longer in roster)', async () => {
		// Patch is locally legal (paidBy is an UPDATABLE_FIELDS member),
		// but post-merge cross-field check sees a stranger uid.
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())

		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', paidBy: 'stranger-uid', splits: [{ memberId: 'stranger-uid', amountMinor: 1000 }] },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})

	it('first expense of a trip stamps trip.ledgerStartedAt in the same commit (pins currency)', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc({ ledgerStarted: false }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, notFoundReadDoc(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`))
		await expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload() },
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{ document: string; updateMask?: string[]; currentDocument?: unknown; updateTransforms?: unknown[] }>
		const tripWrite = writes.find(w => w.document.endsWith(`/trips/${TRIP_ID}`))
		expect(tripWrite).toMatchObject({
			updateMask: [],
			currentDocument: { exists: true },
			updateTransforms: [{ fieldPath: 'ledgerStartedAt', setToServerValue: 'REQUEST_TIME' }],
		})
	})

	it('later expenses do not touch the trip doc again', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, notFoundReadDoc(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`))
		await expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload() },
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{ document: string }>
		expect(writes.some(w => w.document.endsWith(`/trips/${TRIP_ID}`))).toBe(false)
	})

	it('refuses to edit an expense recorded in a different currency than the trip (no silent relabel)', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc({ currency: 'USD' }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())
		await expect(expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', title: 'Edit', currency: 'USD' } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 409 })
	})

	it('rejects create/update when the editor is being removed (removingAt)', async () => {
		// Mirrors rules canWrite(): /member-remove stamps removingAt before the
		// non-tx cascade deletes the member doc; the kicked editor must not
		// keep writing through the Worker in that window.
		const removing: MockReadDoc = {
			...memberReadDoc('editor'),
			fields: {
				role:       { stringValue: 'editor' },
				removingAt: { timestampValue: '2026-10-06T00:00:00Z' },
			},
		}
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, removing)
		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload() },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 403 })

		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())
		await expect(expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', title: 'Edit' } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 403 })
	})

	it('rejects update when caller is viewer (role check at authorize)', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('viewer'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())
		await expect(expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', title: 'Edit' } },
			'{}', BUCKET,
		)).rejects.toThrow(/role/i)
	})

	// Trip-currency bind on update: same invariant as create, but
	// applied to the post-merge value so it catches BOTH a raw
	// patch.currency divergence AND a pre-existing doc whose currency
	// somehow drifted from the trip (data-integrity guard for older
	// writes that pre-date the create-side gate).
	it('rejects update when patch.currency does not match trip.currency', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc({ currency: 'JPY' }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())

		await expect(expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', currency: 'USD' } },
			'{}', BUCKET,
		)).rejects.toThrowError(/expense currency USD does not match trip currency JPY/)
	})
})

// ─── Phase 3.5: expense-write consumes intentIds ──────────────────

describe('expenseCreate with intentIds (Phase 3.5)', () => {
	const FULL_INTENT_ID  = 'i-full'
	const THUMB_INTENT_ID = 'i-thumb'
	const PDF_INTENT_ID   = 'i-pdf'
	const FULL_PATH       = `trips/${TRIP_ID}/expenses/${EXPENSE_ID}/abc123.webp`
	const THUMB_PATH      = `trips/${TRIP_ID}/expenses/${EXPENSE_ID}/abc123.thumb.webp`
	const PDF_PATH        = `trips/${TRIP_ID}/expenses/${EXPENSE_ID}/abc123.pdf`

	function intentDoc(opts: {
		intentId:    string
		uid?:        string
		kind:        'full' | 'thumb' | 'pdf'
		path:        string
		entityType?: 'expense' | 'booking' | 'wish'
		entityId?:   string
		status?:     'pending' | 'uploaded' | 'used'
		expiresAtMs?: number
		contentType?: string
		maxBytes?:   number
	}) {
		const uid         = opts.uid         ?? CALLER_UID
		const status      = opts.status      ?? 'uploaded'
		const entityId    = opts.entityId    ?? EXPENSE_ID
		const entityType  = opts.entityType  ?? 'expense'
		const expiresAt   = new Date(opts.expiresAtMs ?? Date.now() + 30 * 60_000).toISOString()
		const contentType = opts.contentType ?? 'image/webp'
		const maxBytes    = opts.maxBytes    ?? 5 * 1024 * 1024
		const uploadedBytes = contentType === 'application/pdf' ? 4 : 50_000
		return {
			exists: true,
			// Phase-3.5-bis: intents live under trips/{tripId}/uploadIntents/{id}.
			name:   `projects/demo/databases/(default)/documents/trips/${TRIP_ID}/uploadIntents/${opts.intentId}`,
			updateTime: '2026-05-23T00:00:00Z',
			fields: {
				uid:        { stringValue: uid },
				tripId:     { stringValue: TRIP_ID },
				entityType: { stringValue: entityType },
				entityId:   { stringValue: entityId },
				kind:       { stringValue: opts.kind },
				path:       { stringValue: opts.path },
				status:     { stringValue: status },
				expiresAt:  { timestampValue: expiresAt },
				allowedContentTypes: {
					arrayValue: { values: [{ stringValue: contentType }] },
				},
				maxBytes:   { integerValue: String(maxBytes) },
				uploadedBytes:       { integerValue: String(uploadedBytes) },
				uploadedContentType: { stringValue: contentType },
				sha256:              { stringValue: 'a'.repeat(64) },
				customMetadata: {
					mapValue: {
						fields: {
							uploadIntentId: { stringValue: opts.intentId },
							uploaderUid:    { stringValue: uid },
							tripId:         { stringValue: TRIP_ID },
							entityType:     { stringValue: entityType },
							entityId:       { stringValue: entityId },
							kind:           { stringValue: opts.kind },
							schemaVersion:  { stringValue: 'v1' },
						},
					},
				},
			},
		}
	}

	function storageMeta(opts: {
		path:        string
		intentId:    string
		kind:        'full' | 'thumb' | 'pdf'
		contentType?: string
		token?:      string
		size?:       number
		tamper?:     Partial<Record<
			'uploadIntentId' | 'uploaderUid' | 'tripId' | 'entityType' | 'entityId' | 'kind' | 'schemaVersion',
			string | undefined
		>>
		omitCustomMetadata?: boolean
	}) {
		const baseCustomMetadata: Record<string, string> = {
			uploadIntentId: opts.intentId,
			uploaderUid:    CALLER_UID,
			tripId:         TRIP_ID,
			entityType:     'expense',
			entityId:       EXPENSE_ID,
			kind:           opts.kind,
			schemaVersion:  'v1',
		}
		if (opts.tamper) {
			for (const [k, v] of Object.entries(opts.tamper)) {
				if (v === undefined) delete baseCustomMetadata[k]
				else                 baseCustomMetadata[k] = v
			}
		}
		baseCustomMetadata.sha256 = 'a'.repeat(64)
		const contentType = opts.contentType ?? (opts.kind === 'pdf' ? 'application/pdf' : 'image/webp')
		return {
			key:         opts.path,
			size:        opts.size ?? (opts.kind === 'pdf' ? 4 : 50_000),
			version:     'v1',
			uploaded:    new Date('2026-05-23T00:00:00Z'),
			contentType,
			customMetadata: opts.omitCustomMetadata ? {} : baseCustomMetadata,
		}
	}

	function seedAuth() {
		txGetResponses.set(`trips/${TRIP_ID}`,                          tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,    memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`,   notFoundReadDoc(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`))
	}

	it('full intent only → receipt built server-side, intent marked used in same tx', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full', token: 'tk' }),
		)

		const result = await expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID,
				expense: validExpensePayload(),
				intentIds: [FULL_INTENT_ID],
			},
			'{}', BUCKET,
		)
		expect(result.expenseId).toBe(EXPENSE_ID)

		const writes = capturedTxResult!.writes as Array<{
			document: string
			fields:   Record<string, { stringValue?: string; mapValue?: { fields: Record<string, { stringValue?: string }> } }>
		}>
		// 1 intent markUsed + 1 expense write, in that order
		expect(writes).toHaveLength(3) // + per-trip counter
		expect(writes[0].document).toContain(`/trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`)
		expect(writes[0].fields.status?.stringValue).toBe('used')
		// Expense receipt field built from intent path (path-only).
		const receipt = writes[1].fields.receipt?.mapValue?.fields
		expect(receipt?.path?.stringValue).toBe(FULL_PATH)
		expect(receipt?.type?.stringValue).toBe('image/webp')
		// No thumb fields (single full intent)
		expect(receipt?.thumbPath).toBeUndefined()
	})

	it('full + thumb intents → both marked used + receipt has thumb fields', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full',  path: FULL_PATH }))
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${THUMB_INTENT_ID}`,
			intentDoc({ intentId: THUMB_INTENT_ID, kind: 'thumb', path: THUMB_PATH }))
		vi.mocked(storage.headR2Object)
			.mockResolvedValueOnce(storageMeta({ path: FULL_PATH,  intentId: FULL_INTENT_ID,  kind: 'full',  token: 'tk-f' }))
			.mockResolvedValueOnce(storageMeta({ path: THUMB_PATH, intentId: THUMB_INTENT_ID, kind: 'thumb', token: 'tk-t' }))

		await expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID,
				expense: validExpensePayload(),
				intentIds: [FULL_INTENT_ID, THUMB_INTENT_ID],
			},
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{
			document: string
			fields:   Record<string, { stringValue?: string; mapValue?: { fields: Record<string, { stringValue?: string }> } }>
		}>
		// 2 intent markUsed + 1 expense write
		expect(writes).toHaveLength(4) // + per-trip counter
		const receipt = writes[2].fields.receipt?.mapValue?.fields
		expect(receipt?.path?.stringValue).toBe(FULL_PATH)
		expect(receipt?.thumbPath?.stringValue).toBe(THUMB_PATH)
	})

	it('PDF over page limit -> deletes uploaded blob and rejects before expense doc write', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${PDF_INTENT_ID}`,
			intentDoc({ intentId: PDF_INTENT_ID, kind: 'pdf', path: PDF_PATH, contentType: 'application/pdf' }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: PDF_PATH, intentId: PDF_INTENT_ID, kind: 'pdf', token: 'tk', contentType: 'application/pdf' }),
		)
		assertPdfPageLimitBytesMock.mockRejectedValueOnce(new PdfPageLimitError('PDF_PAGE_LIMIT_EXCEEDED'))
		capturedTxResult = null

		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID,
				expense: validExpensePayload(),
				intentIds: [PDF_INTENT_ID],
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ code: 'PDF_PAGE_LIMIT_EXCEEDED' })

		expect(storage.getR2Object).toHaveBeenCalledWith(BUCKET, PDF_PATH)
		expect(storage.deleteR2Object).toHaveBeenCalledWith(BUCKET, PDF_PATH)
		expect(capturedTxResult).toBeNull()
	})

	it('rejects client-supplied expense.receipt (legacy direct path closed)', async () => {
		// Phase 3.5 legacy cleanup: client may NEVER supply expense.receipt
		// directly, regardless of whether intentIds is also present.
		// Pinning this with two variants (with intentIds + without) so a
		// future weakening of the gate that re-introduces the "only check
		// when intentIds present" branch fails both assertions.
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: FULL_PATH }))
		// Variant 1: receipt + intentIds (would have been the old
		// "mutually exclusive" branch).
		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID,
				expense: validExpensePayload({
					receipt: { url: 'https://x', path: 'p', type: 'image/webp' },
				}),
				intentIds: [FULL_INTENT_ID],
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
		// Variant 2: receipt alone, no intentIds (the legacy "happy
		// path" Phase 3.5 closes). Auth seed already in place.
		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID,
				expense: validExpensePayload({
					receipt: { url: 'https://x', path: 'p', type: 'image/webp' },
				}),
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})

	it('rejects intent owned by another uid → 403', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, uid: 'someone-else', kind: 'full', path: FULL_PATH }))
		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID,
				expense: validExpensePayload(),
				intentIds: [FULL_INTENT_ID],
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 403 })
	})

	it('rejects intent already used (replay protection)', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: FULL_PATH, status: 'used' }))
		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID,
				expense: validExpensePayload(),
				intentIds: [FULL_INTENT_ID],
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 409 })
	})

	it('rejects intent whose entityType is not expense → 400', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({
				intentId: FULL_INTENT_ID, kind: 'full',
				entityType: 'booking',  // wrong type for /expense-create
				path: FULL_PATH,
			}))
		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID,
				expense: validExpensePayload(),
				intentIds: [FULL_INTENT_ID],
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/entityType/) })
	})

	it('rejects intent.entityId !== request.expenseId', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({
				intentId: FULL_INTENT_ID, kind: 'full',
				entityId: 'wrong-expense-id',
				path:     `trips/${TRIP_ID}/expenses/wrong-expense-id/x.webp`,
			}))
		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID,
				expense: validExpensePayload(),
				intentIds: [FULL_INTENT_ID],
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/entityId/) })
	})

	it('rejects storage object missing at intent.path → 404', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(null)
		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID,
				expense: validExpensePayload(),
				intentIds: [FULL_INTENT_ID],
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/storage/) })
	})

	it('rejects when intentIds only has thumb (missing primary blob)', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${THUMB_INTENT_ID}`,
			intentDoc({ intentId: THUMB_INTENT_ID, kind: 'thumb', path: THUMB_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: THUMB_PATH, intentId: THUMB_INTENT_ID, kind: 'thumb', token: 'tk' }),
		)
		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID,
				expense: validExpensePayload(),
				intentIds: [THUMB_INTENT_ID],
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})
})

describe('expenseUpdate with intentIds (Phase 3.5)', () => {
	const NEW_FULL_INTENT_ID = 'i-new-full'
	const NEW_FULL_PATH      = `trips/${TRIP_ID}/expenses/${EXPENSE_ID}/replaced.webp`

	function intentDoc(intentId: string, kind: 'full' | 'thumb' | 'pdf', path: string) {
		return {
			exists: true,
			// Phase-3.5-bis: intents live under trips/{tripId}/uploadIntents/{id}.
			name:   `projects/demo/databases/(default)/documents/trips/${TRIP_ID}/uploadIntents/${intentId}`,
			updateTime: '2026-05-23T00:00:00Z',
			fields: {
				uid:        { stringValue: CALLER_UID },
				tripId:     { stringValue: TRIP_ID },
				entityType: { stringValue: 'expense' },
				entityId:   { stringValue: EXPENSE_ID },
				kind:       { stringValue: kind },
				path:       { stringValue: path },
				status:     { stringValue: 'uploaded' },
				expiresAt:  { timestampValue: new Date(Date.now() + 30 * 60_000).toISOString() },
				allowedContentTypes: {
					arrayValue: { values: [{ stringValue: 'image/webp' }] },
				},
				maxBytes:   { integerValue: String(5 * 1024 * 1024) },
				uploadedBytes:       { integerValue: '50000' },
				uploadedContentType: { stringValue: 'image/webp' },
				sha256:              { stringValue: 'a'.repeat(64) },
				customMetadata: {
					mapValue: {
						fields: {
							uploadIntentId: { stringValue: intentId },
							uploaderUid:    { stringValue: CALLER_UID },
							tripId:         { stringValue: TRIP_ID },
							entityType:     { stringValue: 'expense' },
							entityId:       { stringValue: EXPENSE_ID },
							kind:           { stringValue: kind },
							schemaVersion:  { stringValue: 'v1' },
						},
					},
				},
			},
		}
	}

	function storageMeta(opts: { path: string; intentId: string; kind: 'full' | 'thumb' | 'pdf' }) {
		return {
			key:         opts.path,
			size:        50_000,
			version:     'v1',
			uploaded:    new Date('2026-05-23T00:00:00Z'),
			contentType: 'image/webp',
			customMetadata: {
				uploadIntentId:                opts.intentId,
				uploaderUid:                   CALLER_UID,
				tripId:                        TRIP_ID,
				entityType:                    'expense',
				entityId:                      EXPENSE_ID,
				kind:                          opts.kind,
				schemaVersion:                 'v1',
				sha256:                        'a'.repeat(64),
			},
		}
	}

	function seedAuthAlive() {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())
	}

	it('intentIds replaces receipt → markUsed write + patch.receipt encoded in same tx', async () => {
		seedAuthAlive()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${NEW_FULL_INTENT_ID}`,
			intentDoc(NEW_FULL_INTENT_ID, 'full', NEW_FULL_PATH))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: NEW_FULL_INTENT_ID, kind: 'full' }),
		)

		await expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', title: 'Edited title' },
				intentIds: [NEW_FULL_INTENT_ID],
				expectedCurrentReceiptPath: null,   // seeded expense has no receipt
			},
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{
			document: string
			fields:   Record<string, { stringValue?: string; mapValue?: { fields: Record<string, { stringValue?: string }> } }>
		}>
		expect(writes).toHaveLength(2)
		expect(writes[0].document).toContain(`/trips/${TRIP_ID}/uploadIntents/${NEW_FULL_INTENT_ID}`)
		expect(writes[0].fields.status?.stringValue).toBe('used')
		const receipt = writes[1].fields.receipt?.mapValue?.fields
		expect(receipt?.path?.stringValue).toBe(NEW_FULL_PATH)
	})

	it('rejects client-supplied patch.receipt object (legacy direct path closed)', async () => {
		// Phase 3.5 legacy cleanup: patch.receipt may NEVER be a non-null
		// object. Two variants pin both removed paths (with-intentIds
		// + without-intentIds) -- a single-branch gate that only
		// fired when intentIds were also present would let the
		// "no intentIds, just object receipt" variant slip through.
		// Variant 1: receipt object + intentIds (was the old mutex case).
		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', receipt: { url: 'https://x', path: 'p', type: 'image/webp' } },
				intentIds: [NEW_FULL_INTENT_ID],
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
		// Variant 2: receipt object alone, no intentIds (legacy direct
		// update path Phase 3.5 closes).
		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', receipt: { url: 'https://x', path: 'p', type: 'image/webp' } },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})

	it('rejects intentIds + patch.receipt=null in same request (contradictory ops)', async () => {
		// patch.receipt=null is the deletion sentinel; intentIds means
		// "set new receipt". These are contradictory and the gate still
		// rejects the combo. Distinct from the legacy "any non-null
		// receipt rejected" branch because null is still a legitimate
		// patch value when it's the ONLY receipt-related field.
		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', receipt: null },
				intentIds: [NEW_FULL_INTENT_ID],
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})

	// ─── Stale-replace snapshot contract ────────────────────────────
	// Mirrors bookings' expectedCurrentPaths coverage rule. The guard is
	// worthless if a caller can simply omit the snapshot, so it is
	// mandatory on exactly the writes that touch the receipt and rejected
	// on the ones that don't.
	const RECEIPT_PATH = `trips/${TRIP_ID}/expenses/${EXPENSE_ID}/receipt.webp`

	/** Seeded expense that already carries a receipt at RECEIPT_PATH. */
	function seedAuthWithReceipt() {
		const alive = aliveExpenseReadDoc()
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, {
			...alive,
			fields: {
				...alive.fields,
				receipt: { mapValue: { fields: {
					path: { stringValue: RECEIPT_PATH },
					type: { stringValue: 'image/webp' },
				} } },
			},
		})
	}

	it('rejects a receipt REPLACE with no snapshot (the bypass)', async () => {
		seedAuthWithReceipt()

		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', title: 'x' },
				intentIds: [NEW_FULL_INTENT_ID],
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({
			name:  'ExpenseValidationError',
			field: 'expectedCurrentReceiptPath',
		})
		// Rejected pre-tx: the uploaded intent is never consumed.
		expect(capturedTxResult).toBeNull()
	})

	it('rejects a receipt DELETE with no snapshot', async () => {
		seedAuthWithReceipt()

		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', receipt: null },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({
			name:  'ExpenseValidationError',
			field: 'expectedCurrentReceiptPath',
		})
		expect(capturedTxResult).toBeNull()
	})

	it('rejects a snapshot on an update that does not touch the receipt', async () => {
		// Keeps the two sides from drifting into a silently-unguarded
		// write: a caller sending the snapshot for a text-only edit has the
		// wrong model of what it is doing.
		seedAuthWithReceipt()

		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', title: 'text only' },
				expectedCurrentReceiptPath: RECEIPT_PATH,
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({
			name:  'ExpenseValidationError',
			field: 'expectedCurrentReceiptPath',
		})
		expect(capturedTxResult).toBeNull()
	})

	it('rejects with 409 when the live receipt drifted since the editor loaded', async () => {
		// Tab B replaced the receipt while this editor's form was open.
		// Committing would overwrite Tab B's doc AND orphan its blob.
		seedAuthWithReceipt()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${NEW_FULL_INTENT_ID}`,
			intentDoc(NEW_FULL_INTENT_ID, 'full', NEW_FULL_PATH))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: NEW_FULL_INTENT_ID, kind: 'full' }),
		)

		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', title: 'x' },
				intentIds: [NEW_FULL_INTENT_ID],
				expectedCurrentReceiptPath: `trips/${TRIP_ID}/expenses/${EXPENSE_ID}/stale-old.webp`,
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 409 })
		expect(capturedTxResult).toBeNull()
	})

	it('accepts a matching snapshot (positive control)', async () => {
		seedAuthWithReceipt()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${NEW_FULL_INTENT_ID}`,
			intentDoc(NEW_FULL_INTENT_ID, 'full', NEW_FULL_PATH))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: NEW_FULL_INTENT_ID, kind: 'full' }),
		)

		await expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', title: 'x' },
				intentIds: [NEW_FULL_INTENT_ID],
				expectedCurrentReceiptPath: RECEIPT_PATH,
			},
			'{}', BUCKET,
		)
		expect(capturedTxResult).not.toBeNull()
	})
})

// ─── Phase 3b foreign-currency endpoints ──────────────────────────
//
// Phase 3b flips the foreign path from "rejected via guard" (3a) to
// "fully supported with Worker-authoritative source-domain
// persistence + FX snapshot". These tests pin:
//
//   - Foreign-CREATE: source-domain payload accepted, Worker fetches
//     FxSnapshot via mocked getFxSnapshot, materializer derives
//     trip-currency canonical fields, sourceCurrency/Amount/Items/
//     Adjustments + fxSnapshot all land on the doc atomically;
//     fxSnapshot.fetchedAt is server-stamped via REQUEST_TIME.
//   - Explicit update mode switching:
//     `patch.mode` is required. TRIP_CURRENCY rejects source/fx keys
//     and deletes the source mirror when applied to a foreign doc;
//     FOREIGN_CURRENCY requires a source money group when applied to a
//     trip-currency doc.
//   - Foreign-UPDATE: three sub-modes — text-only (no FX touched),
//     date-only (FX re-fetched, full source mirror rewritten with
//     unchanged values for consistency), money-group (full source
//     replaced + FX re-fetched). Same-currency mode-switch via
//     sourceCurrency=trip rejected.
//
// Same-currency reject lives on BOTH the create path (prepareForeign-
// Create same-currency check) and the update path (buildForeign-
// UpdateWrite effectiveSourceCurrency check) so a foreign expense
// can never carry a degenerate fxSnapshot with no real conversion.

// Trip currency is JPY (0 fraction digits) per tripReadDoc default;
// foreign payloads use USD (2 fraction digits) so the materializer's
// fraction-digit-diff math is exercised.
function validForeignExpensePayload(overrides: Record<string, unknown> = {}) {
	return {
		mode:              'FOREIGN_CURRENCY',
		title:             'Coffee',
		sourceCurrency:    'USD',
		sourceAmountMinor: 1000,
		category:          'food' as const,
		paidBy:            'editor-uid',
		date:              '2026-05-22',
		sourceItems: [
			{
				id:                'item-1',
				name:              'Latte',
				sourceAmountMinor: 1000,
				allocations: [{ memberId: 'editor-uid', shares: 1 }],
			},
		],
		sourceAdjustments: [],
		...overrides,
	}
}

/** The rate the mocked getFxSnapshot answers with (150, dated the requested
 *  day) — what a foreign write must confirm via expectedFxRate. */
function fx150(rateDate = '2026-05-22') {
	return { rateDecimal: '150', rateDate }
}

/** Pre-existing foreign-currency expense doc. Trip-currency canonical
 *  fields (amountMinor=1500 = $10 * rate 150 / 100) match what the
 *  Worker would have written at create time. Used by foreign-update
 *  tests so the in-tx `tx.get(expenses/...)` returns a foreign doc and
 *  routing goes through buildForeignUpdateWrite. */
function foreignExpenseReadDoc(): MockReadDoc {
	return {
		exists: true,
		name:   `projects/demo/databases/(default)/documents/trips/${TRIP_ID}/expenses/${EXPENSE_ID}`,
		updateTime: '2026-05-22T00:00:00Z',
		fields: {
			tripId:      { stringValue: TRIP_ID },
			title:       { stringValue: 'Coffee' },
			amountMinor: { integerValue: '1500' },
			currency:    { stringValue: 'JPY' },
			category:    { stringValue: 'food' },
			paidBy:      { stringValue: 'editor-uid' },
			date:        { stringValue: '2026-05-22' },
			updatedAt:   { timestampValue: EXPENSE_UPDATED_AT },
			deletedAt:   { nullValue: null },
			splits: { arrayValue: { values: [
				{ mapValue: { fields: {
					memberId:    { stringValue:  'editor-uid' },
					amountMinor: { integerValue: '1500' },
				} } },
			] } },
			items: { arrayValue: { values: [
				{ mapValue: { fields: {
					id:          { stringValue:  'item-1' },
					name:        { stringValue:  'Latte' },
					amountMinor: { integerValue: '1500' },
					allocations:   { arrayValue: { values: [{ mapValue: { fields: { memberId: { stringValue: 'editor-uid' }, shares: { integerValue: '1' } } } }] } },
				} } },
			] } },
			adjustments: { arrayValue: { values: [] } },
			// Source-domain mirror
			sourceCurrency:    { stringValue:  'USD' },
			sourceAmountMinor: { integerValue: '1000' },
			sourceItems: { arrayValue: { values: [
				{ mapValue: { fields: {
					id:                { stringValue:  'item-1' },
					name:              { stringValue:  'Latte' },
					sourceAmountMinor: { integerValue: '1000' },
					allocations:         { arrayValue: { values: [{ mapValue: { fields: { memberId: { stringValue: 'editor-uid' }, shares: { integerValue: '1' } } } }] } },
				} } },
			] } },
			sourceAdjustments: { arrayValue: { values: [] } },
			fxSnapshot: { mapValue: { fields: {
				provider:             { stringValue:  'frankfurter-v2' },
				baseCurrency:         { stringValue:  'USD' },
				quoteCurrency:        { stringValue:  'JPY' },
				requestedDate:        { stringValue:  '2026-05-22' },
				rateDate:             { stringValue:  '2026-05-22' },
				rateDecimal:          { stringValue:  '150' },
				sourceAmountMinor:    { integerValue: '1000' },
				convertedAmountMinor: { integerValue: '1500' },
				fetchedAt:            { timestampValue: '2026-05-22T00:00:00Z' },
			} } },
		},
	}
}

describe('Phase 3b foreign-create endpoint', () => {
	beforeEach(() => {
		vi.mocked(fxRate.getFxSnapshot).mockClear()
	})

	it('happy path: persists sourceCurrency / sourceAmountMinor / sourceItems / sourceAdjustments / fxSnapshot + REQUEST_TIME transform for fxSnapshot.fetchedAt', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc({ currency: 'JPY' }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, notFoundReadDoc(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`))

		const result = await expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validForeignExpensePayload(), expectedFxRate: fx150('2026-05-22') },
			'{}', BUCKET,
		)
		expect(result.expenseId).toBe(EXPENSE_ID)
		// FX resolver was called with the trip + source pair from the body.
		expect(vi.mocked(fxRate.getFxSnapshot)).toHaveBeenCalledTimes(1)
		const fxCall = vi.mocked(fxRate.getFxSnapshot).mock.calls[0][0]
		expect(fxCall).toMatchObject({
			requestedDate:     '2026-05-22',
			sourceCurrency:    'USD',
			tripCurrency:      'JPY',
			sourceAmountMinor: 1000,
		})

		const writes = capturedTxResult!.writes as Array<{
			fields: Record<string, {
				stringValue?:  string
				integerValue?: string
				mapValue?:     { fields: Record<string, { stringValue?: string; integerValue?: string; nullValue?: null; timestampValue?: string }> }
				arrayValue?:   { values?: unknown[] }
			}>
			updateTransforms?: { fieldPath: string; setToServerValue: string }[]
		}>
		expect(writes).toHaveLength(2) // expense + per-trip counter
		// Source-domain mirror present
		expect(writes[0].fields.sourceCurrency?.stringValue).toBe('USD')
		expect(writes[0].fields.sourceAmountMinor?.integerValue).toBe('1000')
		expect(writes[0].fields.sourceItems?.arrayValue?.values).toHaveLength(1)
		expect(writes[0].fields.sourceAdjustments?.arrayValue?.values).toHaveLength(0)
		// Trip-currency canonical derived by materializer
		expect(writes[0].fields.amountMinor?.integerValue).toBe('1500')
		expect(writes[0].fields.currency?.stringValue).toBe('JPY')
		// FxSnapshot persisted; fetchedAt placeholder is null and the
		// server transform pins commit time.
		const fx = writes[0].fields.fxSnapshot?.mapValue?.fields
		expect(fx?.provider?.stringValue).toBe('frankfurter-v2')
		expect(fx?.rateDecimal?.stringValue).toBe('150')
		expect(fx?.fetchedAt?.nullValue).toBeNull()
		expect(writes[0].updateTransforms).toEqual(expect.arrayContaining([
			{ fieldPath: 'createdAt',           setToServerValue: 'REQUEST_TIME' },
			{ fieldPath: 'updatedAt',           setToServerValue: 'REQUEST_TIME' },
			{ fieldPath: 'fxSnapshot.fetchedAt', setToServerValue: 'REQUEST_TIME' },
		]))
	})

	it('manual-total foreign create persists sourceSplits without visible items', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc({ currency: 'JPY' }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, notFoundReadDoc(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`))

		await expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedFxRate: fx150('2026-05-22'),
				expense: validForeignExpensePayload({
					sourceItems:       undefined,
					sourceAdjustments: undefined,
					sourceSplits:      [{ memberId: 'editor-uid', sourceAmountMinor: 1000 }],
				}),
			},
			'{}', BUCKET,
		)

		const writes = capturedTxResult!.writes as Array<{
			fields: Record<string, {
				stringValue?: string
				integerValue?: string
				arrayValue?: { values?: unknown[] }
			}>
		}>
		expect(writes).toHaveLength(2) // expense + per-trip counter
		expect(writes[0].fields.amountMinor?.integerValue).toBe('1500')
		expect(writes[0].fields.currency?.stringValue).toBe('JPY')
		expect(writes[0].fields.items?.arrayValue?.values ?? []).toHaveLength(0)
		expect(writes[0].fields.adjustments?.arrayValue?.values ?? []).toHaveLength(0)
		expect(writes[0].fields.sourceSplits?.arrayValue?.values).toHaveLength(1)
		expect(writes[0].fields).not.toHaveProperty('sourceItems')
		expect(writes[0].fields).not.toHaveProperty('sourceAdjustments')
	})

	it('rejects sourceCurrency === trip currency (degenerate foreign path)', async () => {
		// Same-currency means "no FX needed"; the foreign create would
		// produce a degenerate FxSnapshot with provider=null. Force
		// the caller to use the trip-currency expense path instead.
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc({ currency: 'JPY' }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, notFoundReadDoc(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`))

		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validForeignExpensePayload({ sourceCurrency: 'JPY' }), expectedFxRate: fx150('2026-05-22') },
			'{}', BUCKET,
		)).rejects.toThrowError(/equals trip currency/)
		// FX resolver should NOT have been called -- same-currency reject
		// fires before getFxSnapshot.
		expect(vi.mocked(fxRate.getFxSnapshot)).not.toHaveBeenCalled()
	})

	it('rejects foreign payload that smuggles trip-currency money keys (.strict() on foreign schema)', async () => {
		// makeForeignExpenseCreateSchema is .strict() — any top-level key
		// outside the foreign contract is a loud rejection. Critical so a
		// buggy client that adds `currency: 'JPY'` (or `amountMinor`,
		// `splits`, `fxSnapshot`) to a foreign body can't silently land a
		// half-merged write where the client lied about the conversion.
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc({ currency: 'JPY' }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, notFoundReadDoc(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`))

		// `currency` is a trip-currency-only key; strict() should reject.
		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedFxRate: fx150('2026-05-22'),
				expense: validForeignExpensePayload({ currency: 'JPY' }),
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})
})

describe('Phase 3c explicit update mode switching', () => {
	beforeEach(() => {
		vi.mocked(fxRate.getFxSnapshot).mockClear()
	})

	it('rejects update payload without explicit mode', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())

		await expect(expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { title: 'No mode' } },
			'{}', BUCKET,
		)).rejects.toThrowError(/mode is required/)
	})

	// Trip-currency mode cannot carry source-money fields. This is not
	// a legacy-compat guard: it is the explicit DTO contract that keeps
	// cancelled foreign UI state from producing a half-foreign patch.
	const SOURCE_MONEY_KEYS = [
		'sourceCurrency',
		'sourceAmountMinor',
		'sourceItems',
		'sourceAdjustments',
		'sourceSplits',
	] as const

	for (const key of SOURCE_MONEY_KEYS) {
		it(`rejects patch.${key} in TRIP_CURRENCY mode → source fields require FOREIGN_CURRENCY`, async () => {
			txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc())
			txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
			txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())

			const patch: Record<string, unknown> = { mode: 'TRIP_CURRENCY', [key]: 'USD' }
			if (key === 'sourceAmountMinor') patch[key] = 100
			if (key === 'sourceItems')        patch[key] = []
			if (key === 'sourceAdjustments')  patch[key] = []
			if (key === 'sourceSplits')       patch[key] = []

			await expect(expenseUpdate(
				CALLER_UID,
				{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch },
				'{}', BUCKET,
			)).rejects.toThrowError(/source fields require mode=FOREIGN_CURRENCY/)
		})
	}

	const FOREIGN_METADATA_KEYS = [
		'sourceFractionDigits',
		'fxSnapshot',
	] as const

	for (const key of FOREIGN_METADATA_KEYS) {
		it(`rejects patch.${key} in TRIP_CURRENCY mode → UNSUPPORTED_FOREIGN_FIELD`, async () => {
			txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc())
			txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
			txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())

			const patch: Record<string, unknown> = { mode: 'TRIP_CURRENCY' }
			patch[key] = key === 'sourceFractionDigits'
				? 2
				: { provider: 'frankfurter-v2' }

			await expect(expenseUpdate(
				CALLER_UID,
				{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch },
				'{}', BUCKET,
			)).rejects.toThrowError(/UNSUPPORTED_FOREIGN_FIELD/)
		})
	}

	it('error path uses patch.<field> scoping', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())

		try {
			await expenseUpdate(
				CALLER_UID,
				{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', fxSnapshot: { provider: 'frankfurter-v2' } } },
				'{}', BUCKET,
			)
			throw new Error('expected guard to reject')
		} catch (err) {
			expect(err).toBeInstanceOf(ExpenseValidationError)
			expect((err as ExpenseValidationError).field).toBe('patch.fxSnapshot')
		}
	})

	it('switches trip-currency doc to foreign when a full source money group is present', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc({ currency: 'JPY' }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())

		await expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, expectedFxRate: fx150('2026-05-22'),
				patch: {
					mode:              'FOREIGN_CURRENCY',
					title:             'USD Coffee',
					sourceCurrency:    'USD',
					sourceAmountMinor: 1000,
					sourceItems: [
						{
							id:                'item-1',
							name:              'Latte',
							sourceAmountMinor: 1000,
							allocations: [{ memberId: 'editor-uid', shares: 1 }],
						},
					],
					sourceAdjustments: [],
				},
			},
			'{}', BUCKET,
		)

		expect(vi.mocked(fxRate.getFxSnapshot)).toHaveBeenCalledTimes(1)
		const writes = capturedTxResult!.writes as Array<{
			updateMask?: string[]
			fields: Record<string, { stringValue?: string; integerValue?: string; mapValue?: { fields: Record<string, unknown> } }>
			updateTransforms?: { fieldPath: string; setToServerValue: string }[]
		}>
		expect(writes[0].fields.title?.stringValue).toBe('USD Coffee')
		expect(writes[0].fields.sourceCurrency?.stringValue).toBe('USD')
		expect(writes[0].fields.sourceAmountMinor?.integerValue).toBe('1000')
		expect(writes[0].fields.amountMinor?.integerValue).toBe('1500')
		expect(writes[0].updateMask).toEqual(expect.arrayContaining([
			'title',
			'amountMinor',
			'currency',
			'splits',
			'items',
			'adjustments',
			'sourceCurrency',
			'sourceAmountMinor',
			'sourceItems',
			'sourceAdjustments',
			'fxSnapshot',
		]))
		expect(writes[0].updateTransforms).toEqual(expect.arrayContaining([
			{ fieldPath: 'fxSnapshot.fetchedAt', setToServerValue: 'REQUEST_TIME' },
		]))
	})

	it('rejects trip-currency doc foreign mode without a full source money group', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())

		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, expectedFxRate: fx150('2026-05-22'),
				patch: { mode: 'FOREIGN_CURRENCY', title: 'Still no source' },
			},
			'{}', BUCKET,
		)).rejects.toThrowError(/requires sourceCurrency/)
	})

	it('switches foreign doc back to trip-currency by deleting source mirror + fxSnapshot', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc({ currency: 'JPY' }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, foreignExpenseReadDoc())

		await expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS,
				patch: { mode: 'TRIP_CURRENCY', title: 'JPY Coffee' },
			},
			'{}', BUCKET,
		)

		expect(vi.mocked(fxRate.getFxSnapshot)).not.toHaveBeenCalled()
		const writes = capturedTxResult!.writes as Array<{
			updateMask?: string[]
			fields: Record<string, unknown>
			updateTransforms?: { fieldPath: string; setToServerValue: string }[]
		}>
		expect(writes[0].fields).not.toHaveProperty('sourceCurrency')
		expect(writes[0].fields).not.toHaveProperty('sourceAmountMinor')
		expect(writes[0].fields).not.toHaveProperty('sourceItems')
		expect(writes[0].fields).not.toHaveProperty('sourceAdjustments')
		expect(writes[0].fields).not.toHaveProperty('fxSnapshot')
		expect(writes[0].updateMask).toEqual(expect.arrayContaining([
			'title',
			'updatedBy',
			'sourceCurrency',
			'sourceAmountMinor',
			'sourceItems',
			'sourceAdjustments',
			'fxSnapshot',
		]))
		expect(writes[0].updateTransforms).toEqual([
			{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
		])
	})
})

describe('Phase 3b foreign-update endpoint', () => {
	beforeEach(() => {
		vi.mocked(fxRate.getFxSnapshot).mockClear()
	})

	function seedForeignAlive() {
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc({ currency: 'JPY' }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, foreignExpenseReadDoc())
	}

		it('text-only patch on foreign doc → no FX fetch, no recompute, no source mirror in mask', async () => {
			seedForeignAlive()
		await expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'FOREIGN_CURRENCY', title: 'Renamed Coffee' }, expectedFxRate: fx150('2026-05-22') },
			'{}', BUCKET,
		)
		// FX resolver MUST stay untouched on text-only -- a foreign-update
		// that re-fetched FX on every rename would (a) waste Frankfurter
		// quota and (b) overwrite a historical rate with a possibly-
		// different cache hit on a backdated edit.
		expect(vi.mocked(fxRate.getFxSnapshot)).not.toHaveBeenCalled()

		const writes = capturedTxResult!.writes as Array<{
			updateMask?: string[]
			fields: Record<string, { stringValue?: string }>
			updateTransforms?: { fieldPath: string; setToServerValue: string }[]
		}>
		expect(writes).toHaveLength(1)
		// Text fields + updatedBy only -- source mirror NOT in the mask.
		expect(writes[0].updateMask).toContain('title')
		expect(writes[0].updateMask).toContain('updatedBy')
		expect(writes[0].updateMask).not.toContain('amountMinor')
		expect(writes[0].updateMask).not.toContain('sourceCurrency')
		expect(writes[0].updateMask).not.toContain('sourceAmountMinor')
		expect(writes[0].updateMask).not.toContain('sourceItems')
		expect(writes[0].updateMask).not.toContain('sourceAdjustments')
		expect(writes[0].updateMask).not.toContain('fxSnapshot')
		// fxSnapshot.fetchedAt transform NOT applied (snapshot wasn't
		// rewritten). updatedAt always is.
			expect(writes[0].updateTransforms).toEqual([
				{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
			])
		})

		it('rejects text-only paidBy patch on foreign doc when payer is not a trip member', async () => {
			seedForeignAlive()
			await expect(expenseUpdate(
				CALLER_UID,
				{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'FOREIGN_CURRENCY', paidBy: 'stranger-uid' }, expectedFxRate: fx150('2026-05-22') },
				'{}', BUCKET,
			)).rejects.toBeInstanceOf(ExpenseValidationError)
			expect(vi.mocked(fxRate.getFxSnapshot)).not.toHaveBeenCalled()
		})

		it('date-only patch on foreign doc → FX re-fetched, full source mirror + fxSnapshot rewritten', async () => {
			// Date change on a foreign doc means the FX rate snapshot is no
			// longer authoritative -- the Worker re-resolves for the new
		// date using the persisted sourceItems/Adjustments. The source
		// mirror is rewritten with the SAME values (date didn't change
		// source-domain amounts), but the rewrite is still in the
		// updateMask so the doc's source-fields/trip-fields stay byte-
		// consistent post-write (any partial rewrite would risk a
		// 5-tuple superRefine violation on a future read).
		seedForeignAlive()
		await expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'FOREIGN_CURRENCY', date: '2026-05-23' }, expectedFxRate: fx150('2026-05-23') },
			'{}', BUCKET,
		)
		expect(vi.mocked(fxRate.getFxSnapshot)).toHaveBeenCalledTimes(1)
		// Re-resolved with the NEW date but the PERSISTED sourceAmountMinor
		// (date-only mode doesn't change the source-domain amount).
		const fxCall = vi.mocked(fxRate.getFxSnapshot).mock.calls[0][0]
		expect(fxCall.requestedDate).toBe('2026-05-23')
		expect(fxCall.sourceCurrency).toBe('USD')
		expect(fxCall.tripCurrency).toBe('JPY')
		expect(fxCall.sourceAmountMinor).toBe(1000)

		const writes = capturedTxResult!.writes as Array<{
			updateMask?: string[]
			fields: Record<string, {
				stringValue?:  string
				integerValue?: string
				mapValue?:     { fields: Record<string, { stringValue?: string; nullValue?: null }> }
				arrayValue?:   { values?: unknown[] }
			}>
			updateTransforms?: { fieldPath: string; setToServerValue: string }[]
		}>
		expect(writes[0].updateMask).toContain('date')
		expect(writes[0].updateMask).toContain('amountMinor')
		expect(writes[0].updateMask).toContain('splits')
		expect(writes[0].updateMask).toContain('items')
		expect(writes[0].updateMask).toContain('adjustments')
		expect(writes[0].updateMask).toContain('sourceCurrency')
		expect(writes[0].updateMask).toContain('sourceAmountMinor')
		expect(writes[0].updateMask).toContain('sourceItems')
		expect(writes[0].updateMask).toContain('sourceAdjustments')
		expect(writes[0].updateMask).toContain('fxSnapshot')
		// fxSnapshot encoded with fetchedAt=null + REQUEST_TIME transform.
		const fx = writes[0].fields.fxSnapshot?.mapValue?.fields
		expect(fx?.requestedDate?.stringValue).toBe('2026-05-23')
		expect(fx?.fetchedAt?.nullValue).toBeNull()
		expect(writes[0].updateTransforms).toEqual(expect.arrayContaining([
			{ fieldPath: 'updatedAt',           setToServerValue: 'REQUEST_TIME' },
			{ fieldPath: 'fxSnapshot.fetchedAt', setToServerValue: 'REQUEST_TIME' },
		]))
	})

	it('money-group patch on foreign doc (same date) → stored rate reused, full mirror rewritten', async () => {
		seedForeignAlive()
		// Swap to a larger lunch item.
		await expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, expectedFxRate: fx150('2026-05-22'),
				patch: {
					mode:              'FOREIGN_CURRENCY',
					sourceCurrency:    'USD',
					sourceAmountMinor: 2000,
					sourceItems: [
						{
							id:                'item-1',
							name:              'Big Lunch',
							sourceAmountMinor: 2000,
							allocations: [{ memberId: 'editor-uid', shares: 1 }],
						},
					],
					sourceAdjustments: [],
				},
			},
			'{}', BUCKET,
		)
		// Same rate key (date + pair) as the stored snapshot → no FX call;
		// the stored rate (150) converts the NEW source amount.
		expect(vi.mocked(fxRate.getFxSnapshot)).not.toHaveBeenCalled()

		const writes = capturedTxResult!.writes as Array<{
			updateMask?: string[]
			fields: Record<string, {
				stringValue?:  string
				integerValue?: string
				mapValue?:     { fields: Record<string, unknown> }
				arrayValue?:   { values?: unknown[] }
			}>
		}>
		expect(writes[0].fields.sourceAmountMinor?.integerValue).toBe('2000')
		// 2000 cents USD * 150 / 100 = 3000 yen (JPY 0 frac).
		expect(writes[0].fields.amountMinor?.integerValue).toBe('3000')
	})

	it('date patch on foreign doc → rate re-resolved for the new date', async () => {
		seedForeignAlive()
		await expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'FOREIGN_CURRENCY', date: '2026-05-23' }, expectedFxRate: fx150('2026-05-23') },
			'{}', BUCKET,
		)
		expect(vi.mocked(fxRate.getFxSnapshot)).toHaveBeenCalledTimes(1)
		expect(vi.mocked(fxRate.getFxSnapshot).mock.calls[0][0].requestedDate).toBe('2026-05-23')
	})

	it('rejects money-group patch with sourceCurrency === trip currency (use TRIP_CURRENCY mode)', async () => {
		// Mirror of the foreign-CREATE same-currency reject, this time
		// inside buildForeignUpdateWrite. Forces delete-recreate
		// semantics for any currency switch -- a foreign expense
		// can't morph into a trip-currency one mid-doc.
		seedForeignAlive()
		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, expectedFxRate: fx150('2026-05-22'),
				patch: {
					mode:              'FOREIGN_CURRENCY',
					sourceCurrency:    'JPY',
					sourceAmountMinor: 1500,
					sourceItems: [
						{
							id:                'item-1',
							name:              'Latte',
							sourceAmountMinor: 1500,
							allocations: [{ memberId: 'editor-uid', shares: 1 }],
						},
					],
					sourceAdjustments: [],
				},
			},
			'{}', BUCKET,
		)).rejects.toThrowError(/use TRIP_CURRENCY mode/)
		// Same-currency reject fires BEFORE FX fetch.
		expect(vi.mocked(fxRate.getFxSnapshot)).not.toHaveBeenCalled()
	})

	it('rejects partial source-money patch (all-or-none group invariant)', async () => {
		// makeForeignExpenseUpdateSchema superRefine: the source-money
		// 4-tuple must be present together or not at all. A partial
		// patch (e.g. sourceAmountMinor alone) can't be soundly
		// reconciled against the current doc's per-line breakdown.
		seedForeignAlive()
		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, expectedFxRate: fx150('2026-05-22'),
				patch: { mode: 'FOREIGN_CURRENCY', sourceAmountMinor: 2000 },   // missing the other three
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})

	it('rejects foreign-update patch that smuggles trip-currency money keys (.strict() on foreign-update schema)', async () => {
		// Foreign-update schema is built from makeForeignExpenseCreateSchema()
		// .partial() which preserves .strict() — a patch carrying
		// `currency` / `amountMinor` / `splits` / `items` / `adjustments`
		// against a foreign doc is rejected at parse time.
		seedForeignAlive()
		await expect(expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'FOREIGN_CURRENCY', currency: 'EUR' }, expectedFxRate: fx150('2026-05-22') },
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})
})

// ─── FX CAS (expectedFxRate) ───────────────────────────────────────
//
// expectedFxRate is the rate the user last confirmed, not a rate the
// Worker uses. The Worker still resolves the authoritative rate; when it
// differs the write is refused (409 FX_RATE_CHANGED + the current rate)
// instead of being saved with a number nobody saw. The rate compared is
// always the one the write converts with: freshly resolved on create /
// date change, the STORED one when the update reuses it or converts
// nothing — never "today's market" for an edit that does not re-rate.
describe('FX CAS (expectedFxRate)', () => {
	// Some tests queue a "market moved" answer that must NOT be consumed;
	// drop it so it can't leak into the next test. (Vitest 4 mockReset
	// restores the factory implementation.)
	afterEach(() => { vi.mocked(fxRate.getFxSnapshot).mockReset() })

	const moved =(input: import('../src/fx-rate').GetFxSnapshotInput) => ({
		provider:             'frankfurter-v2' as const,
		baseCurrency:         input.sourceCurrency,
		quoteCurrency:        input.tripCurrency,
		requestedDate:        input.requestedDate,
		rateDate:             input.requestedDate,
		rateDecimal:          '151',
		sourceAmountMinor:    input.sourceAmountMinor,
		convertedAmountMinor: Math.round(input.sourceAmountMinor * 151 / 100),
		fetchedAtMs:          1_700_000_000_000,
	})

	function seedCreate() {
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc({ currency: 'JPY' }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, notFoundReadDoc(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`))
	}
	function seedForeignAlive() {
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc({ currency: 'JPY' }))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, foreignExpenseReadDoc())
	}
	function writtenRate(): string | undefined {
		const writes = capturedTxResult!.writes as Array<{
			fields: Record<string, { mapValue?: { fields: Record<string, { stringValue?: string }> } }>
		}>
		return writes[0].fields.fxSnapshot?.mapValue?.fields.rateDecimal?.stringValue
	}

	it('create: a matching rate saves, converting with the one rate it resolved', async () => {
		seedCreate()
		await expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validForeignExpensePayload(),
				expectedFxRate: { rateDecimal: '150', rateDate: '2026-05-22' },
			},
			'{}', BUCKET,
		)
		expect(vi.mocked(fxRate.getFxSnapshot)).toHaveBeenCalledTimes(1)
		expect(writtenRate()).toBe('150')
	})

	it('create: a changed rate is refused with the current rate, nothing written', async () => {
		seedCreate()
		const err = await expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validForeignExpensePayload(),
				expectedFxRate: { rateDecimal: '149', rateDate: '2026-05-21' },
			},
			'{}', BUCKET,
		).catch((e: unknown) => e)
		expect(err).toBeInstanceOf(fxRate.FxError)
		expect(err).toMatchObject({
			code: 'FX_RATE_CHANGED', status: 409,
			currentFxRate: { rateDecimal: '150', rateDate: '2026-05-22' },
		})
		expect(capturedTxResult).toBeNull()
	})

	it('create: same value but a different rateDate is still a different rate', async () => {
		seedCreate()
		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validForeignExpensePayload(),
				expectedFxRate: { rateDecimal: '150', rateDate: '2026-05-21' },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ code: 'FX_RATE_CHANGED' })
	})

	it('a converting foreign write without expectedFxRate is refused before any FX or write', async () => {
		seedCreate()
		await expect(expenseCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validForeignExpensePayload() },
			'{}', BUCKET,
		)).rejects.toMatchObject({ field: 'expectedFxRate' })
		// A date change re-rates: it converts, so it needs the confirmed rate.
		seedForeignAlive()
		await expect(expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'FOREIGN_CURRENCY', date: '2026-05-23' } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ field: 'expectedFxRate' })
		expect(vi.mocked(fxRate.getFxSnapshot)).not.toHaveBeenCalled()
		expect(capturedTxResult).toBeNull()
	})

	it('a text-only foreign update converts nothing, so it needs no rate', async () => {
		seedForeignAlive()
		await expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'FOREIGN_CURRENCY', note: '改備註' } },
			'{}', BUCKET,
		)
		expect(vi.mocked(fxRate.getFxSnapshot)).not.toHaveBeenCalled()
		const writes = capturedTxResult!.writes as Array<{ updateMask?: string[] }>
		expect(writes[0].updateMask).toContain('note')
		expect(writes[0].updateMask).not.toContain('fxSnapshot')
	})

	it("foreign text-only update: note '' clears the field via the mask", async () => {
		seedForeignAlive()
		await expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'FOREIGN_CURRENCY', note: '' } },
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{ updateMask?: string[]; fields: Record<string, unknown> }>
		expect(writes[0].updateMask).toContain('note')
		expect(writes[0].fields.note).toBeUndefined()
	})

	it('create: a trip-currency write carrying expectedFxRate is a caller bug', async () => {
		seedCreate()
		await expect(expenseCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload(),
				expectedFxRate: { rateDecimal: '150', rateDate: '2026-05-22' },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})

	it('request schema: only a canonical decimal string is accepted', async () => {
		const { ExpenseCreateRequestSchema } = await import('../src/expense-write')
		const base = { tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: {} }
		for (const rateDecimal of ['150.0', '1.5e2', '0150', '']) {
			expect(ExpenseCreateRequestSchema.safeParse({ ...base, expectedFxRate: { rateDecimal, rateDate: '2026-05-22' } }).success).toBe(false)
		}
		expect(ExpenseCreateRequestSchema.safeParse({ ...base, expectedFxRate: { rateDecimal: 150, rateDate: '2026-05-22' } }).success).toBe(false)
		expect(ExpenseCreateRequestSchema.safeParse({ ...base, expectedFxRate: { rateDecimal: '150', rateDate: '2026-05-22' } }).success).toBe(true)
	})

	const moneyPatch = {
		mode:              'FOREIGN_CURRENCY',
		sourceCurrency:    'USD',
		sourceAmountMinor: 2000,
		sourceItems: [{
			id: 'item-1', name: 'Big Lunch', sourceAmountMinor: 2000,
			allocations: [{ memberId: 'editor-uid', shares: 1 }],
		}],
		sourceAdjustments: [],
	}

	it('update reusing the stored rate compares with the stored rate, not the market', async () => {
		seedForeignAlive()
		vi.mocked(fxRate.getFxSnapshot).mockImplementationOnce(async input => moved(input))
		await expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: moneyPatch,
				expectedFxRate: { rateDecimal: '150', rateDate: '2026-05-22' },
			},
			'{}', BUCKET,
		)
		expect(vi.mocked(fxRate.getFxSnapshot)).not.toHaveBeenCalled()
		expect(writtenRate()).toBe('150')
	})

	it('update reusing the stored rate refuses an expectation that differs from it', async () => {
		seedForeignAlive()
		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: moneyPatch,
				expectedFxRate: { rateDecimal: '151', rateDate: '2026-05-22' },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({
			code: 'FX_RATE_CHANGED',
			currentFxRate: { rateDecimal: '150', rateDate: '2026-05-22' },
		})
		expect(capturedTxResult).toBeNull()
	})

	it('text-only update compares with the stored rate and never resolves one', async () => {
		seedForeignAlive()
		await expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'FOREIGN_CURRENCY', title: 'Renamed' },
				expectedFxRate: { rateDecimal: '150', rateDate: '2026-05-22' },
			},
			'{}', BUCKET,
		)
		expect(vi.mocked(fxRate.getFxSnapshot)).not.toHaveBeenCalled()
		seedForeignAlive()
		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'FOREIGN_CURRENCY', title: 'Renamed' },
				expectedFxRate: { rateDecimal: '151', rateDate: '2026-05-22' },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ code: 'FX_RATE_CHANGED' })
	})

	it('update that re-rates (date change) compares with the freshly resolved rate', async () => {
		seedForeignAlive()
		vi.mocked(fxRate.getFxSnapshot).mockImplementationOnce(async input => moved(input))
		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'FOREIGN_CURRENCY', date: '2026-05-23' },
				expectedFxRate: { rateDecimal: '150', rateDate: '2026-05-23' },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({
			code: 'FX_RATE_CHANGED',
			currentFxRate: { rateDecimal: '151', rateDate: '2026-05-23' },
		})

		seedForeignAlive()
		vi.mocked(fxRate.getFxSnapshot).mockImplementationOnce(async input => moved(input))
		await expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'FOREIGN_CURRENCY', date: '2026-05-23' },
				expectedFxRate: { rateDecimal: '151', rateDate: '2026-05-23' },
			},
			'{}', BUCKET,
		)
		expect(writtenRate()).toBe('151')
	})

	it('a trip-currency update carrying expectedFxRate is a caller bug', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())
		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', title: 'x' },
				expectedFxRate: { rateDecimal: '150', rateDate: '2026-05-22' },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(ExpenseValidationError)
	})
})

describe('expenseSoftDelete endpoint', () => {
	const REQ = { tripId: TRIP_ID, expenseId: EXPENSE_ID }

	function lockedAliveExpense(): MockReadDoc {
		const doc = aliveExpenseReadDoc()
		doc.fields = {
			...doc.fields,
			settlementLockIds: { arrayValue: { values: [{ stringValue: 'settlement-1' }] } },
		}
		return doc
	}

	function seed(role: 'owner' | 'editor' | 'viewer', expense: MockReadDoc, tripOverrides: Parameters<typeof tripReadDoc>[0] = {}) {
		txGetResponses.set(`trips/${TRIP_ID}`,                        tripReadDoc(tripOverrides))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,  memberReadDoc(role))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, expense)
	}

	it('request schema is strict: extra keys (e.g. a client-chosen deletedAt) are rejected', () => {
		expect(ExpenseSoftDeleteRequestSchema.safeParse(REQ).success).toBe(true)
		expect(ExpenseSoftDeleteRequestSchema.safeParse({ ...REQ, deletedAt: '2020-01-01T00:00:00Z' }).success).toBe(false)
		expect(ExpenseSoftDeleteRequestSchema.safeParse({ tripId: TRIP_ID }).success).toBe(false)
		expect(ExpenseSoftDeleteRequestSchema.safeParse({ ...REQ, expenseId: 'bad/id' }).success).toBe(false)
	})

	it('editor: writes only updatedBy + server-stamped deletedAt / updatedAt, with exists precondition', async () => {
		seed('editor', aliveExpenseReadDoc())

		await expect(expenseSoftDelete(CALLER_UID, REQ, '{}')).resolves.toEqual({ ok: true })

		expect(capturedTxResult?.writes).toEqual([{
			document:        `projects/demo/databases/(default)/documents/trips/${TRIP_ID}/expenses/${EXPENSE_ID}`,
			fields:          { updatedBy: { stringValue: CALLER_UID } },
			updateMask:      ['updatedBy'],
			currentDocument: { exists: true },
			updateTransforms: [
				{ fieldPath: 'deletedAt', setToServerValue: 'REQUEST_TIME' },
				{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
			],
		}])
		// The lock is the per-expense set alone -- no settlements scan.
		expect(txQueryCalls).toHaveLength(0)
	})

	it('viewer → 403 and no write', async () => {
		seed('viewer', aliveExpenseReadDoc())
		await expect(expenseSoftDelete(CALLER_UID, REQ, '{}')).rejects.toMatchObject({ status: 403 })
		expect(capturedTxResult).toBeNull()
	})

	it('member being removed → 403', async () => {
		seed('editor', aliveExpenseReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, {
			...memberReadDoc('editor'),
			fields: {
				role:       { stringValue: 'editor' },
				removingAt: { timestampValue: '2026-10-06T00:00:00Z' },
			},
		})
		await expect(expenseSoftDelete(CALLER_UID, REQ, '{}')).rejects.toMatchObject({ status: 403 })
		expect(capturedTxResult).toBeNull()
	})

	it('non-member → 403', async () => {
		seed('editor', aliveExpenseReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, notFoundReadDoc(`trips/${TRIP_ID}/members/${CALLER_UID}`))
		await expect(expenseSoftDelete(CALLER_UID, REQ, '{}')).rejects.toMatchObject({ status: 403 })
	})

	it('trip being deleted → 410', async () => {
		seed('editor', aliveExpenseReadDoc())
		const trip = tripReadDoc()
		trip.fields = { ...trip.fields, deletingAt: { timestampValue: '2026-10-06T00:00:00Z' } }
		txGetResponses.set(`trips/${TRIP_ID}`, trip)
		await expect(expenseSoftDelete(CALLER_UID, REQ, '{}')).rejects.toMatchObject({ status: 410 })
	})

	it('settlement-locked expense: editor → 403, no write', async () => {
		seed('editor', lockedAliveExpense())
		await expect(expenseSoftDelete(CALLER_UID, REQ, '{}')).rejects.toMatchObject({ status: 403 })
		expect(capturedTxResult).toBeNull()
	})

	it('settlement-locked expense: owner → tombstoned', async () => {
		seed('owner', lockedAliveExpense(), { ownerId: CALLER_UID })
		await expect(expenseSoftDelete(CALLER_UID, REQ, '{}')).resolves.toEqual({ ok: true })
		expect(capturedTxResult?.writes).toHaveLength(1)
	})

	it('settlement-locked tombstone: editor still 403 (no success for a write it could not make)', async () => {
		const doc = tombstonedExpenseReadDoc()
		doc.fields = { ...doc.fields, settlementLockIds: lockedAliveExpense().fields.settlementLockIds }
		seed('editor', doc)
		await expect(expenseSoftDelete(CALLER_UID, REQ, '{}')).rejects.toMatchObject({ status: 403 })
	})

	it('idempotent: already tombstoned → success with zero writes (deletedAt not re-stamped)', async () => {
		seed('editor', tombstonedExpenseReadDoc())
		await expect(expenseSoftDelete(CALLER_UID, REQ, '{}')).resolves.toEqual({ ok: true })
		expect(capturedTxResult?.writes).toEqual([])
	})

	it('missing expense → 404', async () => {
		seed('editor', notFoundReadDoc(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`))
		await expect(expenseSoftDelete(CALLER_UID, REQ, '{}')).rejects.toMatchObject({ status: 404 })
		expect(capturedTxResult).toBeNull()
	})
})

describe('expenseUpdate version CAS (expectedUpdatedAtMillis)', () => {
	function seedAlive() {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, aliveExpenseReadDoc())
	}

	it('refuses an editor that opened an older version (409 EXPENSE_CHANGED), writing nothing', async () => {
		// Another member corrected the amount since; this stale form would put
		// the old amount/splits back while "only" renaming.
		seedAlive()
		capturedTxResult = null
		await expect(expenseUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS - 1,
				patch: { mode: 'TRIP_CURRENCY', title: 'Renamed', amountMinor: 1000, splits: [{ memberId: 'editor-uid', amountMinor: 1000 }] },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 409, code: 'EXPENSE_CHANGED' })
		expect(capturedTxResult).toBeNull()
	})

	it('accepts the version the editor opened', async () => {
		seedAlive()
		await expenseUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, expenseId: EXPENSE_ID, expectedUpdatedAtMillis: EXPENSE_UPDATED_AT_MS, patch: { mode: 'TRIP_CURRENCY', title: 'Renamed' } },
			'{}', BUCKET,
		)
		expect(capturedTxResult).not.toBeNull()
	})

	it('is required by the request schema', () => {
		expect(ExpenseUpdateRequestSchema.safeParse({
			tripId: TRIP_ID, expenseId: EXPENSE_ID, patch: { mode: 'TRIP_CURRENCY', title: 'x' },
		}).success).toBe(false)
	})
})

describe('expenseCreate per-trip cap (EXPENSE_LIMIT_REACHED)', () => {
	const COUNTER = `trips/${TRIP_ID}/_counters/expenses`
	function seedCreate() {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`, notFoundReadDoc(`trips/${TRIP_ID}/expenses/${EXPENSE_ID}`))
	}
	const counterDoc = (count: number): MockReadDoc => ({
		exists: true, name: COUNTER, updateTime: '2026-05-22T00:00:00Z',
		fields: { count: { integerValue: String(count) } },
	})
	const create = () => expenseCreate(
		CALLER_UID, { tripId: TRIP_ID, expenseId: EXPENSE_ID, expense: validExpensePayload() }, '{}', BUCKET,
	)
	const counterWrite = () => (capturedTxResult!.writes as { document: string; fields: Record<string, unknown>; currentDocument?: unknown }[])
		.find(w => w.document.endsWith('/_counters/expenses'))

	it('refuses the 501st expense, writing nothing (two editors racing at 499 → only one wins)', async () => {
		// The counter is in the tx read set, so the second of two concurrent
		// creates is retried, re-reads 500 here and is refused.
		seedCreate()
		txGetResponses.set(COUNTER, counterDoc(500))
		await expect(create()).rejects.toMatchObject({ status: 409, code: 'EXPENSE_LIMIT_REACHED' })
		expect(capturedTxResult).toBeNull()
	})

	it('accepts the 500th and bumps the counter in the same commit', async () => {
		seedCreate()
		txGetResponses.set(COUNTER, counterDoc(499))
		await create()
		expect(counterWrite()?.fields).toEqual({ count: { integerValue: '500' } })
	})

	it('initialises a missing counter from the real docs (tombstones included)', async () => {
		seedCreate()
		txQueryResponses.set(`trips/${TRIP_ID}|expenses`, [aliveExpenseReadDoc(), tombstonedExpenseReadDoc()])
		await create()
		expect(counterWrite()?.fields).toEqual({ count: { integerValue: '3' } })
	})

	it('a missing counter on a full ledger still refuses', async () => {
		seedCreate()
		txQueryResponses.set(`trips/${TRIP_ID}|expenses`, Array.from({ length: 500 }, () => aliveExpenseReadDoc()))
		await expect(create()).rejects.toMatchObject({ code: 'EXPENSE_LIMIT_REACHED' })
	})
})
