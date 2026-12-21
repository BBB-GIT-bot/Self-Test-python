import { tabApi } from './tab-api.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const origin = process.env.STAUDY_TEST_WEB_URL
const adminAccount = process.env.STAUDY_TEST_ADMIN_ACCOUNT
const initialPassword = process.env.STAUDY_TEST_ADMIN_PASSWORD
const changedPassword = process.env.STAUDY_TEST_ADMIN_CHANGED_PASSWORD ?? 'Fixture!Changed9'
const password = 'StageOne!Learner8'
const model = { provider: 'OPENAI', model: 'fixture-study' }
const modelHeaders = { 'X-Model-Api-Key': 'synthetic-credential-for-model-test' }

async function call(request, method, path, { data, multipart, expected = 200, keyed = false, headers: supplied } = {}) {
  const headers = { ...supplied }
  if (method !== 'GET') {
    const session = await request.get('/api/v1/auth/session').then(value => value.json())
    headers['X-CSRF-TOKEN'] = session.data.csrfToken
  }
  if (keyed) headers['Idempotency-Key'] = randomUUID()
  const response = await request.fetch('/api/v1' + path, { method, headers, data, multipart })
  const value = await response.json()
  assert.equal(response.status(), expected, JSON.stringify(value.error))
  return value.data ?? value.error
}

async function until(read, accept) {
  for (let number = 0; number < 120; number++) {
    const current = await read()
    if (accept(current)) return current
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail('Backend did not reach the expected fixture state')
}

function capture(page, name) {
  const directory = process.env.STAUDY_TEST_EVIDENCE_DIR
  if (!directory) return
  mkdirSync(directory, { recursive: true })
  return page.screenshot({ path: join(directory, name + '.png') })
}

async function seedRound(request, name) {
  const draft = await call(request, 'POST', '/upload-batches', { expected: 201, keyed: true, data: { name } })
  const fileIds = []
  for (const directory of ['study', 'second']) {
    const file = await call(request, 'POST', '/upload-batches/' + draft.id + '/files', {
      expected: 202, keyed: true, multipart: {
        relativePath: directory + '/fixture.txt',
        file: { name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('Index and query. Synthetic fixture.') },
      },
    })
    fileIds.push(file.id)
  }
  await until(() => call(request, 'GET', '/upload-batches/' + draft.id),
    batch => batch.files.length === 2 && batch.files.every(file => file.status === 'READY'))
  const study = await call(request, 'POST', '/tests', { expected: 201, keyed: true, data: { name, batchId: draft.id, fileIds } })
  await call(request, 'PUT', '/models/consents/OPENAI', { data: { consentVersion: 'optimization-1', accepted: true } })
  const start = await call(request, 'POST', '/tests/' + study.id + '/rounds', {
    expected: 202, keyed: true, headers: modelHeaders, data: { ...model, mode: 'SUBJECTIVE_ONLY', subjectiveCount: 2 },
  })
  const path = '/rounds/' + start.round.id
  const round = await until(() => call(request, 'GET', path), value => value.state === 'ANSWERING')
  return { study, round, path }
}

async function gradeWrong(request, path, current) {
  const activation = await call(request, 'POST', path + '/activate', {
    data: { position: current.currentPosition, progressVersion: current.progressVersion },
  })
  await call(request, 'POST', path + '/answers', {
    expected: 202, headers: modelHeaders,
    data: { itemId: activation.round.question.itemId, kind: 'SUBJECTIVE', answerText: '缺少要点', gradingModel: model },
  })
  return until(() => call(request, 'GET', path), value => value.state === 'REVIEWING')
}

function advance(request, path, review) {
  return call(request, 'POST', path + '/advance', {
    data: { itemId: review.question.itemId, progressVersion: review.progressVersion },
  })
}

function seedSources(testId, questionId, roundId) {
  const backend = fileURLToPath(new URL('../../../backend/', import.meta.url))
  const python = process.env.STAUDY_TEST_PYTHON ?? join(backend, '.venv', 'Scripts', 'python.exe')
  execFileSync(python, ['tests/question_sources_fixture.py', testId, questionId, roundId],
    { cwd: backend, env: { ...process.env, PYTHONPATH: backend } })
}

test('U2-A01–A03 with the formal Vue and FastAPI on desktop and 390 px', {
  skip: !(origin && adminAccount && initialPassword), timeout: 120_000,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  try {
    const admin = await browser.newContext({ baseURL: origin })
    const login = secret => call(tabApi(admin), 'POST', '/auth/login', { data: { account: adminAccount, password: secret } })
    const adminLogin = await login(initialPassword).catch(() => login(changedPassword))
    if (adminLogin.user.mustChangePassword) {
      await call(tabApi(admin), 'POST', '/auth/change-password', {
        data: { newPassword: changedPassword, newPasswordConfirmation: changedPassword },
      })
    }
    async function learner(prefix) {
      const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } })
      const invite = await call(tabApi(admin), 'POST', '/admin/invitations', { expected: 201, keyed: true })
      const account = prefix + randomUUID().slice(0, 10)
      await call(tabApi(context), 'POST', '/auth/register', {
        expected: 201, data: { invitationCode: invite.code, account, password, passwordConfirmation: password },
      })
      await call(tabApi(context), 'POST', '/auth/login', { data: { account, password } })
      return context
    }
    const owner = await learner('u2-a-')
    const other = await learner('u2-b-')
    const guest = await browser.newContext({ baseURL: origin })
    const page = await owner.newPage()
    page.setDefaultTimeout(8000)
    const name = '阶段1合成测试 ' + randomUUID().slice(0, 7)
    const { study, round, path } = await seedRound(tabApi(owner), name)
    const first = await gradeWrong(tabApi(owner), path, round)
    seedSources(study.id, first.question.questionId, round.id)
    const source = '/tests/' + study.id + '/questions/' + first.question.questionId + '/sources'
    const report = source.replace(/\/sources$/, '/reports')
    const studyPath = '/learning/' + study.id
    const body = { category: 'SOURCE', description: '首行 <b>合成报告</b>\n第二行' }
    const button = (scope, label) => scope.getByRole('button', { name: label, exact: true })
    const sourceButton = scope => button(scope, '查看原文片段')
    const type = scope => scope.getByLabel('问题类型（必选）')

    await page.goto(studyPath)
    await page.getByRole('heading', { name: '答案与解析' }).waitFor()
    await page.route('**' + source + '?*', route => route.fulfill({
      status: 503, json: { error: { code: 'FIXTURE_UNAVAILABLE', field: null, message: '原文暂时无法读取。' } },
    }), { times: 1 })
    await sourceButton(page).click()
    await page.getByText('原文暂时无法读取。').waitFor()
    await button(page, '下一题').waitFor()
    const retried = page.waitForResponse(response => response.url().includes(source) && response.ok())
    await button(page, '重试加载').click()
    const firstSource = (await (await retried).json()).data
    assert.equal(firstSource.pageSize, 1)
    assert.equal(firstSource.items[0].excerpt, '首行\n<b>次行</b>')
    assert.equal(await page.locator('pre.source-excerpt').textContent(), firstSource.items[0].excerpt)
    await button(page, '收起原文片段').click()
    assert.equal((await call(tabApi(owner), 'GET', path)).progressVersion, first.progressVersion)

    await button(page, '报告此题').click()
    const reportDialog = page.getByRole('dialog', { name: '报告此题' })
    await type(reportDialog).selectOption('OTHER')
    await button(reportDialog, '提交报告').click()
    await reportDialog.getByText('请选择其他时填写说明。').waitFor()
    await reportDialog.getByLabel('说明（必填）').fill('😀'.repeat(501))
    await button(reportDialog, '提交报告').click()
    await reportDialog.getByText('说明最多 500 个 Unicode 字符。').waitFor()
    await button(reportDialog, '取消').click()
    await reportDialog.waitFor({ state: 'hidden' })
    assert.equal(await button(page, '报告此题').evaluate(element => element === document.activeElement), true)
    assert.equal((await call(tabApi(owner), 'GET', '/feedback')).total, 0)

    const second = await gradeWrong(tabApi(owner), path, await advance(tabApi(owner), path, first))
    await advance(tabApi(owner), path, second)
    const score = await call(tabApi(owner), 'GET', path + '/result')
    await page.goto('/learning')
    const testRow = page.getByRole('listitem').filter({ hasText: name })
    await testRow.getByRole('link', { name: /查看成绩/ }).click()
    const view = button(page, '查看解析').first()
    await view.click()
    const scoreDialog = page.getByRole('dialog', { name: '第 1 题解析' })
    await sourceButton(scoreDialog).click()
    await scoreDialog.getByText('second/fixture.txt · 第 7 页 · 小节 · 第 3–4 行', { exact: true }).first().waitFor()
    const original = scoreDialog.locator('pre.source-excerpt')
    assert.equal(await original.textContent(), firstSource.items[0].excerpt)
    assert.equal(await original.locator('b').count(), 0)
    await capture(page, 'u2-a01-desktop-source')
    await button(scoreDialog, '下一条').click()
    await scoreDialog.getByText('第 2 / 3 条').waitFor()
    await button(scoreDialog, '下一条').click()
    await scoreDialog.getByText('仅显示前 2000 字符').waitFor()
    assert.equal([...(await original.textContent())].length, 2000)
    await button(scoreDialog, '上一条').click()
    await scoreDialog.getByText('第 2 / 3 条').waitFor()

    await call(tabApi(owner), 'POST', '/feedback', { expected: 201, keyed: true, data: { content: '普通合成反馈' } })
    let initial
    await page.route('**' + report, async route => {
      const response = await route.fetch()
      initial = { key: route.request().headers()['idempotency-key'], status: response.status(), body: await response.json() }
      await route.abort('failed')
    }, { times: 1 })
    await button(scoreDialog, '报告此题').click()
    await type(reportDialog).selectOption('SOURCE')
    const description = reportDialog.getByLabel('说明（选填）')
    await description.fill('  ' + body.description + '  ')
    await button(reportDialog, '提交报告').click()
    await button(reportDialog, '重试提交').waitFor()
    assert.equal(initial.status, 201)
    assert.equal(await description.inputValue(), '  ' + body.description + '  ')
    assert.equal(await type(reportDialog).inputValue(), 'SOURCE')
    await capture(page, 'u2-a02-report-retry')
    const response = page.waitForResponse(value => value.url().endsWith(report) && value.ok())
    await button(reportDialog, '重试提交').click()
    const replay = await response
    const replayed = await replay.json()
    assert.equal(replay.request().headers()['idempotency-key'], initial.key)
    assert.equal(replay.status(), 201)
    assert.deepEqual(replayed.data, initial.body.data)
    const reportId = replayed.data.id
    await scoreDialog.getByText('已提交题目反馈', { exact: false }).waitFor()
    await button(scoreDialog, '关闭').click()
    await scoreDialog.waitFor({ state: 'hidden' })
    assert.equal(await view.evaluate(element => element === document.activeElement), true)
    assert.deepEqual(await call(tabApi(owner), 'GET', path + '/result'), score)

    const phone = await browser.newContext({
      baseURL: origin, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    })
    const ownerSession = await call(tabApi(owner), 'GET', '/auth/session')
    await call(tabApi(phone), 'POST', '/auth/login', { data: { account: ownerSession.user.account, password } })
    const mobile = await phone.newPage()
    mobile.setDefaultTimeout(8000)
    await mobile.goto(studyPath + '/review')
    const wrongLink = mobile.locator('a[href$="/item/' + first.review.wrongQuestionId + '"]')
    await wrongLink.tap()
    await button(mobile, '切换到黑板主题').tap()
    assert.equal(await mobile.locator('html').getAttribute('data-theme'), 'board')
    await sourceButton(mobile).tap()
    const narrowExcerpt = mobile.locator('pre.source-excerpt')
    await narrowExcerpt.waitFor()
    assert.equal(await narrowExcerpt.textContent(), firstSource.items[0].excerpt)
    await button(mobile, '下一条').tap()
    await mobile.getByText('第 2 / 3 条').waitFor()
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), 390)
    assert.equal(await narrowExcerpt.evaluate(pre => pre.scrollWidth > pre.clientWidth), true)
    await capture(mobile, 'u2-a01-phone-source')
    await button(mobile, '报告此题').tap()
    const phoneReport = mobile.getByRole('dialog', { name: '报告此题' })
    await type(phoneReport).selectOption('OTHER')
    await phoneReport.getByLabel('说明（必填）').fill('😀'.repeat(500))
    await phoneReport.getByText('500 / 500', { exact: true }).waitFor()
    await button(phoneReport, '取消').tap()
    await button(mobile, '下一题').tap()
    await sourceButton(mobile).tap()
    await mobile.getByText('暂无可查看的原文片段').waitFor()
    await mobile.getByRole('heading', { name: '资料出处' }).waitFor()
    await capture(mobile, 'u2-a01-phone-legacy')

    await page.getByRole('link', { name: '用户反馈', exact: true }).click()
    const history = page.getByRole('region', { name: '我的反馈' })
    await history.getByText('普通合成反馈').waitFor()
    await history.getByText('题目报告 · 出处有误').waitFor()
    assert.equal(await history.locator('.feedback-content b').count(), 0)
    const own = await call(tabApi(owner), 'GET', '/feedback')
    assert.equal(own.total, 2)
    assert.equal(own.items.filter(entry => entry.id === reportId).length, 1)

    for (const [context, code, status] of [[guest, 'AUTH_REQUIRED', 401], [admin, 'FORBIDDEN', 403],
      [other, 'RESOURCE_NOT_FOUND', 404]]) {
      assert.equal((await call(tabApi(context), 'GET', source, { expected: status })).code, code)
      assert.equal((await call(tabApi(context), 'POST', report, { expected: status, keyed: true, data: body })).code, code)
    }
    const otherPage = await other.newPage()
    await otherPage.goto('/feedback')
    await otherPage.getByText('暂无已提交的反馈').waitFor()
    await page.getByRole('link', { name: '继续学习', exact: true }).click()
    await testRow.getByRole('button', { name: /删除/ }).click()
    const deletion = page.waitForResponse(value => value.request().method() === 'DELETE'
      && value.url().endsWith('/tests/' + study.id))
    await button(page, '确认删除').click()
    const deleted = await deletion
    assert.equal(deleted.status(), 202)
    await testRow.waitFor({ state: 'hidden' })
    assert.equal((await call(tabApi(owner), 'GET', source, { expected: 404 })).code, 'RESOURCE_NOT_FOUND')
    assert.equal((await call(tabApi(owner), 'POST', report, { expected: 404,
      headers: { 'Idempotency-Key': initial.key }, data: body })).code, 'RESOURCE_NOT_FOUND')
    await page.getByRole('link', { name: '用户反馈', exact: true }).click()
    await history.getByText('原测试已删除').waitFor()
    const adminPage = await admin.newPage()
    await adminPage.goto('/admin/feedback')
    await adminPage.getByRole('listitem').filter({ hasText: first.question.questionId })
      .getByRole('button', { name: '查看详情' }).click()
    await adminPage.getByText('原测试已删除').waitFor()
    await adminPage.getByText('题目编号 ' + first.question.questionId).waitFor()
    assert.equal(await adminPage.locator('.feedback-content').textContent(), body.description)
    await capture(adminPage, 'u2-a03-admin-deleted')
    const cleanup = await deleted.json()
    await until(() => call(tabApi(owner), 'GET', '/jobs/' + cleanup.data.jobId), value => value.status === 'SUCCEEDED')
    const saved = await call(tabApi(admin), 'GET', '/admin/feedback/' + reportId)
    assert.equal(saved.questionReport.resourceState, 'DELETED')
    t.diagnostic('testId=' + study.id + ' reportId=' + reportId + ' cleanupJobId=' + cleanup.data.jobId
      + ' requestIds=' + [initial.body.requestId, replayed.requestId, cleanup.requestId].join(','))
  } finally {
    await browser.close()
  }
})
