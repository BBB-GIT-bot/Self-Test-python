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
const account = process.env.STAUDY_TEST_ADMIN_ACCOUNT
const initial = process.env.STAUDY_TEST_ADMIN_PASSWORD
const changed = process.env.STAUDY_TEST_ADMIN_CHANGED_PASSWORD ?? 'Fixture!Changed9'
const password = 'StageTwo!Learner8'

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

async function createTest(request, name) {
  const draft = await call(request, 'POST', '/upload-batches', { expected: 201, keyed: true, data: { name } })
  const url = '/upload-batches/' + draft.id
  const fileIds = []
  for (const directory of ['second', 'study']) {
    const file = await call(request, 'POST', url + '/files', {
      expected: 202, keyed: true, multipart: {
        relativePath: directory + '/fixture.txt',
        file: { name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic study material.') },
      },
    })
    fileIds.push(file.id)
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    const batch = await call(request, 'GET', url)
    if (batch.files.every(file => file.status === 'READY')) {
      return call(request, 'POST', '/tests', { expected: 201, keyed: true, data: { name, batchId: draft.id, fileIds } })
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail('Fixture sources did not parse')
}

function seed(fixed, many) {
  const backend = fileURLToPath(new URL('../../../backend/', import.meta.url))
  const python = process.env.STAUDY_TEST_PYTHON ?? join(backend, '.venv', 'Scripts', 'python.exe')
  const output = execFileSync(python, ['tests/history_fixture.py', fixed, many], {
    cwd: backend, env: { ...process.env, PYTHONPATH: backend }, encoding: 'utf8',
  })
  return JSON.parse(output)
}

function capture(page, name) {
  const directory = process.env.STAUDY_TEST_EVIDENCE_DIR
  if (!directory) return
  mkdirSync(directory, { recursive: true })
  return page.screenshot({ path: join(directory, name + '.png') })
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const injectedFailure = route => route.fulfill({
  status: 503, json: { error: { code: 'FIXTURE_UNAVAILABLE', field: null, message: '暂时无法读取。' } },
})

test('U2-A04–A05 history, statistics and source navigation in the formal Vue', {
  skip: !(origin && account && initial), timeout: 120_000,
}, async t => {
  assert.match(process.env.STAUDY_DB_URL ?? '', /\/staudy_python_test/)
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  try {
    const admin = await browser.newContext({ baseURL: origin })
    const login = secret => call(tabApi(admin), 'POST', '/auth/login', { data: { account, password: secret } })
    const logged = await login(initial).catch(() => login(changed))
    if (logged.user.mustChangePassword) await call(tabApi(admin), 'POST', '/auth/change-password', {
      data: { newPassword: changed, newPasswordConfirmation: changed },
    })
    const owner = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } })
    const request = tabApi(owner)
    const invite = await call(tabApi(admin), 'POST', '/admin/invitations', { expected: 201, keyed: true })
    const learner = 'u2-history-' + randomUUID().slice(0, 8)
    await call(request, 'POST', '/auth/register', {
      expected: 201, data: { account: learner, password, passwordConfirmation: password, invitationCode: invite.code },
    })
    await call(request, 'POST', '/auth/login', { data: { account: learner, password } })
    const fixed = await createTest(request, '固定样本')
    const many = await createTest(request, '多轮样本')
    const empty = await createTest(request, '空历史样本')
    const rounds = seed(fixed.id, many.id)
    const manyPath = '/learning/' + many.id + '/history'
    const fixedPath = '/learning/' + fixed.id + '/history'
    const resultPath = '/rounds/' + rounds.fixed + '/result'
    const snapshot = await call(request, 'GET', resultPath)
    const page = await owner.newPage()
    page.setDefaultTimeout(8000)

    await page.goto('/learning')
    const manyRow = page.getByRole('listitem').filter({ hasText: '多轮样本' })
    const direct = manyRow.getByRole('link', { name: /查看成绩/ })
    assert.ok((await direct.getAttribute('href')).endsWith('/score/' + rounds.latest))
    await direct.click()
    await page.getByRole('heading', { name: '本轮成绩' }).waitFor()
    await page.goto('/learning')
    let release
    const delay = new Promise(resolve => { release = resolve })
    await page.route('**/round-history?*', async route => { await delay; await injectedFailure(route) }, { times: 1 })
    await manyRow.getByRole('link', { name: /轮次历史/ }).click()
    await page.getByText('正在读取轮次历史…').waitFor()
    release()
    await page.getByText('暂时无法读取。').waitFor()
    await button(page, '重新加载').click()
    await page.getByText('共 26 个已完成轮次').waitFor()
    const type = page.getByLabel('轮次类型')
    const list = page.getByRole('list', { name: '已完成轮次' })
    await type.selectOption('PRACTICE')
    await list.getByText(/多种难度.*混合出题/).waitFor()
    assert.equal(await list.getByRole('listitem').count(), 1)
    await type.selectOption('REDO')
    await list.getByText(/单题重做/).waitFor()
    assert.equal(await list.getByRole('listitem').count(), 1)
    await type.selectOption('NORMAL')
    await page.getByText('共 24 个已完成轮次').waitFor()
    const lower = button(list, '查看明细').nth(13)
    await lower.scrollIntoViewIfNeeded()
    const top = await page.evaluate(() => window.scrollY)
    assert.ok(top > 0)
    await lower.click()
    await page.getByRole('heading', { name: '本轮成绩' }).waitFor()
    await button(page, '返回轮次历史').click()
    await lower.waitFor()
    await page.waitForFunction(saved => Math.abs(window.scrollY - saved) <= 2, top)
    assert.equal(await lower.evaluate(element => element === document.activeElement), true)
    await button(page, '下一页').click()
    await page.getByText('第 2 / 2 页').waitFor()
    const legacy = list.getByRole('listitem').filter({ hasText: /未记录.*只出选择题/ })
    await page.route('**/rounds/' + rounds.legacy + '/result', injectedFailure, { times: 1 })
    await button(legacy, '查看明细').click()
    await page.getByText('暂时无法读取。').waitFor()
    await button(page, '重新加载').click()
    await page.getByRole('heading', { name: '本轮成绩' }).waitFor()
    await button(page, '返回轮次历史').click()
    await page.getByText('第 2 / 2 页').waitFor()
    assert.equal(await type.inputValue(), 'NORMAL')
    await capture(page, 'u2-a04-desktop-history')

    await page.goto('/learning/' + empty.id + '/history')
    await page.getByText('暂无完成轮次').waitFor()
    await page.goto(fixedPath)
    const statsResponse = page.waitForResponse(response => response.url().includes('/performance') && response.ok())
    await button(page, '薄弱点').click()
    const stats = await (await statsResponse).json()
    const files = page.getByRole('list', { name: '优先复习' })
    await files.getByText(/答对 3.*超时 1.*60\.0%/).waitFor()
    await files.getByText(/答对 4.*超时 1.*80\.0%/).waitFor()
    await page.getByRole('list', { name: '题型分项' }).getByText(/2 个样本.*答对 1.*超时 1/).waitFor()
    await page.getByText('查看走势数据').click()
    await page.getByRole('list', { name: '普通轮正确率趋势' }).getByText('85.0%').waitFor()
    await button(page, '按章节').click()
    await page.getByRole('list', { name: '其他统计' }).getByText(/4 个样本.*样本不足/).waitFor()
    const unmarked = page.getByRole('listitem').filter({ has: page.getByText('未标章节', { exact: true }) })
    assert.equal(await button(unmarked, '定位原文').count(), 0)
    const locator = stats.data.bySection.find(row => row.sampleCount === 5).sourceLocator
    assert.equal(locator.page, 3)
    const sourcePath = '**/questions/' + locator.questionId + '/sources?*'
    const locate = button(files, '定位原文')
    await page.route(sourcePath, injectedFailure, { times: 1 })
    await locate.click()
    const sourceDialog = page.getByRole('dialog', { name: '原文片段' })
    await sourceDialog.getByText('暂时无法读取。').waitFor()
    await button(sourceDialog, '重试加载').click()
    await sourceDialog.getByText(/B 的代表原文/).waitFor()
    assert.equal(await sourceDialog.locator('pre b').count(), 0)
    await capture(page, 'u2-a05-desktop-source')
    await button(sourceDialog, '关闭').click()
    assert.equal(await locate.evaluate(element => element === document.activeElement), true)
    await page.route(sourcePath, async route => {
      const response = await route.fetch()
      const body = await response.json()
      body.data.items[0].chunkId = randomUUID()
      await route.fulfill({ response, json: body })
    }, { times: 1 })
    await locate.click()
    await sourceDialog.getByText('此片段的位置已更新。请刷新薄弱点。').waitFor()
    assert.equal(await sourceDialog.locator('pre').count(), 0)
    await button(sourceDialog, '刷新薄弱点').click()
    await sourceDialog.waitFor({ state: 'hidden' })
    assert.equal(await button(page, '按章节').getAttribute('aria-pressed'), 'true')
    assert.deepEqual(await call(request, 'GET', resultPath), snapshot)

    await button(page, '轮次历史').click()
    await button(page, '查看明细').click()
    await page.getByRole('heading', { name: '本轮成绩' }).waitFor()
    await button(page, '查看解析').last().click()
    await page.getByText('原判分理由').waitFor()
    await page.getByText('原作答').waitFor()
    await button(page, '查看原文片段').click()
    await page.getByRole('region', { name: '原文片段' }).locator('pre').waitFor()
    await button(page, '报告此题').click()
    const report = page.getByRole('dialog', { name: '报告此题' })
    await report.getByLabel('问题类型（必选）').selectOption('EXPLANATION')
    await button(report, '提交报告').click()
    await page.getByText('已提交题目反馈', { exact: false }).waitFor()
    assert.equal((await call(request, 'GET', '/feedback')).items[0].questionReport.originalPosition, 20)

    const phone = await browser.newContext({
      baseURL: origin, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    })
    await call(tabApi(phone), 'POST', '/auth/login', { data: { account: learner, password } })
    const mobile = await phone.newPage()
    mobile.setDefaultTimeout(8000)
    await mobile.goto(manyPath)
    await button(mobile, '切换到黑板主题').tap()
    await button(mobile, '薄弱点').tap()
    const mode = mobile.getByLabel('题型模式')
    const level = mobile.getByLabel('难度', { exact: true })
    const recent = mobile.getByLabel('最近普通轮')
    await level.selectOption('ADVANCED')
    await mode.selectOption('SUBJECTIVE_ONLY')
    await mobile.getByText('暂无需优先复习的资料').waitFor()
    await mobile.route('**/performance?recentRounds=10&*', injectedFailure, { times: 1 })
    await recent.selectOption('10')
    await mobile.getByText('暂时无法读取。').waitFor()
    await button(mobile, '重新加载').tap()
    await mobile.getByText('已统计 10 个已完成普通轮').waitFor()
    await recent.selectOption('20')
    await mobile.getByText('已统计 20 个已完成普通轮').waitFor()
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), 390)
    assert.equal(await mobile.locator('html').getAttribute('data-theme'), 'board')
    await capture(mobile, 'u2-a05-phone-performance')
    await button(mobile, '轮次历史').tap()
    await mobile.getByText('共 26 个已完成轮次').waitFor()
    await button(mobile, '薄弱点').tap()
    assert.equal(await recent.inputValue(), '20')
    await mode.selectOption('MIXED')
    await mobile.getByText('暂无符合筛选的已完成普通轮。').waitFor()
    await level.selectOption('COURSE_EXAM')
    await mode.selectOption('CHOICE_ONLY')
    await mobile.getByText('暂无足够记录').waitFor()
    t.diagnostic('fixedTestId=' + fixed.id + ' historyTestId=' + many.id + ' fixedRoundId=' + rounds.fixed
      + ' performanceRequestId=' + stats.requestId)
  } finally {
    await browser.close()
  }
})
