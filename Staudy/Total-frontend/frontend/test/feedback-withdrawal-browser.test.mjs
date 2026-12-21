import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { tabApi } from './tab-api.mjs'
import { writeControlledClock } from './controlled-clock.mjs'

const origin = process.env.STAUDY_TEST_WEB_URL
const evidence = process.env.STAUDY_TEST_EVIDENCE_DIR
const restart = process.env.STAUDY_TEST_FEEDBACK_RESTART === '1'
const password = 'Browser!Withdrawal9'
const model = { provider: 'OPENAI', model: 'fixture-study' }
const modelHeaders = { 'X-Model-Api-Key': 'synthetic-withdrawal-model-key' }
const placeholder = '反馈已由用户撤回'
const endpoint = path => `${origin}/api/v1${path}`
const button = (page, name) => page.getByRole('button', { name, exact: true })
const heading = (page, name) => page.getByRole('heading', { name, exact: true })
const history = page => page.getByRole('region', { name: '我的反馈' })
const row = (page, content) => history(page).getByRole('listitem').filter({ hasText: content })
const confirm = page => page.getByRole('dialog', { name: '撤回这条反馈？' })
const withdrawPath = id => `/feedback/${id}/withdraw`

async function data(response, expected = 200) {
  assert.equal(response.status(), expected, await response.text())
  const envelope = await response.json()
  return expected < 400 ? envelope.data : envelope.error
}

async function api(page, method, path, options = {}, expected = 200) {
  const headers = { ...options.headers }
  if (method !== 'GET') {
    headers['X-CSRF-TOKEN'] ??= (await data(await tabApi(page).get(endpoint('/auth/session')))).csrfToken
    headers['Idempotency-Key'] ??= crypto.randomUUID()
  }
  return data(await tabApi(page).fetch(endpoint(path), { ...options, method, headers }), expected)
}

function waitWrite(page, path) {
  return page.waitForResponse(response => response.url() === endpoint(path) && response.request().method() === 'POST')
}

async function until(read, accept) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = await read()
    if (accept(value)) return value
    await setTimeout(75)
  }
  assert.fail('Expected backend state was not reached')
}

async function capture(page, label) {
  if (evidence) await page.screenshot({ path: join(evidence, `stage4-${label}.png`) })
}

async function login(page, account, secret = password) {
  await heading(page, '登录').waitFor()
  await page.getByLabel('账号', { exact: true }).fill(account)
  await page.getByLabel('密码', { exact: true }).fill(secret)
  await button(page, '登录').click()
}

async function loginAdmin(page) {
  const account = process.env.STAUDY_TEST_ADMIN_ACCOUNT
  const changed = process.env.STAUDY_TEST_ADMIN_CHANGED_PASSWORD
  await page.goto(`${origin}/login`)
  await login(page, account, changed)
  const wrong = page.getByText('账号或密码不正确。', { exact: true })
  await heading(page, '账号管理').or(wrong).waitFor()
  if (await wrong.isVisible()) {
    await login(page, account, process.env.STAUDY_TEST_INITIAL_PASSWORD)
    await heading(page, '修改密码').waitFor()
    await page.getByLabel('新密码', { exact: true }).fill(changed)
    await page.getByLabel('确认新密码', { exact: true }).fill(changed)
    await button(page, '保存新密码').click()
  }
  await heading(page, '账号管理').waitFor()
}

async function register(admin, page, account) {
  const { code } = await api(admin, 'POST', '/admin/invitations', {}, 201)
  await page.goto(`${origin}/login`)
  return api(page, 'POST', '/auth/register', { data: {
    account, invitationCode: code, password, passwordConfirmation: password,
  } }, 201)
}

async function feedbackPage(page) {
  await page.goto(`${origin}/feedback`)
  await history(page).waitFor()
}

async function studyForReport(page, name) {
  const { id: batchId } = await api(page, 'POST', '/upload-batches', { data: { name } }, 201)
  const path = `/upload-batches/${batchId}`
  const file = await api(page, 'POST', path + '/files', { multipart: { file: {
    name: 'withdrawal-source.txt', mimeType: 'text/plain',
    buffer: Buffer.from('Synthetic notes on a transaction and its index.'),
  } } }, 202)
  await until(() => api(page, 'GET', path), batch => batch.files[0]?.status === 'READY')
  const study = await api(page, 'POST', '/tests', { data: { name, batchId, fileIds: [file.id] } }, 201)
  await api(page, 'PUT', '/models/consents/OPENAI', { data: { consentVersion: 'optimization-1', accepted: true } })
  const begun = await api(page, 'POST', `/tests/${study.id}/rounds`, {
    headers: modelHeaders, data: { ...model, mode: 'SUBJECTIVE_ONLY', subjectiveCount: 2 },
  }, 202)
  const roundPath = `/rounds/${begun.round.id}`
  const ready = await until(() => api(page, 'GET', roundPath), round => round.state === 'ANSWERING')
  const activated = await api(page, 'POST', roundPath + '/activate', {
    data: { position: ready.currentPosition, progressVersion: ready.progressVersion },
  })
  await api(page, 'POST', roundPath + '/answers', {
    headers: modelHeaders, data: { itemId: activated.round.question.itemId, kind: 'SUBJECTIVE',
      answerText: 'Synthetic incomplete answer', gradingModel: model },
  }, 202)
  const reviewed = await until(() => api(page, 'GET', roundPath), round => round.state === 'REVIEWING')
  return { study, questionId: reviewed.question.questionId }
}

function verifyRecord(entry, submitted, withdrawal, resourceState) {
  assert.equal(entry.id, submitted.id)
  assert.equal(entry.createdAt, submitted.createdAt)
  assert.equal(entry.status, 'WITHDRAWN')
  assert.equal(entry.withdrawnAt, withdrawal.withdrawnAt)
  assert.ok(entry.withdrawnAt >= entry.createdAt)
  assert.equal(entry.content, placeholder)
  if (resourceState) {
    assert.equal(entry.questionReport.resourceState, resourceState)
    assert.equal(entry.questionReport.description, null)
    assert.equal(entry.questionReport.originalPosition, 1)
  } else {
    assert.equal(entry.questionReport, null)
  }
}

async function openBrowser() {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  return chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
}

if (!restart) test('U3-A04 withdrawal through Vue on desktop and 390 px', { timeout: 145000 }, async t => {
  const browser = await openBrowser()
  try {
    await writeControlledClock(process.env.STAUDY_TEST_ACCOUNT_CLOCK_FILE, new Date().toISOString())
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true })
    const [admin, a, b, mobile] = await Promise.all([desktop.newPage(), desktop.newPage(), desktop.newPage(), phone.newPage()])
    for (const page of [admin, a, b, mobile]) page.setDefaultTimeout(12000)
    await loginAdmin(admin)
    const run = crypto.randomUUID().slice(0, 8)
    const account = `Feedback.A.${run}`
    const another = `Feedback.B.${run}`
    await register(admin, a, account)
    await register(admin, b, another)
    await mobile.goto(`${origin}/login`)
    await Promise.all([login(a, account), login(mobile, account), login(b, another)])
    for (const page of [a, b, mobile]) await page.getByRole('link', { name: '暂不配置' }).click()

    for (let index = 1; index <= 19; index++) {
      await api(a, 'POST', '/feedback', { data: { content: `History ${run} ${index}` } }, 201)
    }
    const { study, questionId } = await studyForReport(a, `Feedback study ${run}`)
    const reportRoute = `/tests/${study.id}/questions/${questionId}/reports`
    const firstBody = { category: 'SOURCE', description: `合成报告正文 ${run}` }
    const removedBody = { category: 'STEM', description: `已删除测试的合成说明 ${run}` }
    await a.goto(`${origin}/learning/${study.id}`)
    await button(a, '报告此题').click()
    const reportForm = a.getByRole('dialog', { name: '报告此题' })
    await reportForm.getByLabel('问题类型（必选）').selectOption(firstBody.category)
    await reportForm.getByLabel('说明（选填）').fill(firstBody.description)
    const reportResponse = waitWrite(a, reportRoute)
    await button(reportForm, '提交报告').click()
    const reportPost = await reportResponse
    const report = await data(reportPost, 201)
    const reportKey = reportPost.request().headers()['idempotency-key']
    const removedReport = await api(a, 'POST', reportRoute, { data: removedBody }, 201)

    await feedbackPage(a)
    const generalBody = { content: `普通合成反馈 ${run}\n保留原提交时间` }
    await a.getByLabel('反馈正文').fill(generalBody.content)
    const generalResponse = waitWrite(a, '/feedback')
    await button(a, '提交反馈').click()
    const generalPost = await generalResponse
    const general = await data(generalPost, 201)
    const generalKey = generalPost.request().headers()['idempotency-key']
    await feedbackPage(mobile)
    await feedbackPage(b)
    await history(b).getByText('暂无已提交的反馈').waitFor()
    const readPage = (page, index) => api(page, 'GET', `/feedback?page=${index}`)
    const preceding = await Promise.all([readPage(a, 1), readPage(a, 2)])
    assert.deepEqual(preceding.map(page => [page.total, page.items.length]), [[22, 20], [22, 2]])
    await history(a).getByText('第 1 / 2 页').waitFor()
    const originalA = row(a, `普通合成反馈 ${run}`)
    const originalB = row(mobile, `普通合成反馈 ${run}`)
    const posted = []
    a.on('request', request => { if (request.url().endsWith('/withdraw')) posted.push(request.url()) })
    await button(originalA, '撤回').click()
    await button(confirm(a), '取消').click()
    await confirm(a).waitFor({ state: 'detached' })
    assert.deepEqual(posted, [])
    assert.equal((await readPage(a, 1)).items.find(item => item.id === general.id).status, 'SUBMITTED')
    assert.equal((await api(b, 'POST', withdrawPath(general.id), {}, 404)).code, 'RESOURCE_NOT_FOUND')
    assert.equal((await api(admin, 'POST', withdrawPath(general.id), {}, 403)).code, 'FORBIDDEN')

    const generalPath = withdrawPath(general.id)
    let lost
    await a.route(endpoint(generalPath), async route => {
      const response = await route.fetch()
      lost = { receipt: await data(response), requestId: response.headers()['x-request-id'] }
      await route.abort()
    }, { times: 1 })
    await button(originalA, '撤回').click()
    await button(originalB, '撤回').tap()
    await capture(mobile, 'mobile-confirm')
    const secondReceipt = waitWrite(mobile, generalPath)
    await Promise.all([button(confirm(a), '确认撤回').click(), button(confirm(mobile), '确认撤回').tap()])
    await button(confirm(a), '重试撤回').waitFor()
    assert.equal(await originalA.locator('.feedback-content').count(), 1)
    const firstWithdrawal = await data(await secondReceipt)
    assert.deepEqual(lost.receipt, firstWithdrawal)
    await history(mobile).getByText('已撤回', { exact: true }).waitFor()
    const retryResponse = waitWrite(a, generalPath)
    await button(confirm(a), '重试撤回').click()
    assert.deepEqual(await data(await retryResponse), firstWithdrawal)
    await history(a).getByText('已撤回', { exact: true }).waitFor()
    assert.equal(await originalA.count(), 0)

    const reportPath = withdrawPath(report.id)
    await a.route(endpoint(reportPath), route => route.fulfill({ status: 503,
      json: { error: { code: 'FIXTURE_UNAVAILABLE', field: null, message: '撤回暂不可用，请重试。' } },
    }), { times: 1 })
    await button(row(a, firstBody.description), '撤回').click()
    await button(confirm(a), '确认撤回').click()
    await confirm(a).getByText('撤回暂不可用，请重试。', { exact: true }).waitFor()
    assert.equal((await readPage(a, 1)).items.find(item => item.id === report.id).status, 'SUBMITTED')
    assert.equal(await row(a, firstBody.description).count(), 1)
    const reportRetry = waitWrite(a, reportPath)
    await button(confirm(a), '重试撤回').click()
    const reportWithdrawn = await data(await reportRetry)
    await confirm(a).waitFor({ state: 'detached' })
    await capture(a, 'desktop-own-withdrawn')
    assert.equal(await history(a).getByText(firstBody.description, { exact: true }).count(), 0)

    assert.deepEqual(await api(a, 'POST', '/feedback', { data: generalBody, headers: { 'Idempotency-Key': generalKey } }, 201), general)
    assert.deepEqual(await api(a, 'POST', reportRoute, { data: firstBody, headers: { 'Idempotency-Key': reportKey } }, 201), report)
    assert.equal((await api(a, 'POST', '/feedback', { data: { content: 'Changed' },
      headers: { 'Idempotency-Key': generalKey } }, 409)).code, 'IDEMPOTENCY_CONFLICT')
    assert.equal((await api(a, 'POST', reportRoute, { data: { ...firstBody, description: 'Changed' },
      headers: { 'Idempotency-Key': reportKey } }, 409)).code, 'IDEMPOTENCY_CONFLICT')

    await admin.goto(`${origin}/admin/feedback`)
    const adminRow = admin.getByRole('listitem').filter({ hasText: account }).filter({ hasText: questionId })
      .filter({ hasText: '已取消（用户撤回）' })
    await adminRow.waitFor()
    assert.equal(await adminRow.getByText(placeholder, { exact: true }).count(), 1)
    assert.equal(await adminRow.locator('time').count(), 2)
    assert.equal(await adminRow.getByText(firstBody.description, { exact: true }).count(), 0)
    assert.equal(await button(adminRow, '撤回').count(), 0)
    await capture(admin, 'desktop-admin-list')
    await button(adminRow, '查看详情').click()
    await heading(admin, account).waitFor()
    await admin.getByText('已取消（用户撤回）', { exact: true }).waitFor()
    await admin.getByText(placeholder, { exact: true }).waitFor()
    assert.equal(await admin.getByText(firstBody.description, { exact: true }).count(), 0)
    await capture(admin, 'desktop-admin-detail')
    await admin.setViewportSize({ width: 390, height: 844 })
    assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await capture(admin, 'mobile-admin-detail')

    const deleted = await api(a, 'DELETE', `/tests/${study.id}`, {}, 202)
    await until(() => api(a, 'GET', `/jobs/${deleted.jobId}`), job => job.status === 'SUCCEEDED')
    assert.equal((await api(a, 'POST', reportRoute, { data: firstBody, headers: { 'Idempotency-Key': reportKey } }, 404)).code,
      'RESOURCE_NOT_FOUND')
    await mobile.reload()
    const retained = row(mobile, removedBody.description)
    await retained.getByText('原测试已删除', { exact: true }).waitFor()
    assert.equal(await retained.getByRole('link').count(), 0)
    const persisted = waitWrite(mobile, withdrawPath(removedReport.id))
    await button(retained, '撤回').tap()
    await button(confirm(mobile), '确认撤回').tap()
    const removedReceipt = await data(await persisted)
    await confirm(mobile).waitFor({ state: 'detached' })
    assert.equal(await row(mobile, removedBody.description).count(), 0)
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await capture(mobile, 'mobile-deleted-source')
    const current = await Promise.all([readPage(a, 1), readPage(a, 2)])
    assert.deepEqual(current.map(page => [page.total, page.items.map(item => item.id)]),
      preceding.map(page => [page.total, page.items.map(item => item.id)]))
    await button(history(mobile), '下一页').tap()
    await history(mobile).getByText('第 2 / 2 页').waitFor()
    assert.equal(await history(mobile).locator('.feedback-content').count(), 2)

    const trace = { account, records: [[general, firstWithdrawal, null], [report, reportWithdrawn, 'DELETED'],
      [removedReport, removedReceipt, 'DELETED']] }
    for (const [submitted, withdrawal, resourceState] of trace.records) {
      verifyRecord(current[0].items.find(item => item.id === submitted.id), submitted, withdrawal, resourceState)
      verifyRecord(await api(admin, 'GET', `/admin/feedback/${submitted.id}`), submitted, withdrawal, resourceState)
    }
    if (evidence) await writeFile(join(evidence, 'feedback-restart-case.json'), JSON.stringify(trace))
    t.diagnostic(`General submission ${generalPost.headers()['x-request-id']}; committed/lost withdrawal ${lost.requestId}`)
    t.diagnostic(`Report submission ${reportPost.headers()['x-request-id']}; deleted-source withdrawal ${(await persisted).headers()['x-request-id']}`)
  } finally {
    await browser.close()
  }
})

if (restart) test('U3-N17 and U3-A10 feedback remains withdrawn after FastAPI restart', { timeout: 50000 }, async () => {
  const trace = JSON.parse(await readFile(join(evidence, 'feedback-restart-case.json'), 'utf-8'))
  const browser = await openBrowser()
  try {
    const [owner, admin] = await Promise.all([browser.newPage({ viewport: { width: 390, height: 844 } }),
      browser.newPage({ viewport: { width: 1440, height: 900 } })])
    owner.setDefaultTimeout(9000)
    admin.setDefaultTimeout(9000)
    await owner.goto(`${origin}/login`)
    await login(owner, trace.account)
    await owner.getByRole('link', { name: '暂不配置' }).click()
    await feedbackPage(owner)
    await history(owner).getByText('已撤回', { exact: true }).first().waitFor()
    assert.equal(await history(owner).getByText(placeholder, { exact: true }).count(), 3)
    await loginAdmin(admin)
    const items = (await api(owner, 'GET', '/feedback')).items
    for (const [submitted, withdrawal, resourceState] of trace.records) {
      verifyRecord(items.find(row => row.id === submitted.id), submitted, withdrawal, resourceState)
      verifyRecord(await api(admin, 'GET', `/admin/feedback/${submitted.id}`), submitted, withdrawal, resourceState)
    }
    await admin.goto(`${origin}/admin/feedback`)
    const list = admin.locator('ul.records')
    const archivedRow = list.getByRole('listitem').filter({ hasText: trace.account })
      .filter({ hasText: '已取消（用户撤回）' }).first()
    await list.waitFor()
    while (await archivedRow.count() === 0) {
      const next = button(admin, '下一页')
      assert.ok(await next.count() && await next.isEnabled(), 'The archived record must appear on a feedback page')
      const loading = admin.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/v1/admin/feedback' && response.ok())
      await next.click()
      await loading
      await list.waitFor()
    }
    await capture(owner, 'mobile-after-restart')
    await capture(admin, 'desktop-after-restart')
    await button(archivedRow, '查看详情').click()
    await heading(admin, trace.account).waitFor()
    await admin.getByText(placeholder, { exact: true }).waitFor()
  } finally {
    await browser.close()
  }
})
