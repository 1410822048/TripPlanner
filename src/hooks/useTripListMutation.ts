// src/hooks/useTripListMutation.ts
// Factory for trip-scoped list mutations. Optimistic state is an overlay
// replayed over server truth at read time (see hooks/listOverlay.ts); this
// wires a mutation's lifecycle to its operation so a contract change stays
// a one-file diff.
import { useMutation } from '@tanstack/react-query'
import { assertSignedInAs, useUid } from '@/hooks/useAuth'
import type { ListOverlayController, OverlayHandle, OverlayOpInput } from '@/hooks/listOverlay'
import type { MutationActionLabel, MutationMeta, ReportInForm } from '@/services/queryClient'

export function isWorkerAmbiguousError(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'WorkerAmbiguous'
}

/** The trip and account a mutation was issued under, fixed at `mutate()`
 *  time. Never read the live trip id inside `mutate` / `op`: TanStack
 *  hands a pending (e.g. offline-paused) mutation the observer's NEWEST
 *  options, so a closure over the hook's `tripId` would send trip A's draft
 *  to whatever trip is selected when it resumes. */
export interface TripListMutateContext {
  tripId: string
  /** Guaranteed non-null: the factory throws before invoking `mutate` when
   *  uid is missing, and also when the signed-in account is no longer it. */
  uid:    string
}

export interface OverlayMutationConfig<T extends { id: string }, Vars> {
  controller: ListOverlayController<T>
  /** Build the optimistic operation for these variables. `uid` is handed
   *  over because an op's authoritative read is scoped to the same
   *  (tripId, uid) query key the op belongs to. */
  op:         (vars: Vars, ctx: { tripId: string; uid: string | undefined }) => OverlayOpInput<T>
}

export interface UseTripListMutationOpts<T extends { id: string }, Vars> {
  /** Stamped into each mutation when `mutate()` is called — see
   *  TripListMutateContext. */
  tripId:     string
  keyFactory: (tripId: string, uid?: string) => readonly unknown[]
  mutate:     (vars: Vars, ctx: TripListMutateContext) => Promise<unknown>
  /** Optimistic operation. Omit when no optimistic UI is wanted. */
  overlay?:   OverlayMutationConfig<T, Vars>
  /** Sentry tag + global-toast prefix when the mutation fails. */
  action:     MutationActionLabel
  /** Optional callback that runs after the factory's overlay decision. */
  onError?:   (err: unknown) => void
  /** TanStack 預設 `'online'`：離線時 `mutationFn` 根本不會執行，寫入只留在
   *  記憶體，PWA 被回收即遺失。只有**純 client Firestore SDK** 的寫入才可
   *  設 `'always'` —— SDK 會把寫入排進 IndexedDB 佇列，重載後仍會送出。
   *  Worker 寫入（fetch）維持預設：離線時 fetch 立刻失敗，排隊沒有意義。
   *  預設不變，由各 hook 逐一宣告，不在 factory 層一律放寬。 */
  networkMode?: 'online' | 'always'
}

interface MutateContext {
  handle?: OverlayHandle
}

/** What TanStack actually stores as the mutation's variables. `reportInForm`
 *  stays top-level because the global MutationCache.onError reads it there. */
type ScopedVars<Vars> = {
  vars:  Vars
  scope: { tripId: string; uid: string | undefined }
} & ReportInForm

export function useTripListMutation<T extends { id: string }, Vars>(
  opts: UseTripListMutationOpts<T, Vars>,
) {
  const uid     = useUid()
  const overlay = opts.overlay

  const m = useMutation<unknown, Error, ScopedVars<Vars>, MutateContext>({
    mutationFn: async ({ vars, scope }) => {
      if (!scope.uid) {
        throw new Error(`useTripListMutation[${opts.action}]: uid is undefined`)
      }
      await assertSignedInAs(scope.uid)
      return opts.mutate(vars, { tripId: scope.tripId, uid: scope.uid })
    },
    meta: { action: opts.action } satisfies MutationMeta,
    ...(opts.networkMode ? { networkMode: opts.networkMode } : {}),
    onMutate: overlay
      ? ({ vars, scope }): MutateContext => ({
          handle: overlay.controller.add(opts.keyFactory(scope.tripId, scope.uid), overlay.op(vars, scope)),
        })
      : undefined,
    onSuccess: overlay
      ? (_data, _vars, ctx) => {
          // Not dropped here: server truth may not have arrived yet. The
          // reconcile pass clears it once the list actually agrees.
          if (ctx?.handle) overlay.controller.markSucceeded(ctx.handle)
        }
      : undefined,
    onError: (err, _vars, ctx) => {
      // A definitive failure removes only this operation, which is why a
      // sibling edit to the same row can't be stranded by it. An ambiguous
      // one is held until server truth can settle it.
      if (overlay && ctx?.handle) {
        if (isWorkerAmbiguousError(err)) overlay.controller.markAmbiguous(ctx.handle)
        else overlay.controller.drop(ctx.handle)
      }
      opts.onError?.(err)
    },
  })

  // Every list mutation may carry `reportInForm` (read by the global
  // MutationCache.onError); the feature's own `mutate` never needs it.
  const scoped = (vars: Vars & ReportInForm): ScopedVars<Vars> => ({
    vars,
    scope:        { tripId: opts.tripId, uid },
    reportInForm: typeof vars === 'object' && vars !== null ? vars.reportInForm : undefined,
  })
  type Options = Parameters<typeof m.mutate>[1]
  return {
    ...m,
    mutate:      (vars: Vars & ReportInForm, options?: Options) => m.mutate(scoped(vars), options),
    mutateAsync: (vars: Vars & ReportInForm, options?: Options) => m.mutateAsync(scoped(vars), options),
  }
}
