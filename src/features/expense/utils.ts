// src/features/expense/utils.ts
import type { Expense, ExpenseSplit } from '@/types'
import {
  currencyFractionDigits,
  parseMoneyToMinor,
  parseMoneyToMinorResult,
  type MoneyParseErrorReason,
} from '@/utils/money'

// NON_POSITIVE is UI-only: parseMoneyToMinor intentionally accepts 0
// and negative values because refunds / adjustments are valid money
// primitives. Expense-facing forms reject non-positive totals at the
// submit boundary, so keep that policy here instead of weakening the
// parser contract.
export type AmountErrorReason = MoneyParseErrorReason | 'NON_POSITIVE'

export type PositiveMoneyParseResult =
  | { ok: true;  value: number }
  | { ok: false; reason: AmountErrorReason }

export function parsePositiveMoneyToMinorResult(
  text: string,
  currency: string,
): PositiveMoneyParseResult {
  const result = parseMoneyToMinorResult(text, currency)
  if (!result.ok) return result
  if (result.value <= 0) return { ok: false, reason: 'NON_POSITIVE' }
  return result
}

// User-facing message for an amount-field error. Adding a new
// MoneyParseErrorReason forces this switch to be revisited instead of
// silently collapsing real parse failures into "請輸入金額".
export function moneyErrorMessage(reason: AmountErrorReason, currency: string): string {
  switch (reason) {
    case 'EMPTY':
      return '請輸入金額'
    case 'NON_POSITIVE':
      return '金額必須大於 0'
    case 'DECIMALS_FORBIDDEN':
      return `${currency} 不支援小數`
    case 'TOO_MANY_DECIMALS':
      return `${currency} 最多可輸入 ${currencyFractionDigits(currency)} 位小數`
    case 'MALFORMED':
      return '金額格式不正確'
    case 'OUT_OF_RANGE':
      return '金額過大'
    case 'EXPECTED_STRING':
      return '金額格式不正確'
  }
}

/** Parse a money text under a currency without throwing. Empty /
 *  unparseable / negative inputs collapse to 0.
 *
 *  Why this exists (vs. calling parseMoneyToMinor directly): the form
 *  modal needs to repeatedly reparse user-input text whenever the source
 *  currency changes (toggle / picker / OCR auto-detect). Throwing inside
 *  a render path would be a footgun — partial keystrokes like "12." are
 *  legitimate mid-edit states the parser rejects, and we want those to
 *  silently fall back to 0 rather than blow up the form. Centralising
 *  the try/catch + clamp here keeps every reparse callsite consistent.
 *
 *  Used by:
 *    - ExpenseFormModal's safeParseMinor (per-keystroke amount preview)
 *    - ExpenseFormModal's setSourceCurrency (reparse items/adjustments
 *      against a freshly-chosen source currency) */
export function safeReparseMoney(text: string, currency: string): number {
  if (text.trim() === '') return 0
  try { return Math.max(0, parseMoneyToMinor(text, currency)) }
  catch { return 0 }
}

/**
 * Normalize display text after switching the currency attached to an
 * existing controlled money input. This is intentionally conservative:
 * only zeros that are no longer representable in the target currency are
 * stripped. Non-zero fractional digits are preserved so validation can
 * reject them instead of silently rounding or truncating user input.
 */
export function normalizeMoneyTextForCurrency(text: string, currency: string): string {
  const trimmed = text.trim()
  if (trimmed === '') return text

  const match = /^(-?[\d,\s_\u00A0\u202F\uFF0C]+)(?:\.(\d*))$/.exec(trimmed)
  if (!match) return text

  const whole = match[1]!
  const fraction = match[2] ?? ''
  const targetDigits = currencyFractionDigits(currency)

  if (targetDigits === 0 && fraction.length === 0) return whole
  if (fraction.length <= targetDigits) return text

  const excess = fraction.slice(targetDigits)
  if (!/^0+$/.test(excess)) return text

  const kept = fraction.slice(0, targetDigits)
  return targetDigits === 0 ? whole : `${whole}.${kept}`
}

/**
 * 除不盡時輪到誰:排在前面的人先各多付 1(見 splitEqually)。
 *   - 新費用:這趟旅程的平均分攤到目前為止多付最少的人先。固定從第一位
 *     開始的話,同一個人會每一筆都多付。
 *   - 編輯:照存檔時的順序,金額沒改就不會換人(有人退出之後也一樣)。
 * 分攤列以這個順序存檔,Worker 換算外幣時的零頭也照它分。
 */
export function leftoverOrder(memberIds: string[], expenses: Expense[], editTarget: Expense | null): string[] {
  if (editTarget) return [...new Set([...editTarget.splits.map(s => s.memberId), ...memberIds])]
  const over = new Map<string, number>()
  for (const { amountMinor, splits } of expenses) {
    const exact = amountMinor / splits.length
    // 差到 1 以上的是自訂金額或逐項分攤,不是平均分攤的零頭。
    if (splits.some(s => Math.abs(s.amountMinor - exact) >= 1)) continue
    for (const s of splits) over.set(s.memberId, (over.get(s.memberId) ?? 0) + s.amountMinor - exact)
  }
  return [...memberIds].sort((a, b) => (over.get(a) ?? 0) - (over.get(b) ?? 0))
}

/**
 * 平均分攤 — 餘數逐一分給前面的成員(誰排前面見 leftoverOrder),保證 sum === totalMinor。
 * 回傳符合 Firestore schema 的 ExpenseSplit[]。
 *
 * 支援正、負、零 totalMinor:
 *   - 正(購買、共享餐) → 每人正分攤
 *   - 負(收據裡的 折扣 / 回饋 / 退費 line) → 每人負分攤(金額相反符號)
 *   - 零 → 不分攤,回傳 []
 *
 * 前置條件:`totalMinor` 已是整數最小貨幣單位(JPY=圓、USD=分)。
 * 用 Math.trunc + 餘數補位確保 sum(amountMinor) === totalMinor 對正負皆成立。
 */
export function splitEqually(totalMinor: number, memberIds: string[]): ExpenseSplit[] {
  if (!memberIds.length) return []
  const intTotal = Math.round(totalMinor)
  if (intTotal === 0) return []
  const sign     = intTotal < 0 ? -1 : 1
  const absTotal = Math.abs(intTotal)
  const base     = Math.floor(absTotal / memberIds.length)
  const rem      = absTotal - base * memberIds.length
  // Sign multiplication preserves total sign while distributing remainder
  // to the first `rem` members. Math.floor of positive is safe; doing the
  // arithmetic on abs avoids JS's "floor of negative rounds away from
  // zero" gotcha that would mis-split (-7 / 2) into [-4, -4] = -8.
  return memberIds.map((id, i) => ({
    memberId:    id,
    amountMinor: sign * (base + (i < rem ? 1 : 0)),
  }))
}

/** 依據 splits 判斷分攤方式摘要(用於列表顯示) */
export function splitSummary(e: Expense, totalMembers: number): string {
  const nonZero = e.splits.filter(s => s.amountMinor > 0)
  const first = nonZero[0]
  if (!first) return '—'
  const allEqual = nonZero.every(s => Math.abs(s.amountMinor - first.amountMinor) <= 1)
  if (allEqual) {
    return nonZero.length === totalMembers
      ? `${nonZero.length} 人平均分攤`
      : `${nonZero.length} 人均分`
  }
  return '自訂分攤'
}

/** Banner copy for a save the Worker refused because the FX rate moved
 *  between preview and save (409 FX_RATE_CHANGED). Shared by the expense
 *  form and the settlement sheet. */
export function fxRateChangedMessage(
  expected: { rateDecimal: string; rateDate: string } | undefined,
  current:  { rateDecimal: string; rateDate: string },
): string {
  const from = expected ? `${expected.rateDecimal}（${expected.rateDate}）→ ` : ''
  return `匯率已更新：${from}${current.rateDecimal}（${current.rateDate}）。尚未儲存，換算金額已依新匯率重新計算，請確認後再儲存。`
}
