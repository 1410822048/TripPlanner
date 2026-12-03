// Concurrency / integrity walkthrough on the fully local stack (same setup as
// e2e:settlement): the real app driven by Playwright as DEV accounts, the real
// Worker in emulator mode, Auth/Firestore/Functions emulators.
//
//   npm run e2e:integrity
//   E2E_EXTERNAL=1 node scripts/e2e-integrity.mjs   # reuse an already-running stack
//
// Each scenario reproduces a race a review found and checks the stored data:
//   - stale expense / planning / trip-edit forms must not overwrite a newer save
//   - the per-trip expense cap is enforced by the Worker
//   - wish image / booking attachment removal goes through the Worker guard
//   - a write paused offline keeps the trip it was made in; after sign-out it
//     is refused instead of landing under whoever is signed in
//   - trip delete racing an owner transfer never deletes the NEW owner's trip
//     (Worker-level: two requests fired together; the UI can't time this)
// Screenshots on failure: e2e-results/integrity/.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import assert from 'node:assert/strict'
import {
  APP, APP_ENV, AUTH_EMULATOR, DEV_PASSWORD, DOCS, TRIP, WORKER,
  collectProblems, launchChromium, listDocs, newMobileContext, plain, runInsideEmulators,
  seed, signInAs, start, stopAll, waitFor,
} from './e2e-common.mjs'

const ROOT = process.cwd()
const OUT = join(ROOT, 'e2e-results', 'integrity')
const EXTERNAL = process.env.E2E_EXTERNAL === '1'

if (!EXTERNAL && !process.env.E2E_INNER) {
  const { spawnSync } = await import('node:child_process')
  const build = spawnSync('npm', ['--prefix', 'firebase-functions', 'run', 'build'], { stdio: 'inherit', shell: true })
  if (build.status !== 0) process.exit(build.status ?? 1)
  runInsideEmulators('scripts/e2e-integrity.mjs', 'auth,firestore,functions')
}

// ─── Data (admin REST, bypasses rules) ────────────────────────────

const s = v => ({ stringValue: v })
const ts = () => ({ timestampValue: new Date().toISOString() })
async function getDoc(path) {
  const r = await fetch(`${DOCS}/${path}`, { headers: { Authorization: 'Bearer owner' } })
  if (r.status === 404) return null
  const d = await r.json()
  return Object.fromEntries(Object.entries(d.fields ?? {}).map(([k, v]) => [k, plain(v)]))
}
/** Writes only `fields` (updateMask), leaving the rest of the doc alone. */
async function putDoc(path, fields) {
  const mask = Object.keys(fields).map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&')
  const r = await fetch(`${DOCS}/${path}?${mask}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', Authorization: 'Bearer owner' },
    body: JSON.stringify({ fields }),
  })
  assert.equal(r.status, 200, `seed ${path}: ${await r.text()}`)
}
const findDoc = async (collection, title, tripId = TRIP) => (await listDocs(collection, tripId)).find(d => d.title === title)

async function until(pred, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await pred()
    if (last) return last
    await new Promise(r => setTimeout(r, 400))
  }
  throw new Error(`timed out waiting for: ${what}`)
}

/** A small valid PNG (solid colour), so compressImage / the crop dialog get a real decodable image. */
function makePng(w = 64, h = 48) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([200, 80 + y, 40 + x], y * (w * 3 + 1) + 1 + x * 3)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
const PNG = { name: 'cover.png', mimeType: 'image/png', buffer: makePng() }

// ─── Browser helpers ──────────────────────────────────────────────

const problems = []
const pages = []
let browser

async function as(role, path = '/schedule') {
  const context = await newMobileContext(browser)
  const page = await context.newPage()
  collectProblems(page, role, problems)
  await page.goto(`${APP}${path}`)
  await signInAs(page, role)
  await page.waitForTimeout(1500)
  // Other trips may exist (a re-used stack); always work in the seeded one.
  await switchTrip(page, (await getDoc(`trips/${TRIP}`)).title)
  pages.push({ role, page })
  return { page, context }
}
const go = async (page, path) => { await page.goto(`${APP}${path}`); await page.waitForTimeout(1500) }
const sheet = page => page.locator('[role="dialog"]').last()
const toasts = page => page.getByRole('status').allTextContents()
async function expectToast(page, re, what) {
  await until(async () => (await toasts(page)).some(t => re.test(t)), `${what} toast ${re}`, 20_000)
}
const ok = m => console.log(`  ✓ ${m}`)

async function openExpenseForm(page, title) {
  await page.getByRole('button', { name: `顯示 ${title} 的詳細資料` }).click()
  await sheet(page).getByRole('button', { name: '編輯', exact: true }).click()
  await sheet(page).getByPlaceholder('例：壽司大 築地').waitFor()
}
async function addExpense(page, title, amount = 1200) {
  await page.getByRole('button', { name: /新增費用/ }).first().click()
  const d = sheet(page)
  await d.getByPlaceholder('例：壽司大 築地').fill(title)
  await d.getByPlaceholder('0').first().fill(String(amount))
  await d.locator('button', { hasText: '新增費用' }).last().click()
}

// ─── Scenarios ────────────────────────────────────────────────────

async function staleExpenseEdit(owner, editor) {
  const title = `CAS 午餐 ${Date.now() % 100000}`
  await go(editor, '/expense')
  await addExpense(editor, title)
  const created = await until(() => findDoc('expenses', title), 'expense created')

  await go(owner, '/expense')
  await owner.getByRole('button', { name: `顯示 ${title} 的詳細資料` }).waitFor()
  await openExpenseForm(owner, title)                      // owner's form holds the open-time version

  await openExpenseForm(editor, title)
  await sheet(editor).getByPlaceholder('例：壽司大 築地').fill(`${title} 改`)
  await sheet(editor).getByRole('button', { name: '儲存變更' }).click()
  await until(async () => (await findDoc('expenses', `${title} 改`)), 'editor rename stored')

  await sheet(owner).getByPlaceholder('備註等').fill('owner 的備註')
  await sheet(owner).getByRole('button', { name: '儲存變更' }).click()
  await expectToast(owner, /已被其他成員修改/, 'stale expense save')
  const stored = (await listDocs('expenses')).find(e => e.id === created.id)
  assert.equal(stored.title, `${title} 改`, 'the newer save survives')
  assert.ok(!stored.note, `stale form must not write its note (got ${JSON.stringify(stored.note)})`)
  ok('stale expense form → 409 toast; the other member\'s newer save is kept')
}

async function stalePlanningEdit(owner, editor) {
  const title = `準備 CAS ${Date.now() % 100000}`
  await go(editor, '/planning')
  await editor.getByRole('button', { name: /^新增(項目)?$/ }).first().click()
  await sheet(editor).getByPlaceholder('例如：護照、充電器、換匯').fill(title)
  await sheet(editor).getByRole('button', { name: '新增', exact: true }).click()
  const created = await until(() => findDoc('planning', title), 'plan item created')

  await go(owner, '/planning')
  await owner.getByText(title, { exact: true }).first().click()
  await sheet(owner).getByPlaceholder('數量、尺寸或補充說明').waitFor()

  await editor.getByText(title, { exact: true }).first().click()
  await sheet(editor).getByPlaceholder('例如：護照、充電器、換匯').fill(`${title} 改`)
  await sheet(editor).getByRole('button', { name: '儲存變更' }).click()
  await until(async () => (await listDocs('planning')).find(p => p.id === created.id)?.title === `${title} 改`, 'editor rename stored')

  await sheet(owner).getByPlaceholder('數量、尺寸或補充說明').fill('兩個')
  await sheet(owner).getByRole('button', { name: '儲存變更' }).click()
  const stored = await until(async () => {
    const p = (await listDocs('planning')).find(x => x.id === created.id)
    return p?.note === '兩個' && p
  }, 'owner note stored')
  assert.equal(stored.title, `${title} 改`, 'owner\'s stale title must not overwrite the editor\'s rename')
  ok('stale planning form only writes the field it changed; the concurrent rename survives')
}

async function staleTripEdit(ownerA, ownerB) {
  const trip = await getDoc(`trips/${TRIP}`)
  const openEdit = async page => {
    await go(page, '/schedule')
    await page.getByRole('heading', { level: 1, name: trip.title }).locator('xpath=ancestor::button[1]').click()
    await sheet(page).getByPlaceholder('例：東京五日間').waitFor()
  }
  await openEdit(ownerA)
  await openEdit(ownerB)
  const dest = `大阪 ${Date.now() % 1000}`
  await sheet(ownerB).getByPlaceholder('例：東京 · 淺草 · 新宿').fill(dest)
  await sheet(ownerB).getByRole('button', { name: '儲存變更' }).click()
  await until(async () => (await getDoc(`trips/${TRIP}`)).destination === dest, 'device B destination stored')

  const title = `${trip.title} *`
  await sheet(ownerA).getByPlaceholder('例：東京五日間').fill(title)
  await sheet(ownerA).getByRole('button', { name: '儲存變更' }).click()
  const stored = await until(async () => { const t = await getDoc(`trips/${TRIP}`); return t.title === title && t }, 'device A title stored')
  assert.equal(stored.destination, dest, 'device A\'s stale destination must not overwrite device B\'s save')
  await putDoc(`trips/${TRIP}`, { title: s(trip.title), destination: s(trip.destination) })
  ok('stale trip-edit form only writes the field it changed')
}

async function expenseCap(editor) {
  const counterPath = `trips/${TRIP}/_counters/expenses`
  const before = await getDoc(counterPath)
  await putDoc(counterPath, { count: { integerValue: '500' } })
  const title = `上限 ${Date.now() % 100000}`
  await go(editor, '/expense')
  await addExpense(editor, title)
  await expectToast(editor, /已達上限/, 'expense cap')
  assert.equal(await findDoc('expenses', title), undefined, 'no expense past the cap')
  await putDoc(counterPath, { count: { integerValue: String(before?.count ?? 0) } })
  ok('expense #501 refused by the Worker with the cap message')
}

async function wishImageRemoval(editor) {
  const title = `心願圖 ${Date.now() % 100000}`
  await go(editor, '/wish')
  await editor.getByRole('button', { name: /新增.*候選項目/ }).first().click()
  const form = editor.locator('[role="dialog"]').filter({ has: editor.getByPlaceholder('例：築地市場、壽司大、淺草寺') })
  await form.getByPlaceholder('例：築地市場、壽司大、淺草寺').fill(title)
  await form.locator('input[type="file"]').first().setInputFiles(PNG)
  const crop = editor.getByRole('dialog', { name: '裁切圖片' })
  const confirm = crop.getByRole('button', { name: '裁切', exact: true })
  await confirm.waitFor()
  await editor.waitForFunction(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.textContent?.trim() === '裁切')
    return b && !b.disabled
  })
  await confirm.dblclick()                                 // double confirm must deliver once
  await crop.waitFor({ state: 'detached' })
  await form.getByRole('button', { name: '新增', exact: true }).click()
  const created = await until(async () => { const w = await findDoc('wishes', title); return w?.image?.path && w }, 'wish with image stored', 45_000)

  await editor.getByRole('button', { name: `查看 ${title} 的詳細資料` }).click()
  await sheet(editor).getByRole('button', { name: '編輯', exact: true }).click()
  await sheet(editor).getByRole('button', { name: '刪除圖片' }).click()
  await sheet(editor).getByRole('button', { name: '儲存變更' }).click()
  await until(async () => { const w = (await listDocs('wishes')).find(x => x.id === created.id); return w && !w.image }, 'wish image removed')
  ok('wish image added (crop double-confirm) then removed through the Worker')
}

async function bookingAttachmentRemoval(owner, editor) {
  const title = `附件訂單 ${Date.now() % 100000}`
  await go(editor, '/bookings')
  await editor.getByRole('button', { name: '新增訂單' }).first().click()
  const d = sheet(editor)
  await d.getByRole('button', { name: '其他', exact: true }).click()
  await d.getByPlaceholder('例如：當地行程預約').fill(title)
  await d.locator('input[accept="image/*,application/pdf"]').setInputFiles(PNG)
  await d.getByRole('button', { name: '手動新增訂單' }).click()
  const created = await until(async () => { const b = await findDoc('bookings', title); return b?.document?.filePath && b }, 'booking with document stored', 45_000)

  const openEdit = async page => {
    await page.getByRole('button', { name: new RegExp(`^顯示 .*${title}.* 的詳細`) }).click()
    await sheet(page).getByRole('button', { name: '編輯', exact: true }).click()
    await sheet(page).getByRole('button', { name: '刪除附件' }).waitFor()
  }
  await go(owner, '/bookings')
  await openEdit(owner)                                     // owner's form still shows the document
  await openEdit(editor)
  await sheet(editor).getByRole('button', { name: '刪除附件' }).click()
  await sheet(editor).getByRole('button', { name: '儲存變更' }).click()
  await until(async () => { const b = (await listDocs('bookings')).find(x => x.id === created.id); return b && !b.document }, 'document removed')

  // The owner's stale form also removes it: the Worker sees the path already gone → 409, nothing else changes.
  await sheet(owner).getByRole('button', { name: '刪除附件' }).click()
  await sheet(owner).getByPlaceholder('ABC123').fill('STALE1').catch(() => {})
  await sheet(owner).getByRole('button', { name: '儲存變更' }).click()
  await until(async () => (await toasts(owner)).length > 0, 'stale removal feedback', 20_000)
  console.log(`    (stale removal toast: ${JSON.stringify(await toasts(owner))})`)
  const after = (await listDocs('bookings')).find(x => x.id === created.id)
  assert.notEqual(after.confirmationNumber, 'STALE1', 'stale attachment save must be refused as a whole')
  ok('booking document removed through the Worker; a stale second removal is refused')
}

const TRIP_B = 'dev-integrity-trip-b'
async function seedTripB() {
  const members = ['dev-owner']
  await putDoc(`trips/${TRIP_B}`, {
    title: s('第二趟 B'), destination: s('Osaka'), icon: s('✈️'), currency: s('JPY'), defaultCountryCode: s('JP'),
    startDate: { timestampValue: '2026-08-01T00:00:00Z' }, endDate: { timestampValue: '2026-08-02T00:00:00Z' },
    ownerId: s('dev-owner'), memberIds: { arrayValue: { values: members.map(s) } },
    wishVotingDeadlineAt: { nullValue: null }, wishVotingDeadlineNotifiedAt: { nullValue: null }, createdAt: ts(), updatedAt: ts(),
  })
  await putDoc(`trips/${TRIP_B}/members/dev-owner`, {
    tripId: s(TRIP_B), userId: s('dev-owner'), displayName: s('DEV owner'), role: s('owner'), joinedAt: ts(),
    memberIds: { arrayValue: { values: members.map(s) } },
  })
}
async function switchTrip(page, title) {
  await page.getByRole('navigation', { name: '主要導覽' }).getByRole('button', { name: /行程$/ }).first().click()
  const current = page.getByRole('button', { name: /^目前旅程：/ })
  if ((await current.getAttribute('aria-label'))?.startsWith(`目前旅程：${title}，`)) return
  await current.click()
  await page.getByText(title, { exact: true }).last().click()
  await page.waitForTimeout(800)
}
async function goTab(page, label) {
  await page.getByRole('navigation', { name: '主要導覽' }).getByRole('button', { name: new RegExp(`${label}$`) }).first().click()
  await page.waitForTimeout(800)
}

// Text-only booking create: client SDK write under the default 'online'
// networkMode, so offline it is a PAUSED TanStack mutation (not an SDK-queued
// write). Expense creation can't be used: it is blocked offline by design
// (the ledger needs a server-confirmed snapshot).
async function addBookingText(page, title) {
  await page.getByRole('button', { name: '新增訂單' }).first().click()
  const d = sheet(page)
  await d.getByRole('button', { name: '其他', exact: true }).click()
  await d.getByPlaceholder('例如：當地行程預約').fill(title)
  await d.getByRole('button', { name: '手動新增訂單' }).click()
}

async function pausedWriteKeepsItsTrip() {
  await seedTripB()
  const { page, context } = await as('owner')
  const tripA = (await getDoc(`trips/${TRIP}`)).title
  for (const tab of ['訂單', '帳戶', '行程']) await goTab(page, tab)   // warm the lazy route chunks before going offline
  await goTab(page, '訂單')

  const title = `離線訂單 ${Date.now() % 100000}`
  await context.setOffline(true)
  await addBookingText(page, title)
  await page.getByText(title).first().waitFor()
  // Re-target while the write is paused WITHOUT leaving the page: a tapped
  // notification for trip B on the same route keeps BookingsPage mounted, so
  // its hook re-renders with trip B — the case where TanStack hands the paused
  // mutation the newest options. (Switching via the schedule tab would unmount
  // the page and could not catch the bug.)
  await page.evaluate(tripId => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
    data: { type: 'NOTIFICATION_OPEN', scope: 'trip', route: '/bookings', tripId, targetUid: 'dev-owner' },
  })), TRIP_B)
  await until(async () => !(await page.getByText(title).count()), 'bookings page now shows trip B', 15_000)
  assert.ok(page.url().endsWith('/bookings'), 'still on the bookings page')
  await context.setOffline(false)

  await until(() => findDoc('bookings', title, TRIP), 'paused booking lands in trip A', 45_000)
  await page.waitForTimeout(2000)
  assert.equal(await findDoc('bookings', title, TRIP_B), undefined, 'nothing written into trip B')
  ok('booking paused offline still lands in the trip it was made in after switching trips')

  // Account change while paused: sign out, come back online → refused, nothing stored.
  await switchTrip(page, tripA)
  await goTab(page, '訂單')
  const orphan = `登出後 ${Date.now() % 100000}`
  await context.setOffline(true)
  await addBookingText(page, orphan)
  await page.getByText(orphan).first().waitFor()
  await goTab(page, '帳戶')
  await page.getByRole('button', { name: '登出' }).first().click()
  await page.getByRole('button', { name: '登出' }).last().click().catch(() => {})   // confirm step, if any
  await page.waitForTimeout(1000)
  await context.setOffline(false)
  await expectToast(page, /帳號已切換/, 'paused write after sign-out')
  await page.waitForTimeout(3000)
  assert.equal(await findDoc('bookings', orphan, TRIP), undefined, 'refused write must not be stored')
  ok('paused write after sign-out is refused, not written')
  await context.close()
}

async function idToken(email) {
  const r = await fetch(`${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: DEV_PASSWORD, returnSecureToken: true }),
  })
  return (await r.json()).idToken
}
async function workerCall(token, path, body) {
  const r = await fetch(`${WORKER}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}`, Origin: APP },
    body: JSON.stringify(body),
  })
  return { status: r.status, text: await r.text() }
}

async function deleteVsOwnerTransfer() {
  const token = await idToken('dev-owner@localhost.test')
  const members = ['dev-owner', 'dev-editor']
  // /cascade-trip-delete allows 2 per minute: space the rounds so each one really races.
  const OFFSETS = [0, 0, 10]
  for (const [i, offset] of OFFSETS.entries()) {
    if (i > 0) await new Promise(r => setTimeout(r, 31_000))
    const id = `race-${Date.now()}-${i}`
    await putDoc(`trips/${id}`, {
      title: s(`race ${i}`), destination: s('Tokyo'), icon: s('✈️'), currency: s('JPY'), defaultCountryCode: s('JP'),
      startDate: { timestampValue: '2026-07-15T00:00:00Z' }, endDate: { timestampValue: '2026-07-16T00:00:00Z' },
      ownerId: s('dev-owner'), memberIds: { arrayValue: { values: members.map(s) } },
      wishVotingDeadlineAt: { nullValue: null }, wishVotingDeadlineNotifiedAt: { nullValue: null }, createdAt: ts(), updatedAt: ts(),
    })
    for (const [uid, role] of [['dev-owner', 'owner'], ['dev-editor', 'editor']]) {
      await putDoc(`trips/${id}/members/${uid}`, {
        tripId: s(id), userId: s(uid), displayName: s(uid), role: s(role), joinedAt: ts(), memberIds: { arrayValue: { values: members.map(s) } },
      })
    }
    const [transfer, del] = await Promise.all([
      workerCall(token, '/owner-transfer', { tripId: id, targetUid: 'dev-editor' }),
      new Promise(r => setTimeout(r, offset)).then(() => workerCall(token, '/cascade-trip-delete', { tripId: id })),
    ])
    const trip = await getDoc(`trips/${id}`)
    console.log(`    round ${i} (+${offset}ms): transfer=${transfer.status} delete=${del.status} → ${trip ? `owner=${trip.ownerId}` : 'deleted'}`)
    assert.ok(!(transfer.status === 200 && del.status === 200), 'both succeeded: the old owner deleted the new owner trip')
    if (transfer.status === 200) assert.ok(trip?.ownerId === 'dev-editor' && !trip.deletingAt, 'transfer won: trip intact under the new owner')
    else if (del.status === 200) assert.equal(trip, null, 'delete won: trip gone')
    else assert.ok(trip?.ownerId === 'dev-owner' && !trip.deletingAt, `both refused: trip untouched (${transfer.text} / ${del.text})`)
  }
  ok('trip delete racing an owner transfer never deletes the new owner trip')
}

async function run() {
  browser = await launchChromium()
  const owner  = (await as('owner')).page
  const editor = (await as('editor')).page
  const owner2 = (await as('owner')).page
  const scenarios = [
    ['stale expense edit',            () => staleExpenseEdit(owner, editor)],
    ['stale planning edit',           () => stalePlanningEdit(owner, editor)],
    ['stale trip edit',               () => staleTripEdit(owner, owner2)],
    ['expense cap',                   () => expenseCap(editor)],
    ['wish image removal',            () => wishImageRemoval(editor)],
    ['booking attachment removal',    () => bookingAttachmentRemoval(owner, editor)],
    ['paused write keeps its scope',  () => pausedWriteKeepsItsTrip()],
    ['trip delete vs owner transfer', () => deleteVsOwnerTransfer()],
  ]
  const only = process.env.E2E_ONLY
  const failures = []
  for (const [name, fn] of scenarios) {
    if (only && !name.includes(only)) continue
    console.log(`\n▶ ${name}`)
    try { await fn() } catch (e) {
      failures.push(name)
      console.error(`  ✗ ${e?.message ?? e}`)
      for (const [i, { role, page }] of pages.entries()) {
        await page.screenshot({ path: join(OUT, `failure-${name.replace(/\W+/g, '-')}-${i}-${role}.png`), fullPage: true }).catch(() => {})
      }
    }
  }
  if (failures.length) throw new Error(`failed: ${failures.join(', ')}`)
}

mkdirSync(OUT, { recursive: true })
let failed = false
try {
  if (!EXTERNAL) {
    await seed()
    start('worker', 'npm', ['run', 'dev:emulator'], { cwd: join(ROOT, 'workers/ocr') })
    start('vite', 'npx', ['vite', '--host', '127.0.0.1', '--port', '5199', '--strictPort', '--mode', 'emulator'], { env: { ...process.env, ...APP_ENV } })
    // A cold wrangler start (first build) can exceed the 90s default.
    await waitFor(`${WORKER}/expense-create`, { method: 'OPTIONS', headers: { Origin: APP } }, 180_000)
    await waitFor(APP, {}, 180_000)
  }
  await run()
  console.log('\nAll integrity scenarios passed.')
} catch (e) {
  failed = true
  console.error('\n✗', e?.message ?? e)
  if (problems.length) console.error(problems.slice(0, 30).join('\n'))
} finally {
  await browser?.close().catch(() => {})
  if (!EXTERNAL) stopAll()
}
process.exit(failed ? 1 : 0)
