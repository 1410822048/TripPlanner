import { beforeEach, describe, expect, test, vi } from 'vitest'

const firestoreMock = vi.hoisted(() => {
  const docData = new Map<string, Record<string, unknown> | undefined>()
  const txGet = vi.fn(async (ref: { __path: string }) => snapshotFor(ref.__path))
  const txCreate = vi.fn()

  function snapshotFor(path: string) {
    return {
      exists: docData.has(path),
      get: (field: string) => docData.get(path)?.[field],
    }
  }

  const db = {
    doc: vi.fn((path: string) => ({
      __path: path,
      get: vi.fn(async () => snapshotFor(path)),
    })),
    runTransaction: vi.fn(async (fn: (tx: { get: typeof txGet; create: typeof txCreate }) => unknown) => fn({
      get:    txGet,
      create: txCreate,
    })),
  }
  return {
    db, docData, txGet, txCreate,
    getFirestore: vi.fn(() => db),
  }
})

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: firestoreMock.getFirestore,
  FieldValue: { serverTimestamp: vi.fn(() => 'server-timestamp') },
  Timestamp: { fromMillis: vi.fn((ms: number) => ({ toMillis: () => ms })) },
}))

import { writeNotificationDocs, NOTIFICATION_RETENTION_MS } from '../notifications.js'
import type { NormalizedPushEvent } from '../model.js'

beforeEach(() => {
  firestoreMock.docData.clear()
  firestoreMock.db.doc.mockClear()
  firestoreMock.db.runTransaction.mockClear()
  firestoreMock.txGet.mockClear()
  firestoreMock.txCreate.mockClear()
  seedTrip({})
})

// Every uid the tests address is on the roster unless a test says otherwise.
const ROSTER = [...Array.from({ length: 501 }, (_, i) => `u${i}`), 'to-1', 'a', 'b', 'c']
function seedTrip(fields: Record<string, unknown>) {
  firestoreMock.docData.set('trips/trip-1', { memberIds: ROSTER, ...fields })
}

function baseEvent(overrides: Partial<NormalizedPushEvent> = {}): NormalizedPushEvent {
  return {
    eventId: 'evt-1',
    tripId: 'trip-1',
    entityType: 'expense',
    entityId: 'expense-1',
    action: 'created',
    actorUid: 'actor-1',
    route: '/expense',
    templateKey: 'expense.created',
    ...overrides,
  }
}

describe('writeNotificationDocs', () => {
  test('no-ops when there are no recipients (no batch is even opened)', async () => {
    await writeNotificationDocs(baseEvent(), [])
    expect(firestoreMock.db.runTransaction).not.toHaveBeenCalled()
  })

  test('chunks more than 500 recipients instead of failing the whole dispatch', async () => {
    const recipients = Array.from({ length: 501 }, (_, i) => `u${i}`)

    await writeNotificationDocs(baseEvent(), recipients)

    expect(firestoreMock.db.runTransaction).toHaveBeenCalledTimes(2)
    expect(firestoreMock.txCreate).toHaveBeenCalledTimes(501)
    expect(firestoreMock.txCreate.mock.calls[500]?.[0].__path).toBe('users/u500/notifications/evt-1')
  })

  test('writes one doc per recipient, falling back to a generic name when the member doc is missing', async () => {
    seedTrip({ title: 'Tokyo Trip' })

    await writeNotificationDocs(baseEvent(), ['u1', 'u2'])

    expect(firestoreMock.txCreate).toHaveBeenCalledTimes(2)
    const [, doc1] = firestoreMock.txCreate.mock.calls[0]!
    expect(doc1).toMatchObject({
      recipientUid: 'u1',
      tripId: 'trip-1',
      tripTitle: 'Tokyo Trip',
      actorName: '成員',
      title: '已新增費用',
      body: '成員 新增了費用',
      route: '/expense',
      readAt: null,
      dismissedAt: null,
    })
    expect(doc1.settlement).toBeUndefined()
    expect(firestoreMock.db.runTransaction).toHaveBeenCalledTimes(1)
  })

  // The bug this guards against: a Cloud Functions platform retry re-runs
  // dispatchPushEvent (e.g. the FCM send step failed retryably AFTER this
  // already committed once). A blind overwrite would stamp readAt: null
  // back over a doc the recipient already opened between attempts.
  test('never rewrites a recipient doc that already exists — a retry cannot clobber a readAt the recipient already set', async () => {
    seedTrip({ title: 'Tokyo Trip' })
    firestoreMock.docData.set('users/u1/notifications/evt-1', { readAt: { toMillis: () => 123 } })

    await writeNotificationDocs(baseEvent(), ['u1', 'u2'])

    // Only u2 (missing) gets written; u1's already-read doc is left alone.
    expect(firestoreMock.txCreate).toHaveBeenCalledTimes(1)
    const [ref] = firestoreMock.txCreate.mock.calls[0]!
    expect(ref.__path).toBe('users/u2/notifications/evt-1')
  })

  test('does not create anything when every recipient already has a doc', async () => {
    firestoreMock.docData.set('users/u1/notifications/evt-1', {})

    await writeNotificationDocs(baseEvent(), ['u1'])

    expect(firestoreMock.txCreate).not.toHaveBeenCalled()
    expect(firestoreMock.db.runTransaction).toHaveBeenCalledTimes(1)
  })

  test('composes a direction + amount body for settlement events from resolved member names', async () => {
    firestoreMock.docData.set('trips/trip-1/members/actor-1', { displayName: '佐藤' })
    firestoreMock.docData.set('trips/trip-1/members/from-1', { displayName: '田中' })
    firestoreMock.docData.set('trips/trip-1/members/to-1', { displayName: '佐藤' })

    await writeNotificationDocs(baseEvent({
      entityType: 'settlement',
      entityId: 'settlement-1',
      action: 'deleted',
      templateKey: 'settlement.deleted',
      settlement: { fromUid: 'from-1', toUid: 'to-1', amountMinor: 500000, currency: 'JPY' },
    }), ['to-1'])

    const [, doc] = firestoreMock.txCreate.mock.calls[0]!
    expect(doc.body).toBe('佐藤 取消了 田中 → 佐藤 的 ¥500,000')
    expect(doc.settlement).toEqual({
      fromUid: 'from-1', fromName: '田中', toUid: 'to-1', toName: '佐藤',
      amountMinor: 500000, currency: 'JPY',
    })
  })

  test('names the intermediates of a routed payment', async () => {
    firestoreMock.docData.set('trips/trip-1/members/actor-1', { displayName: '佐藤' })
    firestoreMock.docData.set('trips/trip-1/members/a', { displayName: '田中' })
    firestoreMock.docData.set('trips/trip-1/members/c', { displayName: '佐藤' })
    // b has left: no member doc, name kept on the trip.
    seedTrip({ title: 'Tokyo', formerMemberNames: { b: '鈴木' } })

    await writeNotificationDocs(baseEvent({
      entityType: 'settlement', entityId: 'route-1', action: 'created', templateKey: 'settlement.created',
      settlement: { fromUid: 'a', toUid: 'c', amountMinor: 1000, currency: 'JPY', viaUids: ['b'] },
    }), ['a'])

    const [, doc] = firestoreMock.txCreate.mock.calls[0]!
    expect(doc.body).toBe('佐藤 記錄了 田中 → 佐藤 的 ¥1,000（經 鈴木）')
  })

  test('describes an offset as no payment, naming everyone in it', async () => {
    firestoreMock.docData.set('trips/trip-1/members/actor-1', { displayName: '佐藤' })
    firestoreMock.docData.set('trips/trip-1/members/a', { displayName: '田中' })
    firestoreMock.docData.set('trips/trip-1/members/b', { displayName: '鈴木' })

    await writeNotificationDocs(baseEvent({
      entityType: 'settlement', entityId: 'route-2', action: 'deleted', templateKey: 'settlement.deleted',
      offset: { participantUids: ['a', 'b'] },
    }), ['a'])

    const [, doc] = firestoreMock.txCreate.mock.calls[0]!
    expect(doc.body).toBe('佐藤 取消了 田中、鈴木 之間的互相抵銷（不需付款）')
    expect(doc.settlement).toBeUndefined()
  })

  test('writes a fallback settlement body when settlement metadata is missing', async () => {
    firestoreMock.docData.set('trips/trip-1/members/actor-1', { displayName: '佐藤' })

    await writeNotificationDocs(baseEvent({
      entityType: 'settlement',
      entityId: 'settlement-1',
      action: 'deleted',
      templateKey: 'settlement.deleted',
    }), ['to-1'])

    const [, doc] = firestoreMock.txCreate.mock.calls[0]!
    expect(doc.body).toBe('佐藤 取消了一筆清算')
    expect(doc.settlement).toBeUndefined()
  })

  test('formats a non-JPY amount using the app fraction digits table', async () => {
    await writeNotificationDocs(baseEvent({
      entityType: 'settlement',
      action: 'created',
      templateKey: 'settlement.created',
      settlement: { fromUid: 'from-1', toUid: 'to-1', amountMinor: 5000, currency: 'USD' },
    }), ['to-1'])

    const [, doc] = firestoreMock.txCreate.mock.calls[0]!
    expect(doc.body).toContain('$50.00')
  })

  test('keeps app-specific zero-decimal currencies aligned with fx-core', async () => {
    await writeNotificationDocs(baseEvent({
      entityType: 'settlement',
      action: 'created',
      templateKey: 'settlement.created',
      settlement: { fromUid: 'from-1', toUid: 'to-1', amountMinor: 5000, currency: 'TWD' },
    }), ['to-1'])

    const [, doc] = firestoreMock.txCreate.mock.calls[0]!
    expect(doc.body).toContain('NT$5,000')
  })

  test('role change writes a subject-based body + trip scope, tolerating a null actor', async () => {
    seedTrip({ title: 'Tokyo Trip' })

    await writeNotificationDocs(baseEvent({
      entityType: 'member',
      entityId: 'u2',
      action: 'role_changed',
      templateKey: 'member.role_changed',
      route: '/schedule',
      actorUid: null,
      actorUnknown: true,
      partyUids: ['u2'],
      subjectUid: 'u2',
      subjectName: 'Aki',
      subjectRole: 'editor',
    }), ['u2'])

    const [, doc] = firestoreMock.txCreate.mock.calls[0]!
    expect(doc.body).toBe('你的權限已變更為編輯者')
    expect(doc.scope).toBe('trip')
    expect(doc.actorUid).toBeNull()
  })

  test('removal writes a third-person body for remaining members and account scope for the removed self', async () => {
    seedTrip({ title: 'Tokyo Trip' })

    await writeNotificationDocs(baseEvent({
      entityType: 'member', entityId: 'u2', action: 'removed', templateKey: 'member.removed',
      route: '/schedule', actorUid: null, actorUnknown: true, subjectUid: 'u2', subjectName: 'Aki',
    }), ['u3'])
    expect(firestoreMock.txCreate.mock.calls[0]![1].body).toBe('Aki 已被移出行程')

    firestoreMock.txCreate.mockClear()
    await writeNotificationDocs(baseEvent({
      eventId: 'evt-1:self', entityType: 'member', entityId: 'u2', action: 'removed',
      templateKey: 'member.removed_self', route: '/account', scope: 'account',
      actorUid: null, actorUnknown: true, subjectUid: 'u2', subjectName: 'Aki',
    }), ['u2'])
    const [, doc] = firestoreMock.txCreate.mock.calls[0]!
    expect(doc.body).toBe('你已被移出行程')
    expect(doc.scope).toBe('account')
    expect(doc.route).toBe('/account')
  })

  test('self-leave writes a "○○ left" body for remaining members', async () => {
    seedTrip({ title: 'Tokyo Trip' })

    await writeNotificationDocs(baseEvent({
      entityType: 'member', entityId: 'u2', action: 'removed', templateKey: 'member.left',
      route: '/schedule', actorUid: null, actorUnknown: true, subjectUid: 'u2', subjectName: 'Aki',
    }), ['u3'])

    expect(firestoreMock.txCreate.mock.calls[0]![1].body).toBe('Aki 已退出行程')
  })

  test('wish.deadline_closed is a fixed system body, no actor resolution', async () => {
    seedTrip({ title: 'Tokyo Trip' })

    await writeNotificationDocs(baseEvent({
      entityType: 'wish', entityId: 'trip-1', action: 'updated',
      templateKey: 'wish.deadline_closed', route: '/wish',
      actorUid: null, actorUnknown: true,
    }), ['u1', 'u2'])

    const [, doc] = firestoreMock.txCreate.mock.calls[0]!
    expect(doc.body).toBe('心願投票已截止，來看看結果吧')
    expect(doc.route).toBe('/wish')
    expect(doc.entityType).toBe('wish')
    expect(doc.actorUid).toBeNull()
  })

  test('stamps expiresAt exactly NOTIFICATION_RETENTION_MS out from now', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    try {
      await writeNotificationDocs(baseEvent(), ['u1'])
      const [, doc] = firestoreMock.txCreate.mock.calls[0]!
      expect((doc.expiresAt as { toMillis(): number }).toMillis()).toBe(1_000_000 + NOTIFICATION_RETENTION_MS)
    } finally {
      nowSpy.mockRestore()
    }
  })

  test('skips recipients removed from the roster since dispatch resolved them', async () => {
    seedTrip({ title: 'Tokyo Trip', memberIds: ['u1'] })
    await writeNotificationDocs(baseEvent(), ['u1', 'u2'])
    expect(firestoreMock.txCreate).toHaveBeenCalledTimes(1)
    expect(firestoreMock.txCreate.mock.calls[0]![0].__path).toBe('users/u1/notifications/evt-1')
    // The roster read is part of the transaction (so a concurrent strip conflicts).
    expect(firestoreMock.txGet.mock.calls.some(([ref]) => ref.__path === 'trips/trip-1')).toBe(true)
  })

  test('account scope still reaches the removed member', async () => {
    seedTrip({ memberIds: ['u3'] })
    await writeNotificationDocs(baseEvent({
      eventId: 'evt-1:self', templateKey: 'member.removed_self', route: '/account', scope: 'account',
      entityType: 'member', entityId: 'u2', action: 'removed', actorUid: null, actorUnknown: true, subjectUid: 'u2',
    }), ['u2'])
    expect(firestoreMock.txCreate).toHaveBeenCalledTimes(1)
  })

  test('writes nothing once the trip is gone or being deleted', async () => {
    seedTrip({ deletingAt: { toMillis: () => 1 } })
    await writeNotificationDocs(baseEvent(), ['u1'])
    firestoreMock.docData.delete('trips/trip-1')
    await writeNotificationDocs(baseEvent(), ['u1'], 'Tokyo Trip')
    expect(firestoreMock.txCreate).not.toHaveBeenCalled()
  })
})
