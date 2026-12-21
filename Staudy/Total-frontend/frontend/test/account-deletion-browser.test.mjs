import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { tabApi } from './tab-api.mjs'
import { writeControlledClock } from './controlled-clock.mjs'

const origin = process.env.STAUDY_TEST_WEB_URL
const clock = process.env.STAUDY_TEST_ACCOUNT_CLOCK_FILE
const adminAccount = process.env.STAUDY_TEST_ADMIN_ACCOUNT
const initial = process.env.STAUDY_TEST_INITIAL_PASSWORD
const adminPassword = process.env.STAUDY_TEST_ADMIN_CHANGED_PASSWORD
const gates = process.env.STAUDY_TEST_ACCOUNT_MODEL_GATE
const journal = process.env.STAUDY_TEST_ACCOUNT_JOURNAL
const archive = process.env.STAUDY_TEST_ACCOUNT_ARCHIVE
const evidence = process.env.STAUDY_TEST_EVIDENCE_DIR
const password = 'Browser!DeleteLearner9'
const heading = (page, name) => page.getByRole('heading', { name, exact: true })
const link = (page, name) => page.getByRole('link', { name, exact: true })
const button = (page, name) => page.getByRole('button', { name, exact: true })
const endpoint = name => `${origin}/api/v1${name}`
const unavailable = '账号已被删除，无法继续使用'

async function data(response, expected = 200) {
  assert.equal(response.status(), expected, await response.text())
  if (expected === 204) return
  const body = await response.json()
  return expected < 400 ? body.data : body.error
}

const current = async page => data(await tabApi(page).get(endpoint('/auth/session')))

async function api(page, method, path, payload, expected, extra = {}) {
  const headers = { ...extra }
  if (method !== 'GET') {
    headers['X-CSRF-TOKEN'] = (await current(page)).csrfToken
    headers['Idempotency-Key'] = crypto.randomUUID()
  }
  return data(await tabApi(page).fetch(endpoint(path), { method, headers, ...payload }), expected)
}

async function login(page, name, credential) {
  await page.getByLabel('账号', { exact: true }).fill(name)
  await page.getByLabel('密码', { exact: true }).fill(credential)
  await button(page, '登录').click()
}

async function openLearner(page, name) {
  await page.goto(`${origin}/login`)
  await login(page, name, password)
  await link(page, '暂不配置').click()
  await page.waitForURL('**/home')
}

async function register(admin, page, account) {
  const { code } = await api(admin, 'POST', '/admin/invitations', {}, 201)
  await page.goto(`${origin}/login`)
  return (await api(page, 'POST', '/auth/register', { data: {
    account, invitationCode: code, password, passwordConfirmation: password,
  } }, 201)).user
}

async function waitForFile(path) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await stat(path).catch(() => null)) return
    await setTimeout(45)
  }
  assert.fail('The controlled model gate did not reach the expected point')
}

async function capture(page, label) {
  if (evidence) await page.screenshot({ path: join(evidence, `stage2-${label}.png`) })
}

async function studyInFlight(page, run) {
  const name = `Deletion study ${run}`
  const draft = await api(page, 'POST', '/upload-batches', { data: { name } }, 201)
  const location = `/upload-batches/${draft.id}`
  const file = await api(page, 'POST', location + '/files', { multipart: { file: {
    name: 'deleted-user-original.txt', mimeType: 'text/plain',
    buffer: Buffer.from('A synthetic index supports controlled account deletion verification.'),
  } } }, 202)
  for (let attempt = 0; ; attempt++) {
    const batch = await api(page, 'GET', location, {})
    if (batch.files[0].status === 'READY') break
    assert.ok(attempt < 100)
    await setTimeout(75)
  }
  const study = await api(page, 'POST', '/tests', { data: { name, batchId: draft.id, fileIds: [file.id] } }, 201)
  await api(page, 'PUT', '/models/consents/OPENAI', { data: {
    consentVersion: 'optimization-1', accepted: true,
  } })
  return api(page, 'POST', `/tests/${study.id}/rounds`, { data: {
    provider: 'OPENAI', model: `fixture-delete-wait-${run}`,
  } }, 202, { 'X-Model-Api-Key': 'synthetic-account-test-model' })
}

test('U3-A07 and U3-A09 delete an account through formal Vue and revoke all target sessions', {
  timeout: 110_000,
}, async t => {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.match(archive ?? '', /^u3-stage(?:2|6)-/)
  assert.ok(gates && journal && clock && adminAccount && initial && adminPassword)
  const marker = join(journal, '.staudy-archive-id')
  const previousMarker = await readFile(marker)
  assert.equal(previousMarker.toString().replace(/^\uFEFF/, '').trim(), archive)
  const run = crypto.randomUUID().slice(0, 8)
  const gate = join(gates, run)
  await mkdir(gate)

  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const secondDevice = await browser.newContext({ viewport: { width: 390, height: 844 } })
  try {
    await writeControlledClock(clock, new Date().toISOString())
    const [admin, a, b, aSameDevice, another] = await Promise.all(Array.from({ length: 5 }, () => desktop.newPage()))
    const aOtherDevice = await secondDevice.newPage()
    for (const page of [admin, a, b, aSameDevice, aOtherDevice, another]) page.setDefaultTimeout(9000)
    await admin.goto(`${origin}/login`)
    await login(admin, adminAccount, adminPassword)
    const badCredential = admin.getByText('账号或密码不正确。', { exact: true })
    await heading(admin, '账号管理').or(badCredential).waitFor()
    if (await badCredential.isVisible()) {
      await login(admin, adminAccount, initial)
      await heading(admin, '修改密码').waitFor()
      await admin.getByLabel('新密码', { exact: true }).fill(adminPassword)
      await admin.getByLabel('确认新密码', { exact: true }).fill(adminPassword)
      await button(admin, '保存新密码').click()
    }
    await heading(admin, '账号管理').waitFor()

    const target = await register(admin, a, `Delete.A.${run}`)
    const retained = await register(admin, b, `Delete.B.${run}`)
    const uncertain = await register(admin, another, `Delete.C.${run}`)
    await Promise.all([openLearner(a, target.account), openLearner(aOtherDevice, target.account),
      openLearner(aSameDevice, target.account), openLearner(b, retained.account)])
    assert.ok((await secondDevice.cookies()).length > 0)
    const distinct = await Promise.all([a, aOtherDevice, aSameDevice].map(page =>
      page.evaluate(() => sessionStorage.getItem('staudy:tab-context'))))
    assert.equal(new Set(distinct).size, 3)

    await admin.reload()
    const row = admin.getByRole('listitem').filter({ hasText: target.account })
    const protectedRow = admin.getByRole('listitem').filter({ hasText: '管理员 · 受保护' })
    assert.equal(await button(protectedRow, '删除账号').count(), 0)
    const deletions = []
    admin.on('request', request => { if (request.method() === 'DELETE') deletions.push(request.url()) })
    await button(row, '删除账号').click()
    const dialog = admin.getByRole('dialog')
    await heading(dialog, `删除 ${target.account}？`).waitFor()
    await dialog.getByText('目标账号', { exact: true }).waitFor()
    await capture(admin, 'desktop-confirm')
    await button(dialog, '取消').click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(deletions, [])
    assert.equal((await current(a)).user.id, target.id)

    const started = await studyInFlight(a, run)
    assert.ok(started.jobId)
    await waitForFile(join(gate, 'entered'))
    await admin.setViewportSize({ width: 390, height: 844 })
    await writeFile(marker, 'unavailable-isolated-volume')
    await button(row, '删除账号').click()
    const targetUrl = endpoint(`/admin/users/${target.id}`)
    const pending = admin.waitForResponse(response => response.url() === targetUrl && response.request().method() === 'DELETE')
    await button(dialog, '确认删除').click()
    const failed = await pending
    assert.equal((await data(failed, 503)).code, 'DELETE_PENDING_PERSISTENCE')
    await button(dialog, '重试补写').waitFor()
    assert.equal(await button(row, '重置密码').isDisabled(), true)
    await capture(admin, 'narrow-journal-retry')

    assert.equal((await data(await tabApi(aSameDevice).get(endpoint('/tests')), 401)).code, 'ACCOUNT_UNAVAILABLE')
    await link(a, '用户反馈').click()
    await a.waitForURL('**/login')
    await a.getByRole('alert').filter({ hasText: unavailable }).waitFor()
    const sessionRefresh = aOtherDevice.waitForResponse(response => response.url() === endpoint('/auth/session'))
    await aOtherDevice.reload()
    assert.equal((await sessionRefresh).headers()['x-account-unavailable'], '1')
    await aOtherDevice.getByRole('alert').filter({ hasText: unavailable }).waitFor()
    await capture(aOtherDevice, 'narrow-revoked')
    assert.equal((await current(b)).user.id, retained.id)

    await writeFile(marker, previousMarker)
    await writeFile(join(gate, 'resume'), '')
    await waitForFile(join(gate, 'released'))
    const retry = admin.waitForResponse(response => response.url() === targetUrl && response.request().method() === 'DELETE')
    await button(dialog, '重试补写').click()
    const accepted = await retry
    const deleted = await data(accepted)
    assert.equal(deleted.accountStatus, 'DELETED')
    await admin.getByText('账号已删除', { exact: true }).waitFor()
    assert.equal(await button(row, '删除账号').isDisabled(), true)
    assert.equal(await button(row, '重置密码').isDisabled(), true)
    assert.equal(await row.locator('time').getAttribute('datetime'), deleted.deletedAt)
    assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await capture(admin, 'narrow-deleted')
    assert.deepEqual(await api(admin, 'DELETE', `/admin/users/${target.id}`, {}), deleted)
    assert.equal((await api(admin, 'POST', `/admin/users/${target.id}/reset-password`, { data: {
      temporaryPassword: 'Reset!ShouldFail9',
    } }, 409)).code, 'ACCOUNT_DELETED')
    await login(a, target.account, password)
    await a.getByRole('alert').filter({ hasText: unavailable }).waitFor()
    await login(a, target.account, 'Browser!Wrong9')
    await a.getByText('账号或密码不正确。', { exact: true }).waitFor()

    const lostUrl = endpoint(`/admin/users/${uncertain.id}`)
    let lost
    await admin.route(lostUrl, async route => {
      const response = await route.fetch()
      lost = { deletion: await data(response), requestId: response.headers()['x-request-id'] }
      await route.abort()
    }, { times: 1 })
    const lostRow = admin.getByRole('listitem').filter({ hasText: uncertain.account })
    await button(lostRow, '删除账号').click()
    await button(dialog, '确认删除').click()
    await dialog.getByRole('alert').waitFor()
    const resent = admin.waitForResponse(response => response.url() === lostUrl && response.request().method() === 'DELETE')
    await button(dialog, '确认删除').click()
    assert.deepEqual(await data(await resent), lost.deletion)
    assert.equal((await current(b)).user.id, retained.id)
    assert.equal((await current(admin)).user.role, 'ADMIN')
    t.diagnostic(`journal failure / successful retry / lost response request IDs: ${failed.headers()['x-request-id']}, ${accepted.headers()['x-request-id']}, ${lost.requestId}`)
    t.diagnostic(`paused generation job ${started.jobId}; deletion confirmed at ${deleted.deletedAt}`)
  } finally {
    await writeFile(marker, previousMarker)
    await writeFile(join(gate, 'resume'), '')
    await browser.close()
  }
})
