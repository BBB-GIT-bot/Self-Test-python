import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { tabApi } from './tab-api.mjs'

const origin = process.env.STAUDY_TEST_WEB_URL
const evidence = process.env.STAUDY_TEST_EVIDENCE_DIR
const control = process.env.STAUDY_TEST_DEEPSEEK_CONTROL_FILE
const password = 'Browser!DeepSeek9'
const fixtureKey = 'synthetic-browser-deepseek'
const probeError = '连接失败 · 出题验证未通过'
const probePassed = '连接成功，可出题'
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const exact = (scope, text) => scope.getByText(text, { exact: true })
const endpoint = path => `${origin}/api/v1${path}`
const settings = page => dialog(page, '模型配置')
const probeUrl = () => endpoint('/models/probe')

async function data(response, expected = 200) {
  assert.equal(response.status(), expected, await response.text())
  const body = await response.json()
  return expected < 400 ? body.data : body.error
}

async function api(page, method, path, payload, expected) {
  const client = tabApi(page)
  const headers = {}
  if (method !== 'GET') {
    headers['X-CSRF-TOKEN'] = (await data(await client.get(endpoint('/auth/session')))).csrfToken
    headers['Idempotency-Key'] = crypto.randomUUID()
  }
  return data(await client.fetch(endpoint(path), { method, headers, ...payload }), expected)
}

async function login(page, account, value = password) {
  await page.goto(`${origin}/login`)
  await page.getByLabel('账号', { exact: true }).fill(account)
  await page.getByLabel('密码', { exact: true }).fill(value)
  await button(page, '登录').click()
}

async function adminLogin(page) {
  const account = process.env.STAUDY_TEST_ADMIN_ACCOUNT
  const changed = process.env.STAUDY_TEST_ADMIN_CHANGED_PASSWORD
  await login(page, account, changed)
  const admin = page.getByRole('heading', { name: '账号管理' })
  const wrong = exact(page, '账号或密码不正确。')
  await admin.or(wrong).waitFor()
  if (await wrong.isVisible()) {
    await login(page, account, process.env.STAUDY_TEST_INITIAL_PASSWORD)
    await page.getByLabel('新密码', { exact: true }).fill(changed)
    await page.getByLabel('确认新密码', { exact: true }).fill(changed)
    await button(page, '保存新密码').click()
  }
  await admin.waitFor()
}

async function register(admin, page, account) {
  await page.goto(`${origin}/login`)
  const { code } = await api(admin, 'POST', '/admin/invitations', undefined, 201)
  await api(page, 'POST', '/auth/register', { data: {
    account, invitationCode: code, password, passwordConfirmation: password,
  } }, 201)
}

async function exercise(page, name) {
  const batch = await api(page, 'POST', '/upload-batches', { data: { name } }, 201)
  const batchPath = `/upload-batches/${batch.id}`
  const file = await api(page, 'POST', `${batchPath}/files`, { multipart: {
    relativePath: 'fixture/notes.txt',
    file: { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic notes on SQL indexes and transactions.') },
  } }, 202)
  for (let attempt = 0; attempt < 100; attempt++) {
    const draft = await api(page, 'GET', batchPath)
    if (draft.files[0]?.status === 'READY') {
      return api(page, 'POST', '/tests', { data: { name, batchId: batch.id, fileIds: [file.id] } }, 201)
    }
    await setTimeout(40)
  }
  assert.fail('合成资料未就绪')
}

async function capture(page, label) {
  if (evidence) await page.screenshot({ path: join(evidence, `stage5-${label}.png`) })
}

async function counts(testId) {
  const schema = process.env.STAUDY_TEST_DEEPSEEK_SCHEMA
  const port = process.env.STAUDY_TEST_DEEPSEEK_DB_PORT
  assert.match(schema ?? '', /^staudy_python_test_u3_deepseek_[a-z0-9_]+$/)
  assert.match(port ?? '', /^\d+$/)
  if (testId) assert.match(testId, /^[a-f0-9-]{36}$/)
  const condition = testId ? ` WHERE test_id=UUID_TO_BIN('${testId}')` : ''
  const sql = 'SELECT ' + ['rounds', 'questions', 'round_items', 'question_sources', 'jobs']
    .map(table => `(SELECT COUNT(*) FROM ${table}${condition})`).join(',')
  const { stdout } = await promisify(execFile)('mysql.exe', ['--no-defaults', '--protocol=TCP',
    '--host=127.0.0.1', `--port=${port}`, '--user=root', `--database=${schema}`, '-BN', `--execute=${sql}`])
  return stdout.trim().split('\t').map(Number)
}

async function configure(page, model, key = fixtureKey) {
  const modal = settings(page)
  if (!await modal.isVisible()) await button(page, '模型配置').click()
  await modal.getByRole('radio', { name: 'DeepSeek' }).check()
  await modal.getByLabel('API Key', { exact: true }).fill(key)
  const selector = modal.getByLabel('推荐模型候选（待真实服务验证）')
  if (model.startsWith('deepseek-')) await selector.selectOption(model)
  else {
    await selector.selectOption('')
    await modal.getByLabel('模型名称', { exact: true }).fill(model)
  }
  return modal
}

async function probe(page, modal, status = 200) {
  const pending = page.waitForResponse(response => response.url() === probeUrl())
  await button(modal, '测试连接').click()
  const response = await pending
  const result = await data(response, status)
  return { result, id: response.headers()['x-request-id'] }
}

async function openStudy(page, item) {
  await page.getByRole('link', { name: '继续学习', exact: true }).click()
  await page.getByRole('link', { name: `开始学习 ${item.name}`, exact: true }).click()
}

async function openStart(page, item, mode, count, expected = 202) {
  await openStudy(page, item)
  const modal = dialog(page, '新轮设置')
  await modal.getByLabel('题型').selectOption(mode)
  if (count) await modal.getByLabel('主观题数量').selectOption(String(count))
  await modal.getByLabel('难度').selectOption('COURSE_EXAM')
  const started = page.waitForResponse(response => response.url() === endpoint(`/tests/${item.id}/rounds`)
    && response.request().method() === 'POST')
  await button(modal, '确认设置').click()
  const consent = dialog(page, '学习内容发送确认')
  const needsConsent = await Promise.race([consent.waitFor().then(() => true), started.then(() => false)])
  if (needsConsent) await button(consent, '同意并继续').click()
  return data(await started, expected)
}

async function untilJob(page, id, state) {
  for (let attempt = 0; attempt < 125; attempt++) {
    const job = await api(page, 'GET', `/jobs/${id}`)
    if (job.status === state) return job
    await setTimeout(40)
  }
  assert.fail(`任务 ${id} 未到达 ${state}`)
}

async function verifyDelayedProbe(page, change, latestText) {
  const modal = settings(page)
  let release, arrived
  const oldReady = new Promise(resolve => { arrived = resolve })
  const gap = new Promise(resolve => { release = resolve })
  let first = true
  const intercept = async route => {
    if (!first) return route.continue()
    first = false
    const response = await route.fetch()
    arrived()
    await gap
    await route.fulfill({ response })
  }
  await page.route(probeUrl(), intercept)
  try {
    await button(modal, '测试连接').click()
    await Promise.race([oldReady, setTimeout(8500, undefined, { ref: false }).then(() => {
      assert.fail('未截获旧模型探测响应')
    })])
    await change(modal)
    await button(modal, '测试连接').click()
    await exact(modal, latestText).waitFor()
    const oldResponse = page.waitForResponse(response => response.url() === probeUrl())
    release()
    await (await oldResponse).finished()
    await exact(modal, latestText).waitFor()
    assert.equal(await exact(modal, probePassed).count(), 0)
  } finally {
    release()
    await page.unroute(probeUrl(), intercept)
  }
}

test('U3-A02 DeepSeek probes, stale configuration and generation retry in official Vue', { timeout: 360000 }, async () => {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.ok(control)
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE })
  const profile = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const narrow = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const [admin, desktop, observer, phone] = await Promise.all([profile.newPage(), profile.newPage(),
    profile.newPage(), narrow.newPage()])
  for (const page of [admin, desktop, observer, phone]) page.setDefaultTimeout(8500)
  try {
    await unlink(control).catch(error => { if (error.code !== 'ENOENT') throw error })
    await adminLogin(admin)
    const run = crypto.randomUUID().slice(0, 8)
    const account = `DeepSeek.A.${run}`
    await register(admin, desktop, account)
    await login(desktop, account)
    await desktop.getByRole('link', { name: '暂不配置' }).click()
    const before = await counts()
    let modal = await configure(desktop, 'deepseek-flash')
    const success = await probe(desktop, modal)
    assert.deepEqual(success.result, { provider: 'DEEPSEEK', model: 'deepseek-flash',
      reachable: true, generationValidated: true })
    await exact(modal, probePassed).waitFor()
    await capture(desktop, 'desktop-probe-success')
    for (const [model, status, code, label] of [
      ...['echo', 'empty', 'truncated', 'non-json', 'partial', 'wrong-kind', 'bad-source']
        .map(name => [`fixture-${name}`, 502, 'MODEL_GENERATION_UNSUPPORTED', probeError]),
      ['fixture-permission', 502, 'MODEL_PERMISSION_DENIED', '当前 API Key 无权调用该模型。'],
      ['fixture-balance', 502, 'MODEL_PROVIDER_RATE_LIMITED', '模型服务限流或额度不足，请稍后再试。'],
      ['fixture-timeout', 504, 'MODEL_TIMEOUT', '模型调用超时，请重试。'],
      ['fixture-missing', 502, 'MODEL_NOT_AVAILABLE', '模型不可用，请检查模型名称和服务权限。'],
    ]) {
      modal = await configure(desktop, model)
      const failed = await probe(desktop, modal, status)
      assert.equal(failed.result.code, code)
      await exact(modal, label).waitFor()
      if (model === 'fixture-truncated') {
        console.info('Controlled probe request IDs', success.id, failed.id)
        await capture(desktop, 'desktop-truncated')
      }
    }
    modal = await configure(desktop, 'fixture-manual')
    assert.equal((await probe(desktop, modal)).result.model, 'fixture-manual')
    await exact(modal, probePassed).waitFor()
    console.info('Controlled manual probe passed')
    await verifyDelayedProbe(desktop, async modal => {
      await modal.getByRole('radio', { name: 'OpenAI' }).check()
      await modal.getByLabel('API Key', { exact: true }).fill(fixtureKey)
      await modal.getByLabel('推荐模型候选（待真实服务验证）').selectOption('gpt-5-mini')
    }, '连接成功。')
    await modal.getByRole('radio', { name: 'DeepSeek' }).check()
    await verifyDelayedProbe(desktop, modal => modal.getByLabel('模型名称', { exact: true }).fill('fixture-echo'), probeError)
    await modal.getByLabel('模型名称', { exact: true }).fill('fixture-manual')
    await verifyDelayedProbe(desktop, modal => modal.getByLabel('API Key', { exact: true }).fill(fixtureKey + '-auth'),
      '模型服务商未通过认证，请检查 API Key。')
    console.info('Controlled stale provider, model and key probes verified')
    assert.deepEqual(await counts(), before)
    await button(modal, '取消').click()

    await login(observer, account)
    await observer.getByRole('link', { name: '暂不配置' }).click()
    const failureTest = await exercise(desktop, `DeepSeek diagnosis ${run}`)
    await desktop.goto(`${origin}/learning/${failureTest.id}`)
    await observer.goto(`${origin}/learning/${failureTest.id}`)
    for (const page of [desktop, observer]) {
      modal = await configure(page, 'deepseek-v4-pro', fixtureKey + '-capability')
      await probe(page, modal)
      await exact(modal, probePassed).waitFor()
      await button(modal, '确定').click()
    }
    await writeFile(control, '')
    const started = await openStart(desktop, failureTest, 'MIXED', 2)
    const failed = await untilJob(desktop, started.jobId, 'FAILED')
    assert.equal(failed.failure.code, 'MODEL_GENERATION_UNSUPPORTED')
    assert.deepEqual(await counts(failureTest.id), [1, 0, 0, 0, 1])
    await desktop.getByRole('alert').filter({ hasText: '请重新测试连接。' }).waitFor()
    await capture(desktop, 'desktop-invalidated')
    await button(desktop, '重新测试连接').click()
    await exact(settings(desktop), '请重新测试连接。').waitFor()
    await button(settings(desktop), '取消').click()
    await openStudy(observer, failureTest)
    await exact(observer, '当前模型未能生成符合要求的题组。').waitFor()
    await button(observer, '模型配置').click()
    await exact(settings(observer), probePassed).waitFor()
    await button(settings(observer), '取消').click()
    await unlink(control)
    modal = await configure(desktop, 'deepseek-flash')
    await probe(desktop, modal)
    await button(modal, '确定').click()
    const retriedResponse = desktop.waitForResponse(response => response.url() === endpoint(`/tests/${failureTest.id}/rounds`))
    await button(desktop, '重新生成').click()
    const retry = await data(await retriedResponse, 202)
    assert.equal(retry.jobId, started.jobId)
    assert.equal(retry.round.id, started.round.id)
    assert.deepEqual(retry.round.settings, started.round.settings)
    await untilJob(desktop, retry.jobId, 'SUCCEEDED')
    await desktop.getByText(/SINGLE synthetic question|MULTI synthetic question/).first().waitFor()
    assert.deepEqual(await counts(failureTest.id), [1, 20, 20, 20, 1])
    console.info('Controlled generation retry', retry.round.id, retry.jobId, retry.round.settings.distribution)

    await login(phone, account)
    await button(phone, '模型配置').waitFor()
    await button(phone, '切换到黑板主题').click()
    modal = await configure(phone, 'fixture-empty')
    assert.equal((await probe(phone, modal, 502)).result.code, 'MODEL_GENERATION_UNSUPPORTED')
    await exact(modal, probeError).waitFor()
    await capture(phone, 'phone-probe-failure')
    await button(modal, '取消').click()
    modal = await configure(phone, 'deepseek-v4-pro', fixtureKey + '-insufficient')
    await probe(phone, modal)
    await exact(modal, probePassed).waitFor()
    await capture(phone, 'phone-probe-success')
    await button(modal, '确定').click()
    const material = await exercise(phone, `DeepSeek material ${run}`)
    const deficient = await openStart(phone, material, 'SUBJECTIVE_ONLY', 2)
    const incomplete = await untilJob(phone, deficient.jobId, 'FAILED')
    assert.equal(incomplete.failure.code, 'QUESTION_SET_INCOMPLETE')
    await exact(phone, '模型未生成符合要求的完整题组，请重试。').waitFor()
    await button(phone, '模型配置').click()
    await exact(settings(phone), probePassed).waitFor()
    await button(settings(phone), '取消').click()
    assert.deepEqual(await counts(material.id), [1, 0, 0, 0, 1])

    const queued = await exercise(phone, `DeepSeek busy ${run}`)
    const queueUrl = endpoint(`/tests/${queued.id}/rounds`)
    await phone.route(queueUrl, route => route.fulfill({ status: 429, json: {
      error: { code: 'TASK_QUEUE_FULL', field: null, message: '等待任务较多，请稍后再试。' },
    } }))
    assert.equal((await openStart(phone, queued, 'CHOICE_ONLY', undefined, 429)).code, 'TASK_QUEUE_FULL')
    await exact(phone, '等待任务较多，请稍后再试。').waitFor()
    await phone.unroute(queueUrl)
    await button(phone, '模型配置').click()
    await exact(settings(phone), probePassed).waitFor()
    await button(settings(phone), '取消').click()
    assert.deepEqual(await counts(queued.id), [0, 0, 0, 0, 0])

    const stale = await exercise(desktop, `DeepSeek stale generation ${run}`)
    modal = await configure(desktop, 'deepseek-v4-pro', fixtureKey + '-capability')
    await probe(desktop, modal)
    await button(modal, '确定').click()
    await writeFile(control, '')
    const progressReads = /\/api\/v1\/(jobs|rounds)\/[a-f0-9-]{36}$/
    await desktop.route(progressReads, route => route.abort('timedout'))
    try {
      const original = await openStart(desktop, stale, 'CHOICE_ONLY')
      const terminal = await untilJob(desktop, original.jobId, 'FAILED')
      assert.equal(terminal.failure.code, 'MODEL_GENERATION_UNSUPPORTED')
      modal = await configure(desktop, 'fixture-manual')
      await probe(desktop, modal)
      await exact(modal, probePassed).waitFor()
      await button(modal, '确定').click()
    } finally {
      await desktop.unroute(progressReads)
    }
    await exact(desktop, '当前模型未能生成符合要求的题组。').waitFor()
    assert.equal(await desktop.getByText(/请重新测试连接/).count(), 0)
    await button(desktop, '模型配置').click()
    await exact(settings(desktop), probePassed).waitFor()
    await button(settings(desktop), '取消').click()
    assert.deepEqual(await counts(stale.id), [1, 0, 0, 0, 1])
  } finally {
    await unlink(control).catch(error => { if (error.code !== 'ENOENT') throw error })
    await browser.close()
  }
})
