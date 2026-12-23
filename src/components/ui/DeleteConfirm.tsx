// src/components/ui/DeleteConfirm.tsx
// Two-step inline delete prompt used by every entity's edit form
// (BookingFormModal / ExpenseFormModal / PlanningFormModal /
// ScheduleFormModal / WishFormModal). Sits just above the sticky save
// button so destructive actions stay discoverable but never compete
// for the primary CTA position.
//
// Two-step pattern: tap the trigger button → it morphs into a "確定要刪除
// {noun}嗎？" panel with explicit cancel + delete affordances. Avoids the
// modal-on-modal jarring of a confirm dialog while still requiring an
// intentional second tap.
//
// State (`confirmDelete`) is owned internally — the whole point of
// extracting this is so individual form modals don't each reinvent it.
// Form modals already mount fresh per edit target (parent passes
// `key={editTarget?.id ?? 'new'}` and conditionally renders), so this
// component's local state resets correctly between edits.
import { useId, useState } from 'react'

interface Props {
  /** The user-visible noun for what's being deleted. Composed into
   *  the prompt copy via `確定要刪除{noun}嗎？` and the trigger button via
   *  `刪除{noun}`. Pass Traditional Chinese nouns — e.g. "訂單", "行程". */
  noun:     string
  /** Fired after the user taps the second-step 削除 button. Caller
   *  performs the actual mutation + closes the modal. */
  onDelete: () => void
  /** While the form's own write is in flight: a delete must not race it. */
  disabled?: boolean
}

export default function DeleteConfirm({ noun, onDelete, disabled = false }: Props) {
  // Each step unmounts the button that was just pressed, so the next one takes
  // focus; otherwise Tab restarts at the top of the form. `undefined` = not
  // opened yet: the trigger must not steal focus when the form mounts.
  const [confirming, setConfirming] = useState<boolean>()
  const promptId = useId()

  if (confirming) {
    return (
      <div className="flex gap-2 p-3 rounded-xl bg-danger-pale border border-danger-soft">
        <span id={promptId} className="flex-1 text-[12px] text-danger self-center leading-[1.5]">
          確定要刪除{noun}嗎？
        </span>
        <button
          type="button"
          autoFocus
          aria-describedby={promptId}
          onClick={() => setConfirming(false)}
          className="px-3 py-1.5 rounded-lg border border-border bg-transparent text-muted text-[12px] font-medium cursor-pointer whitespace-nowrap hover:bg-app transition-colors"
        >
          取消
        </button>
        <button
          type="button"
          onClick={onDelete}
          disabled={disabled}
          className="px-3 py-1.5 rounded-lg border border-danger-soft bg-transparent text-danger text-[12px] font-medium cursor-pointer whitespace-nowrap hover:bg-danger-pale transition-colors disabled:opacity-50 disabled:cursor-default disabled:hover:bg-transparent"
        >
          刪除
        </button>
      </div>
    )
  }

  return (
    <button
      type="button"
      autoFocus={confirming === false}
      onClick={() => setConfirming(true)}
      disabled={disabled}
      className="w-full p-[11px] rounded-xl border border-danger-soft bg-transparent text-danger text-[13px] font-medium cursor-pointer tracking-[0.04em] hover:bg-danger-pale transition-colors disabled:opacity-50 disabled:cursor-default disabled:hover:bg-transparent"
    >
      刪除{noun}
    </button>
  )
}
