// Endpoint-level tests for booking-write.ts.
//
// Same mocking strategy as wish-write.spec / expense-write.spec: mock
// at the `runFirestoreTransaction` boundary so the test seeds tx.get
// responses per-test, capture the TxResult to assert on writes +
// result shape. R2 metadata/body helpers are mocked at the storage boundary.
//
// What this file pins down (Phase 3.7):
//   - Worker-authoritative booking create with role-specific attachment ids:
//     caller must be owner/editor (NO viewer); file fields are built from
//     consumed intents (not from request body); createdBy / updatedBy / memberIds
//     all stamped from caller / trip state.
//   - Intent markUsed writes commit atomically with the booking doc
//     write (one tx, markUsed first so a booking-write 409 leaves
//     intents pending for retry).
//   - createdAt + updatedAt stamped via REQUEST_TIME transforms.
//   - sortDate invariant: `checkInTs ?? createdAt`.
//       - create with parseable checkIn  -> Timestamp from checkIn
//       - create without checkIn          -> REQUEST_TIME transform
//       - update with new parseable checkIn -> Timestamp from checkIn
//       - update clearing checkIn ('')     -> copied from existing createdAt
//   - PDF primary (kind='pdf', no thumb) supported.
//   - Stale-replace guard via document.filePath (mirrors wish-write).
//   - Request body cannot smuggle a client-built `attachment` object.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createFirestoreTxMock, type MockReadDoc } from './helpers/tx-mock'

vi.mock('../src/admin', () => ({
	getAdminToken:        vi.fn(async () => 'fake-admin-token'),
	getProjectId:         vi.fn(() => 'demo'),
	invalidateAdminToken: vi.fn(),
}))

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

const txGetResponses = new Map<string, MockReadDoc>()
let capturedTxResult: { writes: unknown[]; result: unknown } | null = null

vi.mock('../src/firestore-tx', () => createFirestoreTxMock({
	get: async (path) => {
		const response = txGetResponses.get(path)
		if (!response) throw new Error(`unexpected tx.get('${path}') -- not seeded`)
		return response
	},
	onResult: result => { capturedTxResult = result },
}))

vi.mock('../src/cascade', async () => {
	const actual = await vi.importActual<typeof import('../src/cascade')>('../src/cascade')
	return {
		...actual,
		withTokenRetry: <T,>(fn: () => Promise<T>) => fn(),
	}
})

import { bookingFileCreate, bookingFileUpdate, BookingValidationError } from '../src/booking-write'
import * as storage from '../src/r2-storage'
import * as firestoreTx from '../src/firestore-tx'
import { PdfPageLimitError } from '@tripmate/pdf-page-limit'

const TRIP_ID    = 'trip-1'
const BOOKING_ID = 'booking-1'
const CALLER_UID = 'editor-uid'
const BUCKET     = {} as R2Bucket
const MEMBERS    = ['owner-uid', 'editor-uid', 'viewer-uid']

const FULL_INTENT_ID  = 'i-full'
const THUMB_INTENT_ID = 'i-thumb'
const PDF_INTENT_ID   = 'i-pdf'
const FULL_PATH       = `trips/${TRIP_ID}/bookings/${BOOKING_ID}/abc123.webp`
const THUMB_PATH      = `trips/${TRIP_ID}/bookings/${BOOKING_ID}/abc123.thumb.webp`
const PDF_PATH        = `trips/${TRIP_ID}/bookings/${BOOKING_ID}/abc123.pdf`

function tripReadDoc(): MockReadDoc {
	return {
		exists: true,
		name:   `projects/demo/databases/(default)/documents/trips/${TRIP_ID}`,
		updateTime: '2026-05-26T00:00:00Z',
		fields: {
			memberIds: { arrayValue: { values: MEMBERS.map(uid => ({ stringValue: uid })) } },
		},
	}
}

function memberReadDoc(role: 'owner' | 'editor' | 'viewer'): MockReadDoc {
	return {
		exists: true,
		name:   `projects/demo/databases/(default)/documents/trips/${TRIP_ID}/members/${CALLER_UID}`,
		updateTime: '2026-05-26T00:00:00Z',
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

function existingBookingReadDoc(): MockReadDoc {
	return {
		exists: true,
		name:   `projects/demo/databases/(default)/documents/trips/${TRIP_ID}/bookings/${BOOKING_ID}`,
		updateTime: '2026-05-26T00:00:00Z',
		fields: {
			tripId:    { stringValue: TRIP_ID },
			type:      { stringValue: 'hotel' },
			createdBy: { stringValue: CALLER_UID },
		},
	}
}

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
}) {
	const uid         = opts.uid         ?? CALLER_UID
	const status      = opts.status      ?? 'uploaded'
	const entityId    = opts.entityId    ?? BOOKING_ID
	const entityType  = opts.entityType  ?? 'booking'
	const expiresAt   = new Date(opts.expiresAtMs ?? Date.now() + 30 * 60_000).toISOString()
	const contentType = opts.contentType ?? (opts.kind === 'pdf' ? 'application/pdf' : 'image/webp')
	const uploadedBytes = contentType === 'application/pdf' ? 4 : 50_000
	return {
		exists: true,
		name:   `projects/demo/databases/(default)/documents/trips/${TRIP_ID}/uploadIntents/${opts.intentId}`,
		updateTime: '2026-05-26T00:00:00Z',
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
			maxBytes: { integerValue: String(5 * 1024 * 1024) },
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
	size?:       number
	generation?: string
	contentType?: string
}) {
	const customMetadata: Record<string, string> = {
		uploadIntentId: opts.intentId,
		uploaderUid:    CALLER_UID,
		tripId:         TRIP_ID,
		entityType:     'booking',
		entityId:       BOOKING_ID,
		kind:           opts.kind,
		schemaVersion:  'v1',
	}
	customMetadata.sha256 = 'a'.repeat(64)
	return {
		key:         opts.path,
		size:        opts.size ?? (opts.kind === 'pdf' ? 4 : 50_000),
		version:     opts.generation ?? 'v1',
		uploaded:    new Date('2026-05-26T00:00:00Z'),
		contentType: opts.contentType ?? (opts.kind === 'pdf' ? 'application/pdf' : 'image/webp'),
		customMetadata,
	}
}

function pdfMeta(generation: string) {
	return storageMeta({
		path: PDF_PATH,
		intentId: PDF_INTENT_ID,
		kind: 'pdf',

		generation,
	})
}

function validBookingPayload(overrides: Record<string, unknown> = {}) {
	return {
		type:  'hotel' as const,
		title: 'グランドハイアット東京',
		...overrides,
	}
}

function seedAuth(role: 'owner' | 'editor' | 'viewer' = 'editor') {
	txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
	txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc(role))
	txGetResponses.set(`trips/${TRIP_ID}/bookings/${BOOKING_ID}`, notFoundReadDoc(`trips/${TRIP_ID}/bookings/${BOOKING_ID}`))
}

function runTxBodyTwice() {
	vi.mocked(firestoreTx.runFirestoreTransaction).mockImplementationOnce(async (_token, _pid, body) => {
		const ctx = {
			get: async (path: string) => {
				const resp = txGetResponses.get(path)
				if (!resp) throw new Error(`unexpected tx.get('${path}') -- not seeded`)
				return resp
			},
			runQuery: async () => {
				throw new Error('unexpected tx.runQuery')
			},
		}
		await body(ctx)
		const result = await body(ctx)
		capturedTxResult = result
		return result.result
	})
}

beforeEach(() => {
	txGetResponses.clear()
	capturedTxResult = null
	vi.clearAllMocks()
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

// ─── Happy paths ───────────────────────────────────────────────────

describe('bookingFileCreate: one primary per slot', () => {
	it('rejects separately minted full + pdf intents combined in one slot (orphan blob)', async () => {
		seedAuth('editor')
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: FULL_PATH }))
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${PDF_INTENT_ID}`,
			intentDoc({ intentId: PDF_INTENT_ID, kind: 'pdf', path: PDF_PATH }))
		vi.mocked(storage.headR2Object)
			.mockResolvedValueOnce(storageMeta({ path: FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }))
			.mockResolvedValueOnce(pdfMeta('1'))

		await expect(bookingFileCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID, bookingId: BOOKING_ID, booking: validBookingPayload(),
				attachments: { document: [FULL_INTENT_ID, PDF_INTENT_ID] },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/full and pdf/) })
		expect(capturedTxResult).toBeNull()
	})
})

describe('bookingFileCreate: happy paths', () => {
	it('full + thumb intents → booking doc + document + markUsed in same tx, sortDate from checkIn', async () => {
		seedAuth('editor')
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID,  kind: 'full',  path: FULL_PATH }))
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${THUMB_INTENT_ID}`,
			intentDoc({ intentId: THUMB_INTENT_ID, kind: 'thumb', path: THUMB_PATH }))
		vi.mocked(storage.headR2Object)
			.mockResolvedValueOnce(storageMeta({ path: FULL_PATH,  intentId: FULL_INTENT_ID,  kind: 'full' }))
			.mockResolvedValueOnce(storageMeta({ path: THUMB_PATH, intentId: THUMB_INTENT_ID, kind: 'thumb' }))

		const result = await bookingFileCreate(
			CALLER_UID,
			{
				tripId:    TRIP_ID,
				bookingId: BOOKING_ID,
				booking:   validBookingPayload({
					checkIn:  '2026-06-01',
					checkOut: '2026-06-03',
					address:  '東京都港区',
				}),
				attachments: { document: [FULL_INTENT_ID, THUMB_INTENT_ID] },
			},
			'{}', BUCKET,
		)
		expect(result.bookingId).toBe(BOOKING_ID)

		const writes = capturedTxResult!.writes as Array<{
			document: string
			currentDocument?: { exists?: boolean }
			fields: Record<string, { stringValue?: string; timestampValue?: string; mapValue?: { fields: Record<string, { stringValue?: string }> }; arrayValue?: { values?: Array<{ stringValue?: string }> } }>
			updateTransforms?: { fieldPath: string; setToServerValue: string }[]
		}>

		// 2 markUsed + 1 booking doc write
		expect(writes).toHaveLength(3)
		expect(writes[0].document).toContain(`/trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`)
		expect(writes[0].fields.status?.stringValue).toBe('used')
		expect(writes[1].fields.status?.stringValue).toBe('used')

		const bookingWrite = writes[2]!
		expect(bookingWrite.document).toContain(`/trips/${TRIP_ID}/bookings/${BOOKING_ID}`)
		expect(bookingWrite.currentDocument).toEqual({ exists: false })
		expect(bookingWrite.fields.tripId?.stringValue).toBe(TRIP_ID)
		expect(bookingWrite.fields.type?.stringValue).toBe('hotel')
		expect(bookingWrite.fields.title?.stringValue).toBe('グランドハイアット東京')
		expect(bookingWrite.fields.checkIn?.stringValue).toBe('2026-06-01')
		expect(bookingWrite.fields.checkOut?.stringValue).toBe('2026-06-03')
		expect(bookingWrite.fields.address?.stringValue).toBe('東京都港区')
		expect(bookingWrite.fields.createdBy?.stringValue).toBe(CALLER_UID)
		expect(bookingWrite.fields.updatedBy?.stringValue).toBe(CALLER_UID)

		// memberIds denormalised from trip doc.
		const memberIdValues = bookingWrite.fields.memberIds?.arrayValue?.values?.map(v => v.stringValue)
		expect(memberIdValues).toEqual(MEMBERS)

		// Document field built server-side (path-only BookingAttachment:
		// filePath/fileType + thumbPath; reads use the authenticated Worker
		// proxy, and no bearer download URL is persisted.
		const att = bookingWrite.fields.document?.mapValue?.fields
		expect(att?.filePath?.stringValue).toBe(FULL_PATH)
		expect(att?.fileType?.stringValue).toBe('image/webp')
		expect(att?.thumbPath?.stringValue).toBe(THUMB_PATH)
		// sortDate: parseable checkIn → Timestamp value present in fields,
		// NOT a transform.
		expect(bookingWrite.fields.sortDate?.timestampValue).toBeDefined()
		// '2026-06-01' parses to UTC midnight.
		expect(bookingWrite.fields.sortDate?.timestampValue).toBe('2026-06-01T00:00:00.000Z')

		// createdAt + updatedAt via transforms, NOT in fields map.
		expect(bookingWrite.fields.createdAt).toBeUndefined()
		expect(bookingWrite.fields.updatedAt).toBeUndefined()
		// sortDate is NOT in transforms (it was set in fields).
		const transformPaths = bookingWrite.updateTransforms?.map(t => t.fieldPath)
		expect(transformPaths).toEqual(['createdAt', 'updatedAt'])
	})

	it('create without checkIn → sortDate gets REQUEST_TIME transform alongside createdAt', async () => {
		seedAuth('owner')
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)

		await bookingFileCreate(
			CALLER_UID,
			{
				tripId:    TRIP_ID,
				bookingId: BOOKING_ID,
				booking:   validBookingPayload({ type: 'flight', origin: 'NRT', destination: 'SFO' }),
				attachments: { document: [FULL_INTENT_ID] },
			},
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{
			fields: Record<string, { stringValue?: string; timestampValue?: string }>
			updateTransforms?: { fieldPath: string; setToServerValue: string }[]
		}>
		const bookingWrite = writes[1]!
		// sortDate NOT in fields (no checkIn).
		expect(bookingWrite.fields.sortDate).toBeUndefined()
		// sortDate IS in transforms, alongside createdAt + updatedAt.
		expect(bookingWrite.updateTransforms).toEqual([
			{ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
			{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
			{ fieldPath: 'sortDate',  setToServerValue: 'REQUEST_TIME' },
		])
		expect(bookingWrite.fields.origin?.stringValue).toBe('NRT')
		expect(bookingWrite.fields.destination?.stringValue).toBe('SFO')
	})

	it('PDF intent (no thumb) → primary stored as PDF, document has no thumb fields', async () => {
		// Booking document supports PDFs (e-tickets, hotel confirmations).
		// kind='pdf' means primary is the PDF itself; no thumb intent.
		// buildAttachmentMapValue('booking', primary, undefined) returns
		// document with filePath/fileType only (no thumb*).
		seedAuth('editor')
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${PDF_INTENT_ID}`,
			intentDoc({ intentId: PDF_INTENT_ID, kind: 'pdf', path: PDF_PATH, contentType: 'application/pdf' }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: PDF_PATH, intentId: PDF_INTENT_ID, kind: 'pdf', contentType: 'application/pdf' }),
		)

		await bookingFileCreate(
			CALLER_UID,
			{
				tripId:    TRIP_ID,
				bookingId: BOOKING_ID,
				booking:   validBookingPayload({ type: 'train', confirmationCode: 'ABC123' }),
				attachments: { document: [PDF_INTENT_ID] },
			},
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{
			fields: Record<string, { stringValue?: string; mapValue?: { fields: Record<string, { stringValue?: string }> } }>
		}>
		// 1 markUsed + 1 booking write.
		expect(writes).toHaveLength(2)
		const att = writes[1].fields.document?.mapValue?.fields
		expect(att?.filePath?.stringValue).toBe(PDF_PATH)
		expect(att?.fileType?.stringValue).toBe('application/pdf')
		// No thumb fields for PDF attachment.
		expect(att?.thumbPath).toBeUndefined()
		expect(writes[1].fields.confirmationCode?.stringValue).toBe('ABC123')
		expect(storage.getR2Object).toHaveBeenCalledWith(BUCKET, PDF_PATH)
		expect(assertPdfPageLimitBytesMock).toHaveBeenCalledTimes(1)
	})

	it('PDF page validation is reused across tx body retries for the same R2 version', async () => {
		runTxBodyTwice()
		seedAuth('editor')
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${PDF_INTENT_ID}`,
			intentDoc({ intentId: PDF_INTENT_ID, kind: 'pdf', path: PDF_PATH, contentType: 'application/pdf' }))
		vi.mocked(storage.headR2Object).mockResolvedValue(pdfMeta('1700000000000000'))

		await bookingFileCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID,
				bookingId: BOOKING_ID,
				booking: validBookingPayload(),
				attachments: { document: [PDF_INTENT_ID] },
			},
			'{}', BUCKET,
		)

		expect(storage.headR2Object).toHaveBeenCalledTimes(2)
		expect(storage.getR2Object).toHaveBeenCalledTimes(1)
		expect(assertPdfPageLimitBytesMock).toHaveBeenCalledTimes(1)
	})

	it('PDF page validation re-runs when the R2 version changes across tx retries', async () => {
		runTxBodyTwice()
		seedAuth('editor')
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${PDF_INTENT_ID}`,
			intentDoc({ intentId: PDF_INTENT_ID, kind: 'pdf', path: PDF_PATH, contentType: 'application/pdf' }))
		vi.mocked(storage.headR2Object)
			.mockResolvedValueOnce(pdfMeta('1700000000000000'))
			.mockResolvedValueOnce(pdfMeta('1700000000000001'))

		await bookingFileCreate(
			CALLER_UID,
			{
				tripId: TRIP_ID,
				bookingId: BOOKING_ID,
				booking: validBookingPayload(),
				attachments: { document: [PDF_INTENT_ID] },
			},
			'{}', BUCKET,
		)

		expect(storage.headR2Object).toHaveBeenCalledTimes(2)
		expect(storage.getR2Object).toHaveBeenCalledTimes(2)
		expect(assertPdfPageLimitBytesMock).toHaveBeenCalledTimes(2)
	})

	it('PDF over page limit -> deletes uploaded blob and rejects before booking doc write', async () => {
		seedAuth('editor')
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${PDF_INTENT_ID}`,
			intentDoc({ intentId: PDF_INTENT_ID, kind: 'pdf', path: PDF_PATH, contentType: 'application/pdf' }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: PDF_PATH, intentId: PDF_INTENT_ID, kind: 'pdf', contentType: 'application/pdf' }),
		)
		assertPdfPageLimitBytesMock.mockRejectedValueOnce(new PdfPageLimitError('PDF_PAGE_LIMIT_EXCEEDED'))
		capturedTxResult = null

		await expect(bookingFileCreate(
			CALLER_UID,
			{
				tripId:    TRIP_ID,
				bookingId: BOOKING_ID,
				booking:   validBookingPayload({ type: 'train' }),
				attachments: { document: [PDF_INTENT_ID] },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ code: 'PDF_PAGE_LIMIT_EXCEEDED' })

		expect(storage.deleteR2Object).toHaveBeenCalledWith(BUCKET, PDF_PATH)
		expect(capturedTxResult).toBeNull()
	})
})

// ─── Authorization ────────────────────────────────────────────────

describe('bookingFileCreate: authorization', () => {
	it('trip not found → 404 CascadeError', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`, notFoundReadDoc(`trips/${TRIP_ID}`))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		await expect(bookingFileCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, booking: validBookingPayload(), attachments: { document: [FULL_INTENT_ID] } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 404 })
	})

	it('trip is cascade-deleting → 410 CascadeError', async () => {
		const trip = tripReadDoc()
		trip.fields = { ...trip.fields, deletingAt: { timestampValue: '2026-05-26T00:00:00Z' } }
		txGetResponses.set(`trips/${TRIP_ID}`, trip)
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		await expect(bookingFileCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, booking: validBookingPayload(), attachments: { document: [FULL_INTENT_ID] } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 410 })
	})

	it('caller is not a trip member → 403 CascadeError', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`, tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,
			notFoundReadDoc(`trips/${TRIP_ID}/members/${CALLER_UID}`))
		await expect(bookingFileCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, booking: validBookingPayload(), attachments: { document: [FULL_INTENT_ID] } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 403 })
	})

	it('viewer-role caller is rejected (booking is owner/editor only, NOT viewer)', async () => {
		// Mirrors firestore.rules booking-create rule: `canWrite()` (owner
		// or editor). Reasserts the rule's semantics on the Worker path.
		// This is the key authz divergence from wish-write (any-member).
		seedAuth('viewer')
		await expect(bookingFileCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, booking: validBookingPayload(), attachments: { document: [FULL_INTENT_ID] } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 403 })
	})
})

// ─── Conflict / state ─────────────────────────────────────────────

describe('bookingFileCreate: state checks', () => {
	it('booking already exists at that id → 409 CascadeError (no overwrite)', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/bookings/${BOOKING_ID}`, existingBookingReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)
		await expect(bookingFileCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, booking: validBookingPayload(), attachments: { document: [FULL_INTENT_ID] } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 409 })
	})
})

// ─── Body validation ──────────────────────────────────────────────

describe('bookingFileCreate: body validation', () => {
	it('rejects when booking body is missing required `type`', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValue(
			storageMeta({ path: FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)
		await expect(bookingFileCreate(
			CALLER_UID,
			{
				tripId:    TRIP_ID,
				bookingId: BOOKING_ID,
				booking:   { title: 'no type field' },  // missing required `type`
				attachments: { document: [FULL_INTENT_ID] },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	it('rejects when type is not in the enum', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValue(
			storageMeta({ path: FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)
		await expect(bookingFileCreate(
			CALLER_UID,
			{
				tripId:    TRIP_ID,
				bookingId: BOOKING_ID,
				booking:   { type: 'spaceship', title: 'x' },  // not in enum
				attachments: { document: [FULL_INTENT_ID] },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	it('REGRESSION: rejects request that smuggles a client-built attachment object in body', async () => {
		// Defense-in-depth: firestore.rules block client-direct attachment
		// writes on booking-create, but the Worker layer rejects early so
		// the failure is a clear 400 instead of a rules-commit deny.
		await expect(bookingFileCreate(
			CALLER_UID,
			{
				tripId:    TRIP_ID,
				bookingId: BOOKING_ID,
				booking:   {
					type:       'hotel',
					title:      'x',
					attachment: { filePath: 'x', fileType: 'image/webp' },
				},
				attachments: { document: [FULL_INTENT_ID] },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ name: 'BookingValidationError', field: 'attachment' })
	})

	it('rejects when document has no full/pdf intent (thumb-only)', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${THUMB_INTENT_ID}`,
			intentDoc({ intentId: THUMB_INTENT_ID, kind: 'thumb', path: THUMB_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValue(
			storageMeta({ path: THUMB_PATH, intentId: THUMB_INTENT_ID, kind: 'thumb' }),
		)
		await expect(bookingFileCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, booking: validBookingPayload(), attachments: { document: [THUMB_INTENT_ID] } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ name: 'BookingValidationError', field: 'attachments.document' })
	})
})

// ─── Intent scope binding ─────────────────────────────────────────

describe('bookingFileCreate: intent scope binding', () => {
	it('rejects when intent.entityType is not "booking" (cross-entity intent reuse)', async () => {
		// Caller mints a wish intent and tries to consume it via
		// booking-file-create. consumeEntityIntents's `expected.entityType
		// = "booking"` check inside consumeIntentInTx must catch this.
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({
				intentId:   FULL_INTENT_ID,
				kind:       'full',
				path:       FULL_PATH,
				entityType: 'wish',  // wrong entity type
				entityId:   BOOKING_ID,
			}))
		await expect(bookingFileCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, booking: validBookingPayload(), attachments: { document: [FULL_INTENT_ID] } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 400 })
	})

	it('rejects when intent.entityId targets a different booking', async () => {
		seedAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({
				intentId: FULL_INTENT_ID,
				kind:     'full',
				path:     FULL_PATH,
				entityId: 'other-booking',  // different booking
			}))
		await expect(bookingFileCreate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, booking: validBookingPayload(), attachments: { document: [FULL_INTENT_ID] } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 400 })
	})
})

// ─── /booking-file-update tests ───────────────────────────────────

const NEW_FULL_PATH  = `trips/${TRIP_ID}/bookings/${BOOKING_ID}/xyz789.webp`
const NEW_THUMB_PATH = `trips/${TRIP_ID}/bookings/${BOOKING_ID}/xyz789.thumb.webp`
const NEW_PDF_PATH   = `trips/${TRIP_ID}/bookings/${BOOKING_ID}/xyz789.pdf`

const EXISTING_CREATED_AT = '2026-05-20T12:34:56.000Z'

/** Booking doc that exists, with document + a stable createdAt
 *  Timestamp (for the cleared-checkIn sortDate fallback). The Worker
 *  reads `document.filePath` for the stale-replace guard and
 *  `createdAt` for the cleared-checkIn fallback. */
function ownedBookingReadDoc(opts: { documentFilePath?: string | null } = {}): MockReadDoc {
	const fields: MockReadDoc['fields'] = {
		tripId:    { stringValue: TRIP_ID },
		type:      { stringValue: 'hotel' },
		title:     { stringValue: 'old title' },
		createdBy: { stringValue: CALLER_UID },
		createdAt: { timestampValue: EXISTING_CREATED_AT },
		checkIn:   { stringValue: '2026-06-01' },
		sortDate:  { timestampValue: '2026-06-01T00:00:00.000Z' },
	}
	const filePath = opts.documentFilePath === undefined ? FULL_PATH : opts.documentFilePath
	if (filePath !== null) {
		fields.document = {
			mapValue: {
				fields: {
					filePath:  { stringValue: filePath },
					fileType:  { stringValue: 'image/webp' },
					thumbPath: { stringValue: 'x/old-thumb' },
				},
			},
		}
	}
	return {
		exists: true,
		name:   `projects/demo/databases/(default)/documents/trips/${TRIP_ID}/bookings/${BOOKING_ID}`,
		updateTime: '2026-05-26T00:00:00Z',
		fields,
	}
}

function seedUpdateAuth(opts: {
	role?:               'owner' | 'editor' | 'viewer'
	documentFilePath?: string | null
} = {}) {
	txGetResponses.set(`trips/${TRIP_ID}`,                       tripReadDoc())
	txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc(opts.role ?? 'editor'))
	txGetResponses.set(`trips/${TRIP_ID}/bookings/${BOOKING_ID}`,
		ownedBookingReadDoc({ documentFilePath: opts.documentFilePath }))
}

// ─── Happy paths ──────────────────────────────────────────────────

describe('bookingFileUpdate: happy paths', () => {
	it('text patch + new image (full+thumb) → document + text + markUsed in one tx', async () => {
		seedUpdateAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID,  kind: 'full',  path: NEW_FULL_PATH }))
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${THUMB_INTENT_ID}`,
			intentDoc({ intentId: THUMB_INTENT_ID, kind: 'thumb', path: NEW_THUMB_PATH }))
		vi.mocked(storage.headR2Object)
			.mockResolvedValueOnce(storageMeta({ path: NEW_FULL_PATH,  intentId: FULL_INTENT_ID,  kind: 'full' }))
			.mockResolvedValueOnce(storageMeta({ path: NEW_THUMB_PATH, intentId: THUMB_INTENT_ID, kind: 'thumb' }))

		const result = await bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { title: 'new title', note: 'updated' },
				attachments: { document: [FULL_INTENT_ID, THUMB_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)
		expect(result).toEqual({ ok: true })

		const writes = capturedTxResult!.writes as Array<{
			document:   string
			updateMask?: string[]
			currentDocument?: { exists?: boolean }
			fields: Record<string, { stringValue?: string; mapValue?: { fields: Record<string, { stringValue?: string }> } }>
			updateTransforms?: { fieldPath: string; setToServerValue: string }[]
		}>

		// 2 markUsed + 1 booking-patch
		expect(writes).toHaveLength(3)
		expect(writes[0].fields.status?.stringValue).toBe('used')
		expect(writes[1].fields.status?.stringValue).toBe('used')

		const patch = writes[2]!
		expect(patch.document).toContain(`/trips/${TRIP_ID}/bookings/${BOOKING_ID}`)
		expect(patch.currentDocument).toEqual({ exists: true })
		// document + updatedBy + title + note
		const maskSet = new Set(patch.updateMask)
		expect(maskSet.has('document')).toBe(true)
		expect(maskSet.has('updatedBy')).toBe(true)
		expect(maskSet.has('title')).toBe(true)
		expect(maskSet.has('note')).toBe(true)
		expect(maskSet.has('type')).toBe(false)
		expect(maskSet.has('checkIn')).toBe(false)

		expect(patch.fields.updatedBy?.stringValue).toBe(CALLER_UID)
		expect(patch.fields.title?.stringValue).toBe('new title')
		expect(patch.fields.note?.stringValue).toBe('updated')

		// New document bytes (path-only, no bearer download URL).
		const att = patch.fields.document?.mapValue?.fields
		expect(att?.filePath?.stringValue).toBe(NEW_FULL_PATH)
		expect(att?.fileType?.stringValue).toBe('image/webp')
		expect(att?.thumbPath?.stringValue).toBe(NEW_THUMB_PATH)

		// updatedAt via transforms; createdAt untouched.
		expect(patch.fields.updatedAt).toBeUndefined()
		expect(patch.fields.createdAt).toBeUndefined()
		expect(patch.updateTransforms).toEqual([
			{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
		])
	})

	it('empty patch + new image → document-only replace (mask = document + updatedBy)', async () => {
		// Use case: user picks a new document but doesn't touch any text
		// fields. mask must not include text fields, otherwise we'd
		// overwrite them with `undefined` (Firestore would treat that
		// as field-delete via mask-without-field semantics).
		seedUpdateAuth({ role: 'owner' })
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: NEW_FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)

		await bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               {},
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{
			updateMask?: string[]
			fields: Record<string, unknown>
		}>
		const patch = writes[1]!
		// Exactly two keys: document + updatedBy.
		expect(patch.updateMask).toEqual(['document', 'updatedBy'])
		expect(Object.keys(patch.fields)).toEqual(['document', 'updatedBy'])
	})

	it('PDF replace (no thumb) → document has no thumb fields', async () => {
		seedUpdateAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${PDF_INTENT_ID}`,
			intentDoc({ intentId: PDF_INTENT_ID, kind: 'pdf', path: NEW_PDF_PATH, contentType: 'application/pdf' }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_PDF_PATH, intentId: PDF_INTENT_ID, kind: 'pdf', contentType: 'application/pdf' }),
		)

		await bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { title: 'pdf attachment' },
				attachments: { document: [PDF_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{
			fields: Record<string, { mapValue?: { fields: Record<string, { stringValue?: string }> } }>
		}>
		const att = writes[1].fields.document?.mapValue?.fields
		expect(att?.filePath?.stringValue).toBe(NEW_PDF_PATH)
		expect(att?.fileType?.stringValue).toBe('application/pdf')
		expect(att?.thumbPath).toBeUndefined()
		expect(storage.getR2Object).toHaveBeenCalledWith(BUCKET, NEW_PDF_PATH)
		expect(assertPdfPageLimitBytesMock).toHaveBeenCalledTimes(1)
	})

	it('patch with new parseable checkIn → sortDate recomputed to Timestamp from checkIn', async () => {
		seedUpdateAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: NEW_FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)

		await bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { checkIn: '2026-07-15' },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{
			updateMask?: string[]
			fields: Record<string, { stringValue?: string; timestampValue?: string }>
		}>
		const patch = writes[1]!
		expect(new Set(patch.updateMask)).toContain('sortDate')
		expect(patch.fields.sortDate?.timestampValue).toBe('2026-07-15T00:00:00.000Z')
		expect(patch.fields.checkIn?.stringValue).toBe('2026-07-15')
	})

	it('patch clearing checkIn (empty string) → sortDate copied from existing createdAt', async () => {
		// Invariant verbatim: when checkIn is cleared in an update, the
		// Worker reads the current doc's createdAt (already loaded for the
		// stale-replace guard) and copies it verbatim into sortDate.
		seedUpdateAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: NEW_FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)

		await bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { checkIn: '' },  // clear
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{
			updateMask?: string[]
			fields: Record<string, { stringValue?: string; timestampValue?: string }>
		}>
		const patch = writes[1]!
		// checkIn is cleared (in mask but not in fields).
		expect(patch.updateMask).toContain('checkIn')
		expect(patch.fields.checkIn).toBeUndefined()
		// sortDate copied verbatim from existing createdAt.
		expect(patch.updateMask).toContain('sortDate')
		expect(patch.fields.sortDate?.timestampValue).toBe(EXISTING_CREATED_AT)
	})

	it('patch with empty-string text fields → field deletion via mask (no values in fields)', async () => {
		// CLEARABLE_BOOKING_FIELDS empty-string → omit from fields,
		// include in updateMask (REST PATCH's field-deletion convention).
		seedUpdateAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: NEW_FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)

		await bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				// origin / destination: a flight → hotel type switch clears them.
				patch:               { type: 'hotel', origin: '', destination: '', note: '', address: '', link: '' },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{
			updateMask?: string[]
			fields: Record<string, unknown>
		}>
		const patch = writes[1]!
		expect(patch.updateMask).toEqual(expect.arrayContaining(['origin', 'destination']))
		expect(patch.fields.origin).toBeUndefined()
		expect(patch.fields.destination).toBeUndefined()
		expect(patch.updateMask).toContain('note')
		expect(patch.updateMask).toContain('address')
		// link is CLEARABLE too: empty-string → mask entry, no field value.
		expect(patch.updateMask).toContain('link')
		expect(patch.fields.note).toBeUndefined()
		expect(patch.fields.address).toBeUndefined()
		expect(patch.fields.link).toBeUndefined()
	})

	it('patch with a valid https link → written to fields', async () => {
		seedUpdateAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: NEW_FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)

		await bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { link: 'https://www.booking.com/hotel/jp/abc.html' },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)
		const writes = capturedTxResult!.writes as Array<{
			updateMask?: string[]
			fields: Record<string, { stringValue?: string }>
		}>
		const patch = writes[1]!
		expect(patch.updateMask).toContain('link')
		expect(patch.fields.link?.stringValue).toBe('https://www.booking.com/hotel/jp/abc.html')
	})
})

// ─── Authorization ───────────────────────────────────────────────

describe('bookingFileUpdate: authorization', () => {
	it('trip not found → 404', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`, notFoundReadDoc(`trips/${TRIP_ID}`))
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/bookings/${BOOKING_ID}`, ownedBookingReadDoc())
		await expect(bookingFileUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, patch: { title: 'x' }, attachments: { document: [FULL_INTENT_ID] }, expectedCurrentPaths: { document: FULL_PATH } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 404 })
	})

	it('trip is cascade-deleting → 410', async () => {
		const trip = tripReadDoc()
		trip.fields = { ...trip.fields, deletingAt: { timestampValue: '2026-05-26T00:00:00Z' } }
		txGetResponses.set(`trips/${TRIP_ID}`, trip)
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/bookings/${BOOKING_ID}`, ownedBookingReadDoc())
		await expect(bookingFileUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, patch: { title: 'x' }, attachments: { document: [FULL_INTENT_ID] }, expectedCurrentPaths: { document: FULL_PATH } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 410 })
	})

	it('caller is not a trip member → 403', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`, tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`,
			notFoundReadDoc(`trips/${TRIP_ID}/members/${CALLER_UID}`))
		txGetResponses.set(`trips/${TRIP_ID}/bookings/${BOOKING_ID}`, ownedBookingReadDoc())
		await expect(bookingFileUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, patch: { title: 'x' }, attachments: { document: [FULL_INTENT_ID] }, expectedCurrentPaths: { document: FULL_PATH } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 403 })
	})

	it('viewer-role caller is rejected (booking-update is owner/editor only)', async () => {
		seedUpdateAuth({ role: 'viewer' })
		await expect(bookingFileUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, patch: { title: 'x' }, attachments: { document: [FULL_INTENT_ID] }, expectedCurrentPaths: { document: FULL_PATH } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 403 })
	})

	it('booking doc not found → 404', async () => {
		txGetResponses.set(`trips/${TRIP_ID}`, tripReadDoc())
		txGetResponses.set(`trips/${TRIP_ID}/members/${CALLER_UID}`, memberReadDoc('editor'))
		txGetResponses.set(`trips/${TRIP_ID}/bookings/${BOOKING_ID}`,
			notFoundReadDoc(`trips/${TRIP_ID}/bookings/${BOOKING_ID}`))
		await expect(bookingFileUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, patch: { title: 'x' }, attachments: { document: [FULL_INTENT_ID] }, expectedCurrentPaths: { document: FULL_PATH } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 404 })
	})
})

// ─── Body validation ──────────────────────────────────────────────

describe('bookingFileUpdate: body validation', () => {
	it('rejects when patch is not an object', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, patch: 'not-an-object', attachments: { document: [FULL_INTENT_ID] }, expectedCurrentPaths: { document: FULL_PATH } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ name: 'BookingValidationError', field: 'patch' })
	})

	it('rejects when one attachment role is both cleared and replaced', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               {},
				attachments: { document: [FULL_INTENT_ID] },
				clearAttachments: ['document'],
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ name: 'BookingValidationError', field: 'attachments.document' })
		expect(capturedTxResult).toBeNull()
	})

	it('REGRESSION: rejects when patch tries to smuggle an attachment object', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { attachment: { filePath: 'x', fileType: 'image/webp' } },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ name: 'BookingValidationError', field: 'attachment' })
	})

	it('rejects unknown patch field (allowlist gate)', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { createdBy: 'someone-else' },  // immutable; not in allowlist
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ name: 'BookingValidationError', field: 'createdBy' })
	})

	it('rejects when title is too long', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { title: 'x'.repeat(101) },  // max=100
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	// SECURITY: Worker uses admin SDK and bypasses firestore.rules, so any
	// cap rules enforce but the Worker schema omits is a real exploit
	// (caller posts megabyte payload, Worker writes via admin). These
	// caps were missing before 2026-05-27 — drift caught in a
	// post-Phase-3.7 audit. Tests pin Worker schema to the three-way
	// lockstep with firestore.rules + src/types/booking.ts.
	it('rejects when origin exceeds rules cap (60 chars)', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { origin: 'x'.repeat(61) },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	it('rejects when destination exceeds rules cap (60 chars)', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { destination: 'x'.repeat(61) },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	it('rejects when confirmationCode exceeds rules cap (64 chars)', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { confirmationCode: 'x'.repeat(65) },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	it('rejects when provider exceeds rules cap (60 chars)', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { provider: 'x'.repeat(61) },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	it('rejects when address exceeds rules cap (500 chars)', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { address: 'x'.repeat(501) },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	it('rejects when note exceeds rules cap (2000 chars)', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { note: 'x'.repeat(2001) },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	it('rejects when checkIn exceeds rules cap (32 chars)', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { checkIn: 'x'.repeat(33) },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	it('rejects when checkOut exceeds rules cap (32 chars)', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { checkOut: 'x'.repeat(33) },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	// SECURITY: link renders into an <a href>. The Worker bypasses
	// firestore.rules (admin SDK), so its scheme check MUST reject
	// javascript:/data: just like the client Zod refine + the rules
	// `^https?://.+` regex. A looser Worker = a real stored-XSS hole.
	it('rejects when link is not an http(s) URL (javascript: scheme)', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { link: 'javascript:alert(document.cookie)' },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	it('rejects when link exceeds rules cap (500 chars)', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { link: 'https://e.com/' + 'x'.repeat(500) },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})

	// DRIFT GUARD: new URL() lowercases the scheme, so a naive check would
	// accept HTTPS://. The rules regex `^https?://.+` is lowercase-only —
	// admin SDK bypasses rules, so accepting it here would write an
	// uppercase-scheme link that then jams every later client update.
	it('rejects an uppercase-scheme link (rules regex is lowercase-only)', async () => {
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { link: 'HTTPS://example.com' },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)).rejects.toBeInstanceOf(BookingValidationError)
	})
})

// ─── Intent scope binding ─────────────────────────────────────────

describe('bookingFileUpdate: intent scope binding', () => {
	it('rejects thumb-only intent set (no primary)', async () => {
		seedUpdateAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${THUMB_INTENT_ID}`,
			intentDoc({ intentId: THUMB_INTENT_ID, kind: 'thumb', path: NEW_THUMB_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValue(
			storageMeta({ path: NEW_THUMB_PATH, intentId: THUMB_INTENT_ID, kind: 'thumb' }),
		)
		await expect(bookingFileUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, patch: {}, attachments: { document: [THUMB_INTENT_ID] }, expectedCurrentPaths: { document: FULL_PATH } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ name: 'BookingValidationError', field: 'attachments.document' })
	})

	it('rejects when intent.entityType is not "booking"', async () => {
		seedUpdateAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({
				intentId:   FULL_INTENT_ID,
				kind:       'full',
				path:       NEW_FULL_PATH,
				entityType: 'wish',
				entityId:   BOOKING_ID,
			}))
		await expect(bookingFileUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, patch: {}, attachments: { document: [FULL_INTENT_ID] }, expectedCurrentPaths: { document: FULL_PATH } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 400 })
	})

	it('rejects when intent.entityId targets a different booking', async () => {
		seedUpdateAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({
				intentId: FULL_INTENT_ID,
				kind:     'full',
				path:     NEW_FULL_PATH,
				entityId: 'other-booking',
			}))
		await expect(bookingFileUpdate(
			CALLER_UID,
			{ tripId: TRIP_ID, bookingId: BOOKING_ID, patch: {}, attachments: { document: [FULL_INTENT_ID] }, expectedCurrentPaths: { document: FULL_PATH } },
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 400 })
	})
})

// ─── Stale-replace guard ──────────────────────────────────────────
//
// Closes the Tab A overwrites Tab B race via document.filePath. Same
// shape as wish-file-update's guard (uniform error mode across Worker
// endpoints) but reads `document.filePath` instead of `image.path`.

describe('bookingFileUpdate: stale-replace guard', () => {
	it('expectedCurrentPaths.document is a STALE string (Tab B replaced) → 409', async () => {
		// Doc says document.filePath = FULL_PATH, caller sends a
		// different path (the one they saw on load, before Tab B's replace
		// landed).
		seedUpdateAuth()  // ownedBookingReadDoc sets document.filePath = FULL_PATH
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: NEW_FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)

		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { title: 'x' },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: `trips/${TRIP_ID}/bookings/${BOOKING_ID}/stale-old.webp` },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 409 })

		// No writes should have been captured — tx aborted on the stale
		// check, before consumeEntityIntents had a chance to run.
		expect(capturedTxResult).toBeNull()
	})

	it('expectedCurrentPaths.document=null but doc.document exists (Tab B attached) → 409', async () => {
		// Caller's editor loaded with no document. While the form was
		// open, Tab B attached a file. Caller's upload would silently
		// overwrite Tab B's commit — reject so the editor reconciles.
		seedUpdateAuth()  // ownedBookingReadDoc HAS document.filePath = FULL_PATH
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: NEW_FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)

		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { title: 'x' },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: null },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 409 })

		expect(capturedTxResult).toBeNull()
	})

	it('expectedCurrentPaths.document=string but doc.document absent (Tab B detached) → 409', async () => {
		// Caller's editor loaded with document P1. While the form was
		// open, Tab B detached the document (field removed). Caller's
		// upload would resurrect a dead reference; safePurge would target
		// an already-deleted blob — reject so the editor sees the detach.
		seedUpdateAuth({ documentFilePath: null })  // doc has no document
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: NEW_FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)

		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { title: 'x' },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH },  // editor saw P1; doc has no document now
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 409 })

		expect(capturedTxResult).toBeNull()
	})

	it('expectedCurrentPaths.document=null AND doc.document absent (first-attach happy path) → ok', async () => {
		// Symmetry check: a true first-attach (no concurrent edit) commits
		// cleanly. The guard normalises absent document to `null`, so
		// this comparison matches and the tx proceeds.
		seedUpdateAuth({ documentFilePath: null })
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: NEW_FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)

		const result = await bookingFileUpdate(
			CALLER_UID,
			{
				tripId:              TRIP_ID,
				bookingId:           BOOKING_ID,
				patch:               { title: 'first attach' },
				attachments: { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: null },
			},
			'{}', BUCKET,
		)
		expect(result).toEqual({ ok: true })

		// 1 markUsed + 1 booking patch — same shape as the canonical happy
		// path, just with document landing for the first time.
		const writes = capturedTxResult!.writes as Array<{ fields: Record<string, unknown> }>
		expect(writes).toHaveLength(2)
	})
})

describe('bookingFileUpdate: stale-replace snapshot coverage', () => {
	// The guard above is only as strong as its coverage. Entries are
	// per-role optional in shape, so an under-populated map used to walk
	// past every comparison — the caller could overwrite (and orphan)
	// whatever another editor had just committed with no 409 at all.
	it('rejects an EMPTY snapshot map while replacing a role (the bypass)', async () => {
		seedUpdateAuth()

		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:               TRIP_ID,
				bookingId:            BOOKING_ID,
				patch:                { title: 'x' },
				attachments:          { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: {},
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({
			name:  'BookingValidationError',
			field: 'expectedCurrentPaths.document',
		})
		// Rejected pre-tx: no intent is consumed, no blob is stranded.
		expect(capturedTxResult).toBeNull()
	})

	it('rejects a CLEARED role with no snapshot', async () => {
		// Clearing detaches the live file and purges its blob, so it needs
		// the same proof-of-freshness as a replace.
		seedUpdateAuth()

		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:               TRIP_ID,
				bookingId:            BOOKING_ID,
				patch:                { title: 'x' },
				attachments:          { document: [FULL_INTENT_ID] },
				clearAttachments:     ['coverImage'],
				expectedCurrentPaths: { document: FULL_PATH },   // coverImage unguarded
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({
			name:  'BookingValidationError',
			field: 'expectedCurrentPaths.coverImage',
		})
		expect(capturedTxResult).toBeNull()
	})

	it('rejects a snapshot for a role the update does not touch', async () => {
		// Not a security hole on its own, but it means the caller's model of
		// its own write is wrong — and a silently-ignored entry is exactly
		// how the missing-entry bypass reads at a glance.
		seedUpdateAuth()

		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId:               TRIP_ID,
				bookingId:            BOOKING_ID,
				patch:                { title: 'x' },
				attachments:          { document: [FULL_INTENT_ID] },
				expectedCurrentPaths: { document: FULL_PATH, coverImage: null },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({
			name:  'BookingValidationError',
			field: 'expectedCurrentPaths.coverImage',
		})
		expect(capturedTxResult).toBeNull()
	})

	it('clear-only update (no replace) → attachment removed via mask, stale path → 409', async () => {
		// Pure detach lands here too (rules deny client-side removal), so the
		// snapshot guard covers removal.
		seedUpdateAuth()
		const ok = await bookingFileUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, bookingId: BOOKING_ID, patch: {}, attachments: {},
				clearAttachments: ['document'], expectedCurrentPaths: { document: FULL_PATH },
			},
			'{}', BUCKET,
		)
		expect(ok).toEqual({ ok: true })
		const writes = capturedTxResult!.writes as Array<{ updateMask?: string[]; fields: Record<string, unknown> }>
		const patch = writes[writes.length - 1]!
		expect(patch.updateMask).toContain('document')
		expect(patch.fields.document).toBeUndefined()

		capturedTxResult = null
		seedUpdateAuth()
		await expect(bookingFileUpdate(
			CALLER_UID,
			{
				tripId: TRIP_ID, bookingId: BOOKING_ID, patch: {}, attachments: {},
				clearAttachments: ['document'], expectedCurrentPaths: { document: `trips/${TRIP_ID}/bookings/${BOOKING_ID}/stale.webp` },
			},
			'{}', BUCKET,
		)).rejects.toMatchObject({ status: 409 })
		expect(capturedTxResult).toBeNull()
	})

	it('accepts the same map when BOTH its roles are genuinely touched', async () => {
		// Positive control, and the contrast that proves the rule keys on
		// the touched set rather than on the map: the identical
		// { document, coverImage } snapshot is rejected above (coverImage
		// untouched) and accepted here (coverImage cleared).
		seedUpdateAuth()
		txGetResponses.set(`trips/${TRIP_ID}/uploadIntents/${FULL_INTENT_ID}`,
			intentDoc({ intentId: FULL_INTENT_ID, kind: 'full', path: NEW_FULL_PATH }))
		vi.mocked(storage.headR2Object).mockResolvedValueOnce(
			storageMeta({ path: NEW_FULL_PATH, intentId: FULL_INTENT_ID, kind: 'full' }),
		)

		const result = await bookingFileUpdate(
			CALLER_UID,
			{
				tripId:               TRIP_ID,
				bookingId:            BOOKING_ID,
				patch:                { title: 'x' },
				attachments:          { document: [FULL_INTENT_ID] },
				clearAttachments:     ['coverImage'],
				expectedCurrentPaths: { document: FULL_PATH, coverImage: null },
			},
			'{}', BUCKET,
		)
		expect(result).toEqual({ ok: true })
	})
})
