// End-to-end settlement walkthrough on a fully local stack:
//   Firebase Auth + Firestore + Functions emulators → the real Worker in
//   emulator mode (workers/ocr/src/emulator.ts) → the real app (Vite dev,
//   emulator mode), driven by Playwright as three DEV accounts
//   (owner / editor / viewer). Every piece runs the code in this checkout:
//   the emulators load firestore.rules and the built firebase-functions.
//
//   npm run e2e:settlement
//
// Needs Java 21 (Firestore emulator) and Playwright's Chromium
// (`npx playwright install chromium` once). The foreign-currency step asks
// the Worker for a real rate (Frankfurter), so it needs internet. Push
// delivery itself (FCM) is out of reach; the notification inbox rows the
// Functions write before sending are checked instead.
// Screenshots: e2e-results/settlement/. Ports: 8080, 9099, 5001, 8787, 5199.
//
// The outer run builds the Functions and wraps everything in
// `firebase emulators:exec`; the inner run (E2E_INNER=1) starts the Worker
// and Vite, seeds, walks the scenarios with assertions against the screen,
// the stored data and the notification inboxes, and stops what it started.
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import {
  APP, APP_ENV, DOCS, ROLE_LABEL, TRIP, WORKER,
  collectProblems, launchChromium, listDocs as list, newMobileContext, plain, runInsideEmulators,
  seed, start, stopAll, waitFor,
} from './e2e-common.mjs'

const ROOT = process.cwd()
const OUT = join(ROOT, 'e2e-results', 'settlement')

if (!process.env.E2E_INNER) {
  const build = spawnSync('npm', ['--prefix', 'firebase-functions', 'run', 'build'], { stdio: 'inherit', shell: true })
  if (build.status !== 0) process.exit(build.status ?? 1)
  runInsideEmulators('scripts/e2e-settlement.mjs', 'auth,firestore,functions')
}

// ─── Emulator data (admin) ────────────────────────────────────────

const activeSettlements = async () => (await list('settlements')).filter(s => s.deletedAt === null)
const locksOf = async title => (await list('expenses')).find(e => e.title === title)?.settlementLockIds ?? []

// ─── Notification inboxes (written by the Functions emulator) ─────

async function inbox(uid) {
  const res = await fetch(`${DOCS}/users/${uid}/notifications?pageSize=500`, { headers: { Authorization: 'Bearer owner' } })
  return ((await res.json()).documents ?? []).map(d =>
    Object.fromEntries(Object.entries(d.fields ?? {}).map(([k, v]) => [k, plain(v)])))
}
const about = (rows, settlementId, action) =>
  rows.filter(n => n.entityType === 'settlement' && n.entityId === settlementId && n.action === action)

/** Each of `uids` gets exactly ONE `action` notification for the settlement
 *  (one per route, never one per leg) whose body matches; the actor gets
 *  none. Triggers run asynchronously, so wait for them, then wait a little
 *  more so a late duplicate would still be caught. */
async function expectNotified(settlementId, action, { to, actor, body }) {
  const until = Date.now() + 30_000
  while (Date.now() < until) {
    const counts = await Promise.all(to.map(async uid => about(await inbox(uid), settlementId, action).length))
    if (counts.every(c => c > 0)) break
    await new Promise(r => setTimeout(r, 500))
  }
  await new Promise(r => setTimeout(r, 2000))
  for (const uid of to) {
    const rows = about(await inbox(uid), settlementId, action)
    assert.equal(rows.length, 1, `${uid}: exactly one ${action} notification for ${settlementId}`)
    assert.match(rows[0].body, body)
  }
  assert.equal(about(await inbox(actor), settlementId, action).length, 0, `the actor (${actor}) is not notified`)
}

// ─── Browser helpers ──────────────────────────────────────────────

const problems = []
const pages = []
let browser

async function as(role) {
  const context = await newMobileContext(browser)
  const page = await context.newPage()
  collectProblems(page, role, problems)
  await page.goto(`${APP}/expense`)
  await page.getByRole('button', { name: '登入' }).first().click()
  await page.getByRole('button', { name: new RegExp(ROLE_LABEL[role]) }).click()
  await page.getByRole('button', { name: '費用', exact: true }).click()
  pages.push({ role, page })
  // Signed in once the demo banner is gone (a viewer has no 新增費用 button).
  await page.getByText('預覽模式').waitFor({ state: 'detached' })
  await page.getByText('費用紀錄').first().waitFor()
  await page.waitForTimeout(1500)
  return { page, close: () => context.close() }
}

async function shot(page, name, anchor = '精算') {
  // Best effort: an absent anchor (e.g. no ledger once every expense is
  // deleted) must not cost the default 30s action timeout.
  await page.getByText(anchor).first().scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {})
  await page.screenshot({ path: join(OUT, `${name}.png`) })
}

/** Resolves once the page's Worker write to `path` has answered 2xx: the doc
 *  is committed by then, so the stored-data asserts need no fixed sleep.
 *  Create it BEFORE the click that sends the write. */
function workerWrite(page, path) {
  return page.waitForResponse(r => r.url() === WORKER + path && r.request().method() === 'POST', { timeout: 30_000 })
    .then(r => assert.ok(r.ok(), `${path} answered ${r.status()}`))
}

/** Click `button` and wait for the Worker write it sends. */
async function submit(page, button, path) {
  const written = workerWrite(page, path)
  await button.click()
  await written
}

/** Poll `check` until it holds: the screen follows a committed write through
 *  the snapshot listener, a moment after the Worker answered. */
async function until(check, what, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`)
    await new Promise(r => setTimeout(r, 100))
  }
}

async function addExpense(page, { title, amount, paidBy, splitAmong }) {
  await page.getByRole('button', { name: /新增費用/ }).first().click()
  const dialog = page.locator('[role="dialog"]')
  await dialog.getByPlaceholder('例：壽司大 築地').fill(title)
  await dialog.getByPlaceholder('0').fill(String(amount))
  await dialog.getByRole('button', { name: `代墊者：${ROLE_LABEL[paidBy]}` }).click()
  for (const role of ['editor', 'owner', 'viewer']) {
    const name = ROLE_LABEL[role]
    const box = dialog.locator(`xpath=.//*[normalize-space(text())='${name}']/ancestor::*[.//input[@type='checkbox']][1]//input[@type='checkbox']`)
    if (await box.count() === 0) continue
    if ((await box.isChecked()) !== splitAmong.includes(role)) await box.click()
  }
  const saved = workerWrite(page, '/expense-create')
  await dialog.locator('button', { hasText: '新增費用' }).last().click()
  await saved
}

const LEDGER_LOADING_TEXT = '正在載入完整帳務資料'

/** Mouse swipe-to-delete on the expense row that carries `title`, then the
 *  two-tap confirm. A MOUSE drag on purpose: useSwipeRow takes pointer
 *  capture only once the move is a horizontal swipe. */
async function swipeDeleteExpense(page, title) {
  const text = page.getByText(title, { exact: true }).first()
  // mouse.move does not scroll (click() would): bring the row into the viewport first.
  await text.scrollIntoViewIfNeeded()
  const box = await text.boundingBox()
  assert.ok(box, `row "${title}" is on screen`)
  const row = text.locator('xpath=ancestor::div[contains(@class,"overflow-hidden")][1]')
  const foreground = row.locator('xpath=./div[last()]')
  const edge = await foreground.boundingBox()
  assert.ok(edge, 'swipe foreground is on screen')
  const edgeX = edge.x + edge.width / 2
  const edgeY = edge.y + edge.height - 1
  // Leave by less than the 6px threshold, release outside, then hover back.
  // Before the fix, the missed pointerup left dragging=true and hovering
  // alone moved the row. Keep this before the normal swipe to verify recovery.
  await page.mouse.move(edgeX, edgeY)
  await page.mouse.down()
  await page.mouse.move(edgeX, edgeY + 3)
  await page.mouse.up()
  await page.mouse.move(edgeX, edgeY)
  await page.mouse.move(edgeX - 20, edgeY)
  await page.mouse.move(edgeX - 80, edgeY)
  assert.equal(await foreground.evaluate(el => new DOMMatrixReadOnly(getComputedStyle(el).transform).m41), 0, 'hover after an external release must not drag')
  assert.equal(await foreground.evaluate(el => el.style.willChange), '', 'cancelled drag releases transient styles')
  const y = box.y + box.height / 2
  const x0 = box.x + box.width / 2
  await page.mouse.move(x0, y)
  await page.mouse.down()
  for (let i = 1; i <= 10; i++) await page.mouse.move(x0 - i * 12, y)
  await page.mouse.up()
  // The shell wrapper; not keyed on the 刪除 label, which turns into 確認刪除 after the first tap.
  await row.getByText('刪除', { exact: true }).click()
  try {
    const deleted = workerWrite(page, '/expense-soft-delete')
    await row.getByText(/確認\s*刪除/).click({ timeout: 10_000 })
    await deleted
  } catch (e) {
    // Diagnostics: what the row and the ledger block look like instead.
    const state = await page.evaluate(text => ({
      ledgerLoadingSeen: window.__ledgerLoadingSeen,
      bodyHasLoading:    document.body.innerText.includes(text),
      bodyHasUnavailable: document.body.innerText.includes('帳務資料尚未完整載入'),
      toasts: [...document.querySelectorAll('[role="status"], [role="alert"]')].map(el => el.textContent),
    }), LEDGER_LOADING_TEXT)
    const rowText = await row.innerText().catch(() => '?')
    const fgTransform = await row.locator('xpath=./div[last()]').evaluate(el => el.style.transform).catch(() => '?')
    await page.screenshot({ path: join(OUT, 'soft-delete-failure.png'), fullPage: true }).catch(() => {})
    throw new Error(`confirm step for "${title}" failed: ${JSON.stringify({ state, rowText, fgTransform })}: ${e.message.split(String.fromCharCode(10))[0]}`)
  }
}

const suggestionText = async page => (await page.getByText(/付款建議/).first().locator('..').innerText()).replace(/\s+/g, ' ')
const recordButtons = page => page.getByRole('button', { name: /記錄已收到/ })
const sheet = page => page.locator('[role="dialog"]').last()

function step(name) { console.log(`\n▶ ${name}`) }
const startedAt = Date.now()
function ok(what) { console.log(`  ✓ ${what} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`) }

// ─── Scenarios ────────────────────────────────────────────────────

async function run() {
  mkdirSync(OUT, { recursive: true })
  browser = await launchChromium()

  step('Expense soft delete runs on the Worker: back-to-back swipe deletes keep the ledger ready')
  const owner = await as('owner')
  await addExpense(owner.page, { title: '刪除一', amount: 100, paidBy: 'owner', splitAmong: ['editor'] })
  await addExpense(owner.page, { title: '刪除二', amount: 100, paidBy: 'owner', splitAmong: ['editor'] })
  await owner.page.getByText('付款建議').first().waitFor()
  // A client-SDK tombstone used to echo back with hasPendingWrites, flipping
  // ledgerReady false (the settlement block swapped for the loading text and
  // the second swipe was refused). Count every appearance from here on.
  await owner.page.evaluate(text => {
    window.__ledgerLoadingSeen = 0
    const probe = () => { if (document.body.innerText.includes(text)) window.__ledgerLoadingSeen++ }
    new MutationObserver(probe).observe(document.body, { childList: true, subtree: true, characterData: true })
  }, LEDGER_LOADING_TEXT)
  await swipeDeleteExpense(owner.page, '刪除一')
  await swipeDeleteExpense(owner.page, '刪除二')
  // Both tombstones are committed; their snapshot echo lands right after.
  // Keep watching briefly so a loading flip from that echo is still counted.
  await owner.page.waitForTimeout(1000)
  const tombstones = (await list('expenses')).filter(e => ['刪除一', '刪除二'].includes(e.title))
  assert.equal(tombstones.length, 2, 'soft-deleted docs are kept')
  assert.ok(tombstones.every(e => e.deletedAt && e.updatedBy === 'dev-owner'), `Worker stamped deletedAt + updatedBy: ${JSON.stringify(tombstones.map(e => [e.title, e.deletedAt, e.updatedBy]))}`)
  assert.equal(await owner.page.evaluate(() => window.__ledgerLoadingSeen), 0, 'the ledger never flipped to loading during the deletes')
  assert.equal(await owner.page.getByText('刪除一', { exact: true }).count(), 0)
  assert.equal(await owner.page.getByText('刪除二', { exact: true }).count(), 0)
  assert.equal(await owner.page.getByText(/帳務資料尚未完整載入/).count(), 0, 'the second swipe was not refused')
  await shot(owner.page, '00-soft-delete')
  ok('two consecutive swipe deletes landed as Worker tombstones; the settlement block stayed mounted')

  step('A → C via B: suggestion as seen by payer, intermediate and receiver')
  await addExpense(owner.page, { title: '晚餐', amount: 3000, paidBy: 'editor', splitAmong: ['owner'] })
  await addExpense(owner.page, { title: '計程車', amount: 3000, paidBy: 'viewer', splitAmong: ['editor'] })
  await owner.page.reload()
  await owner.page.getByRole('button', { name: '費用', exact: true }).click()
  await owner.page.getByText('付款建議').first().waitFor()
  assert.match(await suggestionText(owner.page), /¥3,000 經 DEV editor/)
  assert.equal(await recordButtons(owner.page).count(), 0)
  await shot(owner.page, '01-payer')
  ok('payer: one payment of ¥3,000 via DEV editor, waiting for the receiver')

  const editor = await as('editor')
  assert.match(await suggestionText(editor.page), /你不用付款：這筆會同時清掉 DEV owner 欠你的與你欠 DEV viewer 的各 ¥3,000，你的淨額不變/)
  assert.equal(await recordButtons(editor.page).count(), 0)
  await shot(editor.page, '02-intermediate')
  ok('intermediate: told they pay nothing and their net does not move')

  const viewer = await as('viewer')
  await viewer.page.getByRole('button', { name: /明細（2 段）/ }).first().click()
  assert.match(await suggestionText(viewer.page), /來源：計程車 ¥3,000.*來源：晚餐 ¥3,000/)
  await shot(viewer.page, '03-receiver-preview')
  ok('receiver: legs previewed with their source expenses')

  step('Receiver records it')
  await recordButtons(viewer.page).first().click()
  assert.match((await sheet(viewer.page).innerText()).replace(/\s+/g, ' '), /經 DEV editor 轉交，將清掉以下欠款/)
  await shot(viewer.page, '04-record-sheet', '記錄清算')
  await sheet(viewer.page).getByPlaceholder(/燒肉/).fill('晚餐和車資')
  await submit(viewer.page, sheet(viewer.page).locator('button', { hasText: '儲存紀錄' }), '/settlement-route-create')
  let active = await activeSettlements()
  assert.equal(active.length, 1, 'one doc for the whole route')
  assert.equal(active[0].legs.length, 2)
  assert.equal(active[0].note, '晚餐和車資')
  // Each expense locked by exactly its own leg (entries are ordered by expense id).
  assert.deepEqual(active[0].lockedExpenses.map(l => l.legIndexes.length), [1, 1])
  assert.deepEqual(active[0].lockedExpenses.flatMap(l => l.legIndexes).sort(), [0, 1])
  assert.deepEqual(await locksOf('晚餐'), [active[0].id])
  await viewer.page.getByText('所有成員的帳務已平衡').waitFor()
  await viewer.page.getByRole('button', { name: /明細（2 段）/ }).last().click()
  await shot(viewer.page, '05-recorded', '已清算紀錄')
  ok('one settlement doc, two legs, per-leg locks; everyone is square')
  const routeId = active[0].id
  await expectNotified(routeId, 'created', {
    to: ['dev-owner', 'dev-editor'], actor: 'dev-viewer',
    body: /^DEV viewer 記錄了 DEV owner → DEV viewer 的 ¥3,000（經 DEV editor）$/,
  })
  ok('notified once per route: payer and intermediate, "…（經 DEV editor）"; not the recorder')

  step('A locked expense is read-only for a non-owner')
  await editor.page.getByText('晚餐', { exact: true }).first().click()
  await editor.page.getByText('費用詳情').waitFor()
  await editor.page.screenshot({ path: join(OUT, '06-locked-expense.png') })
  await editor.page.keyboard.press('Escape')
  ok('the intermediate sees 費用詳情 (read-only), not the edit form')

  step('Cancel restores the debt and releases the locks')
  await viewer.page.getByRole('button', { name: '刪除清算紀錄' }).click()
  await submit(viewer.page, viewer.page.getByRole('button', { name: /確認刪除整筆清算紀錄/ }), '/settlement-delete')
  assert.equal((await activeSettlements()).length, 0)
  assert.deepEqual(await locksOf('晚餐'), [])
  await until(async () => /¥3,000 經 DEV editor/.test(await suggestionText(viewer.page)), 'the suggestion is back')
  ok('cancelled as a whole; suggestion back')
  await expectNotified(routeId, 'deleted', { to: ['dev-owner', 'dev-editor'], actor: 'dev-viewer', body: /^DEV viewer 取消了 DEV owner → DEV viewer 的 ¥3,000（經 DEV editor）$/ })
  ok('the cancel is notified once, to the same people')

  step('記錄收款: a partial payment routes the same way')
  await viewer.page.getByRole('button', { name: /記錄收款/ }).click()
  await sheet(viewer.page).locator('button', { hasText: 'DEV owner' }).click()
  await sheet(viewer.page).locator('input[aria-label="清算金額"]').fill('1000')
  await shot(viewer.page, '07-record-payment', '記錄收款')
  await submit(viewer.page, sheet(viewer.page).locator('button', { hasText: '儲存紀錄' }), '/settlement-route-create')
  active = await activeSettlements()
  assert.deepEqual(active.map(s => s.legs.map(l => l.amountMinor)), [[1000, 1000]])
  await until(async () => /¥2,000 經 DEV editor/.test(await suggestionText(viewer.page)), '¥2,000 still suggested')
  ok('¥1,000 recorded via DEV editor; ¥2,000 still suggested')
  await expectNotified(active[0].id, 'created', { to: ['dev-owner', 'dev-editor'], actor: 'dev-viewer', body: /的 ¥1,000（經 DEV editor）$/ })
  await recordButtons(viewer.page).first().click()
  await submit(viewer.page, sheet(viewer.page).locator('button', { hasText: '儲存紀錄' }), '/settlement-route-create')

  step('A debt cycle is cleared as one offset')
  await addExpense(owner.page, { title: '咖啡', amount: 500, paidBy: 'owner', splitAmong: ['editor'] })
  await addExpense(owner.page, { title: '甜點', amount: 500, paidBy: 'editor', splitAmong: ['viewer'] })
  await addExpense(owner.page, { title: '飲料', amount: 500, paidBy: 'viewer', splitAmong: ['owner'] })
  await editor.page.reload()
  await editor.page.getByRole('button', { name: '費用', exact: true }).click()
  await editor.page.getByText('付款建議').first().waitFor()
  assert.match(await suggestionText(editor.page), /互相抵銷 · 不需付款/)
  await shot(editor.page, '08-offset')
  await editor.page.getByRole('button', { name: /記錄 .*互相抵銷/ }).click()
  await submit(editor.page, sheet(editor.page).locator('button', { hasText: '儲存紀錄' }), '/settlement-route-create')
  const offset = (await activeSettlements()).find(s => s.kind === 'OFFSET')
  assert.equal(offset?.legs.length, 3)
  assert.equal(offset?.settledBy, 'dev-editor')
  ok('one OFFSET doc with three legs, recorded by a participant')
  await expectNotified(offset.id, 'created', {
    to: ['dev-owner', 'dev-viewer'], actor: 'dev-editor',
    body: /^DEV editor 記錄了 DEV editor、DEV owner、DEV viewer 之間的互相抵銷（不需付款）$/,
  })
  ok('the offset is notified once to the other participants')

  step('Foreign currency: the receiver got US dollars')
  await addExpense(owner.page, { title: '門票', amount: 15000, paidBy: 'viewer', splitAmong: ['owner'] })
  await viewer.page.reload()
  await viewer.page.getByRole('button', { name: '費用', exact: true }).click()
  await recordButtons(viewer.page).first().click()
  await sheet(viewer.page).locator('button', { hasText: '日圓 (JPY)' }).click()
  await viewer.page.locator('button, [role="option"]', { hasText: '美元 (USD)' }).last().click()
  await sheet(viewer.page).getByText(/匯率 [\d.]+/).waitFor({ timeout: 20_000 })
  await shot(viewer.page, '09-foreign-sheet', '記錄清算')
  await submit(viewer.page, sheet(viewer.page).locator('button', { hasText: '儲存紀錄' }), '/settlement-route-create')
  const foreign = (await activeSettlements()).find(s => s.sourceCurrency === 'USD')
  assert.ok(foreign, 'foreign settlement stored')
  assert.equal(foreign.amountMinor, 15000)
  assert.deepEqual(foreign.legs, [{ fromUid: 'dev-owner', toUid: 'dev-viewer', amountMinor: 15000 }])
  assert.ok(foreign.sourceAmountMinor > 0 && foreign.fxSnapshot?.rateDecimal)
  ok(`¥15,000 cleared, received as US$${(foreign.sourceAmountMinor / 100).toFixed(2)} at ${foreign.fxSnapshot.rateDecimal}`)
  await expectNotified(foreign.id, 'created', { to: ['dev-owner'], actor: 'dev-viewer', body: /^DEV viewer 記錄了 DEV owner → DEV viewer 的 ¥15,000$/ })
  ok('a direct payment names no intermediary')

  step('A departed receiver: only the owner may record — even as the payer')
  await addExpense(owner.page, { title: '早餐', amount: 2000, paidBy: 'viewer', splitAmong: ['owner'] })
  const auth = await (await fetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'dev-owner@localhost.test', password: APP_ENV.VITE_DEV_EMULATOR_PASSWORD, returnSecureToken: true }),
  })).json()
  const removed = await fetch(`${WORKER}/member-remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.idToken}`, Origin: APP },
    body: JSON.stringify({ tripId: TRIP, memberUid: 'dev-viewer' }),
  })
  assert.equal(removed.status, 200, await removed.text())
  await editor.page.reload()
  await editor.page.getByRole('button', { name: '費用', exact: true }).click()
  await editor.page.getByText('付款建議').first().waitFor()
  assert.equal(await recordButtons(editor.page).count(), 0)
  await owner.page.reload()
  await owner.page.getByRole('button', { name: '費用', exact: true }).click()
  await owner.page.getByRole('button', { name: /代 .*（已退出）記錄已收到/ }).click()
  await submit(owner.page, sheet(owner.page).locator('button', { hasText: '儲存紀錄' }), '/settlement-route-create')
  const byOwner = (await activeSettlements()).find(s => s.ownerRecorded)
  assert.equal(byOwner?.settledBy, 'dev-owner')
  assert.equal(byOwner?.receiverUid, 'dev-viewer')
  await owner.page.getByText('所有成員的帳務已平衡').waitFor()
  await owner.page.getByText('由旅程擁有者代為記錄').first().waitFor()
  await shot(owner.page, '10-departed', '已清算紀錄')
  ok('the owner recorded it on the departed receiver\'s behalf; everyone is square')
  // Trip-scoped notifications never reach someone who has left: the
  // recipient set is the route's parties narrowed to the CURRENT roster
  // (dispatch.ts resolveRecipients). Here that leaves only the owner, who is
  // the actor, so nobody is notified — the departed viewer must not get an
  // inbox row carrying the trip title and amounts after losing access.
  await new Promise(r => setTimeout(r, 4000))
  for (const uid of ['dev-viewer', 'dev-editor', 'dev-owner']) {
    assert.equal(about(await inbox(uid), byOwner.id, 'created').length, 0, `${uid}: no notification for a route whose only remaining party is the actor`)
  }
  ok('the departed receiver is not notified (no trip content after leaving)')

  for (const s of [owner, editor, viewer]) await s.close()
  assert.deepEqual(problems, [], 'no page errors or console errors')
  console.log(`\nAll settlement scenarios passed. Screenshots: ${OUT}`)
}

let failed = false
try {
  await seed()
  start('worker', 'npm', ['run', 'dev:emulator'], { cwd: join(ROOT, 'workers/ocr') })
  start('vite', 'npx', ['vite', '--host', '127.0.0.1', '--port', '5199', '--strictPort', '--mode', 'emulator'], { env: { ...process.env, ...APP_ENV } })
  await waitFor(`${WORKER}/settlement-route-create`, { method: 'OPTIONS', headers: { Origin: APP } })
  await waitFor(APP)
  await run()
} catch (e) {
  failed = true
  console.error('\n✗', e?.message ?? e)
  for (const { role, page } of pages) {
    await page.screenshot({ path: join(OUT, `failure-${role}.png`), fullPage: true }).catch(() => {})
  }
  if (problems.length) console.error(problems.join('\n'))
} finally {
  await browser?.close().catch(() => {})
  stopAll()
}
process.exit(failed ? 1 : 0)
