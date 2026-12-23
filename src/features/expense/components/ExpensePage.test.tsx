import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { Timestamp } from 'firebase/firestore'
import type { Expense } from '@/types'
import type { TripMember } from '@/features/trips/types'

const harness = vi.hoisted(() => ({
  expenses: [] as Expense[],
  members: [] as TripMember[],
  settlements: [] as unknown[],
  expenseError: null as Error | null,
  settlementError: null as Error | null,
  expensePending: false,
  settlementPending: false,
  membersPending: false,
  unconfirmed: false,
  refetch: vi.fn(),
  uid: 'u1',
  canWrite: true,
  isOwner: false,
  canOwnerWrite: false,
  currency: 'JPY',
  openAdd: vi.fn(),
  openEdit: vi.fn(),
  closeModal: vi.fn(),
  setModalError: vi.fn(),
  openSignIn: vi.fn(),
  closeSignIn: vi.fn(),
  createExpense: vi.fn(),
  createExpenseAsync: vi.fn(),
  updateExpense: vi.fn(),
  clearModalError: vi.fn(),
  /** What the mocked form / sheet submits; null = the old minimal payload. */
  formResult: null as Record<string, unknown> | null,
  settleSubmit: null as Record<string, unknown> | null,
  /** Last promise the page returned from onSave (waited saves only). */
  lastSavePromise: null as Promise<unknown> | null,
  deleteExpense: vi.fn(),
  createSettlement: vi.fn(),
  createSettlementAsync: vi.fn(),
  deleteSettlement: vi.fn(),
  modalIsOpen: false,
  modalEditTarget: null as Expense | null,
  modalScopeChanged: false,
  writeBlockReason: null as string | null,
  cloudTripId: 'trip-1' as string | undefined,
  isDemo: false,
}))

vi.mock('@/components/ui/BottomSheet', () => ({
  default: ({
    isOpen,
    title,
    children,
    footer,
  }: {
    isOpen: boolean
    title: string
    children: ReactNode
    footer?: ReactNode
  }) => (
    isOpen
      ? <div role="dialog" aria-label={title}><h2>{title}</h2>{children}{footer}</div>
      : null
  ),
}))

vi.mock('@/features/attachments/components/AttachmentPreviewModal', () => ({
  default: ({ fileName, onClose }: { fileName: string; onClose: () => void }) => (
    <div role="dialog" aria-label="attachment-preview">
      preview:{fileName}
      <button type="button" onClick={onClose}>preview close</button>
    </div>
  ),
}))

vi.mock('@/hooks/useFeatureListPage', () => ({
  useFeatureListPage: () => ({
    // ctx.status stays 'cloud' even for the demo-transition tests: the
    // handlers under test read only the destructured isDemo/cloudTripId,
    // and a real 'demo' status would drag in the mock-data render pipeline
    // these mocks don't provide.
    ctx: {
      status: 'cloud',
      trip: { id: harness.cloudTripId ?? 'demo', title: 'Tokyo', ownerId: 'owner-1' },
    },
    uid: harness.uid,
    cloudTripId: harness.cloudTripId,
    mutationTripId: harness.cloudTripId ?? '',
    isDemo: harness.isDemo,
    canWrite: harness.canWrite,
    isOwner: harness.isOwner,
    canOwnerWrite: harness.canOwnerWrite,
    writeCompatible: harness.writeBlockReason === null,
    modal: {
      isOpen: harness.modalIsOpen,
      key: 'closed',
      editTarget: harness.modalEditTarget,
      scopeChanged: harness.modalScopeChanged,
      openAdd: harness.openAdd,
      openEdit: harness.openEdit,
      close: harness.closeModal,
      saveError: null,
      setError: harness.setModalError,
      clearError: harness.clearModalError,
    },
    signIn: {
      isOpen: false,
      open: harness.openSignIn,
      close: harness.closeSignIn,
    },
  }),
}))

vi.mock('../hooks/useExpenses', async () => {
  // A real controller, so the page's pending-row subscription behaves as
  // it does in production instead of being stubbed out.
  const { createListOverlay } = await vi.importActual<typeof import('@/hooks/listOverlay')>(
    '@/hooks/listOverlay',
  )
  return {
    expenseKeys:      { all: (tripId: string, uid?: string) => ['expenses', tripId, uid ?? ''] },
    expenseOverlay:   createListOverlay({ insert: 'head', source: 'expenses-test' }),
    useExpenses:      () => ({ data: harness.expensePending ? undefined : harness.expenses,
      dataUpdatedAt: harness.unconfirmed ? 0 : 1,
      isLoading: harness.expensePending, isPending: harness.expensePending,
      isError: !!harness.expenseError, error: harness.expenseError, refetch: harness.refetch }),
    useCreateExpense: () => ({ mutate: harness.createExpense, mutateAsync: harness.createExpenseAsync }),
    useUpdateExpense: () => ({ mutate: harness.updateExpense }),
    useDeleteExpense: () => ({ mutate: harness.deleteExpense }),
  }
})

vi.mock('../hooks/useSettlements', async () => ({
  // Real controller: the page derives pending settlement ids from it.
  settlementOverlay: (await vi.importActual<typeof import('@/hooks/listOverlay')>('@/hooks/listOverlay'))
    .createListOverlay({ insert: 'head', source: 'settlements-test' }),
  useSettlements: () => ({ data: harness.settlementPending ? undefined : harness.settlements,
    dataUpdatedAt: harness.unconfirmed ? 0 : 1,
    isPending: harness.settlementPending, isError: !!harness.settlementError,
    error: harness.settlementError, refetch: harness.refetch }),
  useCreateSettlementRoute: () => ({ mutate: harness.createSettlement, mutateAsync: harness.createSettlementAsync }),
  useDeleteSettlement: () => ({ mutate: harness.deleteSettlement }),
}))

vi.mock('@/features/members/hooks/useMembers', () => ({
  useMembers: () => ({ data: harness.membersPending ? undefined : harness.members,
    dataUpdatedAt: harness.unconfirmed ? 0 : 1,
    isPending: harness.membersPending, refetch: harness.refetch }),
}))

vi.mock('@/features/members/utils', () => ({
  membersToTripMembers: (members: TripMember[]) => members,
}))

vi.mock('@/features/trips/hooks/useTripRole', () => ({
  useIsTripOwner: () => harness.isOwner,
}))

vi.mock('@/hooks/useTripCurrency', () => ({
  useTripCurrency: () => harness.currency,
}))

vi.mock('@/hooks/useAttachmentUrl', () => ({
  useAttachmentUrl: (path: string | null | undefined, opts: { kind: 'thumb' | 'full' }) =>
    path ? `blob:${opts.kind}:${path}` : null,
}))

vi.mock('@/services/clientCompatibility', () => ({
  getClientWriteBlockReason: () => harness.writeBlockReason,
}))

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(), success: vi.fn(), info: vi.fn(), mutationError: vi.fn(),
}))
vi.mock('@/shared/toast', () => ({ toast: toastMocks }))

vi.mock('./SettlementSummary', () => ({
  // Exposes the suggestion + delete callbacks so a test can drive the record
  // sheet and the delete path; the real component has its own spec.
  default: ({ onRecord, onDeleteSettlement }: {
    onRecord: (intent: Record<string, unknown>) => void
    onDeleteSettlement: (id: string) => void
  }) => (
    <>
      <button
        type="button"
        onClick={() => onRecord({ kind: 'TRANSFER', mode: 'suggestion', payerUid: 'u2', receiverUid: 'u1', amountMinor: 600 })}
      >
        record-settlement
      </button>
      <button type="button" onClick={() => onDeleteSettlement('settlement-1')}>
        delete-settlement
      </button>
    </>
  ),
}))
vi.mock('./SettlementRecordSheet', () => ({
  // Exposes onSave so a test can drive the record submission — the sheet's
  // own fields are covered by its dedicated spec.
  default: ({ members, onSave }: {
    members: TripMember[]
    onSave: (submit: Record<string, unknown>) => void | Promise<unknown>
  }) => (
    <div role="dialog" aria-label="settle-sheet" data-members={members.map(m => m.id).join(',')}>
      <button
        type="button"
        onClick={() => {
          const r = onSave(harness.settleSubmit ?? { route: ONE_LEG })
          if (r) { harness.lastSavePromise = r; r.catch(() => {}) }
        }}
      >
        mock settle submit
      </button>
    </div>
  ),
}))
vi.mock('./ExpenseFormModal', () => ({
  default: ({ editTarget, members, onSave, onDelete, saveError }: {
    editTarget: Expense | null
    members: TripMember[]
    saveError?: string | null
    onSave: (result: Record<string, unknown>) => void | Promise<unknown>
    onDelete?: () => void
  }) => (
    <div
      role="dialog"
      aria-label={editTarget ? 'expense-edit' : 'expense-create'}
      data-members={members.map(m => m.id).join(',')}
      data-save-error={saveError ?? ''}
    >
      <button
        type="button"
        onClick={() => {
          const r = onSave(harness.formResult ?? { input: {}, attachment: null })
          if (r) { harness.lastSavePromise = r; r.catch(() => {}) }
        }}
      >
        mock expense save
      </button>
      {onDelete && <button type="button" onClick={onDelete}>mock expense delete</button>}
    </div>
  ),
}))
vi.mock('@/features/auth/components/SignInPromptModal', () => ({ default: () => null }))
vi.mock('@/components/ui/DemoBanner', () => ({ default: () => null }))
vi.mock('@/components/ui/NoTripEmptyState', () => ({ default: () => null }))

import ExpensePage from './ExpensePage'
import { SETTLEMENT_LIST_LIMIT } from '../services/settlementService'

const TS = {} as unknown as Timestamp

const MEMBERS: TripMember[] = [
  { id: 'u1', displayName: 'Alice', avatarLabel: 'A', color: '#111', bg: '#fff' },
  { id: 'u2', displayName: 'Bob', avatarLabel: 'B', color: '#111', bg: '#fff' },
]

function expense(overrides: Partial<Expense> = {}): Expense {
  return {
    id: 'e1',
    tripId: 'trip-1',
    title: 'Cafe receipt',
    amountMinor: 1200,
    currency: 'JPY',
    category: 'food',
    paidBy: 'u1',
    splits: [
      { memberId: 'u1', amountMinor: 600 },
      { memberId: 'u2', amountMinor: 600 },
    ],
    date: '2026-06-17',
    adjustments: [],
    createdBy: 'u1',
    updatedBy: 'u1',
    memberIds: ['u1', 'u2'],
    createdAt: TS,
    updatedAt: TS,
    deletedAt: null,
    receiptPurgedAt: null,
    ...overrides,
  }
}

function receiptExpense(overrides: Partial<Expense> = {}): Expense {
  return expense({
    receipt: {
      path: 'trips/trip-1/expenses/e1/receipt.webp',
      thumbPath: 'trips/trip-1/expenses/e1/thumb.webp',
      type: 'image/webp',
    },
    ...overrides,
  })
}

beforeEach(() => {
  harness.expenseError = null
  harness.settlementError = null
  harness.expensePending = false
  harness.settlementPending = false
  harness.membersPending = false
  harness.unconfirmed = false
  harness.refetch.mockReset().mockResolvedValue(undefined)
  harness.expenses = [receiptExpense()]
  harness.members = MEMBERS
  harness.settlements = []
  harness.uid = 'u1'
  harness.canWrite = true
  harness.isOwner = false
  harness.canOwnerWrite = false
  harness.currency = 'JPY'
  harness.openAdd.mockReset()
  harness.openEdit.mockReset()
  harness.closeModal.mockReset()
  harness.setModalError.mockReset()
  harness.openSignIn.mockReset()
  harness.closeSignIn.mockReset()
  harness.createExpense.mockReset()
  harness.createExpenseAsync.mockReset()
  harness.updateExpense.mockReset()
  harness.clearModalError.mockReset()
  harness.formResult = null
  harness.settleSubmit = null
  harness.lastSavePromise = null
  harness.deleteExpense.mockReset()
  harness.createSettlement.mockReset()
  harness.createSettlementAsync.mockReset()
  harness.deleteSettlement.mockReset()
  harness.modalIsOpen = false
  harness.modalEditTarget = null
  harness.modalScopeChanged = false
  harness.writeBlockReason = null
  harness.cloudTripId = 'trip-1'
  harness.isDemo = false
  toastMocks.error.mockReset()
  toastMocks.success.mockReset()
  toastMocks.info.mockReset()
})

const ONE_LEG = {
  kind: 'TRANSFER' as const, payerUid: 'u2', receiverUid: 'u1', amountMinor: 600,
  legs: [{ fromUid: 'u2', toUid: 'u1', amountMinor: 600, expectedRemainingMinor: 600 }],
}
const TWO_LEGS = {
  kind: 'TRANSFER' as const, payerUid: 'u2', receiverUid: 'u1', amountMinor: 600,
  legs: [
    { fromUid: 'u2', toUid: 'u3', amountMinor: 600, expectedRemainingMinor: 600 },
    { fromUid: 'u3', toUid: 'u1', amountMinor: 600, expectedRemainingMinor: 600 },
  ],
}

describe('ExpensePage read-first expense flow', () => {
  it('does not authorize cached ledger data as a complete ledger', () => {
    harness.unconfirmed = true
    harness.modalIsOpen = true
    render(<ExpensePage />)
    expect(screen.queryByRole('button', { name: 'record-settlement' })).toBeNull()
    expect(screen.getByText('正在載入完整帳務資料…')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'mock expense save' }))
    expect(harness.createExpense).not.toHaveBeenCalled()
    expect(harness.closeModal).not.toHaveBeenCalled()
  })
  it.each(['expensePending', 'settlementPending', 'membersPending'] as const)('does not compute settlement suggestions while %s', key => {
    harness[key] = true
    render(<ExpensePage />)
    expect(screen.queryByRole('button', { name: 'record-settlement' })).toBeNull()
    expect(screen.getByText('正在載入完整帳務資料…')).toBeTruthy()
  })
  it('hides stale financial totals on an integrity error and offers a full retry', () => {
    harness.expenseError = new Error('帳務資料格式異常')
    render(<ExpensePage />)
    expect(screen.queryByRole('button', { name: 'record-settlement' })).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('帳務資料格式異常')
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(3)
    fireEvent.click(screen.getByRole('button', { name: '重新載入' }))
    expect(harness.refetch).toHaveBeenCalledTimes(3)
  })
  it('preserves an open settlement draft if the ledger becomes incomplete', () => {
    const view = render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'record-settlement' }))
    harness.settlementError = new Error('讀取上限')
    view.rerender(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'mock settle submit' }))
    expect(harness.createSettlement).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'settle-sheet' })).toBeTruthy()
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('尚未完整載入'))
  })
  it('refuses to save a draft into a trip the form was not opened on', () => {
    harness.modalIsOpen = true
    harness.modalScopeChanged = true

    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'mock expense save' }))

    // The trip was switched out from under the open form (background
    // reselect after a kick / remote delete) — the trip-A draft must not
    // be written into trip B, and the draft must survive for the user.
    expect(harness.createExpense).not.toHaveBeenCalled()
    expect(harness.setModalError).toHaveBeenCalledWith('旅程或帳號已切換，請關閉表單後重新開啟')
    expect(harness.closeModal).not.toHaveBeenCalled()
  })

  it('keeps the optimistic-close form mounted when this client is write-incompatible', () => {
    harness.modalIsOpen = true
    harness.modalEditTarget = null
    harness.writeBlockReason = '請先更新 App 才能儲存'

    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'mock expense save' }))

    expect(harness.setModalError).toHaveBeenCalledWith('請先更新 App 才能儲存')
    expect(harness.closeModal).not.toHaveBeenCalled()
    expect(harness.createExpense).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'expense-create' })).toBeTruthy()
  })

  it('deletes from the edit form and closes it', () => {
    harness.modalIsOpen = true
    harness.modalEditTarget = expense()

    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'mock expense delete' }))

    expect(harness.deleteExpense).toHaveBeenCalledWith({ expenseId: 'e1' })
    expect(harness.closeModal).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the trip changed under it', () => { harness.modalScopeChanged = true }, '旅程或帳號已切換，請關閉表單後重新開啟'],
    ['the ledger is incomplete', () => { harness.unconfirmed = true }, '尚未完整載入'],
    ['this client is out of date', () => { harness.writeBlockReason = '請先更新 App 才能儲存' }, '請先更新 App 才能儲存'],
  ])('keeps the edit form open instead of deleting when %s', (_why, arrange, message) => {
    harness.modalIsOpen = true
    harness.modalEditTarget = expense()
    arrange()

    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'mock expense delete' }))

    expect(harness.deleteExpense).not.toHaveBeenCalled()
    expect(harness.closeModal).not.toHaveBeenCalled()
    expect(harness.setModalError).toHaveBeenCalledWith(expect.stringContaining(message))
  })

  it.each([
    ['a viewer', () => { harness.canWrite = false }],
    ['a demo visitor', () => { harness.isDemo = true }],
  ])('offers no form delete to %s', (_who, arrange) => {
    harness.modalIsOpen = true
    harness.modalEditTarget = expense()
    arrange()

    render(<ExpensePage />)
    expect(screen.queryByRole('button', { name: 'mock expense delete' })).toBeNull()
  })

  it('opens the read-only detail sheet before editing an expense', () => {
    render(<ExpensePage />)

    const detailButton = screen.getByRole('button', { name: '顯示 Cafe receipt 的詳細資料' })
    expect(detailButton.tagName).toBe('BUTTON')
    fireEvent.click(detailButton)

    expect(screen.getByRole('dialog', { name: '費用詳情' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '編輯' })).toBeTruthy()
    expect(harness.openEdit).not.toHaveBeenCalled()
  })

  it('opens the receipt preview from the thumbnail without opening detail', () => {
    render(<ExpensePage />)

    fireEvent.click(screen.getByRole('button', { name: '顯示收據' }))

    expect(screen.getByRole('dialog', { name: 'attachment-preview' })).toBeTruthy()
    expect(screen.getByText('preview:receipt.webp')).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: '費用詳情' })).toBeNull()
  })

  it('opens receipt preview from detail through the page overlay and returns to detail on close', () => {
    render(<ExpensePage />)

    fireEvent.click(screen.getByText('Cafe receipt'))

    const detail = screen.getByRole('dialog', { name: '費用詳情' })
    fireEvent.click(within(detail).getByRole('button', { name: /receipt\.webp/ }))

    expect(screen.getByRole('dialog', { name: 'attachment-preview' })).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: '費用詳情' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'preview close' }))

    expect(screen.getByRole('dialog', { name: '費用詳情' })).toBeTruthy()
  })

  it('does not offer edit from detail for a locked expense when the viewer is not owner', () => {
    harness.expenses = [receiptExpense({ settlementLockIds: ['settlement-1'] })]
    harness.canWrite = true
    harness.isOwner = false

    render(<ExpensePage />)

    fireEvent.click(screen.getByText('Cafe receipt'))

    const detail = screen.getByRole('dialog', { name: '費用詳情' })
    expect(detail).toBeTruthy()
    expect(within(detail).getByText('已清算')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '編輯' })).toBeNull()
  })

  it('downgrades an open edit form to read-only detail when the expense becomes settlement-locked', async () => {
    const locked = receiptExpense({ settlementLockIds: ['settlement-1'] })
    harness.expenses = [locked]
    harness.modalIsOpen = true
    harness.modalEditTarget = locked
    harness.canWrite = true
    harness.isOwner = false

    render(<ExpensePage />)

    expect(screen.queryByRole('dialog', { name: 'expense-edit' })).toBeNull()

    const detail = screen.getByRole('dialog', { name: '費用詳情' })
    expect(within(detail).getByText('已清算')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '編輯' })).toBeNull()
    expect(harness.closeModal).not.toHaveBeenCalled()
  })

  it('keeps an owner editing a locked expense when the bundle goes out of date', () => {
    const locked = receiptExpense({ settlementLockIds: ['settlement-1'] })
    harness.expenses = [locked]
    harness.modalIsOpen = true
    harness.modalEditTarget = locked
    harness.canWrite = false                 // write gates closed by the epoch
    harness.canOwnerWrite = false
    harness.isOwner = true                   // ownership identity is untouched
    harness.writeBlockReason = '請先更新 App 才能儲存'

    render(<ExpensePage />)

    // Folding compatibility into `isOwner` would flip the readonly redirect
    // above and unmount this form mid-edit, discarding the user's draft.
    expect(screen.getByRole('dialog', { name: 'expense-edit' })).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: '費用詳情' })).toBeNull()
  })

  it('refuses to record a settlement into a trip the sheet was not opened on', () => {
    const view = render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'record-settlement' }))

    // Background reselect while the sheet is open. The Worker's
    // expectedRemainingMinor is only a numeric CAS — a same-pair,
    // same-remaining trip would accept the record — so the client must
    // refuse on its own.
    harness.cloudTripId = 'trip-2'
    view.rerender(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'mock settle submit' }))

    expect(harness.createSettlement).not.toHaveBeenCalled()
    expect(toastMocks.error).toHaveBeenCalledWith('旅程或帳號已切換，請關閉表單後重新開啟')
    // The sheet stays open — the receiver closes and redoes it deliberately.
    expect(screen.getByRole('dialog', { name: 'settle-sheet' })).toBeTruthy()
  })

  it('keeps the settle sheet draft when the session signs out into demo', () => {
    const view = render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'record-settlement' }))

    // cloud → demo transition: the scope guard must run BEFORE the demo
    // branch, whose setRecordTarget(null) would wipe the date/note draft.
    harness.isDemo = true
    harness.cloudTripId = undefined
    view.rerender(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'mock settle submit' }))

    expect(harness.createSettlement).not.toHaveBeenCalled()
    expect(harness.openSignIn).not.toHaveBeenCalled()
    expect(toastMocks.error).toHaveBeenCalledWith('旅程或帳號已切換，請關閉表單後重新開啟')
    expect(screen.getByRole('dialog', { name: 'settle-sheet' })).toBeTruthy()
  })

  it('records a settlement when the sheet scope still matches (positive control)', () => {
    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'record-settlement' }))
    fireEvent.click(screen.getByRole('button', { name: 'mock settle submit' }))

    expect(harness.createSettlement).toHaveBeenCalledOnce()
    const vars = harness.createSettlement.mock.calls[0]![0] as { routeId: string; route: unknown; optimistic: Record<string, unknown> }
    // The page mints the route id; the receiver confirming is not 代記.
    expect(vars.routeId).toMatch(/^[0-9a-f-]{36}$/)
    expect(vars.route).toEqual(ONE_LEG)
    expect(vars.optimistic).toMatchObject({ currency: 'JPY', settledBy: 'u1', ownerRecorded: false })
    expect(screen.queryByRole('dialog', { name: 'settle-sheet' })).toBeNull()
  })

  it('a multi-leg route is one settlement: it takes one slot and locks per leg', () => {
    const settlement = (i: number) => ({ id: `s${i}`, legs: [{ fromUid: 'x', toUid: 'y', amountMinor: 1 }], deletedAt: null })
    harness.settlements = Array.from({ length: SETTLEMENT_LIST_LIMIT - 1 }, (_, i) => settlement(i))
    harness.settleSubmit = { route: TWO_LEGS }
    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'record-settlement' }))
    fireEvent.click(screen.getByRole('button', { name: 'mock settle submit' }))

    // One slot left, one doc to write — however many legs it has.
    expect(harness.createSettlement).toHaveBeenCalledOnce()
    const vars = harness.createSettlement.mock.calls[0]![0] as { optimistic: { pendingLocks: unknown[] } }
    expect(Array.isArray(vars.optimistic.pendingLocks)).toBe(true)
  })

  it('refuses a settlement that would push active settlements past the read limit', () => {
    harness.settlements = Array.from({ length: SETTLEMENT_LIST_LIMIT }, (_, i) => ({ id: `s${i}`, legs: [{ fromUid: 'x', toUid: 'y', amountMinor: 1 }], deletedAt: null }))
    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'record-settlement' }))
    fireEvent.click(screen.getByRole('button', { name: 'mock settle submit' }))

    // No slot left: the sheet stays open.
    expect(harness.createSettlement).not.toHaveBeenCalled()
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining(`${SETTLEMENT_LIST_LIMIT}`))
    expect(screen.getByRole('dialog', { name: 'settle-sheet' })).toBeTruthy()
  })

  it('cancelling a settlement sends its id — the Worker cancels the whole route', () => {
    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'delete-settlement' }))
    expect(harness.deleteSettlement).toHaveBeenCalledWith({ settlementId: 'settlement-1' })
  })

  it('does not cancel a settlement whose create is still in flight', async () => {
    // The Worker no-ops a delete on a missing doc; if it beat the create the
    // route would land anyway and the cancel would be silently lost.
    const { settlementOverlay } = await import('../hooks/useSettlements')
    const { settlementKeys } = await import('../services/settlementService')
    const handle = settlementOverlay.add(settlementKeys.all(harness.cloudTripId ?? '', harness.uid), {
      kind: 'create',
      row:  { id: 'settlement-1' } as never,
      confirms: () => false,
      authoritativeFetch: async () => [],
    })
    try {
      render(<ExpensePage />)
      fireEvent.click(screen.getByRole('button', { name: 'delete-settlement' }))
      expect(harness.deleteSettlement).not.toHaveBeenCalled()
      expect(toastMocks.info).toHaveBeenCalledWith('清算紀錄仍在儲存中，完成後才能撤銷')
    } finally {
      settlementOverlay.drop(handle)
    }
  })

  it('explains the stale bundle instead of silently dropping a settlement delete', () => {
    harness.writeBlockReason = '請先更新 App 才能儲存'

    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'delete-settlement' }))

    // Visible to whoever recorded it, so no owner gate hides the button.
    expect(harness.deleteSettlement).not.toHaveBeenCalled()
    expect(toastMocks.error).toHaveBeenCalledWith('請先更新 App 才能儲存')
  })

  it('lists a departed split member in the edit form so the save cannot silently drop their share', () => {
    const target = receiptExpense()          // splits u1 + u2
    harness.expenses = [target]
    harness.members = [MEMBERS[0]!]          // u2 left the trip
    harness.modalIsOpen = true
    harness.modalEditTarget = target

    render(<ExpensePage />)

    const form = screen.getByRole('dialog', { name: 'expense-edit' })
    expect(form.getAttribute('data-members')).toBe('u1,u2')
  })

  it('gives the settle sheet the departed payer, not just the live roster', () => {
    // A departed member's debt outlives their membership, so they can be
    // the PAYER of a suggestion. The sheet looks both parties up by uid —
    // with the live roster only, the whole "who paid whom" header would
    // silently not render on exactly these settlements.
    harness.expenses = [receiptExpense()]      // splits u1 + u2
    harness.members = [MEMBERS[0]!]            // u2 left the trip

    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'record-settlement' }))

    const sheet = screen.getByRole('dialog', { name: 'settle-sheet' })
    expect(sheet.getAttribute('data-members')).toBe('u1,u2')
  })

  it('keeps the create form roster-pure (the Worker rejects a departed member on create)', () => {
    harness.expenses = [receiptExpense()]
    harness.members = [MEMBERS[0]!]
    harness.modalIsOpen = true
    harness.modalEditTarget = null

    render(<ExpensePage />)

    const form = screen.getByRole('dialog', { name: 'expense-create' })
    expect(form.getAttribute('data-members')).toBe('u1')
  })

  it('does not strand the modal when a settlement-locked edit target has been soft-deleted', async () => {
    // X 被 owner soft-delete(deletedAt 已設 → 從 active 列表濾掉),但仍被
    // settlement lineage 鎖定,所以 expenseById 查不到 X、readonly detail 無法
    // 渲染。guard 讓 redirect 退回 null,form modal 正常顯示(可關閉),而非
    // form 與 detail 兩者皆空、modal.isOpen 卻卡在 true。
    const deleted = receiptExpense({ id: 'e-del', deletedAt: TS })
    harness.expenses = [deleted]
    harness.settlements = [{ id: 's1', lockedExpenses: [{ expenseId: 'e-del', legIndexes: [0] }] }]
    harness.modalIsOpen = true
    harness.modalEditTarget = deleted
    harness.canWrite = true
    harness.isOwner = false

    render(<ExpensePage />)

    expect(screen.queryByRole('dialog', { name: 'expense-edit' })).not.toBeNull()
    expect(screen.queryByRole('dialog', { name: '費用詳情' })).toBeNull()
  })
})

// FX CAS routing. The page does not wait itself: a provisional-rate save
// (the form sent `reportInForm`) gets the mutation promise back with
// reportInForm passed through, and the FORM owns close / banner / busy state
// (useAwaitedSave, covered by ExpenseFormModal.fxConfirm + its own test).
describe('ExpensePage FX rate routing', () => {
  const quote149 = { rateDecimal: '149', rateDate: '2026-05-31' }

  it('final rate: closes first and fires the mutation with the expected rate', () => {
    harness.modalIsOpen = true
    harness.formResult = { input: { mode: 'FOREIGN_CURRENCY' }, attachment: null, expectedFxRate: quote149 }
    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'mock expense save' }))

    expect(harness.closeModal).toHaveBeenCalledOnce()
    expect(harness.createExpense).toHaveBeenCalledWith(expect.objectContaining({ expectedFxRate: quote149 }))
    expect(harness.createExpenseAsync).not.toHaveBeenCalled()
  })

  it('provisional rate: hands the mutation promise back to the form and does not close', async () => {
    const reportInForm = () => true
    harness.modalIsOpen = true
    harness.formResult = { input: { mode: 'FOREIGN_CURRENCY' }, attachment: null, expectedFxRate: quote149, reportInForm }
    harness.createExpenseAsync.mockResolvedValue('e1')
    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'mock expense save' }))

    expect(harness.createExpenseAsync).toHaveBeenCalledWith(expect.objectContaining({ expectedFxRate: quote149, reportInForm }))
    expect(harness.lastSavePromise).not.toBeNull()
    await act(async () => { await harness.lastSavePromise })
    // Closing is the form's call (it knows whether it is still the open one).
    expect(harness.closeModal).not.toHaveBeenCalled()
  })

  it('provisional settlement: hands the promise to the sheet with reportInForm, no page-side close', async () => {
    const reportInForm = () => true
    harness.createSettlementAsync.mockResolvedValue(undefined)
    harness.settleSubmit = {
      route: ONE_LEG,
      foreign: { sourceCurrency: 'USD', settledOn: '2026-06-01', expectedFxRate: quote149 },
      sourceAmountMinor: 402,
      reportInForm,
    }
    render(<ExpensePage />)
    fireEvent.click(screen.getByRole('button', { name: 'record-settlement' }))
    fireEvent.click(screen.getByRole('button', { name: 'mock settle submit' }))

    expect(harness.createSettlement).not.toHaveBeenCalled()
    expect(harness.createSettlementAsync).toHaveBeenCalledWith(expect.objectContaining({
      foreign: expect.objectContaining({ expectedFxRate: quote149 }),
      optimistic: expect.objectContaining({ sourceAmountMinor: 402 }),
      reportInForm,
    }))
    await act(async () => { await harness.lastSavePromise })
    expect(screen.getByRole('dialog', { name: 'settle-sheet' })).toBeTruthy()
  })
})
