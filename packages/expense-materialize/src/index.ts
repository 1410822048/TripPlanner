// @tripmate/expense-materialize — single source of truth for translating
// an expense's (items, adjustments, members) into per-member splits.
// Shared between the React client (preview) and the Cloudflare Worker
// (authoritative recompute on expense-write).
//
// Scope is deliberately narrow: pure data-in / data-out. No Firestore
// Timestamp, no Firebase SDK, no zod parse, no async. Callers adapt
// their richer entity shapes (src/types/expense.ts on the client,
// expense-validate.ts on the Worker) into the minimal `MaterializeInput`
// shape declared here.
//
// Why this exists:
//   Phase B of the Expense Adjustment refactor (see memory:
//   expense-adjustment-design) requires that Worker validation
//   recompute splits authoritatively and reject `SPLIT_PREVIEW_DRIFT`
//   when the client-sent preview disagrees. That contract is only
//   tractable if both sides call the same pure function. Mirrored
//   impls + cross-check fixtures (the pattern settlement-core
//   replaced) would re-introduce the drift surface this package is
//   designed to eliminate.
//
// Money domain:
//   item.amountMinor is a POSITIVE integer minor-unit amount
//   (pre-discount item subtotal). Minor units: USD $12.34 = 1234,
//   JPY ¥1200 = 1200, TWD NT$100 = 100 (TWD treated as zero-fraction
//   per app convention).
//   adjustment.amountMinor is a POSITIVE integer minor-unit amount;
//   the sign of the effect on the expense comes from `adjustment.kind`.
//   DISCOUNT/COUPON/TAX_EXEMPT subtract; SURCHARGE/TAX/TIP add. OTHER
//   is treated as subtract by default — it's the "I don't know which"
//   escape hatch and most user-typed OTHER labels are correction-like
//   in practice. UI may gain an explicit signed `direction` field in a
//   later phase if that default is wrong often enough.

import { convertMinorHalfEven, type ConvertMinorInput } from '@tripmate/fx-core'

// ─── Public types ─────────────────────────────────────────────────

/** Item kinds the materializer accepts. Identical to the persisted
 *  `ExpenseAdjustment.kind` enum on the client (src/types/expense.ts)
 *  and Worker (workers/ocr/src/expense-validate.ts). The materializer
 *  only reads `kind` to derive the +/- sign — kind is otherwise
 *  informational (UI label / icon). */
export type AdjustmentKind =
  | 'DISCOUNT'
  | 'COUPON'
  | 'TAX_EXEMPT'
  | 'SURCHARGE'
  | 'TAX'
  | 'TIP'
  | 'OTHER'

/** Persisted adjustment scope. `UNKNOWN` is intentionally NOT included
 *  — it only exists as `suggestedScope` on OCR drafts; resolving it to
 *  ITEM or EXPENSE happens in the client form before save. The materializer
 *  throws if it ever sees UNKNOWN, so a forgotten downgrade in the
 *  write path surfaces loudly rather than silently materializing the
 *  wrong scope. */
export type AdjustmentScope = 'ITEM' | 'EXPENSE'

export interface MaterializeItemAllocation {
  memberId: string
  shares:   number
}

/** Minimum item shape the materializer needs. `id` is required at
 *  this layer — ITEM-scope adjustments target by id, and per-item
 *  effective amounts (after step 2) are keyed by id. Phase B made
 *  `ExpenseItem.id` required in the persisted schema as well, so
 *  callers no longer need a separate id-minting pass before invoking
 *  the materializer. */
export interface MaterializeItem {
  id:          string
  amountMinor: number   // positive integer minor units
  allocations: MaterializeItemAllocation[] // memberIds + positive integer weights; >=1
}

/** Minimum adjustment shape. `targetItemId` is required iff
 *  `scope === 'ITEM'`; the materializer throws on either side of that
 *  bi-implication. */
export interface MaterializeAdjustment {
  id:            string
  kind:          AdjustmentKind
  scope:         AdjustmentScope
  amountMinor:   number      // positive integer minor units
  targetItemId?: string      // required when scope === 'ITEM'
}

/** Member uids participating in this expense's split universe. The
 *  materializer rejects any allocation member not in this list — callers
 *  (client form / Worker validation) hand in the active trip members
 *  so the materializer can catch stale allocation bugs. */
export interface MaterializeInput {
  items:       MaterializeItem[]
  adjustments: MaterializeAdjustment[]
  members:     string[]
}

/** Output shape — matches client `ExpenseSplit` and Worker decode. */
export interface MaterializeSplit {
  memberId:    string
  amountMinor: number   // signed integer minor units; non-zero
}

/** Per-item contribution before member-level aggregation. This is the
 *  same authoritative math as `materializeExpenseSplits`, but keeps the
 *  item id so settlement records can persist an audit snapshot of which
 *  receipt lines were cleared. */
export interface MaterializeSplitContribution {
  itemId:      string
  memberId:    string
  amountMinor: number
}

// ─── Errors ───────────────────────────────────────────────────────

/** Structured error codes — kept stable so the Worker can map them to
 *  HTTP responses (e.g. 400 SPLIT_PREVIEW_DRIFT vs 400 OVER_DISCOUNT
 *  vs 500 unexpected) and the client can format human-readable
 *  messages without parsing free-form `message` strings. */
export type MaterializeErrorCode =
  | 'ITEM_NOT_POSITIVE_INTEGER'
  | 'ITEM_NO_ALLOCATIONS'
  | 'ITEM_ALLOCATION_NOT_POSITIVE_INTEGER'
  | 'NON_MEMBER_ALLOCATION'
  | 'DUPLICATE_ITEM_ALLOCATION_MEMBER'
  | 'DUPLICATE_ITEM_ID'
  | 'ADJUSTMENT_NOT_POSITIVE_INTEGER'
  | 'ADJUSTMENT_UNKNOWN_KIND'
  | 'UNKNOWN_SCOPE'
  | 'ITEM_SCOPE_NO_TARGET'
  | 'EXPENSE_SCOPE_HAS_TARGET'
  | 'TARGET_ITEM_NOT_FOUND'
  | 'OVER_DISCOUNT_ITEM'
  | 'OVER_DISCOUNT_EXPENSE'
  | 'EXPENSE_SCOPE_NO_WEIGHT'
  // Foreign-currency conversion gate. Source-domain inputs to
  // `convertAndMaterializeFromSource` fail with these before any
  // fx-core math runs; once converted, the post-conversion items/
  // adjustments flow through the regular materializer and surface as
  // the codes above.
  | 'SOURCE_AMOUNT_NOT_POSITIVE_INTEGER'
  | 'SOURCE_ITEM_NOT_POSITIVE_INTEGER'
  | 'SOURCE_ADJUSTMENT_NOT_POSITIVE_INTEGER'
  | 'SOURCE_SUM_MISMATCH'
  | 'SOURCE_SPLITS_EMPTY'
  | 'SOURCE_SPLIT_MEMBER_MISSING'
  | 'SOURCE_SPLIT_NOT_NONNEGATIVE_INTEGER'
  | 'DUPLICATE_SOURCE_SPLIT_MEMBER'
  | 'SOURCE_SPLIT_SUM_MISMATCH'

export class MaterializeError extends Error {
  // Field declared explicitly (not via `public code: ...` shorthand)
  // because the client's tsconfig enables `erasableSyntaxOnly`, which
  // forbids constructor parameter properties (TS-only sugar that
  // doesn't survive type erasure).
  readonly code: MaterializeErrorCode
  constructor(code: MaterializeErrorCode, message: string) {
    super(message)
    this.code = code
    this.name = 'MaterializeError'
  }
}

// ─── Public helpers ───────────────────────────────────────────────

/** Sign the adjustment kind contributes to the expense total. Exported
 *  so UI can mirror the convention (e.g. preview "ク−¥100" prefix for
 *  DISCOUNT) without re-deriving it.
 *
 *  Runtime gate: this package is the Worker-authoritative split gate
 *  in Phase B. JSON / Firestore docs are not type-checked, so an
 *  out-of-band `kind` string would silently return `undefined` from
 *  the switch and propagate NaN through delta math. The default
 *  branch throws ADJUSTMENT_UNKNOWN_KIND so the failure surfaces at
 *  the boundary rather than as `NaN ¥` splits downstream. */
export function adjustmentSign(kind: AdjustmentKind): 1 | -1 {
  switch (kind) {
    case 'DISCOUNT':
    case 'COUPON':
    case 'TAX_EXEMPT':
    case 'OTHER':
      return -1
    case 'SURCHARGE':
    case 'TAX':
    case 'TIP':
      return 1
    default:
      throw new MaterializeError(
        'ADJUSTMENT_UNKNOWN_KIND',
        `adjustment kind ${String(kind)} is not recognised`,
      )
  }
}

/** Result of reconciling a receipt draft's lines against its stated total. */
export interface ReceiptReconciliation {
  /** Σ items + signed Σ adjustments — what the lines add up to once
   *  discounts subtract and taxes/tips add. The expense form's sum-check
   *  banner shows this against the bill total. */
  effectiveItemsTotal: number
  /** totalMinor − effectiveItemsTotal. >0: the lines fall short of the
   *  bill (a missing or under-read line); <0: they overshoot (a
   *  double-counted or over-read line); 0: reconciled. */
  residualMinor: number
  direction: 'exact' | 'short' | 'over'
}

/** Reconcile a receipt draft's line items + signed adjustments against its
 *  stated total. Pure integer-minor math — currency-agnostic, no
 *  formatting (callers localize `residualMinor` for display).
 *
 *  Single source for the "do the lines add up to the bill?" check: the
 *  expense form's live banner, the save-path validator, and (next) OCR
 *  draft quality scoring all read the same residual instead of trusting a
 *  model's self-reported confidence. `adjustmentSign` drives the sign —
 *  DISCOUNT/COUPON/TAX_EXEMPT/OTHER subtract, SURCHARGE/TAX/TIP add — the
 *  same convention the materializer applies downstream, so a reconciled
 *  draft (residual 0) is one the materializer will also accept. */
export function reconcileReceipt(input: {
  totalMinor:  number
  items:       readonly { amountMinor: number }[]
  adjustments: readonly { kind: AdjustmentKind; amountMinor: number }[]
}): ReceiptReconciliation {
  const itemsSum      = input.items.reduce((s, it) => s + it.amountMinor, 0)
  const adjustmentNet = input.adjustments.reduce((s, a) => s + adjustmentSign(a.kind) * a.amountMinor, 0)
  const effectiveItemsTotal = itemsSum + adjustmentNet
  const residualMinor       = input.totalMinor - effectiveItemsTotal
  return {
    effectiveItemsTotal,
    residualMinor,
    direction: residualMinor === 0 ? 'exact' : residualMinor > 0 ? 'short' : 'over',
  }
}

// ─── Internal helpers ─────────────────────────────────────────────

/**
 * Deterministic apportionment of an integer `total` over weighted items
 * using largest-remainder (Hamilton method). Tie-broken by ascending
 * index so client preview and Worker recompute land on the same byte
 * sequence even when ideal fractions collide. Array.prototype.sort is
 * stable since ES2019, and both runtimes are V8.
 *
 * `behind[i]` is what recipient i is already short from earlier lines of
 * the same receipt; it joins this line's fraction, so the leftover goes to
 * whoever is furthest behind overall.
 *
 * When `caps` is provided, no allocation exceeds caps[i]: leftover
 * bumps skip saturated items. Used for negative-sign EXPENSE-scope
 * adjustments where each item's effective amount must stay non-negative
 * — without the cap, three ¥1 items + ¥2 discount degenerate into
 * base=[0,0,0] / remainder-on-last=[0,0,2] and rejects a legal apportion.
 * Positive-sign (SURCHARGE/TAX/TIP) callers omit caps — items can absorb
 * arbitrarily large additions.
 *
 * Precondition (enforced by caller):
 *   - total ≥ 0; every weights[i] > 0
 *   - When caps is provided: total ≤ Σ caps. The caller pre-checks this
 *     and throws a domain-specific error (OVER_DISCOUNT_EXPENSE in our
 *     case) so this helper stays algorithm-only.
 *
 * Returns alloc[] with alloc[i] ≥ 0; Σ alloc[i] === total when the
 * precondition holds, and alloc[i] ≤ caps[i] (when caps given).
 */
function apportionByWeight(
  total:   number,
  weights: number[],
  caps?:   number[],
  behind?: number[],
): number[] {
  if (total === 0 || weights.length === 0) return weights.map(() => 0)
  const weightTotal = weights.reduce((s, w) => s + w, 0)

  const base       = new Array<number>(weights.length)
  const remainders: Array<{ idx: number; frac: number }> = []
  let baseSum = 0
  for (let i = 0; i < weights.length; i++) {
    const ideal = (total * weights[i]!) / weightTotal
    const b     = Math.floor(ideal)
    base[i]     = b
    baseSum    += b
    remainders.push({ idx: i, frac: ideal - b + (behind?.[i] ?? 0) })
  }

  let leftover = total - baseSum
  if (leftover === 0) return base

  remainders.sort((a, b) => b.frac - a.frac || a.idx - b.idx)
  for (const { idx } of remainders) {
    if (leftover === 0) break
    if (caps !== undefined && base[idx]! >= caps[idx]!) continue
    base[idx] = base[idx]! + 1
    leftover -= 1
  }
  return base
}

// ─── Public algorithm ─────────────────────────────────────────────

/**
 * Convert (items, adjustments, members) into per-member splits.
 *
 * Pipeline:
 *   1. Validate inputs (positive items, non-empty allocations, member
 *      membership, positive shares, no duplicate item ids, adjustment
 *      shape).
 *   2. Apply ITEM-scope adjustments to per-item effective amounts.
 *      Throws OVER_DISCOUNT_ITEM if any item's effective < 0.
 *   3. Compute the net EXPENSE-scope delta and apportion it across
 *      items proportional to their current effective amount (after
 *      step 2). Apportionment uses largest-remainder (Hamilton),
 *      tie-broken by ascending item index. Negative deltas (discounts)
 *      cap each per-item allocation at the item's effective amount;
 *      a negative aggregate exceeding total weight throws
 *      OVER_DISCOUNT_EXPENSE upfront. Positive deltas (surcharges)
 *      have no per-item cap.
 *   4. Weighted-split each item's effective amount across its allocations
 *      (leftover units go to whoever is furthest behind on the receipt)
 *      and aggregate per-member.
 *   5. Drop zero-amount members, return.
 *
 * Determinism: input order of items and allocations is preserved
 * through apportionment and per-item split, so client preview and
 * Worker recompute produce identical byte sequences given identical
 * inputs.
 *
 * Complexity: O(I·A + I·M) where I = items, A = adjustments,
 * M = members. Expense-scale (I ≤ 50, A ≤ 5, M ≤ 8) is well under
 * a millisecond.
 */
export function materializeExpenseSplitContributions(input: MaterializeInput): MaterializeSplitContribution[] {
  const { items, adjustments, members } = input

  // Step 1: validate items. amountMinor is integer minor units — we
  // require `Number.isInteger` so a payload that ships fractional
  // values (a Phase-B bug, a hand-edited Firestore doc, a botched
  // currency conversion) fails loudly here instead of being silently
  // rounded inside split math.
  const itemById = new Map<string, MaterializeItem>()
  const memberSet = new Set(members)
  for (const item of items) {
    if (!Number.isInteger(item.amountMinor) || item.amountMinor <= 0) {
      throw new MaterializeError(
        'ITEM_NOT_POSITIVE_INTEGER',
        `item ${item.id}: amountMinor must be a positive integer minor-unit amount, got ${item.amountMinor}`,
      )
    }
    if (item.allocations.length === 0) {
      throw new MaterializeError(
        'ITEM_NO_ALLOCATIONS',
        `item ${item.id}: at least one allocation required`,
      )
    }
    const seenAllocationMember = new Set<string>()
    for (const allocation of item.allocations) {
      if (!Number.isSafeInteger(allocation.shares) || allocation.shares <= 0) {
        throw new MaterializeError(
          'ITEM_ALLOCATION_NOT_POSITIVE_INTEGER',
          `item ${item.id}: allocation shares must be a positive integer, got ${allocation.shares}`,
        )
      }
      if (!memberSet.has(allocation.memberId)) {
        throw new MaterializeError(
          'NON_MEMBER_ALLOCATION',
          `item ${item.id}: allocation member ${allocation.memberId} is not a trip member`,
        )
      }
      if (seenAllocationMember.has(allocation.memberId)) {
        throw new MaterializeError(
          'DUPLICATE_ITEM_ALLOCATION_MEMBER',
          `item ${item.id}: allocation member ${allocation.memberId} listed more than once`,
        )
      }
      seenAllocationMember.add(allocation.memberId)
    }
    if (itemById.has(item.id)) {
      throw new MaterializeError(
        'DUPLICATE_ITEM_ID',
        `duplicate item id ${item.id}`,
      )
    }
    itemById.set(item.id, item)
  }

  // Step 2: apply ITEM-scope adjustments to per-item effective amounts.
  const itemEffective = new Map<string, number>()
  for (const item of items) itemEffective.set(item.id, item.amountMinor)

  for (const adj of adjustments) {
    if (!Number.isInteger(adj.amountMinor) || adj.amountMinor <= 0) {
      throw new MaterializeError(
        'ADJUSTMENT_NOT_POSITIVE_INTEGER',
        `adjustment ${adj.id}: amountMinor must be a positive integer minor-unit amount, got ${adj.amountMinor}`,
      )
    }
    // `scope` is typed as AdjustmentScope at compile time, but the
    // materializer is also the Worker's runtime gate — a doc with a
    // legacy/corrupted UNKNOWN value or any other string must throw
    // rather than silently fall through to apportionment.
    if (adj.scope !== 'ITEM' && adj.scope !== 'EXPENSE') {
      throw new MaterializeError(
        'UNKNOWN_SCOPE',
        `adjustment ${adj.id}: scope must be ITEM or EXPENSE, got ${String(adj.scope)}`,
      )
    }
    if (adj.scope === 'ITEM') {
      if (!adj.targetItemId) {
        throw new MaterializeError(
          'ITEM_SCOPE_NO_TARGET',
          `adjustment ${adj.id}: ITEM scope requires targetItemId`,
        )
      }
      const target = itemById.get(adj.targetItemId)
      if (!target) {
        throw new MaterializeError(
          'TARGET_ITEM_NOT_FOUND',
          `adjustment ${adj.id}: targetItemId ${adj.targetItemId} not in items`,
        )
      }
      const delta = adjustmentSign(adj.kind) * adj.amountMinor
      const next  = (itemEffective.get(adj.targetItemId) ?? 0) + delta
      if (next < 0) {
        throw new MaterializeError(
          'OVER_DISCOUNT_ITEM',
          `adjustment ${adj.id}: would drive item ${adj.targetItemId} below zero`,
        )
      }
      itemEffective.set(adj.targetItemId, next)
    } else {
      // EXPENSE scope must NOT carry targetItemId — defensive symmetry
      // with the ITEM-scope check above; surfaces "wrong scope chosen"
      // bugs that would otherwise silently ignore the target.
      if (adj.targetItemId !== undefined) {
        throw new MaterializeError(
          'EXPENSE_SCOPE_HAS_TARGET',
          `adjustment ${adj.id}: EXPENSE scope must not set targetItemId`,
        )
      }
    }
  }

  // Step 3: net EXPENSE-scope delta, apportion proportional to current
  // effective amounts. Items with effective ≤ 0 (fully discounted by
  // step 2) contribute zero weight — the remaining items absorb the
  // entire delta.
  const expenseNetDelta = adjustments
    .filter(a => a.scope === 'EXPENSE')
    .reduce((sum, a) => sum + adjustmentSign(a.kind) * a.amountMinor, 0)

  if (expenseNetDelta !== 0) {
    const weightedItems = items.filter(i => (itemEffective.get(i.id) ?? 0) > 0)
    const weightTotal = weightedItems.reduce(
      (s, i) => s + (itemEffective.get(i.id) ?? 0),
      0,
    )
    if (weightTotal === 0) {
      throw new MaterializeError(
        'EXPENSE_SCOPE_NO_WEIGHT',
        'EXPENSE-scope adjustment present but no item has positive effective amount to apportion across',
      )
    }
    const sign     = expenseNetDelta < 0 ? -1 : 1
    // adj.amountMinor validated as integer above, so expenseNetDelta is
    // an integer sum — no Math.round normalisation needed.
    const absDelta = Math.abs(expenseNetDelta)
    // Negative aggregate cannot exceed total weight. Pre-checking up
    // front (rather than discovering the violation in the middle of
    // apportionment) keeps the helper algorithm-only and surfaces the
    // domain error at the layer that owns it.
    if (sign < 0 && absDelta > weightTotal) {
      throw new MaterializeError(
        'OVER_DISCOUNT_EXPENSE',
        `expense-scope discount ${absDelta} exceeds available item total ${weightTotal}`,
      )
    }
    const weights = weightedItems.map(i => itemEffective.get(i.id) ?? 0)
    // Caps only matter for discounts; surcharges can grow items without
    // bound (a 100% TIP on a ¥500 item lands a +500 alloc cleanly).
    const caps  = sign < 0 ? weights.slice() : undefined
    const alloc = apportionByWeight(absDelta, weights, caps)
    for (let i = 0; i < weightedItems.length; i++) {
      const item = weightedItems[i]!
      const cur  = itemEffective.get(item.id) ?? 0
      itemEffective.set(item.id, cur + sign * alloc[i]!)
    }
  }

  // Step 4: split each item's effective amount across its allocations,
  // aggregate per-member. Preserve `members` order in the output so
  // both sides serialize identically.
  //
  // `behind` carries what each member is short of their exact share so far:
  // rounding every line on its own kept charging the same person. Ties start
  // at a position the amount picks, or the first person would win them all.
  const contributions: MaterializeSplitContribution[] = []
  const behind = new Map<string, number>()
  for (const item of items) {
    const effective = itemEffective.get(item.id) ?? 0
    if (effective === 0) continue
    const start    = Math.floor(effective / item.allocations.length) % item.allocations.length
    const sharers  = [...item.allocations.slice(start), ...item.allocations.slice(0, start)]
    const shareSum = sharers.reduce((sum, a) => sum + a.shares, 0)
    const parts    = apportionByWeight(
      effective,
      sharers.map(a => a.shares),
      undefined,
      sharers.map(a => behind.get(a.memberId) ?? 0),
    )
    sharers.forEach(({ memberId, shares }, i) => {
      contributions.push({ itemId: item.id, memberId, amountMinor: parts[i]! })
      behind.set(memberId, (behind.get(memberId) ?? 0) + (effective * shares) / shareSum - parts[i]!)
    })
  }
  return contributions
}

/** One member's share of a STORED expense, per receipt item. Settlement
 *  lineage (@tripmate/settlement-core) uses it to name the items a
 *  settlement cleared; Worker and client bind this same function so the
 *  client's preview matches what the Worker records. The member roster is
 *  everyone the expense references (payer, split members, allocation
 *  members) — a departed member is still a valid allocation target here.
 *  Throws MaterializeError when the stored items don't materialize. */
export function memberItemContributions(
  expense: {
    paidBy:      string
    splits:      ReadonlyArray<{ memberId: string }>
    items?:      ReadonlyArray<MaterializeItem>
    adjustments: ReadonlyArray<MaterializeAdjustment>
  },
  memberId: string,
): Array<{ itemId: string; amountMinor: number }> {
  const members: string[] = []
  const seen = new Set<string>()
  const add = (uid: string) => {
    if (!uid || seen.has(uid)) return
    seen.add(uid)
    members.push(uid)
  }
  add(expense.paidBy)
  for (const split of expense.splits) add(split.memberId)
  for (const item of expense.items ?? []) {
    for (const allocation of item.allocations) add(allocation.memberId)
  }
  return materializeExpenseSplitContributions({
    items: (expense.items ?? []).map(item => ({
      id:          item.id,
      amountMinor: item.amountMinor,
      allocations: item.allocations.map(a => ({ memberId: a.memberId, shares: a.shares })),
    })),
    adjustments: expense.adjustments.map(adj => {
      const out: MaterializeAdjustment = {
        id:          adj.id,
        kind:        adj.kind,
        scope:       adj.scope,
        amountMinor: adj.amountMinor,
      }
      if (adj.targetItemId !== undefined) out.targetItemId = adj.targetItemId
      return out
    }),
    members,
  })
    .filter(c => c.memberId === memberId)
    .map(c => ({ itemId: c.itemId, amountMinor: c.amountMinor }))
}

export function materializeExpenseSplits(input: MaterializeInput): MaterializeSplit[] {
  const contributions = materializeExpenseSplitContributions(input)
  const memberTotals = new Map<string, number>()
  for (const { memberId, amountMinor } of contributions) {
    memberTotals.set(memberId, (memberTotals.get(memberId) ?? 0) + amountMinor)
  }

  // Step 5: project onto `members` input order, drop zero totals.
  const out: MaterializeSplit[] = []
  for (const uid of input.members) {
    const total = memberTotals.get(uid) ?? 0
    if (total !== 0) out.push({ memberId: uid, amountMinor: total })
  }
  return out
}

/** Stable JSON shape for cross-trust-boundary comparison. The Worker
 *  computes its authoritative splits via `materializeExpenseSplits`,
 *  the client sends its preview via the same function — both call
 *  `canonicalizeSplits` to get a deterministic representation, then
 *  compare. Sorted by memberId so insertion-order differences
 *  (rare but possible across client/Worker map iteration) don't
 *  manifest as SPLIT_PREVIEW_DRIFT false positives.
 *
 *  Returned as a string so consumers can do a single === check
 *  instead of a deep-equal walk. */
export function canonicalizeSplits(splits: MaterializeSplit[]): string {
  return JSON.stringify(
    [...splits]
      .filter(s => s.amountMinor !== 0)
      .sort((a, b) => (a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0))
      .map(s => ({ memberId: s.memberId, amountMinor: s.amountMinor })),
  )
}

// ─── Source-domain conversion + materialization ───────────────────
//
// Pure helper consumed by the Worker's foreign-mode router
// (workers/ocr/src/expense-write.ts) on every foreign-currency expense
// create + money/date update. Keeping per-line allocation here keeps
// the financial attribution boundary Worker-authoritative — a
// totals-only validation would let an attacker rearrange
// item→allocation mapping while keeping the source total constant,
// biasing settlement debt edges.
// See memory: per-line-authority-over-totals-only-validation.

/** Item shape in source currency. `amountMinor` is integer minor units
 *  in the SOURCE currency (e.g. USD cents) — the conversion pipeline
 *  re-expresses it in TRIP currency before invoking the materializer. */
export interface ConvertAndMaterializeSourceItem {
  id:          string
  amountMinor: number   // positive integer source-currency minor units
  allocations: MaterializeItemAllocation[]
}

/** Adjustment shape in source currency. Sign comes from `kind` exactly
 *  like the materializer's `MaterializeAdjustment`; this layer adds
 *  nothing semantic, only changes the currency basis of `amountMinor`. */
export interface ConvertAndMaterializeSourceAdjustment {
  id:            string
  kind:          AdjustmentKind
  scope:         AdjustmentScope
  amountMinor:   number   // positive integer source-currency minor units
  targetItemId?: string
}

export interface ConvertSourceLineItem {
  id:          string
  amountMinor: number
}

export interface ConvertSourceLineAdjustment {
  id:            string
  kind:          AdjustmentKind
  scope:         AdjustmentScope
  amountMinor:   number
  targetItemId?: string
}

export interface ConvertSourceLinesToTargetInput {
  sourceItems:          ConvertSourceLineItem[]
  sourceAdjustments:    ConvertSourceLineAdjustment[]
  sourceAmountMinor:    number
  rateDecimal:          string
  sourceFractionDigits: number
  targetFractionDigits: number
}

export interface ConvertSourceLinesToTargetResult {
  amountMinor:  number
  items:        ConvertSourceLineItem[]
  adjustments:  ConvertSourceLineAdjustment[]
}

export interface ConvertSourceSplit {
  memberId:    string
  amountMinor: number
}

export interface ConvertSourceSplitsToTargetInput {
  sourceSplits:          ConvertSourceSplit[]
  sourceAmountMinor:     number
  rateDecimal:           string
  sourceFractionDigits:  number
  targetFractionDigits:  number
}

export interface ConvertSourceSplitsToTargetResult {
  amountMinor: number
  splits:      MaterializeSplit[]
}

export interface ConvertAndMaterializeFromSourceInput {
  sourceItems:          ConvertAndMaterializeSourceItem[]
  sourceAdjustments:    ConvertAndMaterializeSourceAdjustment[]
  /** Authoritative source-currency total of the receipt. Must equal
   *  Σ sourceItems.amountMinor + sign(adj.kind) × Σ sourceAdjustments.amountMinor;
   *  mismatch → SOURCE_SUM_MISMATCH at the boundary. */
  sourceAmountMinor:    number
  /** Canonical decimal string per fx-core::isCanonicalRateString. */
  rateDecimal:          string
  sourceFractionDigits: number
  targetFractionDigits: number
  members:              string[]
}

export interface ConvertAndMaterializeFromSourceResult {
  /** Trip-currency total — converted from sourceAmountMinor via half-even
   *  rounding; equal to Σ items.amountMinor + sign × Σ adjustments.amountMinor
   *  by construction (rounding residual spread ±1 across items). */
  amountMinor: number
  /** Trip-currency items. amountMinor on each line is positive integer
   *  trip-currency minor units; the rounding residual is spread ±1 per line
   *  (largest effective first) so the materializer's pre-adjustment sum
   *  reconciles against the authoritative converted total. */
  items:       MaterializeItem[]
  /** Trip-currency adjustments. Each amountMinor is independently
   *  converted (never below 1); no residual is applied here (it lands on items
   *  by design — discounts/tips drift ±1 minor across thousands of
   *  expenses biases line-item display worse than absorbing on items). */
  adjustments: MaterializeAdjustment[]
  /** Per-member splits derived from the trip-currency items+adjustments
   *  via `materializeExpenseSplits`. Σ splits === amountMinor. */
  splits:      MaterializeSplit[]
}

/** Receipt total in trip currency. One that rounds to 0 (¥2 on a TWD trip)
 *  is refused: stored as 0, the expense could never be edited again. */
function convertTotal(input: ConvertMinorInput): number {
  const minor = convertMinorHalfEven(input)
  if (minor <= 0) {
    throw new MaterializeError(
      'SOURCE_AMOUNT_NOT_POSITIVE_INTEGER',
      `source total ${input.sourceMinor} converts to ${minor}`,
    )
  }
  return minor
}

/**
 * Convert source-currency items+adjustments to trip currency and
 * materialize splits in one pass. The output is the canonical
 * trip-currency expense shape — caller (Phase 3b Worker handler) writes
 * `amountMinor / items / adjustments / splits` directly into Firestore
 * and persists the FxSnapshot separately for audit.
 *
 * Pipeline:
 *   1. Validate source-domain self-consistency (positive integers +
 *      Σ items + signed Σ adjustments === sourceAmountMinor).
 *   2. Convert sourceAmountMinor → tripAmountMinor (authoritative).
 *   3. Convert each item.amountMinor + adjustment.amountMinor
 *      independently via `convertMinorHalfEven` (an adjustment is at least 1).
 *   4. Compute signedAdjustmentSumTrip = Σ sign(kind) × tripAdjMinor.
 *   5. expectedItemSum = tripAmountMinor - signedAdjustmentSumTrip;
 *      lift lines below their floor, then spread the residual ±1 per line
 *      (largest effective first) so Σ tripItems === expectedItemSum.
 *   6. Run `materializeExpenseSplits` over the trip-currency
 *      items+adjustments+members to derive splits.
 *
 * Determinism: identical inputs → identical bytes on every call. Both
 * the client preview (Phase 3c) and the Worker authoritative recompute
 * (Phase 3b) call this exact function; preview is display-only,
 * Worker overwrites whatever the client sent.
 */
export function convertSourceLinesToTarget(
  input: ConvertSourceLinesToTargetInput,
): ConvertSourceLinesToTargetResult {
  const {
    sourceItems, sourceAdjustments, sourceAmountMinor,
    rateDecimal, sourceFractionDigits, targetFractionDigits,
  } = input

  // Step 1a: source-domain positive-integer gates. We re-validate here
  // (the Worker Zod schema in expense-validate.ts already enforces
  // these at the boundary) because the function is shared with the
  // client preview path — preview callers don't run through Zod and we
  // don't want preview to silently produce garbage on a malformed
  // input. Defense-in-depth without duplicating per-field error codes.
  if (!Number.isInteger(sourceAmountMinor) || sourceAmountMinor <= 0) {
    throw new MaterializeError(
      'SOURCE_AMOUNT_NOT_POSITIVE_INTEGER',
      `sourceAmountMinor must be a positive integer, got ${sourceAmountMinor}`,
    )
  }
  for (const item of sourceItems) {
    if (!Number.isInteger(item.amountMinor) || item.amountMinor <= 0) {
      throw new MaterializeError(
        'SOURCE_ITEM_NOT_POSITIVE_INTEGER',
        `source item ${item.id}: amountMinor must be a positive integer source-currency minor amount, got ${item.amountMinor}`,
      )
    }
  }
  for (const adj of sourceAdjustments) {
    if (!Number.isInteger(adj.amountMinor) || adj.amountMinor <= 0) {
      throw new MaterializeError(
        'SOURCE_ADJUSTMENT_NOT_POSITIVE_INTEGER',
        `source adjustment ${adj.id}: amountMinor must be a positive integer source-currency minor amount, got ${adj.amountMinor}`,
      )
    }
  }

  // Step 1b: source-sum reconciliation. The receipt's printed total
  // (sourceAmountMinor) must equal items + signed adjustments. A mismatch
  // here means the client lied or the OCR draft is internally
  // inconsistent — refuse to proceed so the Worker doesn't paper over
  // the inconsistency by silently rebalancing during conversion.
  let signedSourceAdjSum = 0
  for (const adj of sourceAdjustments) {
    signedSourceAdjSum += adjustmentSign(adj.kind) * adj.amountMinor
  }
  let sourceItemSum = 0
  for (const item of sourceItems) sourceItemSum += item.amountMinor
  if (sourceItemSum + signedSourceAdjSum !== sourceAmountMinor) {
    throw new MaterializeError(
      'SOURCE_SUM_MISMATCH',
      `source items (${sourceItemSum}) + signed source adjustments (${signedSourceAdjSum}) must equal sourceAmountMinor (${sourceAmountMinor})`,
    )
  }

  // Step 1c: source-domain ITEM-discount gate, same running-sum rule the
  // materializer applies. Step 5 lifts lines to their floor; that may only
  // absorb ROUNDING. A receipt that is already over-discounted in source
  // currency must be refused here, or the lift would quietly move the
  // shortfall onto another line (another member's share).
  const sourceRunning = new Map<string, number>()
  for (const item of sourceItems) sourceRunning.set(item.id, item.amountMinor)
  for (const adj of sourceAdjustments) {
    if (adj.scope !== 'ITEM' || adj.targetItemId === undefined) continue
    const current = sourceRunning.get(adj.targetItemId)
    if (current === undefined) continue
    const next = current + adjustmentSign(adj.kind) * adj.amountMinor
    if (next < 0) {
      throw new MaterializeError(
        'OVER_DISCOUNT_ITEM',
        `adjustment ${adj.id}: would drive item ${adj.targetItemId} below zero`,
      )
    }
    sourceRunning.set(adj.targetItemId, next)
  }

  // Step 2: authoritative total conversion.
  const tripAmountMinor = convertTotal({
    sourceMinor: sourceAmountMinor,
    rateDecimal,
    sourceFractionDigits,
    targetFractionDigits,
  })

  // Step 3: per-line conversion. Items and adjustments use the SAME
  // rateDecimal so a single fxSnapshot covers the entire expense and
  // replay (cache rateDecimal → reconvert) produces the same bytes.
  const tripItemRaw = sourceItems.map(item => convertMinorHalfEven({
    sourceMinor: item.amountMinor,
    rateDecimal,
    sourceFractionDigits,
    targetFractionDigits,
  }))
  // At least 1: a ¥1–2 discount / tax line rounds to 0 on a TWD trip, and an
  // adjustment of 0 can't be stored. The items absorb the unit in step 5.
  const tripAdjMinor = sourceAdjustments.map(adj => Math.max(1, convertMinorHalfEven({
    sourceMinor: adj.amountMinor,
    rateDecimal,
    sourceFractionDigits,
    targetFractionDigits,
  })))

  // Step 4: signed sum of adjustments in trip currency. Sign is purely
  // a function of `kind`, not of the converted minor value.
  let signedTripAdjSum = 0
  for (let i = 0; i < sourceAdjustments.length; i++) {
    signedTripAdjSum += adjustmentSign(sourceAdjustments[i]!.kind) * tripAdjMinor[i]!
  }

  // Step 5: reconcile per-item sum. We need
  //   Σ tripItems + signedTripAdjSum === tripAmountMinor
  // so the expected per-item sum is `tripAmountMinor - signedTripAdjSum`.
  //
  // Each line keeps its own half-even conversion and the residual is spread
  // ±1 per line, never dumped on one line: many small lines that each round
  // up (10 × ¥2 @ 0.008 → 2¢ each vs a 16¢ total) used to push one line to
  // −2¢ and reject a receipt that has an all-positive allocation, and the
  // single line's members paid the whole residual.
  //
  // Every line has a floor the materializer will enforce: ≥ 1 (positive),
  // and its own ITEM adjustments, applied in order, must never take it
  // below 0 (OVER_DISCOUNT_ITEM checks the running sum). Lines converted
  // below their floor (¥1 → 0¢, or a fully-couponed set) are lifted first.
  //
  // Lines are visited by EFFECTIVE amount (converted value after its own
  // ITEM adjustments) descending, ties by index — deterministic for
  // client/Worker parity, and with a residual of ±1 identical to the old
  // "largest effective line" rule. Effective, not raw: a fully-discounted
  // ¥1,980 BOGO set is the largest raw line but has no room to give.
  const expectedItemSum = tripAmountMinor - signedTripAdjSum
  const effective = tripItemRaw.slice()
  const floor     = tripItemRaw.map(() => 1)
  const running   = tripItemRaw.map(() => 0)
  sourceAdjustments.forEach((adj, i) => {
    if (adj.scope !== 'ITEM' || adj.targetItemId === undefined) return
    const target = sourceItems.findIndex(item => item.id === adj.targetItemId)
    if (target < 0) return
    const delta = adjustmentSign(adj.kind) * tripAdjMinor[i]!
    effective[target] = effective[target]! + delta
    running[target]   = running[target]! + delta
    floor[target]     = Math.max(floor[target]!, -running[target]!)
  })
  const tripItemMinor = tripItemRaw.slice()
  if (tripItemMinor.length > 0) {
    let residual = expectedItemSum
    for (let i = 0; i < tripItemMinor.length; i++) {
      const lift = Math.max(0, floor[i]! - tripItemMinor[i]!)
      tripItemMinor[i] = tripItemMinor[i]! + lift
      residual -= tripItemMinor[i]!
    }
    const order = tripItemMinor.map((_, i) => i)
      .sort((a, b) => effective[b]! - effective[a]! || a - b)
    const step = residual > 0 ? 1 : -1
    while (residual !== 0) {
      let moved = false
      for (const i of order) {
        if (residual === 0) break
        if (step < 0 && tripItemMinor[i]! - 1 < floor[i]!) continue
        tripItemMinor[i] = tripItemMinor[i]! + step
        residual -= step
        moved = true
      }
      if (!moved) {
        // The converted total cannot cover every line's floor (10 × ¥1 →
        // 7¢ total): there is no valid allocation, so refuse rather than
        // relax the materializer's positivity / discount gates.
        throw new MaterializeError(
          'ITEM_NOT_POSITIVE_INTEGER',
          `converted total is too small to keep every line positive (short by ${-residual} minor units)`,
        )
      }
    }
  } else if (expectedItemSum !== 0) {
    throw new Error(`expense-materialize: cannot allocate residual ${expectedItemSum} to empty lines`)
  }

  // Step 6: build trip-currency materializer inputs and delegate to
  // the canonical split gate. The materializer rejects any item that
  // ended up ≤ 0 after residual allocation (an over-discounted receipt
  // converted into too-small minor units, or a SOURCE input where
  // adjustments dominate items) via ITEM_NOT_POSITIVE_INTEGER —
  // the Worker maps that to the same ExpenseValidationError path so
  // the operator sees one error class instead of two.
  const tripItems: ConvertSourceLineItem[] = sourceItems.map((item, i) => ({
    id:          item.id,
    amountMinor: tripItemMinor[i]!,
  }))
  const tripAdjustments: ConvertSourceLineAdjustment[] = sourceAdjustments.map((adj, i) => ({
    id:           adj.id,
    kind:         adj.kind,
    scope:        adj.scope,
    amountMinor:  tripAdjMinor[i]!,
    targetItemId: adj.targetItemId,
  }))

  return {
    amountMinor: tripAmountMinor,
    items:       tripItems,
    adjustments: tripAdjustments,
  }
}

/**
 * Convert manual foreign-currency split totals to trip currency without
 * manufacturing visible line items. This is the source-domain equivalent
 * of "manual total split": the user only entered a total and per-member
 * shares, so there is no receipt item to persist or render.
 *
 * The split sum is validated in source currency first. The authoritative
 * converted receipt total is then apportioned by the source split amounts
 * (largest remainder), keeping the Worker authoritative while preserving
 * the user's split proportions without ever producing a negative split.
 */
export function convertSourceSplitsToTarget(
  input: ConvertSourceSplitsToTargetInput,
): ConvertSourceSplitsToTargetResult {
  const {
    sourceSplits, sourceAmountMinor, rateDecimal,
    sourceFractionDigits, targetFractionDigits,
  } = input

  if (!Number.isInteger(sourceAmountMinor) || sourceAmountMinor <= 0) {
    throw new MaterializeError(
      'SOURCE_AMOUNT_NOT_POSITIVE_INTEGER',
      `sourceAmountMinor must be a positive integer, got ${sourceAmountMinor}`,
    )
  }
  if (sourceSplits.length === 0) {
    throw new MaterializeError(
      'SOURCE_SPLITS_EMPTY',
      'sourceSplits must contain at least one split',
    )
  }

  const seen = new Set<string>()
  let sourceSplitSum = 0
  for (const split of sourceSplits) {
    if (!split.memberId) {
      throw new MaterializeError(
        'SOURCE_SPLIT_MEMBER_MISSING',
        'source split memberId is required',
      )
    }
    if (seen.has(split.memberId)) {
      throw new MaterializeError(
        'DUPLICATE_SOURCE_SPLIT_MEMBER',
        `source split member ${split.memberId} appears more than once`,
      )
    }
    seen.add(split.memberId)

    if (!Number.isInteger(split.amountMinor) || split.amountMinor < 0) {
      throw new MaterializeError(
        'SOURCE_SPLIT_NOT_NONNEGATIVE_INTEGER',
        `source split ${split.memberId}: amountMinor must be a non-negative integer source-currency minor amount, got ${split.amountMinor}`,
      )
    }
    sourceSplitSum += split.amountMinor
  }
  if (sourceSplitSum !== sourceAmountMinor) {
    throw new MaterializeError(
      'SOURCE_SPLIT_SUM_MISMATCH',
      `source splits (${sourceSplitSum}) must equal sourceAmountMinor (${sourceAmountMinor})`,
    )
  }

  const tripAmountMinor = convertTotal({
    sourceMinor: sourceAmountMinor,
    rateDecimal,
    sourceFractionDigits,
    targetFractionDigits,
  })
  // Apportion the authoritative converted total by the source shares
  // (largest remainder). The previous "convert each split, dump the
  // residual on the largest line" approach could push that line NEGATIVE
  // when many small splits each round up (¥5 / 5 people -> USD gave
  // [-1,1,1,1,1]), and always charged the whole residual to one member.
  // Largest remainder guarantees every split >= 0, Σ == tripAmountMinor,
  // and each member within 1 minor unit of their exact share.
  const tripSplits = apportionByWeight(
    tripAmountMinor,
    sourceSplits.map(split => split.amountMinor),
  )

  return {
    amountMinor: tripAmountMinor,
    splits: sourceSplits
      .map((split, i) => ({ memberId: split.memberId, amountMinor: tripSplits[i]! })),
  }
}

export function convertAndMaterializeFromSource(
  input: ConvertAndMaterializeFromSourceInput,
): ConvertAndMaterializeFromSourceResult {
  const converted = convertSourceLinesToTarget({
    sourceItems:          input.sourceItems,
    sourceAdjustments:    input.sourceAdjustments,
    sourceAmountMinor:    input.sourceAmountMinor,
    rateDecimal:          input.rateDecimal,
    sourceFractionDigits: input.sourceFractionDigits,
    targetFractionDigits: input.targetFractionDigits,
  })

  const tripItems: MaterializeItem[] = converted.items.map((item, i) => ({
    id:          item.id,
    amountMinor: item.amountMinor,
    allocations: input.sourceItems[i]!.allocations,
  }))
  const tripAdjustments: MaterializeAdjustment[] = converted.adjustments.map(adj => ({
    id:           adj.id,
    kind:         adj.kind,
    scope:        adj.scope,
    amountMinor:  adj.amountMinor,
    targetItemId: adj.targetItemId,
  }))

  const splits = materializeExpenseSplits({
    items:       tripItems,
    adjustments: tripAdjustments,
    members:     input.members,
  })

  return {
    amountMinor: converted.amountMinor,
    items:       tripItems,
    adjustments: tripAdjustments,
    splits,
  }
}
