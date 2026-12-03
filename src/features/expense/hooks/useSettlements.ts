// src/features/expense/hooks/useSettlements.ts
// Realtime list + mutations for settlement records, and the first entity on
// the read-time overlay: the query cache holds server truth, optimistic
// state is replayed over it by `settlementOverlay`.
//
// Settlement writes are Worker-authoritative, so both mutations can come
// back ambiguous — the request may or may not have committed. That is why
// confirmation reads the server rather than trusting a timer.
//
// Every record is a route (a plain pair settlement is a one-leg route)
// stored as ONE doc, so each mutation owns exactly one overlay op.
import { useMutation } from '@tanstack/react-query'
import { canonicalRouteLegs, routeParticipants } from '@tripmate/settlement-core'
import {
  getSettlementsByTrip,
  getSettlementsByTripFromServer,
  subscribeToSettlements,
  createSettlementRoute,
  deleteSettlement,
  settlementKeys,
  type CreateSettlementRouteVariables,
} from '../services/settlementService'
import { createRealtimeListHook } from '@/hooks/createRealtimeListHook'
import { createListOverlay, type OverlayHandle } from '@/hooks/listOverlay'
import { isWorkerAmbiguousError, useTripListMutation } from '@/hooks/useTripListMutation'
import { assertSignedInAs, useUid } from '@/hooks/useAuth'
import { mockTimestampNow } from '@/mocks/utils'
import type { SettlementRecord } from '@/types/settlement'
import { MUTATION_ACTION, type MutationMeta } from '@/services/queryClient'

/** Delete is idempotent, so an ambiguous failure is worth one cheap retry
 *  before falling back to reading server truth. Comfortably shorter than
 *  the overlay's grace window so the retry always resolves first. */
export const SETTLEMENT_DELETE_RETRY_DELAY_MS = 700

export const settlementOverlay = createListOverlay<SettlementRecord>({
  insert: 'head',
  source: 'settlements',
})

export const useSettlements = createRealtimeListHook<SettlementRecord>({
  queryKeyFactory: settlementKeys.all,
  initialFetch:    getSettlementsByTrip,
  subscribe:       (tripId, _uid, onData, onError) => subscribeToSettlements(tripId, onData, onError),
  source:          'useSettlements',
  requiresUid:     true,
  requireServerConfirmation: true,
  overlay:         settlementOverlay,
})

/** The optimistic row of a route: the same id (the doc id) and the same
 *  fields the Worker writes, minus what only the Worker derives (lineage,
 *  the FX snapshot). Once server truth carries the id the overlay yields. */
export function optimisticRouteRow(
  tripId: string,
  vars:   CreateSettlementRouteVariables,
): SettlementRecord {
  const { route, optimistic } = vars
  const legs = canonicalRouteLegs(route.legs)
  return {
    id:              vars.routeId,
    tripId,
    kind:            route.kind,
    currency:        optimistic.currency,
    participantUids: routeParticipants(legs),
    legs:            legs.map(leg => ({ fromUid: leg.fromUid, toUid: leg.toUid, amountMinor: leg.amountMinor })),
    ...(route.kind === 'TRANSFER'
      ? { payerUid: route.payerUid, receiverUid: route.receiverUid, amountMinor: route.amountMinor }
      : {}),
    ...(optimistic.ownerRecorded ? { ownerRecorded: true as const } : {}),
    ...(vars.note ? { note: vars.note } : {}),
    ...(vars.foreign && optimistic.sourceAmountMinor !== undefined
      ? { sourceCurrency: vars.foreign.sourceCurrency, sourceAmountMinor: optimistic.sourceAmountMinor, settledOn: vars.foreign.settledOn }
      : {}),
    lockedExpenses: optimistic.pendingLocks,
    settledBy:   optimistic.settledBy,
    createdAt:   mockTimestampNow(),
    deletedAt:   null,
  }
}

export function useCreateSettlementRoute(tripId: string) {
  return useTripListMutation<SettlementRecord, CreateSettlementRouteVariables>({
    tripId,
    keyFactory: settlementKeys.all,
    mutate:     (vars, { tripId }) => createSettlementRoute(tripId, vars),
    overlay: {
      controller: settlementOverlay,
      op: (vars, { tripId }) => {
        const row = optimisticRouteRow(tripId, vars)
        return {
          kind: 'create',
          row,
          confirms: base => base.some(s => s.id === row.id),
          authoritativeFetch: () => getSettlementsByTripFromServer(tripId),
        }
      },
    },
    action: MUTATION_ACTION.RECORD_SETTLEMENT,
  })
}

/** One retry of the idempotent delete, then let server truth decide.
 *  A retry failure still cannot prove the original write failed, so it
 *  hands over to the ambiguous path rather than restoring the rows. */
function scheduleDeleteRetry(handle: OverlayHandle, tripId: string, settlementId: string): void {
  const timer = setTimeout(() => {
    // The op is gone when overlays were cleared (sign-out / account switch)
    // or it already settled: don't send the old account's delete under
    // whoever is signed in now.
    if (!settlementOverlay.getSnapshot(handle.queryKeyHash).some(op => op.opId === handle.opId)) return
    void deleteSettlement(tripId, settlementId)
      .then(() => settlementOverlay.markSucceeded(handle))
      .catch(() => settlementOverlay.markAmbiguous(handle))
  }, SETTLEMENT_DELETE_RETRY_DELAY_MS)
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

export function useDeleteSettlement(tripId: string) {
  const uid = useUid()

  // The trip and account are stamped into the variables at mutate() time —
  // see TripListMutateContext for why a closure over `tripId` is unsafe.
  const m = useMutation({
    mutationFn: async (v: { settlementId: string; tripId: string; uid: string | undefined }) => {
      if (!v.uid) {
        throw new Error(`useDeleteSettlement[${MUTATION_ACTION.CANCEL_SETTLEMENT}]: uid is undefined`)
      }
      await assertSignedInAs(v.uid)
      return deleteSettlement(v.tripId, v.settlementId)
    },
    meta: { action: MUTATION_ACTION.CANCEL_SETTLEMENT } satisfies MutationMeta,
    onMutate: v => ({
      handle: settlementOverlay.add(settlementKeys.all(v.tripId, v.uid), {
        kind: 'remove',
        id: v.settlementId,
        confirms: base => !base.some(s => s.id === v.settlementId),
        authoritativeFetch: () => getSettlementsByTripFromServer(v.tripId),
        // If we can't reach the server, show the row again. A settlement
        // that looks cancelled but isn't invites the user to record the
        // payment twice; a stale visible row is corrected by the next
        // snapshot.
        whenUnconfirmable: 'drop',
      }),
    }),
    onSuccess: (_data, _vars, ctx) => settlementOverlay.markSucceeded(ctx.handle),
    onError: (err, v, ctx) => {
      if (!ctx) return
      if (!isWorkerAmbiguousError(err)) {
        settlementOverlay.drop(ctx.handle)
        return
      }
      scheduleDeleteRetry(ctx.handle, v.tripId, v.settlementId)
    },
  })
  return {
    ...m,
    mutate:      ({ settlementId }: { settlementId: string }) => m.mutate({ settlementId, tripId, uid }),
    mutateAsync: ({ settlementId }: { settlementId: string }) => m.mutateAsync({ settlementId, tripId, uid }),
  }
}
