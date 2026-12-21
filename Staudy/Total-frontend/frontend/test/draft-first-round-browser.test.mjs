import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { tabApi } from './tab-api.mjs'
import { writeControlledClock } from './controlled-clock.mjs'

const origin = process.env.STAUDY_TEST_WEB_URL
const clock = process.env.STAUDY_TEST_ACCOUNT_CLOCK_FILE
const gates = process.env.STAUDY_TEST_DRAFT_GATES
const evidence = process.env.STAUDY_TEST_EVIDENCE_DIR
const password = 'Browser!DraftLearner9'
const button = (page, name) => page.getByRole('button', { name, exact: true })
const heading = (page, name) => page.getByRole('heading', { name, exact: true })
const link = (page, name) => page.getByRole('link', { name, exact: true })
const endpoint = path => `${origin}/api/v1${path}`
const draftFiles = page => page.getByRole('list', { name: '草稿资料' })
const fileCheck = (page, name) => draftFiles(page).getByRole('checkbox', { name, exact: true })
const all = page => page.getByRole('checkbox', { name: '全选', exact: true })
const create = page => button(page, '使用成功文件创建')
const settings = page => page.getByRole('dialog', { name: '新轮设置' })
const count = (page, selected, ready) => page.getByText(`已选 ${selected} / 可选 ${ready}`, { exact: true }).waitFor()
const file = name => ({ name, mimeType: 'text/plain', buffer: Buffer.from(`Synthetic notes for ${name}. Index and transaction.`) })

async function data(response, expected = 200) {
  assert.equal(response.status(), expected, await response.text())
  const body = await response.json()
  return expected < 400 ? body.data : body.error
}

const session = async page => data(await tabApi(page).get(endpoint('/auth/session')))

async function api(page, method, path, value, expected) {
  const headers = method === 'GET' ? undefined : {
    'X-CSRF-TOKEN': (await session(page)).csrfToken, 'Idempotency-Key': crypto.randomUUID(),
  }
  return data(await tabApi(page).fetch(endpoint(path), { method, headers, data: value }), expected)
}

async function login(page, account, secret = password) {
  await heading(page, '登录').waitFor()
  await page.getByLabel('账号', { exact: true }).fill(account)
  await page.getByLabel('密码', { exact: true }).fill(secret)
  await button(page, '登录').click()
}

async function loginAdmin(page) {
  const name = process.env.STAUDY_TEST_ADMIN_ACCOUNT
  const changed = process.env.STAUDY_TEST_ADMIN_CHANGED_PASSWORD
  await page.goto(`${origin}/login`)
  await login(page, name, changed)
  const wrong = page.getByText('账号或密码不正确。', { exact: true })
  await heading(page, '账号管理').or(wrong).waitFor()
  if (await wrong.isVisible()) {
    await login(page, name, process.env.STAUDY_TEST_INITIAL_PASSWORD)
    await heading(page, '修改密码').waitFor()
    await page.getByLabel('新密码', { exact: true }).fill(changed)
    await page.getByLabel('确认新密码', { exact: true }).fill(changed)
    await button(page, '保存新密码').click()
  }
  await heading(page, '账号管理').waitFor()
}

async function register(admin, page, account) {
  const { code } = await api(admin, 'POST', '/admin/invitations', undefined, 201)
  await page.goto(`${origin}/login`)
  return (await api(page, 'POST', '/auth/register', {
    account, invitationCode: code, password, passwordConfirmation: password,
  }, 201)).user
}

async function newDraft(page, name, files) {
  await link(page, '新建测试').click()
  await button(page, '选择上传文件').click()
  const modal = page.getByRole('dialog', { name: '测试名称' })
  await modal.getByLabel('测试名称').fill(name)
  const picker = page.waitForEvent('filechooser')
  const batch = page.waitForResponse(response => response.url() === endpoint('/upload-batches')
    && response.request().method() === 'POST')
  await button(modal, '选择文件').click()
  const opened = await data(await batch, 201)
  await (await picker).setFiles(files)
  return opened
}

async function append(page, files) {
  const picker = page.waitForEvent('filechooser')
  await button(page, '重新选择').click()
  await (await picker).setFiles(files)
}

async function waitForFile(path) {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (await stat(path).catch(() => null)) return
    await setTimeout(50)
  }
  assert.fail('Controlled parse was not reached')
}

async function capture(page, label) {
  if (evidence) await page.screenshot({ path: join(evidence, `stage3-${label}.png`) })
}

async function firstSettings(page) {
  await settings(page).waitFor()
  assert.equal(await settings(page).getByLabel('难度').inputValue(), 'COURSE_EXAM')
  await settings(page).getByLabel('题型').selectOption('SUBJECTIVE_ONLY')
  await settings(page).getByLabel('主观题数量').selectOption('2')
  await settings(page).getByLabel('难度').selectOption('ADVANCED')
  await button(settings(page), '确认设置').click()
}

async function setupModel(page, name) {
  const missing = page.getByRole('dialog', { name: '请先配置模型' })
  await button(missing, '去配置').click()
  const modal = page.getByRole('dialog', { name: '模型配置' })
  await modal.getByLabel('推荐模型').selectOption('')
  await modal.getByRole('textbox', { name: '模型名称', exact: true }).fill(name)
  await modal.getByLabel('API Key', { exact: true }).fill('synthetic-draft-test-model-key')
  await button(modal, '测试连接').click()
  await modal.getByText(/连接成功|连接可用/).waitFor()
  await button(modal, '确定').click()
  const consent = page.getByRole('dialog', { name: '学习内容发送确认' })
  await consent.waitFor()
  return consent
}

function observeWrites(page, pathname) {
  const writes = []
  page.on('request', request => {
    if (request.method() === 'POST' && pathname.test(new URL(request.url()).pathname)) writes.push(request)
  })
  return writes
}

function waitForWrite(page, path) {
  return page.waitForResponse(response => response.url() === endpoint(path) && response.request().method() === 'POST')
}

async function invalidateFile(fileId) {
  const schema = process.env.STAUDY_TEST_DRAFT_SCHEMA
  const port = process.env.STAUDY_TEST_DRAFT_DB_PORT
  assert.match(schema ?? '', /^staudy_python_test_u3_upload_[a-z0-9_]+$/)
  assert.match(port ?? '', /^\d+$/)
  assert.match(fileId, /^[a-f0-9-]{36}$/)
  const sql = `UPDATE files SET status='FAILED',stage='PARSE',error_code='FILE_PARSE_FAILED',retry_mode='RETRY'
    WHERE id=UUID_TO_BIN('${fileId}') AND status='READY'`
  await promisify(execFile)('mysql.exe', ['--no-defaults', '--protocol=TCP', '--host=127.0.0.1', `--port=${port}`,
    '--user=root', `--database=${schema}`, `--execute=${sql}`])
}

test('U3-N11 default selection and native select all include every ready file', { timeout: 35000 }, async () => {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE })
  try {
    await writeControlledClock(clock, new Date().toISOString())
    const profile = await browser.newContext()
    const [admin, a] = await Promise.all([profile.newPage(), profile.newPage()])
    for (const page of [admin, a]) page.setDefaultTimeout(9000)
    await loginAdmin(admin)
    const run = crypto.randomUUID().slice(0, 8)
    const learner = await register(admin, a, `Draft.A.${run}`)
    await login(a, learner.account)
    await link(a, '暂不配置').click()
    await newDraft(a, `Draft ${run}`, [])
    await count(a, 0, 0)
    assert.equal(await all(a).isDisabled(), true)
    await append(a, ['one.txt', 'two.txt'].map(file))
    await fileCheck(a, 'two.txt').waitFor()
    await count(a, 0, 2)
    assert.equal(await create(a).isDisabled(), true)
    await all(a).focus()
    await a.keyboard.press('Space')
    await count(a, 2, 2)
    assert.equal(await fileCheck(a, 'one.txt').isChecked(), true)
  } finally {
    await browser.close()
  }
})

test('U3-A01 and U3-A08 draft snapshot, two tabs, resilient creation and the first round', {
  timeout: 150000,
}, async t => {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.ok(gates && clock)
  const run = crypto.randomUUID().slice(0, 8)
  const gate = join(gates, run)
  await mkdir(gate)
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE })
  const profile = await browser.newContext({ viewport: { width: 1440, height: 900 }, hasTouch: true })
  const [admin, a, a2, b] = await Promise.all(Array.from({ length: 4 }, () => profile.newPage()))
  for (const page of [admin, a, a2, b]) page.setDefaultTimeout(11000)
  await b.setViewportSize({ width: 390, height: 844 })
  try {
    await writeControlledClock(clock, new Date().toISOString())
    await loginAdmin(admin)
    const userA = await register(admin, a, `DraftFlow.A.${run}`)
    const userB = await register(admin, b, `DraftFlow.B.${run}`)
    await a2.goto(`${origin}/login`)
    await Promise.all([login(a, userA.account), login(a2, userA.account), login(b, userB.account)])
    for (const page of [a, a2, b]) await link(page, '暂不配置').click()
    const aRounds = observeWrites(a, /\/api\/v1\/tests\/[^/]+\/rounds$/)
    const bRounds = observeWrites(b, /\/api\/v1\/tests\/[^/]+\/rounds$/)
    const oldName = `已有测试 ${run}`
    await newDraft(a, oldName, [file('existing.txt')])
    await count(a, 0, 1)
    await all(a).check()
    await create(a).click()
    await button(settings(a), '取消').click()
    assert.equal(aRounds.length, 0)

    const initial = Array.from({ length: 16 }, (_, index) => `ready-${String(index + 1).padStart(2, '0')}.txt`)
    const failedName = `draft-retry-${run}.txt`
    const lateName = `draft-late-${run}.txt`
    const batch = await newDraft(a, `原草稿 ${run}`, [...initial, failedName].map(file))
    await count(a, 0, initial.length)
    await button(draftFiles(a), '重试').waitFor()
    assert.equal(await create(a).isDisabled(), true)
    const offscreen = fileCheck(a, initial.at(-1))
    assert.equal(await offscreen.evaluate(element => element.getBoundingClientRect().top >= innerHeight), true)
    await capture(a, 'desktop-default')
    await all(a).click()
    await count(a, initial.length, initial.length)
    assert.equal(await offscreen.isChecked(), true)
    await fileCheck(a, initial[0]).uncheck()
    assert.equal(await all(a).evaluate(element => element.indeterminate), true)
    await capture(a, 'desktop-mixed')
    await all(a).focus()
    await a.keyboard.press('Space')
    await count(a, initial.length, initial.length)
    await a.keyboard.press('Space')
    await count(a, 0, initial.length)

    await append(a, [file(lateName)])
    await waitForFile(join(gate, 'parse-entered'))
    await draftFiles(a).getByText(lateName, { exact: true }).waitFor()
    await all(a).click()
    await count(a, initial.length, initial.length)
    await writeFile(join(gate, 'parse-resume'), '')
    await count(a, initial.length, initial.length + 1)
    assert.equal(await fileCheck(a, lateName).isChecked(), false)
    assert.equal(await all(a).evaluate(element => element.indeterminate), true)
    await writeFile(join(gate, 'parse-retry'), '')
    await button(draftFiles(a), '重试').click()
    await count(a, initial.length, initial.length + 2)
    assert.equal(await fileCheck(a, failedName).isChecked(), false)

    await a.reload()
    await count(a, initial.length, initial.length + 2)
    await a2.goto(`${origin}/new-test`)
    await count(a2, 0, initial.length + 2)
    assert.equal(await create(a2).isDisabled(), true)
    const files = (await api(a, 'GET', `/upload-batches/${batch.id}`)).files
    const invalid = files.find(item => item.fileName === initial[0])
    await invalidateFile(invalid.id)
    await count(a, initial.length - 1, initial.length + 1)
    assert.equal(await fileCheck(a, initial[0]).count(), 0)
    await button(draftFiles(a), '重试').click()
    await count(a, initial.length - 1, initial.length + 2)
    assert.equal(await fileCheck(a, initial[0]).isChecked(), false)
    await fileCheck(a2, initial[0]).check()
    await count(a2, 1, initial.length + 2)
    await count(a, initial.length - 1, initial.length + 2)
    await a2.reload()
    await count(a2, 1, initial.length + 2)
    assert.notEqual(await a.evaluate(() => sessionStorage.getItem('staudy:tab-context')),
      await a2.evaluate(() => sessionStorage.getItem('staudy:tab-context')))

    const mobileDirectory = join(gate, 'folder')
    await mkdir(mobileDirectory)
    await writeFile(join(mobileDirectory, 'mobile-one.txt'), 'Synthetic mobile fixture on indexes and queries.')
    await writeFile(join(mobileDirectory, 'mobile-omit.txt'), 'This file is excluded in the folder preview.')
    await link(b, '新建测试').click()
    await button(b, '选择文件夹').tap()
    const nameDialog = b.getByRole('dialog', { name: '测试名称' })
    const bName = `窄屏首轮 ${run}`
    await nameDialog.getByLabel('测试名称').fill(bName)
    const folderPicker = b.waitForEvent('filechooser')
    const mobileOpened = waitForWrite(b, '/upload-batches')
    await button(nameDialog, '选择文件夹').tap()
    await (await folderPicker).setFiles(mobileDirectory)
    const mobileBatch = await data(await mobileOpened, 201)
    const preview = b.getByRole('region', { name: '上传预览' })
    const omitted = preview.getByRole('checkbox', { name: /mobile-omit\.txt$/ })
    await omitted.waitFor()
    assert.equal(await omitted.isChecked(), true)
    assert.equal(await preview.getByRole('checkbox', { name: /mobile-one\.txt$/ }).isChecked(), true)
    await omitted.tap()
    await button(b, '上传所选文件').tap()
    await count(b, 0, 1)
    await all(b).tap()
    await count(b, 1, 1)
    assert.ok(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await capture(b, 'mobile-selected')
    assert.equal((await api(b, 'GET', `/upload-batches/${batch.id}`, undefined, 404)).code, 'RESOURCE_NOT_FOUND')

    await a.getByLabel('测试名称', { exact: true }).fill(oldName)
    const duplicate = waitForWrite(a, '/tests')
    await create(a).click()
    const rejected = await duplicate
    assert.equal((await data(rejected, 409)).code, 'TEST_NAME_EXISTS')
    const oldKey = rejected.request().headers()['idempotency-key']
    await count(a, initial.length - 1, initial.length + 2)
    const aName = `桌面首轮 ${run}`
    await a.getByLabel('测试名称', { exact: true }).fill(aName)
    const selected = files.filter(item => initial.slice(1).includes(item.fileName)).map(item => item.id).sort()

    let releaseCompetitor
    let allowCommit
    let markCreating
    let commit
    let aPosts = 0
    const committed = new Promise(resolve => { releaseCompetitor = resolve })
    const creating = new Promise(resolve => { markCreating = resolve })
    const proceed = new Promise(resolve => { allowCommit = resolve })
    const a2Write = waitForWrite(a2, '/tests')
    await a.route(endpoint('/tests'), async route => {
      if (route.request().method() !== 'POST') return route.continue()
      aPosts++
      markCreating()
      await proceed
      const response = await route.fetch()
      commit = { response, test: await data(response, 201), body: route.request().postDataJSON(), key: route.request().headers()['idempotency-key'] }
      releaseCompetitor()
      await route.abort()
    })
    await a2.route(endpoint('/tests'), async route => {
      if (route.request().method() === 'POST') await committed
      await route.continue()
    })
    const clicks = Promise.all([create(a).dblclick(), create(a2).click()])
    await creating
    try {
      assert.equal(await all(a).isDisabled(), true)
    } finally {
      allowCommit()
    }
    await clicks
    await committed
    const competitor = await data(await a2Write, 409)
    assert.equal(competitor.code, 'UPLOAD_BATCH_COMMITTED')
    assert.equal(competitor.details.testId, commit.test.id)
    assert.equal(aPosts, 1)
    assert.notEqual(commit.key, oldKey)
    assert.equal('difficulty' in commit.body, false)
    assert.deepEqual(commit.body.fileIds, selected)
    assert.deepEqual(commit.test.files.map(item => item.id).sort(), selected)
    await Promise.all([settings(a).waitFor(), settings(a2).waitFor()])
    assert.equal(aRounds.length, 0)
    assert.equal((await api(a, 'GET', `/tests/${commit.test.id}/resume`)).round, null)
    assert.equal((await api(a, 'GET', '/tests')).items.filter(item => item.name === aName).length, 1)
    assert.match(a.url(), new RegExp(`/learning/${commit.test.id}$`))
    await capture(a, 'desktop-first-settings')
    await button(settings(a), '取消').click()
    await button(settings(a2), '取消').click()
    await a.goto(`${origin}/learning`)
    await link(a, `开始学习 ${aName}`).click()
    await firstSettings(a)
    const consent = await setupModel(a, `fixture-draft-fail-${run}`)
    assert.equal(aRounds.length, 0)
    const first = waitForWrite(a, `/tests/${commit.test.id}/rounds`)
    await button(consent, '同意并继续').click()
    const admitted = await first
    const failedRound = (await data(admitted, 202)).round
    assert.deepEqual(admitted.request().postDataJSON(), { provider: 'OPENAI', model: `fixture-draft-fail-${run}`,
      mode: 'SUBJECTIVE_ONLY', difficulty: 'ADVANCED', subjectiveCount: 2 })
    await button(a, '重新生成').waitFor()
    await capture(a, 'desktop-model-failed')
    await writeFile(join(gate, 'model-retry'), '')
    const retry = waitForWrite(a, `/tests/${commit.test.id}/rounds`)
    await button(a, '重新生成').click()
    const retried = await retry
    const sameRound = (await data(retried, 202)).round
    assert.equal(retried.request().postDataJSON().retryRoundId, failedRound.id)
    assert.equal(sameRound.id, failedRound.id)
    assert.deepEqual(sameRound.settings, failedRound.settings)
    await a.getByLabel('主观答案').waitFor()

    const mobileCreate = waitForWrite(b, '/tests')
    await create(b).tap()
    const mobileResponse = await mobileCreate
    const mobile = await data(mobileResponse, 201)
    await settings(b).waitFor()
    assert.equal(bRounds.length, 0)
    assert.equal(mobile.files.length, 1)
    assert.match(mobile.files[0].relativePath, /mobile-one\.txt$/)
    await capture(b, 'mobile-first-settings')
    await firstSettings(b)
    const mobileConsent = await setupModel(b, 'fixture-stage3-mobile')
    assert.equal(bRounds.length, 0)
    const mobileBegin = waitForWrite(b, `/tests/${mobile.id}/rounds`)
    await button(mobileConsent, '同意并继续').tap()
    const mobileRound = (await data(await mobileBegin, 202)).round
    await b.getByLabel('主观答案').waitFor()
    assert.ok(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await capture(b, 'mobile-first-question')

    await newDraft(a2, `换批次 ${run}`, [file('new-batch-first.txt')])
    await count(a2, 0, 1)
    await all(a2).check()
    await button(a2, '放弃草稿').click()
    await button(a2.getByRole('dialog', { name: '放弃这份草稿？' }), '确认放弃').click()
    await button(a2, '选择上传文件').waitFor()
    await newDraft(a2, `重新上传 ${run}`, [file('new-batch-second.txt')])
    await count(a2, 0, 1)
    assert.equal((await session(a)).user.id, userA.id)
    assert.equal((await session(b)).user.id, userB.id)
    t.diagnostic(JSON.stringify({ desktop: { batch: batch.id, test: commit.test.id, files: selected, round: sameRound.id,
      createRequest: commit.response.headers()['x-request-id'], retryRequest: retried.headers()['x-request-id'] },
      mobile: { batch: mobileBatch.id, test: mobile.id, files: mobile.files.map(item => item.id), round: mobileRound.id,
        createRequest: mobileResponse.headers()['x-request-id'] } }))
  } finally {
    await writeFile(join(gate, 'parse-resume'), '')
    await browser.close()
  }
})
