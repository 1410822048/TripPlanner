// src/features/expense/components/expenseForm/SplitsSection.tsx
// Pure presentational section for the manual-split UI — the
// 平均分攤 / 自訂 tabs + per-member rows + custom-sum check. Rendered when
// there are no receipt items. Split out of ExpenseFormModal (item 3);
// useSplitsState + the derived split math stay in the modal.
import FormField from '@/components/ui/FormField'
import CurrencyInput from '@/components/ui/CurrencyInput'
import MemberAvatar from '@/components/ui/MemberAvatar'
import { formatMinorAmount } from '@/utils/money'
import type { SplitMode } from '../../hooks/useSplitsState'
import type { TripMember } from '@/features/trips/types'

interface SplitsSectionProps {
  error:        string | undefined
  mode:         SplitMode
  members:      TripMember[]
  /** Member ids included in the equal split. */
  included:     Set<string>
  /** Per-member custom-amount input text. */
  custom:       Record<string, string>
  symbol:       string
  currency:     string
  amountMinor:  number
  /** Per-member equal-split amounts (minor units). */
  equalSplits:  Record<string, number>
  /** Reparsed custom amount for a member (minor units). */
  customAmountOf: (id: string) => number
  customSum:    number
  customDiff:   number
  onSwitchMode:     (mode: SplitMode) => void
  onToggleIncluded: (id: string) => void
  onSetCustom:      (id: string, value: string) => void
}

export default function SplitsSection({
  error, mode, members, included, custom, symbol, currency, amountMinor,
  equalSplits, customAmountOf, customSum, customDiff,
  onSwitchMode, onToggleIncluded, onSetCustom,
}: SplitsSectionProps) {
  return (
    <FormField label="分攤" error={error}>
      <div className="flex flex-col gap-2">
        {/* 分攤方式切換 */}
        <div className="flex gap-1 p-1 rounded-full bg-app border border-border">
          {([
            { value: 'equal',  label: '平均分攤' },
            { value: 'custom', label: '自訂' },
          ] as const).map(m => {
            const active = mode === m.value
            return (
              <button
                key={m.value}
                type="button"
                onClick={() => onSwitchMode(m.value)}
                className={[
                  'flex-1 h-8 rounded-full text-[12px] font-semibold cursor-pointer transition-all',
                  active ? 'bg-surface text-ink shadow-[0_1px_3px_rgba(0,0,0,0.08)]' : 'bg-transparent text-muted',
                ].join(' ')}
              >
                {m.label}
              </button>
            )
          })}
        </div>

        <div className="flex flex-col gap-1.5">
          {members.map(m => {
            const isIncluded = mode === 'equal'
              ? included.has(m.id)
              : customAmountOf(m.id) > 0
            const displayAmount = mode === 'equal'
              ? (equalSplits[m.id] ?? 0)
              : customAmountOf(m.id)

            return (
              // 整列是 label：點名字也能勾選（自訂模式則跳到金額）。
              <label
                key={m.id}
                className={[
                  'flex items-center gap-2.5 px-2.5 py-1.5 rounded-input border-[1.5px] transition-colors cursor-pointer',
                  isIncluded ? 'border-border bg-surface' : 'border-border bg-app',
                ].join(' ')}
              >
                <MemberAvatar member={m} size={28} />
                {/* min-w-0 is load-bearing: a flex item defaults to
                    min-width:auto, so a long name grows to its intrinsic
                    width and pushes the amount input / checkbox out of the
                    row instead of clipping. */}
                <span
                  title={m.displayName}
                  className={`min-w-0 flex-1 truncate text-[13px] font-medium ${isIncluded ? 'text-ink' : 'text-muted'}`}
                >
                  {m.displayName}
                </span>

                {mode === 'equal' ? (
                  <>
                    <span className="text-[13px] font-semibold text-ink tabular-nums">
                      {isIncluded ? formatMinorAmount(displayAmount, currency) : '—'}
                    </span>
                    <input
                      type="checkbox"
                      aria-label={m.displayName}
                      checked={isIncluded}
                      onChange={() => onToggleIncluded(m.id)}
                      className="w-4 h-4 accent-accent cursor-pointer"
                    />
                  </>
                ) : (
                  <div className="w-[110px]">
                    <CurrencyInput
                      symbol={symbol}
                      size="compact"
                      alignRight
                      shellClassName="min-h-10 px-2.5 py-1.5 rounded-[8px]"
                      value={custom[m.id] ?? ''}
                      onChange={e => onSetCustom(m.id, e.target.value)}
                      placeholder="0"
                      aria-label={`${m.displayName} 的分攤金額`}
                    />
                  </div>
                )}
              </label>
            )
          })}
        </div>

        {mode === 'custom' && amountMinor > 0 && (
          <div
            className={[
              'flex justify-between items-center px-2.5 py-1.5 rounded-input text-[11.5px] font-semibold tabular-nums',
              customDiff === 0
                ? 'bg-teal-pale text-teal'
                : 'bg-warn-bg text-warn',
            ].join(' ')}
          >
            <span>
              {customDiff === 0 ? '✓ 總和一致' : customDiff > 0 ? '剩餘' : '超出'}
            </span>
            <span>
              {formatMinorAmount(customSum, currency)} / {formatMinorAmount(amountMinor, currency)}
              {customDiff !== 0 && (
                <span className="ml-1.5">({customDiff > 0 ? '+' : ''}{formatMinorAmount(customDiff, currency)})</span>
              )}
            </span>
          </div>
        )}
      </div>
    </FormField>
  )
}
