// src/features/expense/components/ExpensePage.tsx
import { Plus, Receipt } from 'lucide-react'
import {
  useExpenses, useCreateExpense, useUpdateExpense, useDeleteExpense,
  expenseKeys, expenseOverlay as expenseListOverlay,
} from '../hooks/useExpenses'
import { useOverlayPendingRowIds } from '@/hooks/listOverlay'
import { canonicalRouteLegs, routeParticipants } from '@tripmate/settlement-core'
import { useSettlements, useCreateSettlementRoute, useDeleteSettlement, settlementOverlay } from '../hooks/useSettlements'
import { settlementKeys } from '../services/settlementService'
import { computeBalancesFull, expandWithGhosts } from '../services/settlement'
import { pendingRouteLocks } from '../services/settlementRoutes'
import { EXPENSE_LIST_LIMIT } from '../services/expenseService'
import { SETTLEMENT_LIST_LIMIT } from '../services/settlementService'
import { useMembers } from '@/features/members/hooks/useMembers'
import { membersToTripMembers } from '@/features/members/utils'
import { useFeatureListPage } from '@/hooks/useFeatureListPage'
import { useSwipeOpen } from '@/hooks/useSwipeOpen'
import { leftoverOrder } from '../utils'
import { MOCK_EXPENSES } from '../mocks'
import { toast } from '@/shared/toast'
import { toLocalDateString } from '@/utils/dates'
import type { Expense, ExpenseCategory } from '@/types'
import ExpenseFormModal, { type ExpenseFormResult } from './ExpenseFormModal'
import ExpenseReadonlyModal from './ExpenseReadonlyModal'
import AttachmentPreviewModal from '@/features/attachments/components/AttachmentPreviewModal'
import SettlementSummary from './SettlementSummary'
import SettlementRecordSheet, { type RecordIntent, type RouteRecordSubmit } from './SettlementRecordSheet'
import { useState } from 'react'
import ExpenseListSkeleton from './ExpenseListSkeleton'
import ExpensePageSkeleton from './ExpensePageSkeleton'
import ExpenseListEmpty from './ExpenseListEmpty'
import ExpenseDateGroups from './ExpenseDateGroups'
import { CATEGORY_ICON } from '@/shared/categoryMeta'
import SignInPromptModal from '@/features/auth/components/SignInPromptModal'
import PageHeader from '@/components/ui/PageHeader'
import NoTripEmptyState from '@/components/ui/NoTripEmptyState'
import TripsErrorState from '@/components/ui/TripsErrorState'
import DemoBanner from '@/components/ui/DemoBanner'
import { useTripCurrency } from '@/hooks/useTripCurrency'
import { useAttachmentUrl } from '@/hooks/useAttachmentUrl'
import { currencySymbol } from '@/utils/currency'
import { formatMinorAmount, formatMinorNumber } from '@/utils/money'
import { getClientWriteBlockReason } from '@/services/clientCompatibility'
import { FORM_SCOPE_CHANGED_MESSAGE } from '@/hooks/useFormModal'

type ExpenseOverlay =
  | { kind: 'detail'; expenseId: string }
  | { kind: 'receipt'; expenseId: string; returnTo?: 'detail' }
  | null

const LEDGER_UNAVAILABLE_MESSAGE = '帳務資料尚未完整載入，暫時無法清算或修改費用。'
const EXPENSE_CAP_MESSAGE = `這趟旅程的費用紀錄（含已刪除）已達 ${EXPENSE_LIST_LIMIT} 筆上限，無法再新增。`
const SETTLEMENT_CAP_MESSAGE = `這趟旅程的清算紀錄已達 ${SETTLEMENT_LIST_LIMIT} 筆上限，無法再新增。`

export default function ExpensePage() {
  // `isOwner` is pure identity here on purpose: it drives the settlement-lock
  // override and the readonly redirect below, and a mid-edit flip would
  // unmount the open form. Write affordances use `canOwnerWrite`.
  const { ctx, uid, cloudTripId, mutationTripId, isDemo, canWrite, roleCanWrite, isOwner, canOwnerWrite, modal, signIn } =
    useFeatureListPage<Expense>()
  const swipe    = useSwipeOpen(canWrite)
  const currency = useTripCurrency()
  const symbol   = currencySymbol(currency)

  const expenseQuery = useExpenses(cloudTripId)
  const memberQuery = useMembers(cloudTripId)
  const settlementQuery = useSettlements(cloudTripId)
  const { data: fbExpenses, isLoading } = expenseQuery
  const { data: fbMembers } = memberQuery
  const { data: fbSettlements } = settlementQuery
  const expensesReady = isDemo || (fbExpenses !== undefined && !expenseQuery.isError && !expenseQuery.isPending && expenseQuery.dataUpdatedAt > 0)
  const membersReady = isDemo || (fbMembers !== undefined && !memberQuery.isError && !memberQuery.isPending && memberQuery.dataUpdatedAt > 0)
  const ledgerReady = expensesReady && membersReady && (isDemo ||
    (fbSettlements !== undefined && !settlementQuery.isError && !settlementQuery.isPending && settlementQuery.dataUpdatedAt > 0))
  const ledgerError = expenseQuery.error ?? memberQuery.error ?? settlementQuery.error
  const settlements = ctx.status === 'cloud' ? (fbSettlements ?? []) : []
  const createSettlementMut = useCreateSettlementRoute(mutationTripId)
  const deleteSettlementMut = useDeleteSettlement(mutationTripId)
  // Settlements whose create / cancel has not settled: cancelling one could
  // land before its create commits (the Worker no-ops a missing doc), so the
  // route would come back active. Derived from the overlay, never stored.
  const pendingSettlementIds = useOverlayPendingRowIds(settlementOverlay, settlementKeys.all(mutationTripId, uid))
  // Settlement record sheet state: what is being recorded (a suggestion,
  // 「記錄收款」, or an offset). The parent owns the mutation. Carries the
  // {tripId, uid} the sheet was opened under: the Worker's per-leg
  // expectedRemainingMinor check is only a numeric CAS — two trips with the
  // same edges and remainings would pass it, so a background trip switch
  // must be refused client-side. `openId` keys the sheet so every open
  // starts from fresh state.
  const [recordTarget, setRecordTarget] = useState<
    {
      intent: RecordIntent
      openId: string
      tripId: string | undefined
      uid:    string | undefined
    } | null
  >(null)
  const [expenseOverlay, setExpenseOverlay] = useState<ExpenseOverlay>(null)

  // Plain derivations — React Compiler auto-memoises based on inferred
  // deps. The aggregation chain (expenses → total / categoryStats /
  // grouped) is now compiler-driven; downstream memos stay stable for
  // the same upstream data without manual useMemo plumbing.
  const members =
    ctx.status === 'demo'  ? ctx.trip.members :
    ctx.status === 'cloud' ? membersToTripMembers(fbMembers ?? []) :
    []
  // Departed members keep their uid on settled expenses forever but their
  // member doc is gone, so every expandWithGhosts below needs this table to
  // name them. Demo trips never lose members.
  const formerMemberNames = ctx.status === 'cloud' ? ctx.trip.formerMemberNames : {}

  // `allExpenses` keeps soft-deleted rows (settlement chronological
  // replay needs them). `expenses` below is the active subset used by
  // the list / totals / count / aggregation — the default-named one is
  // the safe one to pass to new aggregators; only SettlementSummary
  // takes `allExpenses`.
  const allExpenses =
    ctx.status === 'demo'
      ? (ctx.trip.id === 'demo' ? MOCK_EXPENSES : [])
      : (fbExpenses ?? [])

  const createMut = useCreateExpense(mutationTripId)
  const updateMut = useUpdateExpense(mutationTripId)
  const deleteMut = useDeleteExpense(mutationTripId)
  // Ids whose write is still in flight — drives the 保存中… pill and blocks
  // tap/swipe. Covers create and update alike now that both are overlay ops
  // carrying the real id, so there is no id-shape check left to do.
  const pendingUpdateIds = useOverlayPendingRowIds(expenseListOverlay, expenseKeys.all(mutationTripId, uid))
  // No page-level busy state for the modal: a previous mutation's isPending
  // would leak into a newly opened form. The one save that waits
  // (provisional FX rate) keeps its busy state in the form (useAwaitedSave).

  // Single pass: active list + total + category bucket together.
  // Compiler memoises; collapses what used to be filter → reduce → for-of.
  const expenses: Expense[] = []
  const categoryStatsRaw: Partial<Record<ExpenseCategory, number>> = {}
  let totalMinor = 0
  for (const e of allExpenses) {
    if (e.deletedAt) continue
    expenses.push(e)
    totalMinor += e.amountMinor
    categoryStatsRaw[e.category] = (categoryStatsRaw[e.category] ?? 0) + e.amountMinor
  }
  const categoryStats = (Object.entries(categoryStatsRaw) as [ExpenseCategory, number][])
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
  // Expenses a non-owner may not edit / soft-delete. PRIMARY source is the
  // server-enforced `expense.settlementLockIds` (exactly what the Worker +
  // rules gate on). Each settlement's complete lock set (lockedExpenses)
  // is UNIONED in only to cover the optimistic windows where the two can
  // briefly disagree: on optimistic CREATE the settlement row lands before
  // the expense's lock field propagates; on optimistic DELETE the settlement
  // row is gone but the lock field lingers until the Worker clears it and
  // the listener updates. Union keeps the row readonly across both, matching
  // the server (no false "editable" flash that then 403s).
  const lockedExpenseIds = new Set<string>()
  for (const e of expenses) {
    if ((e.settlementLockIds?.length ?? 0) > 0) lockedExpenseIds.add(e.id)
  }
  for (const settlement of settlements) {
    for (const lock of settlement.lockedExpenses ?? []) lockedExpenseIds.add(lock.expenseId)
  }
  const editingExpenseId = modal.editTarget?.id ?? null
  const expenseById = new Map(expenses.map(e => [e.id, e]))
  // Edit mode also lists the departed members THIS expense already
  // references, so a save doesn't silently drop their split and
  // redistribute it. Scoped to the edited doc on purpose: it mirrors
  // the Worker's grandfather rule, which only tolerates refs the doc
  // already carries. Create mode stays roster-pure.
  const formMembers = modal.editTarget
    ? expandWithGhosts(members, [modal.editTarget], [], formerMemberNames)
    : members
  // 只在該 expense 仍存在於 active 列表(能真的渲染 readonly detail)時才
  // downgrade。否則(編輯途中被 owner soft-delete,但仍被 settlement lineage
  // 鎖定 → 留在 lockedExpenseIds)redirect 會指向 expenseById 查不到的 id,
  // 使 form 與 detail 兩個 modal 都不渲染、modal.isOpen 卻卡在 true。
  const readonlyRedirectExpenseId =
    modal.isOpen && editingExpenseId !== null && !isOwner
    && lockedExpenseIds.has(editingExpenseId)
    && expenseById.has(editingExpenseId)
      ? editingExpenseId
      : null
  const activeExpenseOverlay = expenseOverlay
    ?? (readonlyRedirectExpenseId ? { kind: 'detail' as const, expenseId: readonlyRedirectExpenseId } : null)
  const overlayExpense = activeExpenseOverlay ? expenseById.get(activeExpenseOverlay.expenseId) ?? null : null
  const detailExpense = activeExpenseOverlay?.kind === 'detail' ? overlayExpense : null
  const detailExpenseLocked = detailExpense ? lockedExpenseIds.has(detailExpense.id) : false
  const receiptPreviewExpense = activeExpenseOverlay?.kind === 'receipt' ? overlayExpense : null
  const receiptPreview = receiptPreviewExpense?.receipt
  const receiptPreviewUrl = useAttachmentUrl(receiptPreview?.path, { kind: 'full' })

  if (ctx.status === 'loading') return <ExpensePageSkeleton />
  if (ctx.status === 'no-trip') return <NoTripEmptyState icon={Receipt} reason="記錄費用" />
  if (ctx.status === 'error') return <TripsErrorState message={ctx.message} onRetry={ctx.retry} />

  const title = ctx.trip.title
  const perPersonMinor = members.length > 0 ? Math.round(totalMinor / members.length) : 0

  function handleOpenExpenseDetail(expense: Expense) {
    swipe.closeAll()
    setExpenseOverlay({ kind: 'detail', expenseId: expense.id })
  }

  function handlePreviewExpenseReceipt(expense: Expense, opts?: { returnToDetail?: boolean }) {
    if (!expense.receipt?.path) return
    swipe.closeAll()
    setExpenseOverlay({
      kind: 'receipt',
      expenseId: expense.id,
      returnTo: opts?.returnToDetail ? 'detail' : undefined,
    })
  }

  function handleCloseReceiptPreview() {
    if (expenseOverlay?.kind === 'receipt' && expenseOverlay.returnTo === 'detail') {
      setExpenseOverlay({ kind: 'detail', expenseId: expenseOverlay.expenseId })
      return
    }
    setExpenseOverlay(null)
  }

  function handleEditExpenseFromDetail(expense: Expense) {
    setExpenseOverlay(null)
    modal.openEdit(expense)
  }

  function handleSave({ input, attachment, expectedFxRate, reportInForm }: ExpenseFormResult): void | Promise<unknown> {
    // The mutations bind to the LIVE trip id — a form opened on another trip
    // (background reselect after kick / remote delete) must not write here.
    // Scope BEFORE demo: a cloud form whose session signed out into demo
    // must keep its draft, not be closed by the demo branch.
    if (modal.scopeChanged) { modal.setError(FORM_SCOPE_CHANGED_MESSAGE); return }
    if (isDemo) { modal.close(); signIn.open(); return }
    if (!uid) { toast.error('正在準備登入，請稍候'); return }
    if (!ledgerReady) { modal.setError(LEDGER_UNAVAILABLE_MESSAGE); return }

    // Optimistic close: the modal goes away IMMEDIATELY and the overlay
    // shows the new row before Firestore + Storage have done anything.
    // The real writes happen in the background — if they fail, the
    // operation is dropped and a toast explains why. This is the same
    // pattern Splitwise uses for "instant" saves.
    //
    // Snapshot editTarget before modal.close() in case the close handler
    // clears it synchronously (closures can stale if we read after close).
    const editing = modal.editTarget
    // Epoch first: `canWrite` folds in write compatibility while `isOwner`
    // deliberately stays pure identity. Check the snapshot before ownership
    // wording so a blocked owner is told their app is out of date.
    const writeBlockReason = getClientWriteBlockReason()
    if (writeBlockReason) {
      modal.setError(writeBlockReason)
      return
    }
    if (editing && !isOwner && lockedExpenseIds.has(editing.id)) {
      toast.error('只有擁有者可以編輯已清算的費用')
      return
    }
    // The ledger listener reads at most EXPENSE_LIST_LIMIT docs (tombstones
    // included, the orphan classifier needs them) and refuses to compute a
    // partial balance past it — one more create would lock the whole page
    // for every member, with no way back. Refuse it here instead.
    if (!editing && allExpenses.length >= EXPENSE_LIST_LIMIT) {
      modal.setError(EXPENSE_CAP_MESSAGE)
      return
    }
    const update = editing && {
      expenseId: editing.id,
      updates:   input,
      uid,
      attachment,
      existing:  {
        path:      editing.receipt?.path,
        thumbPath: editing.receipt?.thumbPath,
      },
      expectedFxRate,
      // The version this form opened; the Worker refuses if it moved since.
      expectedUpdatedAtMillis: editing.updatedAt.toMillis(),
    }
    const create = {
      expenseId:  crypto.randomUUID(),
      input,
      createdBy:  uid,
      attachment: attachment instanceof File ? attachment : null,
      expectedFxRate,
    }
    if (reportInForm) {
      // Provisional rate: the Worker may refuse it (FX_RATE_CHANGED). The
      // form stays open and tracks this promise itself — close, banner and
      // busy state belong to that form instance (useAwaitedSave). The
      // overlay row still shows the write in the list meanwhile.
      modal.clearError()
      return update
        ? updateMut.mutateAsync({ ...update, reportInForm })
        : createMut.mutateAsync({ ...create, reportInForm })
    }
    modal.close()
    if (update) updateMut.mutate(update)
    else createMut.mutate(create)
  }

  // Sync refusals that leave the sheet open return `false` so the sheet
  // releases its one-submit latch (see SettlementRecordSheet.onSave).
  function handleRecordSettlement({ reportInForm, route, note, foreign, sourceAmountMinor }: RouteRecordSubmit): false | void | Promise<unknown> {
    // Scope BEFORE the demo branch: a sheet opened on a cloud trip whose
    // session then signed out into demo would otherwise have its draft
    // wiped by setRecordTarget(null) below. The mutation binds to the LIVE
    // trip id, and the Worker's per-leg CAS is only numeric — a trip B with
    // the same edges and remainings would accept trip A's record. A sheet
    // genuinely opened in demo captured {undefined, undefined} and still
    // matches, so it falls through to the sign-in prompt.
    if (recordTarget && (recordTarget.tripId !== cloudTripId || recordTarget.uid !== uid)) {
      toast.error(FORM_SCOPE_CHANGED_MESSAGE)
      return false
    }
    if (isDemo) { setRecordTarget(null); signIn.open(); return }
    if (!uid) { toast.error('正在準備登入，請稍候'); return false }
    if (!ledgerReady) { toast.error(LEDGER_UNAVAILABLE_MESSAGE); return false }
    const writeBlockReason = getClientWriteBlockReason()
    if (writeBlockReason) { toast.error(writeBlockReason); return false }
    // One more active settlement doc; past the listener's limit the ledger
    // would become unreadable for everyone.
    if (settlements.length + 1 > SETTLEMENT_LIST_LIMIT) { toast.error(SETTLEMENT_CAP_MESSAGE); return false }
    const legs = canonicalRouteLegs(route.legs)
    // Mint the route id here (not in the service) so the optimistic row,
    // the Worker request and the Firestore doc share one id. Memory:
    // [[settlement-id-hoist-load-bearing]].
    const vars = {
      routeId: crypto.randomUUID(),
      route,
      ...(note ? { note } : {}),
      ...(foreign ? { foreign } : {}),
      optimistic: {
        currency,
        settledBy: uid,
        ownerRecorded: route.kind === 'TRANSFER'
          ? route.receiverUid !== uid
          : !routeParticipants(legs).includes(uid),
        ...(sourceAmountMinor !== undefined ? { sourceAmountMinor } : {}),
        // Conservative lock superset until the Worker's exact set and the
        // expense listener land: a non-owner must not briefly edit a source
        // expense post-record (it would 403 on save).
        pendingLocks: pendingRouteLocks(expenses, legs),
      },
    }
    if (reportInForm && foreign) {
      // Provisional FX rate: the sheet stays open and tracks this promise
      // itself (useAwaitedSave), same as the expense form.
      return createSettlementMut.mutateAsync({ ...vars, reportInForm })
    }
    createSettlementMut.mutate(vars)
    // Close optimistically — the overlay already shows the record; errors
    // surface through the global MutationCache.onError toast.
    setRecordTarget(null)
  }

  /** Shared by the row swipe and the form: starts the delete, or returns why not. */
  function startDelete(e: Expense): string | null {
    if (!ledgerReady) return LEDGER_UNAVAILABLE_MESSAGE
    // Epoch first — a dispatched gesture can still land after the flip, and
    // the global toast deliberately skips UpdateRequiredError.
    const writeBlockReason = getClientWriteBlockReason()
    if (writeBlockReason) return writeBlockReason
    if (!isOwner && lockedExpenseIds.has(e.id)) return '只有擁有者可以編輯已清算的費用'
    // Hook onError rolls back the optimistic remove and shows the toast.
    deleteMut.mutate({ expenseId: e.id })
    return null
  }

  function handleSwipeDelete(e: Expense) {
    swipe.closeAll()
    if (isDemo) { signIn.open(); return }
    const refused = startDelete(e)
    if (refused) toast.error(refused)
  }

  /** Inline delete from the edit form; a refusal keeps the draft and says why. */
  function handleFormDelete() {
    const target = modal.editTarget
    if (!target) return
    if (modal.scopeChanged) { modal.setError(FORM_SCOPE_CHANGED_MESSAGE); return }
    const refused = startDelete(target)
    if (refused) { modal.setError(refused); return }
    modal.close()
  }

  return (
    // Click anywhere on the page wrapper closes any open swipe — the row's
    // inner buttons stopPropagation, so this only fires for taps in the
    // gaps between rows / headers / non-row areas.
    <div className="bg-app min-h-full pb-8" onClick={swipe.closeAll}>

      {isDemo && <DemoBanner reason="儲存費用" onSignIn={signIn.open} />}

      {/* ── HEADER ─────────────────────────────────────────── */}
      <PageHeader eyebrow="費用紀錄" title={title} />

      {/* ── SUMMARY CARD ───────────────────────────────────── */}
      <div className="px-4 mt-2">
        <div className="bg-surface border border-border rounded-2xl p-5 shadow-[0_2px_10px_rgba(0,0,0,0.04)]">
          <div className="text-[11px] font-semibold text-muted tracking-[0.12em] uppercase">
            旅程總支出
          </div>
          <div className="mt-1 flex items-baseline gap-0.5">
            <span className="text-[18px] font-bold text-muted leading-none">{symbol}</span>
            <span className="text-[32px] font-black text-ink -tracking-[1px] leading-none tabular-nums">
              {expensesReady ? formatMinorNumber(totalMinor, currency) : '—'}
            </span>
          </div>

          {expensesReady && totalMinor > 0 && categoryStats.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted tabular-nums">
              {categoryStats.slice(0, 5).map(([cat, amt], i) => {
                const CatIcon = CATEGORY_ICON[cat]
                return (
                <span key={cat} className="flex items-center">
                  {i > 0 && <span className="mr-2 text-border">·</span>}
                  <CatIcon size={12} strokeWidth={2} className="mr-1 text-muted" />
                  <span className="text-ink font-semibold">{Math.round((amt / totalMinor) * 100)}</span>
                  <span className="ml-px text-muted">%</span>
                </span>
                )
              })}
            </div>
          )}

          <div className="mt-4 pt-4 border-t border-border grid grid-cols-3 gap-2">
            {[
              { value: expensesReady ? String(expenses.length) : '—', unit: '筆', label: '費用筆數' },
              { value: membersReady ? String(members.length) : '—', unit: '人', label: '參與人數' },
              { value: expensesReady && membersReady ? formatMinorAmount(perPersonMinor, currency) : '—', unit: '', label: '每人' },
            ].map(({ value, unit, label }) => (
              <div key={label} className="flex flex-col items-center gap-1">
                <div className="flex items-baseline gap-px">
                  <span className="text-[18px] font-extrabold text-ink -tracking-[0.3px] tabular-nums">
                    {value}
                  </span>
                  {unit && <span className="text-[11px] font-semibold text-muted ml-0.5">{unit}</span>}
                </div>
                <span className="text-[11px] text-muted tracking-[0.06em]">{label}</span>
              </div>
            ))}
          </div>

          {canWrite && (
            <button
              onClick={modal.openAdd}
              className="mt-4 w-full h-11 rounded-chip border-none bg-teal text-white text-[13px] font-bold tracking-[0.04em] flex items-center justify-center gap-1.5 cursor-pointer transition-all hover:-translate-y-px"
              style={{ boxShadow: '0 4px 14px rgba(61,139,122,0.25)' }}
            >
              <Plus size={14} strokeWidth={2.5} />
              新增費用
            </button>
          )}
        </div>
      </div>

      {/* ── SETTLEMENT ─────────────────────────────────────── */}
      {ledgerReady ? <SettlementSummary
        expenses={allExpenses}
        members={members}
        settlements={settlements}
        formerMemberNames={formerMemberNames}
        currency={currency}
        uid={uid ?? null}
        canDeleteAnySettlement={canOwnerWrite}
        canRecordForDeparted={canOwnerWrite}
        pendingSettlementIds={pendingSettlementIds}
        onRecord={intent => {
          if (isDemo) { signIn.open(); return }
          if (!uid) { toast.error('正在準備登入，請稍候'); return }
          // Only opens the sheet; handleRecordSettlement mutates.
          setRecordTarget({ intent, openId: crypto.randomUUID(), tripId: cloudTripId, uid })
        }}
        onDeleteSettlement={id => {
          if (isDemo) { signIn.open(); return }
          if (!uid) { toast.error('正在準備登入，請稍候'); return }
          // Visible to whoever recorded the settlement, so no owner gate hides
          // it — without this the tap would silently do nothing.
          const writeBlockReason = getClientWriteBlockReason()
          if (writeBlockReason) { toast.error(writeBlockReason); return }
          // Handler-side guard too: a confirm tap already in progress can
          // outlive the render that hid the button.
          if (pendingSettlementIds.has(id)) { toast.info('清算紀錄仍在儲存中，完成後才能撤銷'); return }
          deleteSettlementMut.mutate({ settlementId: id })
        }}
      /> : <div className="mx-4 mt-4 rounded-xl border border-border bg-surface p-4 text-sm" role={ledgerError ? 'alert' : 'status'}>
        <p>{ledgerError ? `帳務資料無法完整載入：${ledgerError.message}` : '正在載入完整帳務資料…'}</p>
        {ledgerError && <button type="button" className="mt-2 text-teal" onClick={() => {
          void Promise.allSettled([expenseQuery.refetch(), memberQuery.refetch(), settlementQuery.refetch()])
        }}>重新載入</button>}
      </div>}

      {/* ── EXPENSE LIST ───────────────────────────────────── */}
      <div className="mt-4 px-4">
        {isLoading && !isDemo ? (
          <ExpenseListSkeleton />
        ) : expenseQuery.isError ? null : expenses.length === 0 ? (
          <ExpenseListEmpty canWrite={canWrite} roleCanWrite={roleCanWrite} onAdd={modal.openAdd} />
        ) : (
          <ExpenseDateGroups
            expenses={expenses}
            members={members}
            currency={currency}
            canWrite={canWrite && ledgerReady}
            swipe={swipe}
            pendingUpdateIds={pendingUpdateIds}
            readonlyExpenseIds={isOwner ? undefined : lockedExpenseIds}
            onSelect={handleOpenExpenseDetail}
            onPreviewReceipt={handlePreviewExpenseReceipt}
            onSwipeDelete={handleSwipeDelete}
          />
        )}
      </div>

      {/* Conditionally render so the modal unmounts when closed. Combined
          with the per-target `key`, this gives us fresh-state-on-open
          semantics: every open gets a clean useState init from props. A
          previous version kept the modal mounted and drove state resets
          from useEffect; migrating to the key+unmount pattern removed the
          last setState-in-effect smell here. */}
      {modal.isOpen && !readonlyRedirectExpenseId && (
        <ExpenseFormModal
          key={modal.key}
          isOpen
          editTarget={modal.editTarget}
          defaultDate={toLocalDateString(new Date())}
          defaultPaidBy={uid}
          members={formMembers}
          splitOrder={leftoverOrder(formMembers.map(m => m.id), expenses, modal.editTarget)}
          saveError={modal.saveError}
          onClose={modal.close}
          onSave={handleSave}
          onDelete={modal.editTarget && !isDemo && canWrite ? handleFormDelete : undefined}
        />
      )}

      {detailExpense && (
        <ExpenseReadonlyModal
          key={`detail-${detailExpense.id}`}
          isOpen
          expense={detailExpense}
          // Ghost-expanded like the settlement sheet below: this is the view a
          // NON-author opens to audit "why do I owe this", and a departed payer
          // or item assignee would otherwise render as a raw uid.
          members={expandWithGhosts(members, [detailExpense], [], formerMemberNames)}
          currency={currency}
          isLocked={detailExpenseLocked}
          onClose={() => {
            setExpenseOverlay(null)
            if (readonlyRedirectExpenseId) modal.close()
          }}
          onPreviewReceipt={expense => handlePreviewExpenseReceipt(expense, { returnToDetail: true })}
          onEdit={canWrite && ledgerReady && (isOwner || !detailExpenseLocked)
            ? () => handleEditExpenseFromDetail(detailExpense)
            : undefined}
        />
      )}

      {receiptPreview && (
        <AttachmentPreviewModal
          url={receiptPreviewUrl}
          fileType={receiptPreview.type}
          fileName={receiptPreview.path.split('/').pop() ?? 'receipt'}
          onClose={handleCloseReceiptPreview}
        />
      )}

      {/* Settlement record sheet — opens when the receiver taps「已收款」
          on a suggestion row. Conditionally rendered + keyed so each
          open resets internal state from fresh props (same pattern as
          ExpenseFormModal above). */}
      {recordTarget && (
        <SettlementRecordSheet
          key={recordTarget.openId}
          isOpen
          onClose={() => setRecordTarget(null)}
          onSave={handleRecordSettlement}
          intent={recordTarget.intent}
          // The LIVE ledger: the sheet re-routes a payment whose planned
          // legs went stale instead of sending them to a certain 409. Empty
          // while the ledger is incomplete (handleRecordSettlement refuses
          // anyway; the draft stays).
          pairwise={ledgerReady ? computeBalancesFull(allExpenses, members, settlements, formerMemberNames).pairwise : {}}
          tripCurrency={currency}
          tripId={cloudTripId}
          // Ghosts included: a departed member can still be the PAYER of a
          // suggestion (their debt outlives their membership), and the
          // sheet looks both parties up by uid. With the live roster only,
          // the whole "who paid whom" header would silently not render on
          // exactly the settlements this flow exists to clear.
          members={expandWithGhosts(members, allExpenses, settlements, formerMemberNames)}
        />
      )}

      <SignInPromptModal
        isOpen={signIn.isOpen}
        onClose={signIn.close}
        reason="若要儲存費用，"
      />
    </div>
  )
}
