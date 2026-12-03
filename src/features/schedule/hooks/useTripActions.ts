// src/features/schedule/hooks/useTripActions.ts
// Trip-level actions behind the schedule page: switching, editing,
// deleting, leaving, reordering and copying. Each one has the same shape
// — a demo branch that defers to the local store, and a cloud branch that
// keeps the visible selection coherent while a mutation is in flight.
import { useCopyTrip, useDeleteTrip, useLeaveTrip, useUpdateTrip } from '@/features/trips/hooks/useTrips'
import type { UseTripSelectionResult } from '@/features/trips/hooks/useTripSelection'
import type { CopyTripInput } from '@/features/trips/services/tripCopy'
import type { AuthState } from '@/hooks/useAuth'
import type { CreateTripInput, Trip } from '@/types'
import type { TripItem } from '@/features/trips/types'
import { toast } from '@/shared/toast'
import { useTripStore } from '@/store/tripStore'
import { getClientWriteBlockReason } from '@/services/clientCompatibility'
import { FORM_SCOPE_CHANGED_MESSAGE } from '@/hooks/useFormModal'
import { isOffline, OFFLINE_NEEDS_CONNECTION_MESSAGE } from '@/utils/offlineHandOff'

export interface TripActions {
  selectTrip:   (item: TripItem) => void
  /** True when the submission was accepted and its modal may close.
   *  `original` is the trip as the sheet opened on it: the patch is the
   *  user's own edits, never a revert of what someone else saved since. */
  saveTrip:     (data: TripItem, original: TripItem) => boolean
  deleteTrip:   (deletedId: string) => void
  /** Non-owner self-leave of the current trip (MembersModal footer). */
  onLeaveTrip:  () => void
  reorderTrips: (fromIdx: number, toIdx: number) => void
  /** Returns the write for the copy sheet to track (useAwaitedSave), or
   *  nothing when refused synchronously (scope / offline / epoch — each
   *  toasts its reason and the draft stays). `stillOpen` is that sheet
   *  instance's liveness: the trip switch only happens while it is still
   *  the open sheet; a late result just reports. */
  onCopyTrip:   (input: CopyTripInput, stillOpen: () => boolean) => Promise<void> | void
}

export function useTripActions(opts: {
  isDemo:         boolean
  demoSelection:  UseTripSelectionResult
  uid:            string | undefined
  authState:      AuthState
  myTrips:        Trip[] | undefined
  currentTrip:    Trip | null
  cloudTripsList: TripItem[]
  setSelectedTripId: (id: string | null) => void
  setTripOrder:      (ids: string[]) => void
  /** Day selection is trip-scoped, so any switch has to clear it. */
  resetActiveDate:      () => void
  clearScheduleDetail:  () => void
  closeMembers:         () => void
  copyTripSource:       Trip | null
  /** uid the copy sheet was opened under (useScheduleModals). */
  copyTripOpenedUid:    string | undefined
}): TripActions {
  const {
    isDemo, demoSelection, uid, authState, myTrips, currentTrip, cloudTripsList,
    setSelectedTripId, setTripOrder, resetActiveDate, clearScheduleDetail,
    closeMembers, copyTripSource, copyTripOpenedUid,
  } = opts

  const updateTripMut = useUpdateTrip(uid)
  const deleteTripMut = useDeleteTrip(uid)
  const leaveTripMut  = useLeaveTrip(uid)
  const copyTripMut   = useCopyTrip()

  const selectTrip = (item: TripItem) => {
    clearScheduleDetail()
    if (isDemo) {
      demoSelection.selectTrip(item)
      return
    }
    // myTrips lookup retained as a "trip exists" gate — picking an id the
    // user no longer has access to would just produce a null
    // useCurrentTrip downstream and a confused UI.
    if (myTrips?.some(t => t.id === item.id)) {
      setSelectedTripId(item.id)
      resetActiveDate()
    }
  }

  // Cloud edit: diff against the sheet's OPEN-time snapshot and only send
  // what the user changed. Diffing against the live trip would read another
  // member's newer value as "changed by me" and write the stale draft back
  // over it. If nothing changed, skip entirely.
  const saveTrip = isDemo ? (data: TripItem) => {
    demoSelection.saveTrip(data)
    return true
  } : (data: TripItem, original: TripItem) => {
    if (!currentTrip || data.id !== currentTrip.id || original.id !== data.id) return false
    // The menu entry is already hidden on an out-of-date bundle, but a sheet
    // opened before the flip can still submit — and the global toast stays
    // silent for this rejection, so say it here.
    const writeBlockReason = getClientWriteBlockReason()
    if (writeBlockReason) { toast.error(writeBlockReason); return false }
    const updates: Partial<CreateTripInput> = {}
    if (data.title     !== original.title)     updates.title       = data.title
    if (data.dest      !== original.dest)      updates.destination = data.dest
    if (data.emoji     !== original.emoji)     updates.icon        = data.emoji
    if (data.startDate !== original.startDate) updates.startDate   = data.startDate
    if (data.endDate   !== original.endDate)   updates.endDate     = data.endDate
    if (data.currency  !== original.currency)  updates.currency    = data.currency
    if (data.defaultCountryCode !== original.defaultCountryCode)
      updates.defaultCountryCode = data.defaultCountryCode
    resetActiveDate()
    if (Object.keys(updates).length === 0) return true
    updateTripMut.mutate({ tripId: data.id, updates })
    return true
  }

  // Cloud delete: if removing the active trip, swap to the next surviving
  // one (or null) BEFORE firing the mutation — that way the UI never
  // renders against a trip whose schedules/members are vanishing under
  // it. On mutation failure we restore the previous selection so the
  // user isn't left on a different trip than the cache shows.
  //
  // No resetActiveDate at all: the day derivation already falls back to the
  // first day whenever activeDate sits outside the selected trip's range, so
  // resetting bought nothing. Doing it up front dropped the user's chosen day
  // on every failure; doing it in onSuccess instead let a late callback wipe
  // whatever day they had picked in the meantime.
  // Roll back the auto-switch only while it is still in effect: if the user
  // picked another trip (or switched account) while the write was in flight,
  // a late failure must not yank them back.
  const restoreIfStill = (autoSelected: string | null, restoreId: string) => {
    if (useTripStore.getState().selectedTripId === autoSelected) setSelectedTripId(restoreId)
  }

  const deleteTrip = isDemo ? demoSelection.deleteTrip : (deletedId: string) => {
    // TripSwitcher hides this affordance on an obsolete bundle, but an
    // already-dispatched gesture can still arrive. Refuse it before changing
    // selection so the global mutation guard cannot produce a silent flash.
    const writeBlockReason = getClientWriteBlockReason()
    if (writeBlockReason) { toast.error(writeBlockReason); return }
    const wasCurrent = currentTrip?.id === deletedId
    const autoSelected = (myTrips ?? []).find(t => t.id !== deletedId)?.id ?? null
    if (wasCurrent) setSelectedTripId(autoSelected)
    deleteTripMut.mutate(deletedId, {
      onSuccess: () => toast.success('已刪除旅程'),
      onError:   () => { if (wasCurrent) restoreIfStill(autoSelected, deletedId) },
    })
  }

  // Cloud-only: a non-owner leaves the current trip (MembersModal footer).
  // Mirrors deleteTrip's "switch to the next surviving trip BEFORE the
  // mutation" so the UI never renders against a trip vanishing under it.
  // The modal is closed first — after the switch, currentTrip becomes a
  // different trip (or null), and leaving the modal open would show the
  // wrong trip's members. On failure we restore the selection (the user
  // is still a member); the optimistic rollback + onSettled invalidate in
  // useLeaveTrip re-sync the trip list.
  function onLeaveTrip() {
    const leavingId = currentTrip?.id
    if (!leavingId) return
    // Guard before the side effects below: a confirm sheet opened before the
    // epoch flipped can still reach here, and the rejection is toast-free.
    const writeBlockReason = getClientWriteBlockReason()
    if (writeBlockReason) { toast.error(writeBlockReason); return }
    closeMembers()
    const autoSelected = (myTrips ?? []).find(t => t.id !== leavingId)?.id ?? null
    setSelectedTripId(autoSelected)
    leaveTripMut.mutate(leavingId, {
      // Same as deleteTrip: no activeDate reset, so neither a failure nor a
      // late callback can discard the day the user is looking at.
      onSuccess: () => toast.success('已退出旅程'),
      onError:   () => restoreIfStill(autoSelected, leavingId),
    })
  }

  // Cloud reorder: persist a per-user trip-id order in the zustand store
  // (localStorage-backed). The caller's list memo applies this order on
  // render, so the splice + setTripOrder is sufficient — no Firestore
  // write involved (ordering is a personal view preference, not shared
  // trip metadata).
  const reorderTrips = isDemo ? demoSelection.reorderTrips : (fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx) return
    const ids = cloudTripsList.map(t => t.id)
    const [moved] = ids.splice(fromIdx, 1)
    if (!moved) return
    ids.splice(toIdx, 0, moved)
    setTripOrder(ids)
  }

  // Cloud-only — the gate is in handleMenuAction. uid is guaranteed here
  // (signed-in branch) but auth state is read defensively for the
  // createTrip payload (ownerId, displayName).
  function onCopyTrip(input: CopyTripInput, stillOpen: () => boolean): Promise<void> | void {
    // Read from the snapshot, not currentTrip — by the time this fires the
    // user is mid-confirm and currentTrip could theoretically change under
    // us (rare but possible). The snapshot is what the modal is showing,
    // so use the same value for the mutation.
    if (!copyTripSource || !uid || authState.status !== 'signed-in') return
    // Scope: the sheet was opened under one account; the write goes out
    // under whoever is signed in NOW. A mismatch means the account changed
    // underneath the draft — refuse and keep the draft. Never reuse the
    // captured uid: it is not a credential.
    if (copyTripOpenedUid !== authState.user.uid) { toast.error(FORM_SCOPE_CHANGED_MESSAGE); return }
    // Not a hand-off candidate: copyTrip needs server reads
    // (getDocsFromServer) and the trip create batch must not be queued
    // twice. Keep the draft, ask for a connection.
    if (isOffline()) { toast.error(OFFLINE_NEEDS_CONNECTION_MESSAGE); return }
    const writeBlockReason = getClientWriteBlockReason()
    if (writeBlockReason) { toast.error(writeBlockReason); return }
    return copyTripMut
      .mutateAsync({ source: copyTripSource, input, user: authState.user })
      .then(({ trip, copiedSchedules, copiedPlanItems, orphanedSchedules }) => {
        const parts = [`已建立「${trip.title}」`]
        if (input.copySchedules) parts.push(`行程 ${copiedSchedules} 件`)
        if (input.copyPlanning)  parts.push(`計畫 ${copiedPlanItems} 件`)
        toast.success(parts.join(' · '))
        if (orphanedSchedules > 0) toast.info(`${orphanedSchedules} 個行程位於新的日期範圍之外`)
        // Late result (sheet dismissed, or reopened as a new instance): the
        // trip is in the cache via onSuccess and reported above — do not
        // switch trips or touch whatever sheet is open now. The sheet that
        // is still open closes itself (useAwaitedSave).
        if (!stillOpen()) return
        setSelectedTripId(trip.id)
        resetActiveDate()
      })
    // A failure propagates to the sheet's tracker (no banner — the global
    // MutationCache.onError toasts with the COPY_TRIP label); the draft stays.
  }

  return { selectTrip, saveTrip, deleteTrip, onLeaveTrip, reorderTrips, onCopyTrip }
}
