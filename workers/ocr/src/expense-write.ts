// workers/ocr/src/expense-write.ts
// Worker-side expense create + content-update.
//
// Why these run on the Worker instead of via firestore.rules:
//   1. Splits validation (item shape + memberId-in-roster + non-neg
//      amounts + sum-equals-total) needs array iteration that the
//      rules language can't express.
//   2. paidBy-in-roster check needs to read trip member list; rules
//      can do same-doc memberIds lookup but the combined surface
//      of splits + paidBy + items.allocations all referencing the
//      roster is cleaner in one place.
//   3. Settlement-engine inputs (amount, splits, currency, paidBy)
//      reach computeBalancesFull directly; bad data here causes
//      classification errors and ghost debt edges. Single
//      validation chokepoint > rules + JS form layer duplication.
//
// firestore.rules has `allow create, update: if false` on expenses, so
// these endpoints are the ONLY write paths: create, content update and
// soft delete (/expense-soft-delete). Keeping the soft delete here too
// means the expenses collection never carries a client pending write,
// which would otherwise flip the ledger listener to "not server-confirmed"
// on every swipe delete. Membership projection writes are Worker-owned.
import { z }                                                        from 'zod'
import { getAdminToken, getProjectId }                              from './admin'
import {
  readString,
  readNestedString,
  readTimestampMs,
  type FsValue,
}                                                                   from './firestore'
import {
  ExpenseValidationError,
  makeExpenseCreateSchema,
  makeExpenseUpdateSchema,
  validateExpenseCrossField,
  type ExpenseReceiptOut,
}                                                                   from './expense-validate'
import { buildReceiptFromIntents, validateBuiltReceipt }         from './expense-receipt-write'
import { pushUnique, rostersForUpdate, type TripContext }           from './expense-write-shared'
import {
  prepareForeignCreate, buildForeignUpdateWrite, requireExpectedFxRate,
  type ForeignArtifacts,
}                                                                   from './expense-foreign-write'
import { encodeExpense, encodePatch, mergeExpense }                 from './expense-codec'
import { withTokenRetry, CascadeError }                             from './cascade'
import { requireTripAccess }                                         from './membership-shared'
import {
  runFirestoreTransaction,
  docResourceName,
  type TxContext,
  type TxWrite,
  type TxUpdateWrite,
}                                                                   from './firestore-tx'
import {
  consumeEntityIntents,
  type PdfValidationCache,
}                                                                   from './upload-intent'
import { TripIdRe }                                                  from './field-validation'
import { EXPENSE_READ_LIMIT }                                        from './settlement-codec'
import { ExpectedFxRateSchema }                                      from './fx-rate'

// ─── Request body schemas ─────────────────────────────────────────

export const ExpenseCreateRequestSchema = z.object({
  tripId:    z.string().regex(TripIdRe),
  expenseId: z.string().regex(TripIdRe),   // client mints via doc(collection(...))
  expense:   z.unknown(),                  // validated against schema after we know tripId/expenseId
  /** Phase 3.5 intent-driven receipt. When present, Worker reads the
   *  named intents, verifies storage objects exist, builds the receipt
   *  field server-side from intent.path + storage metadata, and marks
   *  the intents 'used' in the same tx as the expense doc write. This
   *  is the ONLY way to set a receipt -- client-supplied `expense.
   *  receipt` is rejected outright (was a legacy Phase 1-2 path). */
  intentIds: z.array(z.string().min(1).max(60)).max(2).optional(),
  /** The rate the user last confirmed (FX CAS, see fx-rate.ts
   *  assertExpectedFxRate). Required whenever the write converts — every
   *  foreign create, and a foreign update that re-rates (money / date) —
   *  optional on a text-only foreign update (then checked against the
   *  stored rate), forbidden in TRIP_CURRENCY mode. Top-level rather than
   *  inside `expense` so the strict foreign payload schema stays the
   *  entity shape. Enforced in doCreate / buildForeignUpdateWrite. */
  expectedFxRate: ExpectedFxRateSchema.optional(),
})
export type ExpenseCreateRequest = z.infer<typeof ExpenseCreateRequestSchema>

export const ExpenseUpdateRequestSchema = z.object({
  tripId:    z.string().regex(TripIdRe),
  expenseId: z.string().regex(TripIdRe),
  patch:     z.unknown(),                  // validated as partial after merge
  /** Same intent-driven receipt path as ExpenseCreateRequest. The ONLY
   *  way to attach / replace a receipt; `patch.receipt: <object>` is
   *  rejected. `patch.receipt: null` (deletion sentinel) remains valid
   *  but is mutually exclusive with intentIds. */
  intentIds: z.array(z.string().min(1).max(60)).min(1).max(2).optional(),
  /** Stale-replace guard. The client passes the `receipt.path` it loaded
   *  the expense with (`null` = editor saw no receipt). Worker reads the
   *  live path inside the tx and 409s on mismatch, closing the
   *  Tab-A-overwrites-Tab-B race that also orphans Tab B's blob.
   *
   *  Optional in the schema, MANDATORY whenever the write touches the
   *  receipt (intentIds present, or patch.receipt=null) and REJECTED
   *  otherwise — enforced in doUpdate, where the parsed patch reveals the
   *  deletion sentinel. Schema-optional because text-only updates share
   *  this endpoint and have no receipt write to guard; making it
   *  unconditionally required would reject them for nothing.
   *  Mirrors /wish-file-update's `expectedCurrentPath`. */
  expectedCurrentReceiptPath: z.union([z.string(), z.null()]).optional(),
  /** Same contract as ExpenseCreateRequest.expectedFxRate. */
  expectedFxRate: ExpectedFxRateSchema.optional(),
  /** Version CAS: the expense's `updatedAt` (epoch ms) as the editor opened
   *  it. The form sends its whole financial group (amount, payer, splits,
   *  items), so without this a stale editor's title fix would silently put
   *  back the amounts another member corrected since. Mismatch → 409
   *  EXPENSE_CHANGED. Settlement lock writes do not bump updatedAt, so a
   *  lock alone never trips it. */
  expectedUpdatedAtMillis: z.number().int().nonnegative(),
})
export type ExpenseUpdateRequest = z.infer<typeof ExpenseUpdateRequestSchema>

export const ExpenseSoftDeleteRequestSchema = z.object({
  tripId:    z.string().regex(TripIdRe),
  expenseId: z.string().regex(TripIdRe),
}).strict()
export type ExpenseSoftDeleteRequest = z.infer<typeof ExpenseSoftDeleteRequestSchema>

const ExpensePayloadModeSchema = z.enum(['TRIP_CURRENCY', 'FOREIGN_CURRENCY'])
type ExpensePayloadMode = z.infer<typeof ExpensePayloadModeSchema>

const SOURCE_EXPENSE_WIRE_KEYS = [
  'sourceCurrency',
  'sourceAmountMinor',
  'sourceItems',
  'sourceAdjustments',
  'sourceSplits',
] as const

// ─── Foreign-mode routing ─────────────────────────────────────────
//
// Create payloads must carry an explicit `mode`. This makes the
// submit-boundary DTO the single source of truth: stale source*
// form fields can no longer accidentally strip trip-currency fields
// on the client and then fall through to the trip schema on Worker.
//
// `mode: FOREIGN_CURRENCY` routes through the source-domain pipeline:
//   1. parse via `makeForeignExpenseCreateSchema` (.strict() rejects
//      any client attempt to also send trip-currency money fields)
//   2. cross-field gate: `sourceCurrency !== tripContext.currency`
//      (same-currency must use the trip path, not foreign)
//   3. resolve FX snapshot via `getFxSnapshot` (provider + cache)
//   4. run `convertAndMaterializeFromSource` to derive the
//      trip-currency `amountMinor / items / adjustments / splits`
//      authoritatively (per-line allocation guard against
//      attribution-corruption attacks)
//   5. persist BOTH the source-domain inputs AND the materialized
//      trip-currency outputs in the same tx commit; `fxSnapshot.
//      fetchedAt` is server-stamped via REQUEST_TIME
//
// Trip-currency (non-foreign) payloads continue to use the original
// `makeExpenseCreateSchema` path. Trip mode rejects any defined
// source* key so cancelled foreign UI state cannot produce a half
// foreign / half trip payload.

function assertPayloadRecord(
  body:  unknown,
  field: 'expense' | 'patch',
): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ExpenseValidationError(field, `${field} must be an object`)
  }
  return body as Record<string, unknown>
}

function readExpensePayloadMode(
  body:  Record<string, unknown>,
  field: 'expense' | 'patch',
  opts:  { required: boolean },
): ExpensePayloadMode | undefined {
  const mode = body.mode
  if (mode === undefined) {
    if (opts.required) {
      throw new ExpenseValidationError(`${field}.mode`, 'mode is required')
    }
    return undefined
  }

  const result = ExpensePayloadModeSchema.safeParse(mode)
  if (!result.success) {
    throw new ExpenseValidationError(
      `${field}.mode`,
      'mode must be TRIP_CURRENCY or FOREIGN_CURRENCY',
    )
  }
  return result.data
}

function stripExpensePayloadMode(body: Record<string, unknown>): Record<string, unknown> {
  const { mode: _mode, ...rest } = body
  return rest
}

function hasDefinedOwn(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined
}

function assertNoSourceExpenseKeys(
  body:  Record<string, unknown>,
  field: 'expense' | 'patch',
): void {
  for (const key of SOURCE_EXPENSE_WIRE_KEYS) {
    if (hasDefinedOwn(body, key)) {
      throw new ExpenseValidationError(
        `${field}.${key}`,
        'source fields require mode=FOREIGN_CURRENCY',
      )
    }
  }
}

// ─── Authorization helpers ────────────────────────────────────────

/** Verify caller is owner/editor of trip AND trip is not being
 *  cascade-deleted. Runs inside a Firestore transaction so the
 *  reads are committed atomically with the write -- closes the
 *  stale-read race where another client soft-deletes / stamps
 *  deletingAt between our auth check and our admin write.
 *  Throws CascadeError mapped to 403 / 410. */
async function authorizeCanWriteTx(
  tx:        TxContext,
  tripId:    string,
  callerUid: string,
): Promise<TripContext> {
  const { tripFields, isOwner, roster: memberIds } = await requireTripAccess(tx, tripId, callerUid, {
    roles: ['owner', 'editor'],
  })

  if (memberIds.length === 0) {
    throw new CascadeError(500, 'trip.memberIds is empty')
  }
  // Trip currency is required for every trip created post-onboarding;
  // a missing value here is a data-integrity bug (e.g. raw admin write
  // bypassing the client onboarding flow) and we fail-closed rather
  // than silently let the caller pick the currency.
  const currency = readString(tripFields, 'currency')
  if (!currency) {
    throw new CascadeError(500, 'trip.currency is missing')
  }
  return {
    memberIds,
    isOwner,
    currency,
    ledgerStarted: 'ledgerStartedAt' in tripFields,
  }
}

export function expenseIsSettlementLocked(fields: Record<string, FsValue>): boolean {
  // Single source of truth: the settlementLockIds reference set. Each
  // settlement that applies to this expense adds its id on create and
  // removes it on delete, so a non-empty set ⇔ at least one live settlement
  // still references it. Replaces the old `settlementLockedAt`-presence
  // check PLUS the global `appliedExpenseIds ARRAY_CONTAINS` fallback — that
  // fallback existed because the old singular lock pointer could go stale
  // (delete never cleared it); the set is now maintained atomically on
  // BOTH create and delete, so the per-expense field alone is authoritative
  // and the trip-wide settlements scan is gone.
  const arr = (fields.settlementLockIds as { arrayValue?: { values?: unknown[] } } | undefined)?.arrayValue?.values
  return Array.isArray(arr) && arr.length > 0
}

function assertCanEditExpenseAfterSettlement(
  ctx:           TripContext,
  currentFields: Record<string, FsValue>,
): void {
  if (ctx.isOwner) return
  if (expenseIsSettlementLocked(currentFields)) {
    throw new CascadeError(403, 'only the trip owner may edit an expense after it has been settled')
  }
}

// ─── Endpoint: expense-create ─────────────────────────────────────

export async function expenseCreate(
  callerUid:          string,
  req:                ExpenseCreateRequest,
  serviceAccountJson: string,
  bucket:             R2Bucket,
): Promise<{ expenseId: string }> {
  return withTokenRetry(() => doCreate(callerUid, req, serviceAccountJson, bucket))
}

async function doCreate(
  callerUid:          string,
  req:                ExpenseCreateRequest,
  serviceAccountJson: string,
  bucket:             R2Bucket,
): Promise<{ expenseId: string }> {
  const accessToken = await getAdminToken(serviceAccountJson)
  const projectId   = getProjectId(serviceAccountJson)
  const pdfValidationCache: PdfValidationCache = new Set()

  return runFirestoreTransaction(accessToken, projectId, async (tx) => {
    const ctx = await authorizeCanWriteTx(tx, req.tripId, callerUid)

    // Phase 3.5 legacy-cleanup: client-supplied `expense.receipt` is
    // unconditionally rejected. Receipts now flow exclusively through
    // the intent path (Worker mints the path, the client uploads via
    // SDK to that path, then the Worker reads Storage metadata and
    // builds the receipt field server-side here). The receipt is NOT
    // part of the body validation schema (`makeExpenseCreateSchema`)
    // anymore -- it's threaded into encodeExpense as a separate
    // parameter and validated via `makeReceiptSchema` as defense-in-
    // depth against a malformed intent producing a bad path.
    const expenseBody = assertPayloadRecord(req.expense, 'expense')
    const expenseMode = readExpensePayloadMode(expenseBody, 'expense', { required: true })
    const expenseForSchema = stripExpensePayloadMode(expenseBody)

    const callerReceipt = expenseForSchema.receipt
    if (callerReceipt !== undefined && callerReceipt !== null) {
      throw new ExpenseValidationError(
        'receipt',
        'expense.receipt cannot be set directly; upload via /upload-intents and pass intentIds',
      )
    }
    let receipt: ExpenseReceiptOut | undefined
    const intentMarkUsedWrites: TxWrite[] = []
    if (req.intentIds && req.intentIds.length > 0) {
      const { consumed, markUsedWrites } = await consumeEntityIntents(
        tx, req.intentIds, callerUid, projectId, bucket,
        { tripId: req.tripId, entityType: 'expense', entityId: req.expenseId },
        pdfValidationCache,
      )
      receipt = validateBuiltReceipt(
        buildReceiptFromIntents(consumed), req.tripId, req.expenseId,
      )
      intentMarkUsedWrites.push(...markUsedWrites)
    }

    // Phase 3b: branch on the explicit submit DTO mode. Each branch
    // produces a (parsed trip-currency payload, optional foreign
    // artifacts) pair that the shared encode + write tail-end consumes.
    let parsed:  ReturnType<ReturnType<typeof makeExpenseCreateSchema>['parse']>
    let foreign: ForeignArtifacts | undefined

    if (expenseMode === 'FOREIGN_CURRENCY') {
      const { parsedTrip, foreignArtifacts } = await prepareForeignCreate(
        expenseForSchema, ctx, serviceAccountJson, requireExpectedFxRate(req.expectedFxRate),
      )
      parsed  = parsedTrip
      foreign = foreignArtifacts
    } else {
      assertNoSourceExpenseKeys(expenseForSchema, 'expense')
      assertNoExpectedFxRate(req.expectedFxRate)
      const parseResult = makeExpenseCreateSchema().safeParse(expenseForSchema)
      if (!parseResult.success) {
        const issue = parseResult.error.issues[0]
        throw new ExpenseValidationError(issue.path.join('.'), issue.message)
      }
      // Bind expense currency to trip currency. Without this gate a raw
      // Worker caller could create a JPY-trip expense with currency:'USD'
      // and amountMinor encoded under USD-cent semantics; downstream
      // settlement / trip-total math assumes a single currency per trip
      // and would silently mix the two scales.
      if (parseResult.data.currency !== ctx.currency) {
        throw new ExpenseValidationError(
          'currency',
          `expense currency ${parseResult.data.currency} does not match trip currency ${ctx.currency}`,
        )
      }
      parsed = parseResult.data
    }

    // Cross-field validation is shared: paidBy ∈ memberIds, splits sum,
    // and (when items present) SPLIT_PREVIEW_DRIFT via the
    // materializer. On the foreign path the trip-currency payload was
    // built by the SAME materializer, so the drift check is trivially
    // satisfied -- but we still run it as defense-in-depth so any
    // mistake in the foreign branch surfaces with the standard
    // ExpenseValidationError path instead of a corrupt write.
    // Live roster for both lists: a create has no stored doc, so there is
    // nothing to grandfather and a departed member can never be introduced.
    validateExpenseCrossField(parsed, ctx.memberIds, ctx.memberIds)

    // Read the target doc inside the tx -- this lets us enforce
    // create-only semantics (no overwrite) at commit time via
    // the tx's optimistic-concurrency check. We also pin
    // `currentDocument.exists=false` as belt-and-suspenders.
    const existing = await tx.get(`trips/${req.tripId}/expenses/${req.expenseId}`)
    if (existing.exists) {
      throw new CascadeError(409, 'expense already exists at this id')
    }
    const { counterWrite } = await reserveExpenseSlot(tx, projectId, req.tripId)

    const fields = encodeExpense(parsed, req.tripId, ctx.memberIds, callerUid, receipt, foreign)

    const updateTransforms: NonNullable<TxUpdateWrite['updateTransforms']> = [
      // Server-stamp both audit timestamps to Firestore commit time.
      // See encodeExpense() comment for why CF Date.now() would
      // break settlement chronological replay.
      { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
      { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
    ]
    if (foreign) {
      // Phase 3b: server-stamp fxSnapshot.fetchedAt at commit time.
      // The field is written as null in encodeFxSnapshot so the parent
      // map exists for the nested transform to target; Firestore
      // applies the transform AFTER the field write within the same
      // Write, so the final stored value is REQUEST_TIME-stamped.
      updateTransforms.push({ fieldPath: 'fxSnapshot.fetchedAt', setToServerValue: 'REQUEST_TIME' })
    }

    const write: TxWrite = {
      document:         docResourceName(projectId, `trips/${req.tripId}/expenses/${req.expenseId}`),
      fields,
      currentDocument:  { exists: false },
      updateTransforms,
    }
    // First expense of the trip: stamp `trip.ledgerStartedAt` in the same
    // commit. From then on firestore.rules pins `trip.currency` — every
    // amount in the ledger is denominated in it, and the settlement math
    // has no notion of mixed currencies. Written once (later creates see
    // the marker and skip it) so the trip doc doesn't become a hot spot.
    const ledgerWrites: TxWrite[] = ctx.ledgerStarted ? [] : [{
      document:         docResourceName(projectId, `trips/${req.tripId}`),
      fields:           {},
      updateMask:       [],
      currentDocument:  { exists: true },
      updateTransforms: [{ fieldPath: 'ledgerStartedAt', setToServerValue: 'REQUEST_TIME' }],
    }]
    return {
      // Intent mark-used writes go FIRST so they commit alongside the
      // expense doc atomically -- if the expense write rejects (409
      // exists, ABORTED retry, etc.) the intents stay pending and
      // can be retried; if both succeed, intents are used and the
      // expense doc owns the path. No half-state.
      writes: [...intentMarkUsedWrites, write, counterWrite, ...ledgerWrites],
      result: { expenseId: req.expenseId },
    }
  })
}

/** Worker-only per-trip expense count (tombstones included — they stay in
 *  the ledger read). Lives in its own doc, not on the trip doc, so clients
 *  that may update the trip can't reset it. */
export const EXPENSE_COUNTER_PATH = (tripId: string) => `trips/${tripId}/_counters/expenses`

/** The ledger listener reads at most EXPENSE_READ_LIMIT expenses and refuses
 *  to compute a partial balance past it, so one more doc would lock the
 *  whole expense page for every member. A UI check can't stop two editors
 *  each adding the 500th; this does: the counter is read in the create tx,
 *  so concurrent creates conflict and the loser re-reads the new count.
 *  A trip without the counter (created before it existed) initialises it
 *  from the real docs, once. Soft delete never decrements. */
async function reserveExpenseSlot(
  tx:        TxContext,
  projectId: string,
  tripId:    string,
): Promise<{ counterWrite: TxWrite }> {
  const counter = await tx.get(EXPENSE_COUNTER_PATH(tripId))
  const count = counter.exists
    ? Number(counter.fields.count?.integerValue ?? 0)
    : (await tx.runQuery({
        parent: `trips/${tripId}`, collection: 'expenses', select: ['__name__'], limit: EXPENSE_READ_LIMIT + 1,
      })).length
  if (count >= EXPENSE_READ_LIMIT) {
    throw new CascadeError(409, 'trip has reached the expense limit', 'EXPENSE_LIMIT_REACHED')
  }
  return {
    counterWrite: {
      document:   docResourceName(projectId, EXPENSE_COUNTER_PATH(tripId)),
      fields:     { count: { integerValue: String(count + 1) } },
      updateMask: ['count'],
    },
  }
}

// ─── Endpoint: expense-update ─────────────────────────────────────

/**
 * Allowed patch fields. Anything else (tripId, createdBy, createdAt,
 * memberIds, deletedAt, receiptPurgedAt) is owner-of-rules / Worker-
 * elsewhere and rejected here.
 */
const UPDATABLE_FIELDS = new Set([
  'title', 'amountMinor', 'currency', 'category',
  'paidBy', 'splits', 'date', 'note', 'items', 'adjustments', 'receipt',
])

// Phase 3c update routing: the explicit patch.mode is the source of
// truth. TRIP_CURRENCY patches may not carry source/fx fields; when
// applied to an existing foreign doc they atomically delete the source
// mirror + fxSnapshot. FOREIGN_CURRENCY patches use the foreign schema
// and require a full source money group when switching from a trip doc.
const PATCH_FOREIGN_KEYS_REJECTED_ON_TRIP_DOC = [
  'sourceCurrency',
  'sourceAmountMinor',
  'sourceItems',
  'sourceAdjustments',
  'sourceSplits',
  'sourceFractionDigits',
  'fxSnapshot',
] as const

/** A trip-currency write converts nothing, so a rate to compare against is
 *  a caller bug — reject it rather than let the caller believe it is guarded. */
function assertNoExpectedFxRate(expected: unknown): void {
  if (expected !== undefined) {
    throw new ExpenseValidationError('expectedFxRate', 'expectedFxRate is only allowed in FOREIGN_CURRENCY mode')
  }
}

function assertNoForeignFieldsOnTripPatch(patch: Record<string, unknown>): void {
  for (const key of PATCH_FOREIGN_KEYS_REJECTED_ON_TRIP_DOC) {
    if (key in patch) {
      throw new ExpenseValidationError(
        `patch.${key}`,
        `UNSUPPORTED_FOREIGN_FIELD: ${key} is not allowed in TRIP_CURRENCY mode`,
      )
    }
  }
}

export async function expenseUpdate(
  callerUid:          string,
  req:                ExpenseUpdateRequest,
  serviceAccountJson: string,
  bucket:             R2Bucket,
): Promise<{ ok: true }> {
  return withTokenRetry(() => doUpdate(callerUid, req, serviceAccountJson, bucket))
}

async function doUpdate(
  callerUid:          string,
  req:                ExpenseUpdateRequest,
  serviceAccountJson: string,
  bucket:             R2Bucket,
): Promise<{ ok: true }> {
  const accessToken = await getAdminToken(serviceAccountJson)
  const projectId   = getProjectId(serviceAccountJson)
  const pdfValidationCache: PdfValidationCache = new Set()

  // Patch-shape gate runs OUTSIDE the transaction body -- it's pure
  // request validation, no retry value. UPDATABLE_FIELDS is only
  // checked for the trip-currency path (foreign-update schema's
  // `.strict()` is the equivalent gate for the foreign branch). The
  // branch itself is explicit patch.mode, not inferred from stray
  // source fields or current document shape.
  const patchBody = assertPayloadRecord(req.patch, 'patch')
  // Phase 3.5 legacy-cleanup: only two patch.receipt values are
  // accepted from the client -- `undefined` (no change) or `null`
  // (deletion sentinel). Any object value is rejected; new receipts
  // must come through intentIds. The deletion-vs-intentIds case is
  // still mutually exclusive because they're contradictory operations
  // (delete current vs. set new); the client picks one.
  const callerPatchReceipt = patchBody.receipt
  if (callerPatchReceipt !== undefined && callerPatchReceipt !== null) {
    throw new ExpenseValidationError(
      'receipt',
      'patch.receipt cannot be set directly; upload via /upload-intents and pass intentIds (or set patch.receipt=null to delete)',
    )
  }
  if (req.intentIds && req.intentIds.length > 0 && callerPatchReceipt === null) {
    throw new ExpenseValidationError(
      'receipt',
      'cannot combine intentIds (set new receipt) with patch.receipt=null (delete current receipt)',
    )
  }

  // patch.receipt is no longer part of the parse schema -- handle the
  // deletion sentinel out-of-band so the receipt object can never
  // reach the parser by accident.
  const receiptDeletion = patchBody.receipt === null

  // Stale-replace snapshot coverage. The guard is only as strong as its
  // mandatory-ness: if the caller could omit the snapshot, it could
  // overwrite (and orphan) whatever another editor just committed. Demand
  // it on exactly the writes that touch the receipt, and reject it on the
  // ones that don't so a caller's model of its own write can't silently
  // drift from what it is actually sending.
  const receiptTouched = receiptDeletion || (req.intentIds?.length ?? 0) > 0
  if (receiptTouched && req.expectedCurrentReceiptPath === undefined) {
    throw new ExpenseValidationError(
      'expectedCurrentReceiptPath',
      'expectedCurrentReceiptPath is required when the update sets or deletes the receipt',
    )
  }
  if (!receiptTouched && req.expectedCurrentReceiptPath !== undefined) {
    throw new ExpenseValidationError(
      'expectedCurrentReceiptPath',
      'expectedCurrentReceiptPath must be omitted when the update does not touch the receipt',
    )
  }
  // Strip `receipt` from the parseable body so a stray key from
  // future client-side bugs can't sneak in via Zod's default strip()
  // behavior (it would silently drop the field, but explicit removal
  // makes the contract obvious to readers).
  const patchForSchema = { ...patchBody }
  delete patchForSchema.receipt
  const patchMode = readExpensePayloadMode(patchForSchema, 'patch', { required: true })
  delete patchForSchema.mode
  if (patchMode === 'TRIP_CURRENCY') {
    assertNoSourceExpenseKeys(patchForSchema, 'patch')
    assertNoExpectedFxRate(req.expectedFxRate)
  }

  await runFirestoreTransaction(accessToken, projectId, async (tx) => {
    const ctx = await authorizeCanWriteTx(tx, req.tripId, callerUid)

    // Read current expense doc before consuming upload intents. A locked
    // settled-source reject must not mark a freshly-uploaded receipt
    // intent as used when no expense patch will be committed.
    const current = await tx.get(`trips/${req.tripId}/expenses/${req.expenseId}`)
    if (!current.exists) {
      throw new CascadeError(404, 'expense not found')
    }
    if ('deletedAt' in current.fields && (current.fields.deletedAt as { nullValue?: null; timestampValue?: string } | undefined)?.timestampValue) {
      throw new CascadeError(409, 'cannot edit a tombstoned expense')
    }
    assertCanEditExpenseAfterSettlement(ctx, current.fields)
    if (readTimestampMs(current.fields, 'updatedAt') !== req.expectedUpdatedAtMillis) {
      throw new CascadeError(409, 'expense has been edited since the editor loaded', 'EXPENSE_CHANGED')
    }
    // The STORED denomination must match the trip. The client always sends
    // currency = trip currency, so merging `patch.currency ?? stored` alone
    // would quietly relabel a ¥10,000 expense as $10,000.00 if the trip
    // currency had been changed after it was recorded (possible before
    // trip.ledgerStartedAt pinned it). Refuse instead of rewriting amounts.
    const storedCurrency = readString(current.fields, 'currency')
    if (storedCurrency && storedCurrency !== ctx.currency) {
      throw new CascadeError(
        409,
        `expense is recorded in ${storedCurrency} but the trip currency is ${ctx.currency}`,
        'LEDGER_CURRENCY_MISMATCH',
      )
    }

    // Stale-replace guard, AFTER authz so an unauthorized caller learns
    // nothing about the current receipt. `readNestedString` yields
    // undefined when the receipt map is absent -- normalise to null so
    // absent and explicit-null collapse the same way the client's
    // `existingPaths?.path ?? null` does.
    if (receiptTouched) {
      const currentReceiptPath = readNestedString(current.fields, 'receipt', 'path') ?? null
      if (currentReceiptPath !== req.expectedCurrentReceiptPath) {
        throw new CascadeError(
          409,
          'expense receipt has been replaced or removed since the editor loaded',
        )
      }
    }

    // Phase 3.5: consume intents inside tx and validate the built
    // receipt separately. Mirror of doCreate path. Done INSIDE the tx
    // so the consume + expense update commit atomically.
    let receipt: ExpenseReceiptOut | undefined
    const intentMarkUsedWrites: TxWrite[] = []
    if (req.intentIds && req.intentIds.length > 0) {
      const { consumed, markUsedWrites } = await consumeEntityIntents(
        tx, req.intentIds, callerUid, projectId, bucket,
        { tripId: req.tripId, entityType: 'expense', entityId: req.expenseId },
        pdfValidationCache,
      )
      receipt = validateBuiltReceipt(
        buildReceiptFromIntents(consumed), req.tripId, req.expenseId,
      )
      intentMarkUsedWrites.push(...markUsedWrites)
    }

    const currentSourceCurrency = readString(current.fields, 'sourceCurrency')
    const isCurrentForeign      = typeof currentSourceCurrency === 'string' && currentSourceCurrency.length > 0

    let write: TxWrite
    if (patchMode === 'FOREIGN_CURRENCY') {
      write = await buildForeignUpdateWrite({
        patchForSchema,
        receipt,
        receiptDeletion,
        currentFields:         current.fields,
        currentSourceCurrency: isCurrentForeign ? currentSourceCurrency : undefined,
        ctx,
        projectId,
        tripId:                req.tripId,
        expenseId:             req.expenseId,
        callerUid,
        serviceAccountJson,
        expectedFxRate:        req.expectedFxRate,
      })
    } else {
      write = buildTripUpdateWrite({
        patchForSchema,
        receipt,
        receiptDeletion,
        currentFields: current.fields,
        deleteForeignFields: isCurrentForeign,
        ctx,
        projectId,
        tripId:        req.tripId,
        expenseId:     req.expenseId,
        callerUid,
      })
    }

    // intentMarkUsedWrites first so they commit atomically with the
    // expense patch -- mirrors the create path's invariant.
    return { writes: [...intentMarkUsedWrites, write], result: undefined }
  })

  return { ok: true }
}

// ─── Endpoint: expense-soft-delete ────────────────────────────────

/** Soft delete = stamp `deletedAt` (server time). The doc stays so the
 *  settlement chronological replay can classify orphans; the receipt is
 *  kept and purged by the 10-day cron (receipt-purge.ts).
 *
 *  Same gates as /expense-update: owner / editor, not being removed, trip
 *  not deleting, settlement lock ⇒ owner only. Idempotent: an expense that
 *  is already tombstoned returns success with no write, so a retry after
 *  an ambiguous commit converges instead of 409-ing. */
export async function expenseSoftDelete(
  callerUid:          string,
  req:                ExpenseSoftDeleteRequest,
  serviceAccountJson: string,
): Promise<{ ok: true }> {
  return withTokenRetry(() => doSoftDelete(callerUid, req, serviceAccountJson))
}

async function doSoftDelete(
  callerUid:          string,
  req:                ExpenseSoftDeleteRequest,
  serviceAccountJson: string,
): Promise<{ ok: true }> {
  const accessToken = await getAdminToken(serviceAccountJson)
  const projectId   = getProjectId(serviceAccountJson)
  const path        = `trips/${req.tripId}/expenses/${req.expenseId}`

  await runFirestoreTransaction(accessToken, projectId, async (tx) => {
    const ctx     = await authorizeCanWriteTx(tx, req.tripId, callerUid)
    const current = await tx.get(path)
    if (!current.exists) {
      throw new CascadeError(404, 'expense not found')
    }
    // Lock before idempotency: a caller who could not have deleted this
    // expense never gets a success back, even a no-op one.
    assertCanEditExpenseAfterSettlement(ctx, current.fields)
    const deletedAt = current.fields.deletedAt as { timestampValue?: string } | undefined
    if (deletedAt?.timestampValue) {
      return { writes: [], result: undefined }
    }
    // Only the audit + tombstone fields: updateMask keeps every other
    // field (content, receipt, settlementLockIds, receiptPurgedAt) intact.
    const write: TxUpdateWrite = {
      document:        docResourceName(projectId, path),
      fields:          { updatedBy: { stringValue: callerUid } },
      updateMask:      ['updatedBy'],
      currentDocument: { exists: true },
      updateTransforms: [
        { fieldPath: 'deletedAt', setToServerValue: 'REQUEST_TIME' },
        { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
      ],
    }
    return { writes: [write], result: undefined }
  })

  return { ok: true }
}

/** Build the TxWrite for a TRIP_CURRENCY update. This path is also the
 *  canonical way to switch a foreign-currency expense back to the trip
 *  currency: source-domain mirror fields are deleted by listing them in
 *  the updateMask without writing corresponding field values. */
function buildTripUpdateWrite(args: {
  patchForSchema: Record<string, unknown>
  receipt:        ExpenseReceiptOut | undefined
  receiptDeletion: boolean
  currentFields: Record<string, FsValue>
  deleteForeignFields: boolean
  ctx:            TripContext
  projectId:      string
  tripId:         string
  expenseId:      string
  callerUid:      string
}): TxWrite {
  // TRIP_CURRENCY mode cannot accept source-domain input. When this
  // branch is applied to an existing foreign doc, the source mirror is
  // deleted below via updateMask-only field paths.
  assertNoForeignFieldsOnTripPatch(args.patchForSchema)
  for (const k of Object.keys(args.patchForSchema)) {
    if (!UPDATABLE_FIELDS.has(k)) {
      throw new ExpenseValidationError(k, 'field is not updatable via this endpoint')
    }
  }
  const patchParsed = makeExpenseUpdateSchema().safeParse(args.patchForSchema)
  if (!patchParsed.success) {
    const issue = patchParsed.error.issues[0]
    throw new ExpenseValidationError(issue.path.join('.'), issue.message)
  }

  const merged = mergeExpense(args.currentFields, patchParsed.data)
  // Same trip-currency bind as doCreate. Checking the merged value
  // (not patchParsed.data.currency directly) catches BOTH a raw
  // patch.currency divergence AND a stored doc whose currency somehow
  // drifted from the trip (e.g. a manual Console write).
  if (merged.currency !== args.ctx.currency) {
    throw new ExpenseValidationError(
      'currency',
      `expense currency ${merged.currency} does not match trip currency ${args.ctx.currency}`,
    )
  }
  const rosters = rostersForUpdate(args.ctx.memberIds, args.currentFields)
  validateExpenseCrossField(merged, rosters.splitMembers, rosters.paidByMembers)

  // Build the update mask + field map. Receipt write happens via
  // the separate `receipt` arg (intent-built) or via deletion
  // sentinel (`receiptDeletion`). For deletion we list 'receipt'
  // in the updateMask WITHOUT a corresponding entry in `fields`
  // -- Firestore REST commit treats mask-but-no-field as field-
  // delete, atomically inside the same commit as the content
  // patch. This closes the race where a 2nd PATCH (the old
  // deleteDocFields path) could wipe a concurrent worker's just-
  // written new receipt.
  const patchFields = encodePatch(patchParsed.data, args.receipt)
  patchFields.updatedBy = { stringValue: args.callerUid }
  // updatedAt is set via updateTransforms (REQUEST_TIME) below --
  // NOT in patchFields. Using CF Workers' Date.now() would
  // create drift with Firestore server clock that the settlement
  // engine's chronological replay assumes is monotonic.

  const updateMask = Object.keys(patchFields)
  if (args.receiptDeletion) updateMask.push('receipt')
  // note '' = clear: mask-without-field deletes it (same convention as booking).
  if (patchParsed.data.note === '') pushUnique(updateMask, 'note')
  if (args.deleteForeignFields) {
    pushUnique(updateMask, 'sourceCurrency')
    pushUnique(updateMask, 'sourceAmountMinor')
    pushUnique(updateMask, 'sourceItems')
    pushUnique(updateMask, 'sourceAdjustments')
    pushUnique(updateMask, 'sourceSplits')
    pushUnique(updateMask, 'fxSnapshot')
  }

  return {
    document:        docResourceName(args.projectId, `trips/${args.tripId}/expenses/${args.expenseId}`),
    fields:          patchFields,
    updateMask,
    currentDocument: { exists: true },
    // Server-stamp updatedAt. createdAt is preserved (not in the
    // mask, no transform here -- Firestore leaves the existing
    // value intact for unchanged fields).
    updateTransforms: [
      { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
    ],
  }
}
