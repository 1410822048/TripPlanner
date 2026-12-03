// Tests for the trip cascade flow. The main thing we want to lock
// down at the unit level is the R2 prefix boundary: bucket list
// with `prefix=trips/abc` matches BOTH `trips/abc/*` AND
// `trips/abc2/*` because `prefix` is a literal string starts-with.
// Forgetting the trailing slash on cascade would cause cross-trip
// data loss; this regression is annoying to catch in integration
// (you'd need two real trips with adjacent IDs in R2) so we pin it
// at the unit boundary instead.
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Swap the helpers BEFORE importing the module under test so the
// mocked functions are the ones bound at module load. Importing
// trip-cascade.ts directly captures stable refs to ./storage and
// ./firestore at module evaluation, so we have to install mocks
// first.
vi.mock('../src/r2-storage', () => ({
	purgeR2Prefix: vi.fn(async (..._args: unknown[]) => 0),
}))
vi.mock('../src/firestore', () => ({
	getDocFields:    vi.fn(),
	listDocNames:    vi.fn(async () => []),
	batchDeleteDocs: vi.fn(),
	deleteDoc:       vi.fn(),
	deleteUserTripNotifications: vi.fn(async () => 0),
	readString:      vi.fn((fields: Record<string, { stringValue?: string }> | null | undefined, key: string) =>
		fields?.[key]?.stringValue,
	),
	readStringArray: vi.fn((
		fields: Record<string, { arrayValue?: { values?: { stringValue?: string }[] } }> | null | undefined,
		key: string,
	) =>
		(fields?.[key]?.arrayValue?.values ?? [])
			.map(v => v.stringValue)
			.filter((v): v is string => typeof v === 'string'),
	),
	docIdFromName: vi.fn((name: string) => {
		const id = name.split('/').pop()
		return id && id.length > 0 ? id : null
	}),
	buildDocName:    vi.fn(),
}))
// The ownership check + deletingAt stamp run in ONE transaction. The tx's
// read delegates to the getDocFields mock so each test's trip fixture stays
// a one-liner; committed writes are recorded in `txCommits`.
const txCommits = vi.hoisted(() => [] as { writes: unknown[] }[])
vi.mock('../src/firestore-tx', async () => {
	const { createFirestoreTxMock } = await import('./helpers/tx-mock')
	const fs = await import('../src/firestore')
	return {
		...await vi.importActual<typeof import('../src/firestore-tx')>('../src/firestore-tx'),
		...createFirestoreTxMock({
			get: async (path: string) => {
				const fields = await fs.getDocFields('t', 'p', path)
				return { exists: !!fields, fields: fields ?? {}, name: path, updateTime: null }
			},
			onResult: result => { if (result.writes.length > 0) txCommits.push({ writes: result.writes }) },
		}),
	}
})
vi.mock('../src/admin', () => ({
	getAdminToken:        vi.fn(async () => 'fake-admin-token'),
	getProjectId:         vi.fn(() => 'demo-project'),
	invalidateAdminToken: vi.fn(),
}))

import { cascadeTripDelete, TripDeleteRequestSchema } from '../src/trip-cascade'
import * as storage          from '../src/r2-storage'
import * as firestore        from '../src/firestore'

/** Every consumer of the bucket is mocked, so an empty object typed as the
 *  binding is honest — the string literals this replaced claimed to be an
 *  R2Bucket and were never used as one. */
const BUCKET = {} as R2Bucket

beforeEach(() => {
	vi.clearAllMocks()
	// Default: owner check passes for our caller uid.
	vi.mocked(firestore.getDocFields).mockResolvedValue({
		ownerId: { stringValue: 'owner-uid' },
	})
	vi.mocked(firestore.listDocNames).mockResolvedValue([])
	vi.mocked(firestore.batchDeleteDocs).mockResolvedValue(undefined)
	vi.mocked(firestore.deleteDoc).mockResolvedValue(undefined)
	vi.mocked(firestore.deleteUserTripNotifications).mockResolvedValue(0)
	txCommits.length = 0
})

describe('cascadeTripDelete - Storage prefix boundary', () => {
	it('passes trips/<tripId>/ (trailing slash) to purgeR2Prefix', async () => {
		await cascadeTripDelete(
			'owner-uid',
			{ tripId: 'abc' },
			'{"client_email":"x","private_key":"y","token_uri":"z","project_id":"demo-project"}',
			BUCKET,
		)
		// Two sweeps now: pre-drain (step 2) + final defence-in-depth
		// sweep (step 3.5) that catches uploads slipping past the
		// cross-service rules-eval timing. Both must use the
		// trailing-slash prefix.
		expect(storage.purgeR2Prefix).toHaveBeenCalledTimes(2)
		const calls = vi.mocked(storage.purgeR2Prefix).mock.calls
		for (const call of calls) {
			expect(call[1]).toBe('trips/abc/')
			// Defensive: explicitly assert the slash. A naive
			// `trips/${tripId}` (without slash) would still pass the
			// equality check above if anyone introduced a default-suffix
			// helper later, so the slash assertion is the load-bearing
			// one for the abc / abc2 cross-prefix regression.
			expect(call[1].endsWith('/')).toBe(true)
		}
	})

	it('different tripIds get independent prefixes (no shared boundary)', async () => {
		await cascadeTripDelete('owner-uid', { tripId: 'abc' },  'sa', BUCKET)
		await cascadeTripDelete('owner-uid', { tripId: 'abc2' }, 'sa', BUCKET)
		const calls = vi.mocked(storage.purgeR2Prefix).mock.calls
		// Two sweeps per cascade × two cascades = 4 calls.
		expect(calls).toHaveLength(4)
		const abcPrefixes  = calls.slice(0, 2).map(c => c[1])
		const abc2Prefixes = calls.slice(2, 4).map(c => c[1])
		expect(abcPrefixes).toEqual(['trips/abc/',  'trips/abc/'])
		expect(abc2Prefixes).toEqual(['trips/abc2/', 'trips/abc2/'])
		// Critical invariant: the abc prefix does NOT match the abc2
		// path, so abc cascade can't touch abc2's storage objects.
		expect('trips/abc2/some-file'.startsWith('trips/abc/')).toBe(false)
	})

	it('drains route receipts before deleting the trip', async () => {
		await cascadeTripDelete('owner-uid', { tripId: 'abc' }, 'sa', BUCKET)
		expect(firestore.listDocNames).toHaveBeenCalledWith(
			'fake-admin-token',
			'demo-project',
			'trips/abc/routeApplications',
		)
		expect(firestore.listDocNames).not.toHaveBeenCalledWith(
			'fake-admin-token',
			'demo-project',
			'trips/abc/routePlans',
		)
	})

	it('drains uploadIntents, which the purge cron cannot be relied on to reap', async () => {
		// The cron only matches intents on expiresAt / usedAt: a used intent
		// would linger 7 more days after its trip is gone, and one whose
		// window field is absent or malformed matches no purge query at all
		// and stays forever. firestore.rules also promises the trip purge
		// reaps these -- a promise that was false while this was missing.
		await cascadeTripDelete('owner-uid', { tripId: 'abc' }, 'sa', BUCKET)

		expect(firestore.listDocNames).toHaveBeenCalledWith(
			'fake-admin-token',
			'demo-project',
			'trips/abc/uploadIntents',
		)
	})

	it('drains EVERY trip-scoped subcollection the codebase writes to', async () => {
		// Completeness, not a fixed list: the failure mode is that someone
		// adds a subcollection and forgets this array, which is exactly how
		// uploadIntents was missed. Keep this roster in step with the paths
		// the Worker and client actually write.
		const EXPECTED = [
			'schedules', 'expenses', 'wishes', 'bookings', 'planning',
			'settlements', 'settlementPairLocks', 'routeApplications',
			'_purges', 'uploadIntents', '_wishDeletes', '_counters', 'invites', 'inviteState', 'members',
		]
		await cascadeTripDelete('owner-uid', { tripId: 'abc' }, 'sa', BUCKET)

		const drained = vi.mocked(firestore.listDocNames).mock.calls
			.map(call => String(call[2]).replace('trips/abc/', ''))
		expect(drained).toEqual(EXPECTED)
		// members LAST: a rule-respecting fallback path must not lose write
		// permission partway through the drain.
		expect(drained.at(-1)).toBe('members')
	})

	it('rejects when caller uid does not match trip ownerId', async () => {
		vi.mocked(firestore.getDocFields).mockResolvedValueOnce({
			ownerId: { stringValue: 'someone-else' },
		})
		await expect(
			cascadeTripDelete('owner-uid', { tripId: 'abc' }, 'sa', BUCKET),
		).rejects.toThrow(/not the trip owner/)
		// Storage MUST NOT be touched when ownership check fails.
		expect(storage.purgeR2Prefix).not.toHaveBeenCalled()
	})

	it('treats missing trip doc as idempotent success (no-op cascade)', async () => {
		vi.mocked(firestore.getDocFields).mockResolvedValueOnce(null)
		const result = await cascadeTripDelete('owner-uid', { tripId: 'abc' }, 'sa', BUCKET)
		expect(result).toEqual({ deletedDocs: 0, deletedObjects: 0 })
		// Already gone → nothing to delete in Storage either.
		expect(storage.purgeR2Prefix).not.toHaveBeenCalled()
		// And the quiesce stamp wasn't written either -- no trip to write to.
		expect(txCommits).toHaveLength(0)
	})

	it('writes deletingAt write-quiesce stamp BEFORE Storage purge', async () => {
		// The whole point of the flag: it must land before any
		// subcollection drain so that editors-on-other-devices get
		// their CREATE writes rejected the moment cascade begins.
		// Establish ordering by recording the order of mocked calls.
		let committedBeforePurge = -1
		vi.mocked(storage.purgeR2Prefix).mockImplementationOnce(async (..._args) => {
			committedBeforePurge = txCommits.length
			return 0
		})
		await cascadeTripDelete('owner-uid', { tripId: 'abc' }, 'sa', BUCKET)
		expect(committedBeforePurge).toBe(1)
		// Write shape: the trip doc, deletingAt as a Timestamp (NOT null --
		// the field's existence is what tripNotDeleting checks for), and
		// only if the doc still exists.
		const [stamp] = txCommits[0]!.writes as {
			document: string; updateMask: string[]; currentDocument: unknown
			fields: Record<string, { timestampValue?: string }>
		}[]
		expect(stamp!.document).toMatch(/\/documents\/trips\/abc$/)
		expect(stamp!.updateMask).toEqual(['deletingAt'])
		expect(stamp!.currentDocument).toEqual({ exists: true })
		expect(stamp!.fields.deletingAt?.timestampValue).toMatch(/^\d{4}-\d{2}-\d{2}T/)
	})

	it('does NOT write the quiesce stamp when ownership check fails', async () => {
		vi.mocked(firestore.getDocFields).mockResolvedValueOnce({
			ownerId: { stringValue: 'someone-else' },
		})
		await expect(
			cascadeTripDelete('owner-uid', { tripId: 'abc' }, 'sa', BUCKET),
		).rejects.toThrow(/not the trip owner/)
		// Non-owner caller -- the flag MUST NOT land, otherwise a
		// failed-auth attempt would freeze the trip from legitimate
		// owner writes.
		expect(txCommits).toHaveLength(0)
	})

	it('reads ownerId and stamps deletingAt in the same transaction (owner-transfer race)', async () => {
		// A transfer committed before our tx read → the tx sees the NEW owner
		// and refuses; nothing is stamped or purged. The old plain-GET read
		// let this delete wipe the new owner's trip.
		vi.mocked(firestore.getDocFields).mockResolvedValueOnce({
			ownerId: { stringValue: 'new-owner' },
		})
		await expect(
			cascadeTripDelete('owner-uid', { tripId: 'abc' }, 'sa', BUCKET),
		).rejects.toMatchObject({ status: 403 })
		expect(txCommits).toHaveLength(0)
		expect(storage.purgeR2Prefix).not.toHaveBeenCalled()
		expect(firestore.listDocNames).not.toHaveBeenCalled()
	})

	it('cleans notification rows for root memberIds and members subcollection docs after trip delete', async () => {
		const callOrder: string[] = []
		vi.mocked(firestore.getDocFields).mockResolvedValueOnce({
			ownerId: {
				stringValue: 'owner-uid',
			},
			memberIds: {
				arrayValue: {
					values: [
						{ stringValue: 'owner-uid' },
						{ stringValue: 'root-member' },
					],
				},
			},
		})
		vi.mocked(firestore.listDocNames).mockImplementation(async (_token, _projectId, parent) => {
			if (parent === 'trips/abc/members') {
				return [
					'projects/demo-project/databases/(default)/documents/trips/abc/members/doc-member',
					'projects/demo-project/databases/(default)/documents/trips/abc/members/root-member',
				]
			}
			return []
		})
		vi.mocked(firestore.deleteDoc).mockImplementationOnce(async (_token, _projectId, path) => {
			callOrder.push(`deleteDoc:${path}`)
		})
		vi.mocked(firestore.deleteUserTripNotifications).mockImplementation(async (_token, _projectId, uid, tripId) => {
			callOrder.push(`cleanup:${uid}:${tripId}`)
			return 0
		})

		await cascadeTripDelete('owner-uid', { tripId: 'abc' }, 'sa', BUCKET)

		const cleanupCalls = vi.mocked(firestore.deleteUserTripNotifications).mock.calls
		expect(new Set(cleanupCalls.map(call => `${call[2]}:${call[3]}`))).toEqual(new Set([
			'owner-uid:abc',
			'root-member:abc',
			'doc-member:abc',
		]))
		const tripDeleteIdx = callOrder.indexOf('deleteDoc:trips/abc')
		expect(tripDeleteIdx).toBeGreaterThanOrEqual(0)
		for (const [index, call] of callOrder.entries()) {
			if (call.startsWith('cleanup:')) expect(index).toBeGreaterThan(tripDeleteIdx)
		}
	})

	it('continues best-effort notification cleanup when one member cleanup fails', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		vi.mocked(firestore.getDocFields).mockResolvedValueOnce({
			ownerId: {
				stringValue: 'owner-uid',
			},
			memberIds: {
				arrayValue: {
					values: [
						{ stringValue: 'owner-uid' },
						{ stringValue: 'bad-member' },
						{ stringValue: 'ok-member' },
					],
				},
			},
		})
		vi.mocked(firestore.deleteUserTripNotifications).mockImplementation(async (_token, _projectId, uid) => {
			if (uid === 'bad-member') throw new Error('cleanup failed')
			return 1
		})

		try {
			await cascadeTripDelete('owner-uid', { tripId: 'abc' }, 'sa', BUCKET)

			const cleanedUids = vi.mocked(firestore.deleteUserTripNotifications).mock.calls.map(call => call[2])
			expect(new Set(cleanedUids)).toEqual(new Set(['owner-uid', 'bad-member', 'ok-member']))
			expect(warn).toHaveBeenCalledWith('trip notification cleanup failed', expect.objectContaining({
				tripId: 'abc',
				uid:    'bad-member',
			}))
		} finally {
			warn.mockRestore()
		}
	})
})

describe('TripDeleteRequestSchema - tripId path-injection rejection', () => {
	it('accepts plain auto-IDs and underscore/dash variants', () => {
		for (const id of ['abc123', 'TRIP-001', 'snake_case', '0123456789abcdef']) {
			expect(TripDeleteRequestSchema.safeParse({ tripId: id }).success).toBe(true)
		}
	})

	it('rejects path traversal via embedded slash', () => {
		// The motivating case: a tripId of "abc/expenses/xyz" would be
		// interpolated into Firestore REST paths and target a doc the
		// caller never owned. Schema rejects at parse-time before any
		// admin token is minted.
		const res = TripDeleteRequestSchema.safeParse({ tripId: 'abc/expenses/xyz' })
		expect(res.success).toBe(false)
	})

	it('rejects URL-special chars (?#) that could confuse REST query parsing', () => {
		expect(TripDeleteRequestSchema.safeParse({ tripId: 'abc?foo=1' }).success).toBe(false)
		expect(TripDeleteRequestSchema.safeParse({ tripId: 'abc#frag'  }).success).toBe(false)
		expect(TripDeleteRequestSchema.safeParse({ tripId: 'abc def'   }).success).toBe(false)
	})

	it('rejects empty and over-length tripIds', () => {
		expect(TripDeleteRequestSchema.safeParse({ tripId: '' }).success).toBe(false)
		expect(TripDeleteRequestSchema.safeParse({ tripId: 'a'.repeat(61) }).success).toBe(false)
	})
})
