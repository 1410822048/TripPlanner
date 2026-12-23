// src/features/trips/components/EditTripModal.tsx
// Draft-bearing form. The host renders it per open (keyed by an open
// generation) with `editTarget` FROZEN at open — not the live selected
// trip — so a background reselect (kick / remote delete / sign-out) can
// neither remount this form with another trip's data nor let the draft be
// saved into it. The host stamps {tripId, uid} at open and refuses the
// save with FORM_SCOPE_CHANGED_MESSAGE (shown in `saveError`) on mismatch;
// the draft stays either way.
import { useId, useRef, useState } from 'react'
import { tripDateRangeError } from '@/utils/tripDateRange'
import { AlertTriangle, MapPin } from 'lucide-react'
import FormModalShell from '@/components/ui/FormModalShell'
import { DatePicker, type DatePickerHandle } from '@/components/ui/pickers'
import FormField from '@/components/ui/FormField'
import { inputClass } from '@/components/ui/inputStyle'
import { useAutoFocus } from '@/hooks/useAutoFocus'
import { useFormReducer } from '@/hooks/useFormReducer'
import type { TripItem } from '@/features/trips/types'
import { DEFAULT_CURRENCY } from '@/utils/currency'
import CurrencyPicker from '@/components/ui/CurrencyPicker'
import CountryPicker from '@/components/ui/CountryPicker'

const EMOJI_OPTIONS = [
  '🗼','🏯','⛩️','🗾','🌸','🍁',
  '⛄','🏖️','🌴','🗻','✈️','🚅',
  '🎡','🎋','🍣','🎎','🌋','📸',
]

interface Props {
  isOpen:      boolean
  editTarget:  TripItem | null
  /** 該行程目前所有 schedule 的日期陣列（用來偵測孤兒警告） */
  scheduleDates?: string[]
  /** Inline banner: the host's synchronous refusal (scope changed). */
  saveError?:  string | null
  onClose:     () => void
  onSave:      (data: TripItem) => void
}

// `type` (not `interface`) so TS treats the shape as closed and it
// satisfies useFormReducer's `Record<string, unknown>` constraint.
type FormState = {
  title:     string
  dest:      string
  emoji:     string
  startDate: string
  endDate:   string
  currency:  string
  defaultCountryCode: string
}

function initFormState(t: TripItem | null): FormState {
  return {
    title:     t?.title     ?? '',
    dest:      t?.dest      ?? '',
    emoji:     t?.emoji     ?? '🗼',
    startDate: t?.startDate ?? '',
    endDate:   t?.endDate   ?? '',
    currency:  t?.currency  ?? DEFAULT_CURRENCY,
    defaultCountryCode: t?.defaultCountryCode ?? '',
  }
}

export default function EditTripModal({
  isOpen, editTarget, scheduleDates = [], saveError, onClose, onSave,
}: Props) {
  const { state, setField } = useFormReducer<FormState>(() => initFormState(editTarget))
  const [errors, setErrors] = useState<Record<string, string>>({})

  const titleRef   = useRef<HTMLInputElement>(null)
  const endDateRef = useRef<DatePickerHandle>(null)
  const destId     = useId()

  useAutoFocus(titleRef, isOpen && !!editTarget)

  const orphanCount = scheduleDates.filter(d => {
    if (!state.startDate || !state.endDate) return false
    return d < state.startDate || d > state.endDate
  }).length

  function validate() {
    const e: Record<string, string> = {}
    if (!state.title.trim()) e.title = '請輸入行程名稱'
    else if (state.title.trim().length > 50) e.title = '行程名稱最多 50 字'
    if (!state.dest.trim())  e.dest  = '請輸入目的地'
    else if (state.dest.trim().length > 200) e.dest = '目的地最多 200 字'
    if (!state.startDate)    e.startDate = '請選擇開始日期'
    if (!state.endDate)      e.endDate   = '請選擇結束日期'
    if (!/^[A-Z]{2}$/.test(state.defaultCountryCode)) e.defaultCountryCode = '請選擇旅程國家'
    if (state.startDate && state.endDate) {
      const rangeError = tripDateRangeError(state.startDate, state.endDate)
      if (rangeError) e.endDate = rangeError
    }
    setErrors(e)
    return Object.keys(e).length === 0
  }

  function handleSave() {
    if (!validate() || !editTarget) return
    onSave({
      ...editTarget,
      title:     state.title.trim(),
      dest:      state.dest.trim(),
      emoji:     state.emoji,
      startDate: state.startDate,
      endDate:   state.endDate,
      currency:  state.currency,
      defaultCountryCode: state.defaultCountryCode,
    })
  }

  if (!editTarget) return null

  return (
    <FormModalShell
      isOpen={isOpen}
      isSaving={false}
      title="編輯旅程資料"
      saveLabel="儲存變更"
      saveError={saveError}
      onClose={onClose}
      onSave={handleSave}
    >
      <FormField label="圖示">
        <div className="grid grid-cols-6 gap-1.5 p-2.5 bg-app rounded-input border-[1.5px] border-border">
          {EMOJI_OPTIONS.map(em => {
            const isActive = em === state.emoji
            return (
              <button
                key={em}
                type="button"
                onClick={() => setField('emoji', em)}
                className={[
                  'h-[38px] rounded-input cursor-pointer text-[20px] transition-all',
                  isActive
                    ? 'border-2 border-accent bg-surface shadow-[0_2px_8px_rgba(0,0,0,0.08)]'
                    : 'border-2 border-transparent bg-transparent hover:bg-surface',
                ].join(' ')}
              >
                {em}
              </button>
            )
          })}
        </div>
      </FormField>

      <FormField label="旅程名稱" error={errors.title} required>
        <input
          ref={titleRef}
          value={state.title}
          maxLength={50}
          onChange={e => setField('title', e.target.value)}
          placeholder="例：東京五日間"
          className={inputClass(!!errors.title)}
        />
      </FormField>

      <FormField label="目的地" error={errors.dest} required htmlFor={destId}>
        <div className="relative">
          <MapPin size={14} className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none text-muted" />
          <input
            id={destId}
            value={state.dest}
            maxLength={200}
            onChange={e => setField('dest', e.target.value)}
            placeholder="例：東京 · 淺草 · 新宿"
            className={`${inputClass(!!errors.dest)} pl-[34px]`}
          />
        </div>
      </FormField>

      <div className="flex gap-2.5">
        <FormField label="開始日" error={errors.startDate} required className="flex-1">
          <DatePicker
            value={state.startDate}
            onChange={v => {
              setField('startDate', v)
              // After picking start, always chain into the end-date picker —
              // users expect the guided flow even when editing a trip that
              // already has a valid end date. 160ms lets the first dialog's
              // close transition finish so the two pickers don't overlap.
              // Pass viewDate so the end picker opens on the start's month
              // instead of today (avoids a jarring jump back to April when
              // the user just navigated to September to pick their start).
              if (v) setTimeout(() => endDateRef.current?.open({ viewDate: v }), 160)
            }}
            error={!!errors.startDate}
          />
        </FormField>
        <FormField label="結束日" error={errors.endDate} required className="flex-1">
          <DatePicker ref={endDateRef} value={state.endDate} onChange={v => setField('endDate', v)} error={!!errors.endDate} />
        </FormField>
      </div>

      <FormField label="幣別">
        {editTarget?.currencyLocked ? (
          // Rules pin trip.currency once the ledger has entries: every
          // recorded amount is denominated in it and is never converted.
          <div className={`${inputClass(false)} flex items-center justify-between text-muted`}>
            <span className="text-ink font-semibold">{state.currency}</span>
            <span className="text-[11px]">已有費用紀錄，無法更改幣別</span>
          </div>
        ) : (
          <CurrencyPicker
            value={state.currency}
            onChange={v => setField('currency', v)}
          />
        )}
      </FormField>

      <FormField label="旅程國家" error={errors.defaultCountryCode} required>
        <CountryPicker
          value={state.defaultCountryCode}
          onChange={countryCode => setField('defaultCountryCode', countryCode)}
          error={!!errors.defaultCountryCode}
        />
      </FormField>

      {orphanCount > 0 && (
        <div className="flex gap-2.5 px-3 py-[11px] rounded-xl bg-warn-bg border border-[#E8D5B0]">
          <AlertTriangle size={16} className="shrink-0 mt-px text-warn" />
          <div className="flex-1 text-[11.5px] text-warn leading-[1.6]">
            <div className="font-bold mb-0.5">
              {orphanCount} 個行程將位於日期範圍之外
            </div>
            <div>
              不在新日期範圍內的行程會暫時隱藏，不會被刪除。
            </div>
          </div>
        </div>
      )}
    </FormModalShell>
  )
}
