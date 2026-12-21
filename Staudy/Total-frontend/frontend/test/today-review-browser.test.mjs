import { tabApi } from './tab-api.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const origin = process.env.STAUDY_TEST_WEB_URL
const adminName = process.env.STAUDY_TEST_ADMIN_ACCOUNT
const initial = process.env.STAUDY_TEST_ADMIN_PASSWORD
const changed = process.env.STAUDY_TEST_ADMIN_CHANGED_PASSWORD ?? 'Fixture!Changed9'
const password = 'StageThree!Learner8'
const backend = fileURLToPath(new URL('../../../backend/', import.meta.url))

async function call(request, method, path, { data, multipart, expected = 200, keyed = false } = {}) {
  const headers = {}
  if (method !== 'GET') {
    const session = await request.get('/api/v1/auth/session').then(response => response.json())
    headers['X-CSRF-TOKEN'] = session.data.csrfToken
  }
  if (keyed) headers['Idempotency-Key'] = randomUUID()
  const response = await request.fetch('/api/v1' + path, { method, headers, data, multipart })
  const payload = await response.json()
  assert.equal(response.status(), expected, JSON.stringify(payload.error))
  return payload.data
}

async function prepare(request, name, due, count) {
  const draft = await call(request, 'POST', '/upload-batches', { expected: 201, keyed: true, data: { name } })
  const path = '/upload-batches/' + draft.id
  const file = await call(request, 'POST', path + '/files', {
    expected: 202, keyed: true, multipart: {
      file: { name: 'today.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic review source.') },
    },
  })
  for (let index = 0; index < 100; index++) {
    const batch = await call(request, 'GET', path)
    if (batch.files[0].status === 'READY') {
      const study = await call(request, 'POST', '/tests', {
        expected: 201, keyed: true, data: { name, batchId: draft.id, fileIds: [file.id] },
      })
      const python = process.env.STAUDY_TEST_PYTHON ?? join(backend, '.venv', 'Scripts', 'python.exe')
      const fixture = execFileSync(python, ['tests/scheduled_review_fixture.py', study.id, String(count), due],
        { cwd: backend, env: { ...process.env, PYTHONPATH: backend }, encoding: 'utf8' })
      return { study, seed: JSON.parse(fixture) }
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail('Fixture source did not parse')
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const link = (scope, name) => scope.getByRole('link', { name, exact: true })
const capture = (page, name) => process.env.STAUDY_TEST_EVIDENCE_DIR
  && page.screenshot({ path: join(process.env.STAUDY_TEST_EVIDENCE_DIR, name + '.png') })

test('U2-A06–A09 queue, resume, scoreboard and historic origin in the formal Vue', {
  skip: !(origin && adminName && initial), timeout: 120_000,
}, async t => {
  assert.match(process.env.STAUDY_DB_URL ?? '', /\/staudy_python_test/)
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  try {
    const admin = await browser.newContext({ baseURL: origin })
    const login = (request, account, secret) => call(request, 'POST', '/auth/login', { data: { account, password: secret } })
    const signedIn = await login(tabApi(admin), adminName, initial).catch(() => login(tabApi(admin), adminName, changed))
    if (signedIn.user.mustChangePassword) await call(tabApi(admin), 'POST', '/auth/change-password', {
      data: { newPassword: changed, newPasswordConfirmation: changed },
    })
    const desktop = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } })
    const phone = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 },
      isMobile: true, hasTouch: true, timezoneId: 'Pacific/Honolulu' })
    const request = tabApi(desktop)
    const invite = await call(tabApi(admin), 'POST', '/admin/invitations', { expected: 201, keyed: true })
    const learner = 'today-' + randomUUID().slice(0, 8)
    await call(request, 'POST', '/auth/register', {
      expected: 201, data: { account: learner, password, passwordConfirmation: password, invitationCode: invite.code },
    })
    await login(request, learner, password)
    await login(tabApi(phone), learner, password)
    const page = await desktop.newPage()
    const mobile = await phone.newPage()
    page.setDefaultTimeout(8000)
    mobile.setDefaultTimeout(8000)
    const today = (await call(request, 'GET', '/today-review')).today
    await page.goto('/home')
    await link(page, '查看今日复习').click()
    await page.getByText('今天暂无到期错题').waitFor()
    const { study, seed } = await prepare(request, '今日复习样本', today, 2)
    const base = '/tests/' + study.id
    const review = '/learning/' + study.id + '/review'
    await page.route('**/api/v1/today-review?*', route => route.fulfill({
      status: 503, json: { error: { code: 'FIXTURE_UNAVAILABLE', field: null, message: '到期列表暂不可用。' } },
    }), { times: 1 })
    await page.reload()
    await page.getByText('到期列表暂不可用。').waitFor()
    await button(page, '重新加载').click()
    await page.getByText('2 道到期题').waitFor()
    await mobile.goto('/today-review')
    await mobile.getByText(today + ' · Asia/Shanghai').waitFor()
    await button(mobile, '切换到黑板主题').tap()
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), 390)
    await capture(mobile, 'u2-a06-phone-queue')

    const practice = await call(tabApi(phone), 'POST', base + '/practice-rounds', { expected: 201, keyed: true, data: {} })
    await button(page, '开始复习').click()
    await page.getByText('先完成当前加练').waitFor()
    await button(page, '继续加练').click()
    await page.waitForURL(new RegExp(practice.round.id))
    let round = practice.round
    while (round.state === 'ANSWERING') {
      const result = await call(tabApi(phone), 'POST', '/rounds/' + round.id + '/answers',
        { data: { itemId: round.question.itemId, selectedOptionIds: ['A'] } })
      round = result.round
    }
    await page.reload()
    await page.getByRole('heading', { name: '本轮成绩' }).waitFor()
    await link(page, '返回今日复习').click()
    await page.getByText('2 道到期题').waitFor()

    let first
    await page.route('**/scheduled-review-rounds', async route => {
      const upstream = await route.fetch()
      first = { body: await upstream.json(), status: upstream.status(), key: route.request().headers()['idempotency-key'] }
      await route.abort('failed')
    }, { times: 1 })
    await button(page, '开始复习').click()
    await button(page, '重试开始').waitFor()
    assert.equal(first.status, 201)
    const roundId = first.body.data.round.id
    await page.route('**/api/v1/rounds/' + roundId, route => route.abort('failed'), { times: 1 })
    const replayed = page.waitForResponse(response => response.url().endsWith('/scheduled-review-rounds'))
    await button(page, '重试开始').click()
    const replay = await replayed
    assert.equal(replay.status(), 201)
    assert.equal(replay.request().headers()['idempotency-key'], first.key)
    assert.deepEqual((await replay.json()).data, first.body.data)
    await button(page, '重试开始').waitFor()
    const resumed = page.waitForResponse(response => response.url().endsWith('/scheduled-review-rounds'))
    await button(page, '重试开始').click()
    assert.equal((await resumed).request().headers()['idempotency-key'], first.key)
    await page.getByText('今日复习 · 不限时').waitFor()
    await mobile.reload()
    await button(mobile, '继续复习').tap()
    await mobile.getByText('今日复习 · 不限时').waitFor()
    assert.ok(mobile.url().includes(roundId))
    assert.equal(await mobile.getByRole('timer').count(), 0)
    await capture(mobile, 'u2-a08-phone-resume')

    const current = await call(tabApi(phone), 'GET', '/rounds/' + roundId)
    await mobile.getByRole('radio', { name: /^D\b/ }).check()
    await button(mobile, '提交答案').tap()
    await mobile.getByText('回答错误').waitFor()
    await button(mobile, '查看原文片段').tap()
    await mobile.getByText(/复习资料原文/).waitFor()
    assert.equal(await mobile.locator('pre.source-excerpt b').count(), 0)
    await button(mobile, '报告此题').tap()
    const report = mobile.getByRole('dialog', { name: '报告此题' })
    await report.getByLabel('问题类型（必选）').selectOption('SOURCE')
    await button(report, '提交报告').tap()
    await mobile.getByText('已提交题目反馈', { exact: false }).waitFor()
    const saved = (await call(tabApi(phone), 'GET', '/feedback')).items[0].questionReport
    assert.equal(saved.originalRoundId, seed.originId)
    assert.equal(saved.questionId, current.question.questionId)
    await button(mobile, '下一题').tap()
    await mobile.getByRole('radio', { name: /^A\b/ }).check()
    await button(mobile, '提交答案').tap()
    await mobile.getByRole('heading', { name: '本轮成绩' }).waitFor()
    await mobile.locator('.round-score').getByText('今日复习', { exact: true }).waitFor()
    await capture(mobile, 'u2-a09-phone-score')
    const score = await call(request, 'GET', '/rounds/' + roundId + '/result')
    assert.equal(score.practicePurpose, 'SCHEDULED')
    assert.deepEqual([score.correctCount, score.questionCount], [1, 2])
    await link(mobile, '返回今日复习').tap()
    await mobile.getByText('今天暂无到期错题').waitFor()

    const originalRedo = await call(request, 'POST', base + '/practice-rounds', {
      expected: 201, keyed: true, data: { wrongQuestionId: seed.items.find(item => item.questionId !== current.question.questionId).wrongId },
    })
    await call(request, 'POST', '/rounds/' + originalRedo.round.id + '/answers',
      { data: { itemId: originalRedo.round.question.itemId, selectedOptionIds: ['A'] } })
    const history = await call(request, 'GET', base + '/round-history')
    assert.deepEqual(new Set(history.items.map(item => item.kind)), new Set(['NORMAL', 'PRACTICE', 'REDO', 'SCHEDULED']))
    await page.goto('/learning/' + study.id + '/history')
    await page.getByLabel('轮次类型').selectOption('SCHEDULED')
    const list = page.getByRole('list', { name: '已完成轮次' })
    await list.getByText(/今日复习/).waitFor()
    await button(list, '查看明细').click()
    await page.locator('.round-score').getByText('今日复习', { exact: true }).waitFor()
    await button(page, '返回轮次历史').click()
    assert.equal(await page.getByLabel('轮次类型').inputValue(), 'SCHEDULED')
    t.diagnostic('testId=' + study.id + ' scheduledRoundId=' + roundId + ' startRequestId=' + first.body.requestId)
  } finally {
    await browser.close()
  }
})
