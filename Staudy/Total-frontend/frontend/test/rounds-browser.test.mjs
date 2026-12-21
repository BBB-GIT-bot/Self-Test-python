import { tabApi } from './tab-api.mjs'
import assert from 'node:assert/strict'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { sampleFile } from './sample-files.mjs'
import { setTimeout as wait } from 'node:timers/promises'
import { writeControlledClock } from './controlled-clock.mjs'

const origin = process.env.STAUDY_TEST_WEB_URL
const gateDirectory = process.env.STAUDY_TEST_MODEL_GATES
const accountClock = process.env.STAUDY_TEST_ACCOUNT_CLOCK_FILE
const fixtureKey = 'browser-fixture-model-key'
const learnerPassword = 'Browser!RoundsFixture8'
const newLearnerPassword = 'Browser!RoundsChanged9'
const sampleA = sampleFile('资料A-索引基础.txt')
const sampleB = sampleFile('资料B-事务与查询.md')
const testName = '资料出题普通轮'
const api = path => `${origin}/api/v1${path}`
const button = (root, name) => root.getByRole('button', { name, exact: typeof name === 'string' })
const heading = (root, name) => root.getByRole('heading', { name, exact: typeof name === 'string' })
const show = locator => locator.waitFor({ state: 'visible' })
const state = (page, value) => page.locator(`[data-round-state="${value}"]`)
const stem = page => page.getByTestId('question-stem')

function reply(page, path, method = 'GET') {
  return page.waitForResponse(response => response.request().method() === method
    && new URL(response.url()).pathname === `/api/v1${path}`)
}

async function data(response, expected = 200) {
  const body = await response.json()
  assert.equal(response.status(), expected, JSON.stringify({ path: new URL(response.url()).pathname, error: body.error }))
  return body.data
}

async function problem(response, status, code) {
  assert.equal(response.status(), status, new URL(response.url()).pathname)
  assert.equal((await response.json()).error.code, code)
}

async function csrf(request) {
  return { 'X-CSRF-TOKEN': (await data(await request.get(api('/auth/session')))).csrfToken }
}

async function login(page, account, password) {
  await page.goto(origin)
  await submitLogin(page, account, password)
}

async function submitLogin(page, account, password) {
  await page.getByLabel('账号', { exact: true }).fill(account)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await button(page, '登录').click()
}

async function expireAccountSession(page) {
  const { idleExpiresAt } = await data(await tabApi(page).get(api('/auth/session')))
  await setControlledClock(idleExpiresAt)
}

const setControlledClock = instant => writeControlledClock(accountClock, instant)

async function changePassword(page, password) {
  await page.getByLabel('新密码', { exact: true }).fill(password)
  await page.getByLabel('确认新密码', { exact: true }).fill(password)
  await button(page, '保存新密码').click()
}

async function invite(admin, browser, account) {
  const { code } = await data(await tabApi(admin).post(api('/admin/invitations'), {
    headers: { ...await csrf(tabApi(admin)), 'Idempotency-Key': crypto.randomUUID() },
  }), 201)
  const guest = await browser.newContext()
  try {
    await data(await tabApi(guest).post(api('/auth/register'), {
      headers: await csrf(tabApi(guest)),
      data: { account, invitationCode: code, password: learnerPassword, passwordConfirmation: learnerPassword },
    }), 201)
  } finally {
    await guest.close()
  }
}

async function skipIntro(page) {
  await page.getByRole('link', { name: '暂不配置', exact: true }).click()
}

async function openSavedTest(page, name = testName) {
  await page.getByRole('navigation', { name: '学习导航' }).getByRole('link', { name: '继续学习' }).click()
  await page.getByRole('link', { name: `开始学习 ${name}`, exact: true }).click()
  await show(heading(page, name))
}

async function confirmRoundSettings(page, mode = 'CHOICE_ONLY', difficulty = 'COURSE_EXAM', count) {
  const settings = page.getByRole('dialog', { name: '新轮设置' })
  await settings.getByLabel('题型').selectOption(mode)
  await settings.getByLabel('难度').selectOption(difficulty)
  if (count) await settings.getByLabel('主观题数量').selectOption(String(count))
  await button(settings, '确认设置').click()
}

async function createTest(page, checkFailure = false, name = testName, truncateFixture = false) {
  await page.getByRole('link', { name: '新建学习测试', exact: true }).click()
  if (checkFailure) {
    await show(page.getByText('还没有选择资料。', { exact: true }))
    await button(page, '选择上传文件').click()
    await button(page.getByRole('dialog'), '取消').click()
  }
  await button(page, '选择上传文件').click()
  const names = page.getByRole('dialog')
  await names.getByLabel('测试名称').fill(name)
  const chooser = page.waitForEvent('filechooser')
  await button(names, '选择文件').click()
  const picker = await chooser
  const samples = [
    { name: '资料A-索引基础.txt', mimeType: 'text/plain', buffer: await readFile(sampleA) },
    { name: '资料B-事务与查询.md', mimeType: 'text/markdown', buffer: await readFile(sampleB) },
    { name: '未勾选.txt', mimeType: 'text/plain', buffer: Buffer.from('BROWSER_FIXTURE_EXCLUDED_SOURCE') },
  ]
  if (truncateFixture) {
    samples[0].buffer = samples[0].buffer.subarray(0, 300)
    samples[1].buffer = samples[1].buffer.subarray(0, 300)
  }
  if (checkFailure) {
    await picker.setFiles({ name: '损坏的资料.docx', mimeType: 'application/octet-stream', buffer: Buffer.from('invalid Word') })
    await show(page.getByText(/无法解析该资料/))
    assert.equal(await button(page, '使用成功文件创建').isEnabled(), false)
    const append = page.waitForEvent('filechooser')
    await button(page, '重新选择').click()
    await (await append).setFiles(samples)
  } else {
    await picker.setFiles(samples)
  }
  const draft = page.getByRole('list', { name: '草稿资料' })
  await draft.getByRole('checkbox', { name: /资料A-索引基础/ }).check()
  await draft.getByRole('checkbox', { name: /资料B-事务与查询/ }).check()
  const excluded = draft.getByRole('checkbox', { name: /未勾选/ })
  await show(excluded)
  await excluded.uncheck()
  const created = reply(page, '/tests', 'POST')
  await button(page, '使用成功文件创建').click()
  const detail = await data(await created, 201)
  assert.deepEqual(detail.files.map(file => file.fileName).sort(), ['资料A-索引基础.txt', '资料B-事务与查询.md'])
  await show(page.getByRole('dialog', { name: '新轮设置' }))
  return detail.id
}

async function registerFromInvitation(admin, learner, account) {
  await admin.getByRole('link', { name: '邀请码', exact: true }).click()
  await button(admin, '生成邀请码').click()
  const invitation = admin.getByRole('dialog', { name: '邀请码已生成' })
  const code = await invitation.getByLabel('邀请码', { exact: true }).inputValue()
  await button(invitation, '关闭').click()
  await learner.goto(origin)
  await learner.getByRole('link', { name: '创建账号', exact: true }).click()
  await learner.getByLabel('邀请码', { exact: true }).fill(code)
  await learner.getByLabel('账号', { exact: true }).fill(account)
  await learner.getByLabel('密码', { exact: true }).fill(learnerPassword)
  await learner.getByLabel('确认密码', { exact: true }).fill(learnerPassword)
  await button(learner, '创建账号').click()
  await show(learner.getByText('账号创建成功，请使用新账号登录。'))
}

async function noHorizontalScroll(page, locator) {
  await show(locator)
  await locator.scrollIntoViewIfNeeded()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    'Important controls should be reachable without horizontal scrolling')
  const box = await locator.boundingBox()
  assert.ok(box && box.x >= 0 && box.x + box.width <= page.viewportSize().width + 1)
}

async function configure(page, provider, model, { invalidKey = false, probe = false, observePending = false } = {}) {
  const dialog = page.getByRole('dialog', { name: '模型配置' })
  await show(dialog)
  await dialog.getByRole('radio', { name: provider, exact: true }).check()
  await dialog.getByLabel('推荐模型').selectOption('')
  await dialog.getByRole('textbox', { name: '模型名称', exact: true }).fill(model)
  const key = dialog.getByLabel('API Key', { exact: true })
  assert.equal(await key.getAttribute('type'), 'password')
  if (invalidKey) {
    await key.fill('invalid-browser-fixture-key')
    const response = reply(page, '/models/probe', 'POST')
    await button(dialog, '测试连接').click()
    await problem(await response, 502, 'MODEL_AUTH_FAILED')
    await show(dialog.getByRole('alert').filter({ hasText: /认证/ }))
  }
  await key.fill(fixtureKey)
  if (probe) {
    const response = reply(page, '/models/probe', 'POST')
    await button(dialog, '测试连接').click()
    if (observePending) {
      await show(button(dialog, '测试中…'))
      assert.equal(await button(dialog, '确定').isEnabled(), false)
    }
    assert.equal((await data(await response)).reachable, true)
    await show(dialog.getByText(/连接成功|连接可用/))
  }
  await button(dialog, '确定').click()
}

async function openConfig(page) {
  await button(page, '模型配置').click()
}

async function consent(page, action, testId) {
  const dialog = page.getByRole('dialog', { name: '学习内容发送确认' })
  await show(dialog)
  assert.match(await dialog.innerText(), /资[料源]/)
  const response = action === '同意并继续' ? reply(page, `/tests/${testId}/rounds`, 'POST') : null
  await button(dialog, action).click()
  return response ? data(await response, 202) : undefined
}

async function release(model) {
  await writeFile(join(gateDirectory, model), '')
}

async function getRound(page, id) {
  return data(await tabApi(page).get(api(`/rounds/${id}`)))
}

async function getVisibleQuestion(page, id, position) {
  await show(heading(page, new RegExp(`^第 ${position} 题`)))
  await show(stem(page))
  return getRound(page, id)
}

function roundProgress({ serverNow, ...value }) {
  return value
}

async function getResume(page, id) {
  return data(await tabApi(page).get(api(`/tests/${id}/resume?mode=normal`)))
}

async function holdFirstPoll(page) {
  await page.evaluate(() => {
    const fetchLive = window.fetch.bind(window)
    const held = window.roundFixturePoll = { roundRead: false, jobRead: false, snapshot: null }
    const unblockRound = new Promise(resolve => { held.releaseRound = resolve })
    const unblockJob = new Promise(resolve => { held.releaseJob = resolve })
    held.restore = () => { window.fetch = fetchLive }
    window.fetch = async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input, window.location.origin).pathname
      if (!held.roundRead && /^\/api\/v1\/rounds\/[^/]+$/.test(path) && (!init?.method || init.method === 'GET')) {
        held.roundRead = true
        const response = await fetchLive(input, init)
        held.snapshot = (await response.clone().json()).data
        await unblockRound
        return response
      }
      if (!held.jobRead && path.startsWith('/api/v1/jobs/')) {
        held.jobRead = true
        await unblockJob
      }
      return fetchLive(input, init)
    }
  })
}

async function heldRound(page) {
  await page.waitForFunction(() => !!window.roundFixturePoll?.snapshot, undefined, { timeout: 10_000 })
  const snapshot = await page.evaluate(() => window.roundFixturePoll.snapshot)
  assert.equal(snapshot.state, 'GENERATING')
  return snapshot
}

async function waitForJob(page, jobId, expected) {
  for (let i = 0; i < 150; i++) {
    const job = await data(await tabApi(page).get(api(`/jobs/${jobId}`)))
    if (job.status === expected) return job
    assert.ok(['WAITING', 'RUNNING'].includes(job.status), `Unexpected job terminal state: ${JSON.stringify(job)}`)
    await wait(50)
  }
  assert.fail(`Job ${jobId} did not end at ${expected}`)
}

async function select(page, optionIds, kind) {
  const role = kind === 'SINGLE' ? 'radio' : 'checkbox'
  for (const id of optionIds) {
    await page.getByRole(role, { name: new RegExp(`^${id}\\b`) }).check()
  }
}

async function submit(page, roundId, optionIds, kind) {
  await select(page, optionIds, kind)
  const response = reply(page, `/rounds/${roundId}/answers`, 'POST')
  await button(page, '提交答案').click()
  return data(await response)
}

async function advance(page, roundId, last = false) {
  const response = reply(page, `/rounds/${roundId}/advance`, 'POST')
  await button(page, last ? '查看成绩' : '下一题').click()
  return data(await response)
}

function fixtureNumber(question) {
  const match = question.stem.match(/(?:首轮|续轮) (?:SINGLE|MULTI) (\d+)/)
  assert.ok(match)
  return Number(match[1])
}

async function answerRemaining(page, roundId, count, choose) {
  for (let position = count + 1; position <= 20; position++) {
    const round = await getVisibleQuestion(page, roundId, position)
    assert.equal(round.currentPosition, position)
    assert.equal(round.state, 'ANSWERING')
    assert.equal(round.review, null)
    assert.equal(round.question.options.length, 4)
    assert.equal('correctOptionIds' in round.question, false)
    assert.equal('sources' in round.question, false)
    await show(stem(page).filter({ hasText: `${round.question.kind} ${fixtureNumber(round.question)} <b>` }))
    const { ids, correct } = choose(round.question, position)
    const graded = await submit(page, roundId, ids, round.question.kind)
    assert.equal(graded.attempt.correct, correct, `Position ${position}`)
    assert.equal(graded.round.answeredCount, position)
    assert.equal(graded.round.progressVersion, round.progressVersion + 1)
    if (!correct) {
      await show(state(page, 'REVIEWING'))
      const advanced = await advance(page, roundId, position === 20)
      assert.equal(advanced.progressVersion, graded.round.progressVersion + 1)
    }
  }
}

async function readScore(page, roundId, expectedCorrect, total) {
  await show(heading(page, '本轮成绩'))
  const result = await data(await tabApi(page).get(api(`/rounds/${roundId}/result`)))
  assert.equal(result.questionCount, total)
  assert.equal(result.answeredCount, total)
  assert.equal(result.correctCount, expectedCorrect)
  assert.equal(result.accuracy, expectedCorrect / total)
  return result
}

async function getResult(page, roundId, expectedCorrect) {
  const result = await readScore(page, roundId, expectedCorrect, 20)
  assert.equal(result.items.filter(item => item.question.kind === 'SINGLE').length, 10)
  assert.equal(result.items.filter(item => item.question.kind === 'MULTI').length, 10)
  assert.equal(new Set(result.items.map(item => item.question.stem)).size, 20)
  assert.deepEqual([...new Set(result.items.flatMap(item => item.attempt.sources.map(source => source.fileName)))].sort(),
    ['资料A-索引基础.txt', '资料B-事务与查询.md'])
  assert.ok(result.items.some(item => item.attempt.sources.some(source => source.lineStart > 0)))
  assert.ok(result.items.some(item => item.attempt.sources.some(source => source.sectionTitle)))
  return result
}

async function verifyOldResponse(page, freshState, expectedVersion) {
  await page.evaluate(async () => {
    window.roundFixturePoll.releaseRound()
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    window.roundFixturePoll.restore()
  })
  assert.equal(await state(page, freshState).getAttribute('data-round-version'), String(expectedVersion))
}

test('E-03, E-04 source checks, E-06, E-07, E-105 and E-106 with a test-only model', { timeout: 240_000 }, async t => {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.ok(gateDirectory, 'Use the same isolated gate directory as RoundBrowserFixture')
  const adminAccount = process.env.STAUDY_TEST_INITIAL_ADMIN
  const adminPassword = process.env.STAUDY_TEST_ADMIN_PASSWORD
  assert.ok(adminAccount?.startsWith('Browser.') && adminPassword, 'Use a synthetic administrator in the isolated instance')
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10)
  const evidence = resolve(gateDirectory, '..', 'browser-evidence', run)
  await mkdir(evidence, { recursive: true })
  const capture = (page, name) => page.getByRole('main').screenshot({ path: join(evidence, `${name}.png`) })
  const firstModel = `fixture-first-${run}`
  const insufficientModel = `fixture-insufficient-${run}`
  const nextModel = `fixture-next-${run}`
  const learnerA = `Browser.RoundsA.${run}`
  const learnerB = `Browser.RoundsB.${run}`
  try {
    const admin = await browser.newPage()
    const initialPassword = process.env.STAUDY_TEST_INITIAL_PASSWORD
    await login(admin, adminAccount, initialPassword || adminPassword)
    if (initialPassword) {
      await show(admin.getByLabel('确认新密码', { exact: true }))
      await problem(await tabApi(admin).get(api('/admin/users')), 403, 'PASSWORD_CHANGE_REQUIRED')
      await changePassword(admin, adminPassword)
    }
    await show(heading(admin, '账号管理'))
    await invite(admin, browser, learnerA)
    await invite(admin, browser, learnerB)

    const a = await browser.newPage()
    const second = await browser.newPage()
    const outsider = await browser.newPage()
    for (const page of [a, second, outsider]) page.setDefaultTimeout(15_000)

    let testId
    let roundOne
    let resultOne
    let testUrl
    await t.test('E-03/E-105 skip, upload, probe OpenAI, cancel consent, and publish only a full set', async t => {
      await login(a, learnerA, learnerPassword)
      await skipIntro(a)
      testId = await createTest(a)
      await confirmRoundSettings(a)
      await button(a, '去配置').click()
      await configure(a, 'OpenAI', firstModel, { invalidKey: true, probe: true })
      const sent = []
      const observe = request => {
        if (request.method() === 'POST' && request.url().endsWith('/rounds')) sent.push(request.url())
      }
      a.on('request', observe)
      await consent(a, '取消', testId)
      assert.equal((await getResume(a, testId)).round, null)
      assert.equal(sent.length, 0)
      assert.equal((await data(await tabApi(a).get(api('/models/consents/OPENAI')))).accepted, false)
      a.off('request', observe)

      const authHeaders = await csrf(tabApi(a))
      const kickoff = api(`/tests/${testId}/rounds`)
      const selection = { provider: 'OPENAI', model: firstModel, mode: 'CHOICE_ONLY', difficulty: 'COURSE_EXAM' }
      const modelHeaders = { ...authHeaders, 'X-Model-Api-Key': fixtureKey }
      await problem(await tabApi(a).post(kickoff, {
        data: selection, headers: { ...modelHeaders, 'Idempotency-Key': crypto.randomUUID() },
      }), 409, 'MODEL_CONSENT_REQUIRED')
      await problem(await tabApi(a).put(api('/models/consents/OPENAI'), {
        data: { consentVersion: 'v3-1', accepted: true }, headers: authHeaders,
      }), 400, 'VALIDATION_ERROR')
      assert.equal((await getResume(a, testId)).round, null)

      await holdFirstPoll(a)
      const requestSent = a.waitForRequest(request => request.method() === 'POST' && request.url() === kickoff)
      await button(a, '开始答题').click()
      await confirmRoundSettings(a)
      const started = await consent(a, '同意并继续', testId)
      roundOne = started.round.id
      assert.equal(started.round.progressVersion, 0)
      assert.equal(started.round.questionCount, 20)
      assert.equal(started.round.question, null)
      const originalKey = (await requestSent).headers()['idempotency-key']
      const replays = await Promise.all([originalKey, crypto.randomUUID()].map(key =>
        tabApi(a).post(kickoff, { data: selection, headers: { ...modelHeaders, 'Idempotency-Key': key } })))
      for (const replayed of replays) {
        const snapshot = await data(replayed)
        assert.equal(snapshot.round.id, roundOne)
        assert.equal(snapshot.jobId, started.jobId)
        assert.equal(snapshot.round.progressVersion, 0)
      }
      await problem(await tabApi(a).post(kickoff, {
        data: { ...selection, model: 'different-model' },
        headers: { ...modelHeaders, 'Idempotency-Key': originalKey },
      }), 409, 'IDEMPOTENCY_CONFLICT')
      await show(state(a, 'GENERATING'))
      assert.equal(await heading(a, '本轮成绩').count(), 0)
      assert.equal(await button(a, '提交答案').count(), 0)
      await capture(a, 'first-round-waiting')
      const incomplete = await heldRound(a)
      assert.equal(incomplete.progressVersion, 0)
      const stored = await getResume(a, testId)
      assert.equal(stored.round.id, roundOne)
      assert.equal(stored.lastFinishedRoundId, null)
      assert.equal((await data(await tabApi(a).get(api('/models/consents/OPENAI')))).accepted, true)
      assert.equal((await data(await tabApi(a).get(api('/models/consents/DEEPSEEK')))).accepted, false)
      testUrl = `${origin}/learning/${testId}`
      await release(firstModel)
      await waitForJob(a, started.jobId, 'SUCCEEDED')
      await a.evaluate(() => window.roundFixturePoll.releaseJob())
      const activated = await getVisibleQuestion(a, roundOne, 1)
      await verifyOldResponse(a, 'ANSWERING', activated.progressVersion)
      assert.equal(activated.currentPosition, 1)
      await problem(await tabApi(a).get(api(`/rounds/${roundOne}/result`)), 409, 'ROUND_NOT_FINISHED')
      t.diagnostic(`round ${roundOne}, job ${started.jobId}, GENERATING v0 delivered after ANSWERING v${activated.progressVersion}`)
    })
    assert.ok(roundOne && testUrl, 'The first round is required for answer scenarios')

    await t.test('A02 and N-22/N-24 recover a committed wrong answer after a lost response and password reset', async t => {
      const question = (await getRound(a, roundOne)).question
      await show(stem(a).locator('pre code').filter({ hasText: 'SELECT 1;' }))
      await show(a.getByText('<b>题干</b>', { exact: false }))
      assert.equal(await stem(a).locator('b').count(), 0)
      await select(a, ['A'], question.kind)
      const optionA = a.getByRole(question.kind === 'SINGLE' ? 'radio' : 'checkbox', { name: /^A\b/ })
      await show(optionA.locator('..').locator('code').filter({ hasText: 'SELECT 2;' }))
      if (question.kind === 'MULTI') await optionA.uncheck()
      await select(a, ['B'], question.kind)
      assert.equal(await optionA.isChecked(), false)
      let stored
      await a.route(`**/api/v1/rounds/${roundOne}/answers`, async route => {
        stored = await data(await route.fetch())
        await route.abort()
      }, { times: 1 })
      await button(a, '提交答案').click()
      await show(button(a, '重试提交'))
      assert.equal(stored.attempt.correct, false)
      const returned = reply(a, `/rounds/${roundOne}/answers`, 'POST')
      await button(a, '重试提交').click()
      const recovered = await data(await returned)
      assert.deepEqual(recovered.attempt, stored.attempt)
      assert.equal(recovered.round.progressVersion, stored.round.progressVersion)
      await show(state(a, 'REVIEWING'))
      await show(a.locator('pre code').filter({ hasText: 'SELECT 3;' }))
      assert.equal(await a.locator('strong').filter({ hasText: /^解析$/ }).count(), 0)
      await a.reload()
      await show(state(a, 'REVIEWING'))

      const temporaryPassword = 'Browser!RoundsTemporary7'
      await admin.reload()
      await button(admin.getByRole('listitem').filter({ hasText: learnerA }), '重置密码').click()
      const dialog = admin.getByRole('dialog')
      await dialog.getByLabel('临时密码', { exact: true }).fill(temporaryPassword)
      await button(dialog, '确认重置').click()
      await button(dialog, '完成').click()
      await problem(await tabApi(a).get(api(`/rounds/${roundOne}`)), 401, 'AUTH_REQUIRED')
      await login(a, learnerA, temporaryPassword)
      await show(a.getByLabel('确认新密码', { exact: true }))
      await problem(await tabApi(a).get(api(`/rounds/${roundOne}`)), 403, 'PASSWORD_CHANGE_REQUIRED')
      await changePassword(a, newLearnerPassword)
      await show(heading(a, /模型配置/))
      await button(a, '退出登录').click()
      await login(a, learnerA, newLearnerPassword)
      await skipIntro(a)
      await openSavedTest(a)
      await show(state(a, 'REVIEWING'))
      assert.deepEqual((await getRound(a, roundOne)).review, stored.attempt)
      await capture(a, 'restored-review')
      const advanced = await advance(a, roundOne)
      assert.equal(advanced.currentPosition, 2)
      await problem(await tabApi(a).post(api(`/rounds/${roundOne}/advance`), {
        headers: await csrf(tabApi(a)), data: { itemId: question.itemId, progressVersion: stored.round.progressVersion },
      }), 409, 'PROGRESS_STALE')
      t.diagnostic(`first attempt ${stored.attempt.id} restored twice from REVIEWING v${stored.round.progressVersion}`)
    })

    await t.test('E-06 complete both question types, see sources and code in results, and reopen the same score', async t => {
      await answerRemaining(a, roundOne, 1, (question, position) => {
        if (position <= 4) return { ids: ['B'], correct: false }
        return { ids: question.kind === 'SINGLE' ? ['A'] : ['C', 'A'], correct: true }
      })
      resultOne = await getResult(a, roundOne, 16)
      await show(a.getByText(/80\s*%/))
      await capture(a, 'first-round-score')
      await button(a, '查看解析').first().click()
      const dialog = a.getByRole('dialog')
      await show(dialog.locator('pre code').filter({ hasText: 'SELECT 3;' }))
      await show(dialog.getByText(/资料A-索引基础.txt|资料B-事务与查询.md/).first())
      await show(dialog.getByText('<strong>解析</strong>', { exact: false }))
      await button(dialog, '关闭').click()
      await a.getByRole('link', { name: '取消', exact: true }).click()
      await a.getByRole('link', { name: `查看成绩 ${testName}`, exact: true }).click()
      assert.deepEqual(await getResult(a, roundOne, 16), resultOne)
      await a.goto(testUrl)
      t.diagnostic(`round ${roundOne} finished automatically on correct final answer at 16/20 (80%)`)
    })
    assert.ok(resultOne, 'The first completed score is required for the next-round scenarios')

    await t.test('E-07 apply DeepSeek consent, fail insufficient generation, and resume the same round on two devices', async t => {
      await openConfig(a)
      await configure(a, 'DeepSeek', insufficientModel, { probe: true })
      await button(a, '继续答题').click()
      const settingsDialog = a.getByRole('dialog', { name: '新轮设置' })
      assert.equal(await settingsDialog.getByLabel('难度').inputValue(), 'COURSE_EXAM')
      await confirmRoundSettings(a, 'CHOICE_ONLY', 'ADVANCED')
      const lead = await consent(a, '同意并继续', testId)
      const roundTwo = lead.round.id
      assert.notEqual(roundTwo, roundOne)
      assert.equal(lead.round.progressVersion, 0)
      await show(state(a, 'GENERATING'))
      await show(heading(a, '本轮成绩'))
      await holdFirstPoll(a)
      const old = await heldRound(a)
      assert.equal(old.id, roundTwo)

      await login(second, learnerA, newLearnerPassword)
      await skipIntro(second)
      assert.equal(await second.evaluate(() => JSON.stringify(localStorage).includes('browser-fixture-model-key')), false)
      await openSavedTest(second)
      assert.deepEqual(await getResult(second, roundOne, 16), resultOne)
      await show(state(second, 'GENERATING'))
      assert.equal((await getResume(second, testId)).round.id, roundTwo)

      await release(insufficientModel)
      await waitForJob(a, lead.jobId, 'FAILED')
      await a.evaluate(() => window.roundFixturePoll.releaseJob())
      await show(state(a, 'FAILED'))
      await verifyOldResponse(a, 'FAILED', 1)
      await show(heading(a, '本轮成绩'))
      await second.reload()
      await show(state(second, 'FAILED'))
      assert.deepEqual(await getResult(second, roundOne, 16), resultOne)
      const failed = await getResume(second, testId)
      assert.equal(failed.lastFinishedRoundId, roundOne)
      assert.equal(failed.generationFailure.jobId, lead.jobId)
      assert.equal(failed.generationFailure.failure.code, 'QUESTION_SET_INCOMPLETE')
      const failedJob = await data(await tabApi(second).get(api(`/jobs/${lead.jobId}`)))
      assert.equal(failedJob.status, 'FAILED')
      await show(second.getByText(failed.generationFailure.failure.message, { exact: true }))
      await capture(second, 'failed-next-round-previous-score')
      await openSavedTest(a)
      await show(state(a, 'FAILED'))
      assert.equal((await getResume(a, testId)).generationFailure.jobId, lead.jobId)

      await button(second, /重试生成|重新生成/).click()
      await button(second, '去配置').click()
      const retryResponse = reply(second, `/tests/${testId}/rounds`, 'POST')
      await configure(second, 'DeepSeek', nextModel)
      const retried = await data(await retryResponse, 202)
      assert.equal(retried.round.id, roundTwo)
      assert.equal(retried.round.progressVersion, 2)
      assert.deepEqual(retried.round.settings, lead.round.settings)
      const ready = await getVisibleQuestion(second, roundTwo, 1)
      assert.equal(ready.timing.status, 'ACTIVE')
      assert.equal(ready.progressVersion, 4)
      await a.reload()
      const original = await getVisibleQuestion(a, roundTwo, 1)
      t.diagnostic(`round ${roundTwo} kept score ${roundOne}, v0 GENERATING → v1 FAILED → v2 retry → v3 published → v4 active; job ${lead.jobId}`)
      const answerPath = `/rounds/${roundTwo}/answers`
      let answered
      let deliver
      const accepted = new Promise(resolve => { answered = resolve })
      const delayed = new Promise(resolve => { deliver = resolve })
      await a.route(`**/api/v1${answerPath}`, async route => {
        const response = await route.fetch()
        answered(await data(response))
        await delayed
        await route.fulfill({ response })
      }, { times: 1 })
      await select(a, ['A'], original.question.kind)
      await select(second, ['B'], original.question.kind)
      const firstReply = reply(a, answerPath, 'POST')
      const duplicate = reply(second, answerPath, 'POST')
      await Promise.all([button(a, '提交答案').click(), button(second, '提交答案').click()])
      const canonical = await accepted
      const competing = await data(await duplicate)
      deliver()
      assert.deepEqual(await data(await firstReply), canonical)
      assert.deepEqual(competing.attempt, canonical.attempt)
      assert.equal(competing.round.answeredCount, 1)
      assert.ok(competing.round.progressVersion >= original.progressVersion + 1)
      t.diagnostic(`competing A/B answer requests wrote attempt ${canonical.attempt.id} once; one first-device response was delivered last`)

      const alreadyCorrect = Number(canonical.attempt.correct)
      if (!canonical.attempt.correct) {
        await show(state(second, 'REVIEWING'))
        await advance(second, roundTwo)
      }
      await answerRemaining(second, roundTwo, 1, (question, position) => {
        if (position === 20) return { ids: ['D'], correct: false }
        return { ids: question.kind === 'SINGLE' ? ['A'] : ['A', 'C'], correct: true }
      })
      await getResult(second, roundTwo, alreadyCorrect + 18)
      await capture(second, 'second-round-score')
      t.diagnostic(`round ${roundTwo} finished at ${alreadyCorrect + 18}/20 after explicitly advancing the wrong final answer`)

      await login(outsider, learnerB, learnerPassword)
      await skipIntro(outsider)
      assert.equal((await data(await tabApi(outsider).get(api('/models/consents/DEEPSEEK')))).accepted, false)
      const outsiderHeaders = await csrf(tabApi(outsider))
      for (const path of [`/tests/${testId}/resume?mode=normal`, `/rounds/${roundTwo}`, `/rounds/${roundTwo}/result`, `/jobs/${lead.jobId}`]) {
        await problem(await tabApi(outsider).get(api(path)), 404, 'RESOURCE_NOT_FOUND')
      }
      await problem(await tabApi(outsider).post(api(answerPath), {
        headers: outsiderHeaders, data: { itemId: original.question.itemId, selectedOptionIds: ['A'] },
      }), 404, 'RESOURCE_NOT_FOUND')
      await outsider.goto(testUrl)
      await show(outsider.getByText('该测试不可用。'))
      assert.equal((await getRound(second, roundTwo)).answeredCount, 20)
    })

    await t.test('E-102 reopens a saved score and a generation job accepted before expiry', { skip: !accountClock }, async t => {
      const { lastFinishedRoundId } = await getResume(second, testId)
      const score = await data(await tabApi(second).get(api(`/rounds/${lastFinishedRoundId}/result`)))
      await expireAccountSession(second)
      await button(second, '查看解析').first().click()
      await second.waitForURL('**/login')
      await show(second.getByText('登录已过期，请重新登录', { exact: true }))
      await capture(second, 'idle-expired')
      await submitLogin(second, learnerA, newLearnerPassword)
      await second.waitForURL(testUrl)
      await show(heading(second, '本轮成绩'))
      assert.deepEqual(await data(await tabApi(second).get(api(`/rounds/${lastFinishedRoundId}/result`))), score)

      const queuedModel = `fixture-next-idle${run}`
      await openConfig(second)
      await configure(second, 'DeepSeek', queuedModel)
      const posted = reply(second, `/tests/${testId}/rounds`, 'POST')
      await button(second, '继续答题').click()
      await confirmRoundSettings(second)
      const started = await data(await posted, 202)
      await show(state(second, 'GENERATING'))
      const poll = second.waitForResponse(response => response.status() === 401
        && response.url().endsWith(`/api/v1/jobs/${started.jobId}`))
      await expireAccountSession(second)
      assert.equal((await (await poll).json()).error.code, 'SESSION_EXPIRED')
      await release(queuedModel)

      const observer = await browser.newPage()
      await login(observer, learnerA, newLearnerPassword)
      await show(heading(observer, '模型配置引导'))
      await waitForJob(observer, started.jobId, 'SUCCEEDED')
      await observer.close()
      assert.equal(await second.getByText('登录已过期，请重新登录', { exact: true }).count(), 0)
      const repeated = []
      second.on('request', request => {
        if (request.method() === 'POST' && request.url().endsWith(`/api/v1/tests/${testId}/rounds`)) repeated.push(request.url())
      })
      await second.getByRole('navigation', { name: '学习导航' }).getByRole('link', { name: '继续学习', exact: true }).click()
      await second.waitForURL('**/login')
      await submitLogin(second, learnerA, newLearnerPassword)
      await second.waitForURL(testUrl)
      await show(state(second, 'ANSWERING'))
      assert.equal((await getResume(second, testId)).round.id, started.round.id)
      assert.equal(repeated.length, 0)
      await capture(second, 'idle-restored-round')
      // The shared fixture clock also expired the first browser's idle session.
      await login(a, learnerA, newLearnerPassword)
      await skipIntro(a)
      t.diagnostic(`Restored score ${lastFinishedRoundId}; job ${started.jobId} completed before login and restored round ${started.round.id}`)
    })

    await t.test('E-105 restores manual config and ignores a late probe from the previous provider', async t => {
      const { user } = await data(await tabApi(a).get(api('/auth/session')))
      await a.evaluate(({ id, key }) => localStorage.setItem(`staudy:model-config:${id}`,
        JSON.stringify({ provider: 'OPENAI', model: 'legacy-manual-model', apiKey: key })), { id: user.id, key: fixtureKey })
      await a.goto(testUrl)
      await openConfig(a)
      const dialog = a.getByRole('dialog', { name: '模型配置' })
      const recommended = dialog.getByLabel('推荐模型')
      const password = dialog.getByLabel('API Key', { exact: true })
      const recommendations = () => recommended.locator('option').evaluateAll(options => options.map(option => option.value).filter(Boolean))
      assert.equal(await dialog.getByRole('textbox', { name: '模型名称', exact: true }).inputValue(), 'legacy-manual-model')
      assert.deepEqual(await recommendations(), ['gpt-5-mini'])
      await recommended.selectOption('gpt-5-mini')
      const openAi = reply(a, '/models/probe', 'POST')
      await button(dialog, '测试连接').click()
      assert.equal((await data(await openAi)).reachable, true)
      await show(dialog.getByText('连接成功。'))

      await password.fill('invalid-browser-only-key')
      let receive
      let deliver
      const received = new Promise(resolve => { receive = resolve })
      const delayed = new Promise(resolve => { deliver = resolve })
      await a.route(api('/models/probe'), async route => {
        const response = await route.fetch()
        receive(response)
        await delayed
        await route.fulfill({ response })
      }, { times: 1 })
      const late = a.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/models/probe'
        && response.request().method() === 'POST' && response.request().postDataJSON().provider === 'OPENAI')
      await button(dialog, '测试连接').click()
      try {
        await problem(await received, 502, 'MODEL_AUTH_FAILED')
        await dialog.getByRole('radio', { name: 'DeepSeek', exact: true }).check()
        assert.deepEqual(await recommendations(), ['deepseek-flash', 'deepseek-v4-pro'])
        assert.equal(await password.inputValue(), '')
        assert.equal(await dialog.getByText('连接成功。').count(), 0)
        await recommended.selectOption('deepseek-flash')
        await password.fill(fixtureKey)
        const deepSeek = reply(a, '/models/probe', 'POST')
        await button(dialog, '测试连接').click()
        assert.equal((await data(await deepSeek)).reachable, true)
        await show(dialog.getByText('连接成功。'))
      } finally {
        deliver()
      }
      await problem(await late, 502, 'MODEL_AUTH_FAILED')
      await show(dialog.getByText('连接成功。'))
      assert.equal(await dialog.getByRole('alert').count(), 0)
      assert.equal(await recommended.inputValue(), 'deepseek-flash')
      await dialog.screenshot({ path: join(evidence, 'stage3-provider-recommendations.png'), mask: [password] })
      await recommended.selectOption('')
      const manual = dialog.getByRole('textbox', { name: '模型名称', exact: true })
      for (const [model, code, hint] of [
        ['fixture-probe-permission', 'MODEL_PERMISSION_DENIED', /权限/],
        ['fixture-probe-limit', 'MODEL_PROVIDER_RATE_LIMITED', /受限/],
        ['fixture-probe-format', 'MODEL_FORMAT_UNSUPPORTED', /JSON/],
      ]) {
        await manual.fill(model)
        const error = reply(a, '/models/probe', 'POST')
        await button(dialog, '测试连接').click()
        await problem(await error, 502, code)
        await show(dialog.getByRole('alert').filter({ hasText: hint }))
      }
      await button(dialog, '取消').click()
      t.diagnostic('The earlier OpenAI 502 arrived after DeepSeek 200; provider selections and probe state stayed independent')
    })

    await t.test('E-106 starts a pure subjective round from the list and restores it without model settings', async t => {
      const name = '纯主观浏览器样本'
      await a.getByRole('navigation', { name: '学习导航' }).getByRole('link', { name: '首页' }).click()
      const id = await createTest(a, false, name)
      await button(a.getByRole('dialog', { name: '新轮设置' }), '取消').click()
      await openSavedTest(a, name)
      const settings = a.getByRole('dialog', { name: '新轮设置' })
      assert.equal(await settings.getByLabel('题型').inputValue(), 'CHOICE_ONLY')
      assert.equal(await settings.getByLabel('难度').inputValue(), 'COURSE_EXAM')
      await settings.getByLabel('题型').selectOption('SUBJECTIVE_ONLY')
      assert.equal(await settings.getByLabel('主观题数量').inputValue(), '3')
      assert.deepEqual(await settings.getByLabel('主观题数量').locator('option').evaluateAll(options =>
        options.map(option => option.value)), ['2', '3', '4', '5'])
      await settings.screenshot({ path: join(evidence, 'stage3-subjective-settings.png') })
      await button(settings, '取消').click()
      assert.equal((await getResume(a, id)).round, null)
      await openConfig(a)
      await configure(a, 'DeepSeek', nextModel)
      await button(a, '开始答题').click()
      const response = reply(a, `/tests/${id}/rounds`, 'POST')
      await confirmRoundSettings(a, 'SUBJECTIVE_ONLY', 'ADVANCED', 4)
      const started = await data(await response, 202)
      assert.deepEqual(started.round.settings, {
        mode: 'SUBJECTIVE_ONLY', difficulty: 'ADVANCED', timePolicy: 'PER_QUESTION',
        distribution: { single: 0, multi: 0, subjective: 4 },
      })
      await show(state(a, 'ANSWERING'))
      await show(stem(a).filter({ hasText: '主观题 1' }))
      const published = await getRound(a, started.round.id)
      assert.equal(published.question.kind, 'SUBJECTIVE')
      assert.equal('options' in published.question, false)
      assert.equal('referenceAnswer' in published.question, false)
      assert.equal('requiredPoints' in published.question, false)
      await capture(a, 'stage3-subjective-question')
      const device = await browser.newPage()
      await login(device, learnerA, newLearnerPassword)
      await skipIntro(device)
      await openSavedTest(device, name)
      await show(state(device, 'ANSWERING'))
      assert.equal(await device.getByRole('dialog').count(), 0)
      assert.deepEqual(roundProgress((await getResume(device, id)).round), roundProgress(published))
      await a.reload()
      await show(stem(a).filter({ hasText: '主观题 1' }))
      assert.deepEqual(roundProgress((await getResume(a, id)).round), roundProgress(published))
      await device.close()
      t.diagnostic(`round ${published.id}: four ADVANCED subjective items; refresh and new browser restored ${published.question.itemId}`)
    })

    await t.test('E-106 retains the old score and retries an odd mixed round with the original settings and order', { skip: !!accountClock }, async t => {
      const history = (await getResume(second, testId)).lastFinishedRoundId
      const oldResult = await data(await tabApi(second).get(api(`/rounds/${history}/result`)))
      const failedModel = `fixture-insufficient-${run}mixed`
      await openConfig(second)
      await configure(second, 'DeepSeek', failedModel)
      await button(second, '继续答题').click()
      const dialog = second.getByRole('dialog', { name: '新轮设置' })
      assert.equal(await dialog.getByLabel('难度').inputValue(), 'ADVANCED')
      await dialog.getByLabel('题型').selectOption('MIXED')
      assert.equal(await dialog.getByLabel('主观题数量').inputValue(), '2')
      const startReply = reply(second, `/tests/${testId}/rounds`, 'POST')
      await confirmRoundSettings(second, 'MIXED', 'BASIC', 3)
      const first = await data(await startReply, 202)
      const { settings } = first.round
      assert.equal(settings.difficulty, 'BASIC')
      const { single, multi, subjective: written } = settings.distribution
      assert.equal(written, 3)
      assert.deepEqual([single, multi].sort(), [8, 9])
      await show(state(second, 'GENERATING'))
      await release(failedModel)
      await show(state(second, 'FAILED'))
      await openConfig(second)
      await configure(second, 'DeepSeek', nextModel)
      const retry = reply(second, `/tests/${testId}/rounds`, 'POST')
      await button(second, /重试生成|重新生成/).click()
      const retried = await data(await retry, 202)
      assert.equal(retried.jobId, first.jobId)
      assert.equal(retried.round.id, first.round.id)
      assert.deepEqual(retried.round.settings, settings)
      assert.equal(await dialog.count(), 0)
      const roundId = retried.round.id
      const before = await getVisibleQuestion(second, roundId, 1)
      await openSavedTest(a)
      await show(state(a, 'ANSWERING'))
      assert.deepEqual(roundProgress(await getRound(a, roundId)), roundProgress(before))
      const counts = { SINGLE: 0, MULTI: 0 }
      for (let position = 1; position <= 17; position++) {
        const current = await getVisibleQuestion(second, roundId, position)
        const { question } = current
        assert.equal(current.currentPosition, position)
        assert.ok(question.kind in counts)
        counts[question.kind]++
        await show(second.locator(`[data-round-version="${current.progressVersion}"]`).getByTestId('question-stem'))
        const graded = await submit(second, roundId, question.kind === 'SINGLE' ? ['A'] : ['A', 'C'], question.kind)
        assert.equal(graded.attempt.correct, true)
      }
      assert.deepEqual(counts, { SINGLE: single, MULTI: multi })
      const subjective = await getVisibleQuestion(second, roundId, 18)
      assert.equal(subjective.currentPosition, 18)
      assert.equal(subjective.question.kind, 'SUBJECTIVE')
      await a.reload()
      await show(stem(a).filter({ hasText: '主观题 1' }))
      assert.deepEqual(roundProgress(await getRound(a, roundId)), roundProgress(subjective))
      const requests = []
      a.on('request', request => {
        if (request.method() === 'POST' && new URL(request.url()).pathname !== '/api/v1/auth/activity') {
          requests.push(request.url())
        }
      })
      await a.getByRole('navigation', { name: '学习导航' }).getByRole('link', { name: '继续学习' }).click()
      await a.getByRole('link', { name: `查看成绩 ${testName}`, exact: true }).click()
      assert.deepEqual(await getResult(a, history, oldResult.correctCount), oldResult)
      assert.equal((await getResume(a, testId)).round.id, roundId)
      assert.deepEqual(requests, [])
      await capture(a, 'stage3-mixed-old-score')
      t.diagnostic(`round ${roundId}: ${single} single, ${multi} multiple, 3 subjective; retried job ${retried.jobId}; kept score ${history}`)
    })
    t.diagnostic(`Sanitized browser screenshots: ${evidence}`)
  } finally {
    await browser.close()
  }
})

async function gradeRequest(page, roundId, attemptId, model, provider = 'OPENAI', key = crypto.randomUUID()) {
  return tabApi(page).post(api(`/rounds/${roundId}/answers/${attemptId}/grade`), {
    headers: { ...await csrf(tabApi(page)), 'Idempotency-Key': key, 'X-Model-Api-Key': fixtureKey },
    data: { provider, model },
  })
}

async function activateCurrent(page, round) {
  return data(await tabApi(page).post(api(`/rounds/${round.id}/activate`), {
    headers: await csrf(tabApi(page)), data: { position: round.currentPosition, progressVersion: round.progressVersion },
  }))
}

async function allowProvider(page, provider) {
  const path = `/models/consents/${provider}`
  const { consentVersion } = await data(await tabApi(page).get(api(path)))
  return data(await tabApi(page).put(api(path), { headers: await csrf(tabApi(page)), data: { consentVersion, accepted: true } }))
}

async function requestRound(page, id, model, mode, count) {
  const started = await data(await tabApi(page).post(api(`/tests/${id}/rounds`), {
    headers: { ...await csrf(tabApi(page)), 'X-Model-Api-Key': fixtureKey, 'Idempotency-Key': crypto.randomUUID() },
    data: { provider: 'OPENAI', model, mode, ...(count ? { subjectiveCount: count } : {}) },
  }), 202)
  await waitForJob(page, started.jobId, 'SUCCEEDED')
  return getRound(page, started.round.id)
}

function waitForExpiry(page) {
  return page.waitForResponse(response => response.request().method() === 'GET' && response.status() === 401
    && new URL(response.url()).pathname.startsWith('/api/v1/rounds/'))
}

async function reloginFromRound(page, account, url) {
  await page.getByRole('navigation', { name: '学习导航' }).getByRole('link', { name: '继续学习' }).click()
  await page.waitForURL('**/login')
  await show(page.getByText('登录已过期，请重新登录', { exact: true }))
  await submitLogin(page, account, learnerPassword)
  await page.waitForURL(url)
}

test('S-103/S-104 joint learning on one test', {
  timeout: 240_000, skip: !process.env.STAUDY_TEST_JOINT,
}, async t => {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.ok(accountClock && gateDirectory)
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  const run = crypto.randomUUID().slice(0, 8)
  const evidence = resolve(gateDirectory, '..', 'joint-evidence')
  const admin = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const a = await browser.newPage({ viewport: { width: 390, height: 850 } })
  const b = await browser.newPage()
  const second = await browser.newPage()
  const nameA = `Browser.JointA.${run}`
  const nameB = `Browser.JointB.${run}`
  const title = '联合验收合成测试'
  const link = (page, name) => page.getByRole('link', { name, exact: true })
  const read = async (page, path) => data(await tabApi(page).get(api(path)))
  const write = async (page, path, payload, options = {}) => tabApi(page).fetch(api(path), {
    method: options.method ?? 'POST', data: payload, multipart: options.multipart,
    headers: { ...await csrf(tabApi(page)), 'Idempotency-Key': crypto.randomUUID(), ...options.headers },
  })
  const capture = (page, name) => page.getByRole('main').screenshot({ path: join(evidence, `${name}.png`) })
  const right = kind => kind === 'SINGLE' ? ['A'] : ['A', 'C']
  const modelA = `fixture-first-${run}`
  const insufficient = `fixture-insufficient-${run}`
  const modelB = `fixture-next-${run}`
  const adminPassword = process.env.STAUDY_TEST_ADMIN_PASSWORD
  for (const page of [admin, a, b, second]) page.setDefaultTimeout(15_000)
  try {
    await mkdir(evidence, { recursive: true })
    const initial = process.env.STAUDY_TEST_INITIAL_PASSWORD
    await login(admin, process.env.STAUDY_TEST_INITIAL_ADMIN, initial || adminPassword)
    if (initial) await changePassword(admin, adminPassword)
    await show(heading(admin, '账号管理'))
    await registerFromInvitation(admin, a, nameA)
    await admin.goto(`${origin}/admin/users`)
    await registerFromInvitation(admin, b, nameB)
    for (const [page, name] of [[a, nameA], [b, nameB]]) {
      await login(page, name, learnerPassword)
      await skipIntro(page)
      await link(page, '用户反馈').click()
      await page.getByLabel('反馈正文').fill(`联合流程反馈 ${name}\n第二行`)
      const sent = reply(page, '/feedback', 'POST')
      await button(page, '提交反馈').click()
      await data(await sent, 201)
      assert.equal((await tabApi(page).get(api('/admin/feedback'))).status(), 403)
      await page.goto(`${origin}/home`)
    }
    await button(a, '退出登录').click()
    await a.waitForURL('**/login')
    await login(a, nameA, learnerPassword)
    await skipIntro(a)

    const oldName = '可清理的容量样本'
    const old = await data(await write(a, '/upload-batches', { name: oldName }), 201)
    const oldFile = await data(await write(a, `/upload-batches/${old.id}/files`, undefined, {
      multipart: { file: { name: 'old.txt', mimeType: 'text/plain', buffer: Buffer.alloc(850, 'x') } },
    }), 202)
    const oldJob = oldFile.jobId
    if (oldJob) await waitForJob(a, oldJob, 'SUCCEEDED')
    await a.waitForFunction(async id => {
      const response = await fetch(`/api/v1/upload-batches/${id}`)
      return (await response.json()).data.files[0].status === 'READY'
    }, old.id)
    const stored = await data(await write(a, '/tests', { name: oldName, batchId: old.id, fileIds: [oldFile.id] }), 201)
    const folder = join(evidence, '资料目录')
    for (const [sub, text] of [['a', '学习资料 A 的合成索引说明。'], ['b', '参数化查询的合成事务说明。']]) {
      await mkdir(join(folder, sub), { recursive: true })
      const content = Buffer.alloc(75, ' ')
      content.write(text)
      await writeFile(join(folder, sub, 'same.txt'), content)
    }
    await link(a, '新建学习测试').click()
    await button(a, '选择文件夹').click()
    const naming = a.getByRole('dialog', { name: '测试名称' })
    await naming.getByLabel('测试名称').fill(title)
    const folderPicker = a.waitForEvent('filechooser')
    await button(naming, '选择文件夹').click()
    await (await folderPicker).setFiles(folder)
    await show(a.getByText(/您的上传存储用量即将饱和/))
    await button(a, '上传所选文件').click()
    const files = a.getByRole('list', { name: '草稿资料' })
    const paths = ['资料目录/a/same.txt', '资料目录/b/same.txt']
    for (const path of paths) await files.getByRole('checkbox', { name: path }).check()
    const full = await read(a, '/storage/quota')
    assert.equal(full.usedBytes + full.reservedBytes, full.maxTotalBytes)
    await link(a, '存储管理').click()
    await button(a, `删除 ${oldName}`).click()
    const deleted = reply(a, `/tests/${stored.id}`, 'DELETE')
    await button(a.getByRole('dialog', { name: '删除测试' }), '确认删除').click()
    await waitForJob(a, (await data(await deleted, 202)).jobId, 'SUCCEEDED')
    await link(a, '返回上传').click()
    const filePicker = a.waitForEvent('filechooser')
    await button(a, '重新选择').click()
    await (await filePicker).setFiles({ name: 'extra.txt', mimeType: 'text/plain', buffer: Buffer.from('合成追加资料') })
    await files.getByRole('checkbox', { name: 'extra.txt' }).check()
    for (const path of paths) assert.ok(await files.getByRole('checkbox', { name: path }).isChecked())
    await openConfig(a)
    await configure(a, 'OpenAI', modelA, { probe: true })
    const created = reply(a, '/tests', 'POST')
    await button(a, '使用成功文件创建').click()
    const detail = await data(await created, 201)
    assert.deepEqual(detail.files.filter(file => file.relativePath).map(file => file.relativePath).sort(), paths)
    const testId = detail.id
    const testUrl = `${origin}/learning/${testId}`
    t.diagnostic(`A test ${testId}; old test ${stored.id} removed; paths ${paths.join(', ')}`)

    await confirmRoundSettings(a)
    const first = await consent(a, '同意并继续', testId)
    await release(modelA)
    await answerRemaining(a, first.round.id, 0, q => ({ ids: right(q.kind), correct: true }))
    const oldScore = await readScore(a, first.round.id, 20, 20)
    await link(a, '继续学习').click()
    await show(link(a, `开始学习 ${title}`))
    await show(link(a, `复习 ${title}`))
    await link(a, `查看成绩 ${title}`).click()
    await show(heading(a, '本轮成绩'))
    await openConfig(a)
    await configure(a, 'DeepSeek', insufficient, { probe: true })
    await button(a, '继续答题').click()
    await confirmRoundSettings(a, 'MIXED', 'ADVANCED', 3)
    const mixed = await consent(a, '同意并继续', testId)
    const roundId = mixed.round.id
    await release(insufficient)
    await waitForJob(a, mixed.jobId, 'FAILED')
    await a.reload()
    await show(heading(a, '本轮成绩'))
    await openConfig(a)
    await configure(a, 'DeepSeek', modelB)
    const retry = reply(a, `/tests/${testId}/rounds`, 'POST')
    await button(a, '重新生成').click()
    const retried = await data(await retry, 202)
    assert.equal(retried.round.id, roundId)
    assert.equal(retried.jobId, mixed.jobId)
    const q1 = await getVisibleQuestion(a, roundId, 1)
    await login(second, nameA, learnerPassword)
    await skipIntro(second)
    const answerPath = `/rounds/${roundId}/answers`
    const firstInput = { itemId: q1.question.itemId, selectedOptionIds: right(q1.question.kind) }
    const duplicate = await Promise.all([write(a, answerPath, firstInput), write(second, answerPath, firstInput)])
    const [firstAnswer, repeated] = await Promise.all(duplicate.map(response => data(response)))
    assert.equal(firstAnswer.attempt.id, repeated.attempt.id)
    for (let position = 2; position <= 17; position++) {
      const round = await getVisibleQuestion(a, roundId, position)
      const correct = position !== 2
      const result = await submit(a, roundId, correct ? right(round.question.kind) : ['B'], round.question.kind)
      assert.equal(result.attempt.correct, correct)
      if (!correct) {
        await show(state(a, 'REVIEWING'))
        await a.getByLabel('追问内容', { exact: true }).fill(`请重试[${run}]解释此处`)
        await a.getByLabel('追问内容', { exact: true }).press('Enter')
        await show(button(a, '重试发送'))
        await advance(a, roundId)
      }
    }

    const submitText = async (answerText, status) => {
      await a.getByLabel('主观答案').fill(answerText)
      const response = reply(a, answerPath, 'POST')
      await button(a, '提交答案').click()
      return data(await response, status)
    }
    await getVisibleQuestion(a, roundId, 18)
    const wrong = await submitText('遗漏了索引的定位作用。', 202)
    await waitForJob(a, wrong.attempt.jobId, 'SUCCEEDED')
    await show(state(a, 'REVIEWING'))
    await advance(a, roundId)
    const timed = await getVisibleQuestion(a, roundId, 19)
    assert.equal(Date.parse(timed.timing.deadlineAt) - Date.parse(timed.serverNow), 1_200_000)
    await setControlledClock(timed.timing.deadlineAt)
    await show(a.getByText('超时未答', { exact: true }))
    await capture(a, 'subjective-timeout')
    await advance(a, roundId)
    const last = await getVisibleQuestion(a, roundId, 20)
    await openConfig(a)
    await configure(a, 'DeepSeek', `fixture-grade-timeout${run}`)
    const pending = await submitText('索引定位匹配记录并减少全量扫描。', 202)
    assert.equal(pending.round.timing.status, 'STOPPED')
    await waitForJob(a, pending.attempt.jobId, 'FAILED')
    const grade = await data(await gradeRequest(a, roundId, pending.attempt.id, modelB, 'DEEPSEEK'), 202)
    await waitForJob(a, grade.attempt.jobId, 'SUCCEEDED')
    const result = await readScore(a, roundId, 17, 20)
    assert.deepEqual(result.items.slice(-3).map(row => row.question.kind), Array(3).fill('SUBJECTIVE'))
    assert.deepEqual(result.items.filter(row => !row.attempt.correct).map(row => row.question.position), [2, 18, 19])
    assert.equal(result.items.at(-1).attempt.id, pending.attempt.id)
    assert.equal(result.items.at(-1).question.itemId, last.question.itemId)
    await capture(a, 'mixed-score')
    t.diagnostic(`Choice ${first.round.id} 20/20, mixed ${roundId} 17/20, duplicate ${repeated.attempt.id}, retried grade ${pending.attempt.id}`)

    await link(a, '继续学习').click()
    await link(a, `复习 ${title}`).click()
    await show(heading(a, '错题复习'))
    const base = `/tests/${testId}/wrong-questions`
    const list = await read(a, base)
    const wrongIds = list.items.map(item => item.id)
    assert.equal(wrongIds.length, 3)
    await a.locator(`a[href$="/${wrongIds[0]}"]`).first().click()
    await openConfig(a)
    await configure(a, 'DeepSeek', modelB)
    await release(`chat-${run}`)
    await button(a, '重试发送').click()
    await show(a.locator('.chat-reply pre code'))
    for (const id of wrongIds.slice(1)) {
      await button(a, '下一题').click()
      await a.waitForURL(`**/${id}`)
    }
    await button(a, '下一题').click()
    await show(a.getByText('后面没有错题了', { exact: true }))
    await capture(a, 'last-wrong')
    await second.goto(testUrl)
    assert.deepEqual(await read(second, `/rounds/${first.round.id}/result`), oldScore)
    assert.deepEqual(await read(second, `/rounds/${roundId}/result`), result)

    await openConfig(b)
    await configure(b, 'OpenAI', modelB)
    const bId = await createTest(b, false, 'B 的独立测试', true)
    await confirmRoundSettings(b)
    const bRound = await consent(b, '同意并继续', bId)
    await answerRemaining(b, bRound.round.id, 0, q => ({ ids: right(q.kind), correct: true }))
    await readScore(b, bRound.round.id, 20, 20)
    const quotas = await Promise.all([read(a, '/storage/quota'), read(b, '/storage/quota')])
    const blocked = []
    for (const path of [`/tests/${testId}`, `/jobs/${pending.attempt.jobId}`, `${base}/${wrongIds[0]}`,
      `${base}/${wrongIds[0]}/messages`, `/rounds/${roundId}`, `/rounds/${roundId}/result`]) {
      const response = await tabApi(b).get(api(path))
      await problem(response, 404, 'RESOURCE_NOT_FOUND')
      blocked.push({ path, requestId: response.headers()['x-request-id'] })
    }
    assert.equal((await write(b, `/rounds/${roundId}/activate`, { position: 1, progressVersion: 0 })).status(), 404)
    assert.equal((await write(b, `/tests/${testId}`, undefined, { method: 'DELETE' })).status(), 404)
    assert.equal((await gradeRequest(b, roundId, pending.attempt.id, modelB)).status(), 404)
    assert.deepEqual(await Promise.all([read(a, '/storage/quota'), read(b, '/storage/quota')]), quotas)
    assert.equal((await write(admin, '/feedback', { content: '管理员无提交权限' })).status(), 403)
    await link(admin, '用户反馈').click()
    await show(admin.locator('.feedback-preview').filter({ hasText: nameA }))
    await show(admin.locator('.feedback-preview').filter({ hasText: nameB }))
    await capture(admin, 'admin-feedback')
    await writeFile(join(evidence, 'joint.json'), JSON.stringify({ testId, bId, roundId, wrongIds, quotas, blocked }, null, 2))
  } finally {
    await browser.close()
  }
})

test('stage 4 E-107 saves, restores and grades subjective answers with retries and authorization', {
  timeout: 180_000, skip: !process.env.STAUDY_TEST_STAGE4,
}, async t => {
  assert.match(origin ?? '', /^http:\/\/127[.]0[.]0[.]1:\d+$/)
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  try {
    const admin = await browser.newPage()
    const learner = await browser.newPage()
    const device = await browser.newPage()
    const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10)
    const account = `Browser.Stage4.${run}`
    const model = `fixture-next-${run}`
    const screenshotDir = resolve(gateDirectory, '..', 'stage4-evidence', run)
    await mkdir(screenshotDir, { recursive: true })
    const capture = label => learner.getByRole('main').screenshot({ path: join(screenshotDir, `${label}.png`) })
    const initial = process.env.STAUDY_TEST_INITIAL_PASSWORD
    await login(admin, process.env.STAUDY_TEST_INITIAL_ADMIN, initial || process.env.STAUDY_TEST_ADMIN_PASSWORD)
    if (initial) await changePassword(admin, process.env.STAUDY_TEST_ADMIN_PASSWORD)
    await show(heading(admin, '账号管理'))
    await invite(admin, browser, account)
    await login(learner, account, learnerPassword)
    await skipIntro(learner)
    const id = await createTest(learner)
    await confirmRoundSettings(learner, 'SUBJECTIVE_ONLY', 'COURSE_EXAM', 2)
    await button(learner, '去配置').click()
    await configure(learner, 'OpenAI', model)
    const start = await consent(learner, '同意并继续', id)
    await show(learner.getByRole('timer', { name: '本题剩余时间' }))
    const first = await getRound(learner, start.round.id)
    assert.equal(first.timing?.status, 'ACTIVE')
    assert.equal(first.question.kind, 'SUBJECTIVE')
    assert.equal(Date.parse(first.timing.deadlineAt) - Date.parse(first.serverNow), 1_200_000)
    assert.equal(await learner.getByRole('timer').textContent(), '20:00')
    await learner.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('staudy:model-config:')) localStorage.removeItem(key)
      }
    })
    const replyPath = `/rounds/${first.id}/answers`
    const answer = '通过索引缩小数据检索范围。\n保留本行。'
    const request = async (page, itemId, answerText, gradingModel) => tabApi(page).post(api(replyPath), {
      headers: { ...await csrf(tabApi(page)), ...(gradingModel ? { 'X-Model-Api-Key': fixtureKey } : {}) },
      data: { kind: 'SUBJECTIVE', itemId, answerText, gradingModel },
    })
    for (const invalid of ['', '　\n\t', '字'.repeat(8001), 123]) {
      await problem(await request(learner, first.question.itemId, invalid), 400, 'VALIDATION_ERROR')
    }
    assert.equal((await getRound(learner, first.id)).pendingAttempt, null)
    await learner.getByLabel('主观答案').fill(answer)
    const submitted = reply(learner, replyPath, 'POST')
    await button(learner, '提交答案').click()
    const saved = await data(await submitted)
    assert.equal(saved.attempt.status, 'NOT_STARTED')
    assert.equal(saved.attempt.answerText, answer)
    assert.equal(saved.attempt.correct, null)
    assert.equal(saved.round.timing.status, 'STOPPED')
    assert.equal(saved.round.answeredCount, 0)
    await login(device, account, learnerPassword)
    await skipIntro(device)
    const url = `${origin}/learning/${id}`
    await device.goto(url)
    await show(state(device, 'GRADING'))
    const repeated = await data(await request(device, first.question.itemId, '竞争答文'))
    assert.equal(repeated.attempt.id, saved.attempt.id)
    assert.equal(repeated.attempt.answerText, answer)
    await learner.reload()
    await show(learner.getByText(answer, { exact: true }))
    assert.equal(await learner.getByRole('timer').count(), 0)
    await capture('saved-answer')
    await problem(await gradeRequest(device, first.id, saved.attempt.id, model, 'DEEPSEEK'), 409, 'MODEL_CONSENT_REQUIRED')
    for (const [failureModel, expected] of [
      ['timeout', 'MODEL_TIMEOUT'], ['limit', 'MODEL_PROVIDER_RATE_LIMITED'],
      ['unavailable', 'MODEL_NOT_AVAILABLE'], ['invalid', 'MODEL_GRADING_INVALID'],
    ]) {
      const retryModel = `fixture-grade-${failureModel}${run}`
      const key = crypto.randomUUID()
      const queued = await data(await gradeRequest(device, first.id, saved.attempt.id, retryModel, 'OPENAI', key), 202)
      const job = await waitForJob(device, queued.attempt.jobId, 'FAILED')
      assert.equal(job.targetId, saved.attempt.id)
      assert.equal(job.failure.code, expected)
      const sameKey = await data(await gradeRequest(device, first.id, saved.attempt.id, retryModel, 'OPENAI', key))
      assert.equal(sameKey.attempt.jobId, queued.attempt.jobId)
      assert.equal(sameKey.attempt.status, 'GRADING_FAILED')
      assert.equal(sameKey.attempt.answerText, answer)
      assert.equal(sameKey.round.answeredCount, 0)
    }

    await show(button(learner, '重试判分'))
    await button(learner, '更换模型').click()
    const hold = `fixture-grade-hold${run}`
    await configure(learner, 'DeepSeek', hold)
    const authDialog = learner.getByRole('dialog', { name: '学习内容发送确认' })
    await show(authDialog.getByText(/已保存的答文/))
    const gradedPath = `${replyPath}/${saved.attempt.id}/grade`
    const queuedReply = reply(learner, gradedPath, 'POST')
    await button(authDialog, '同意并继续').click()
    const queued = await data(await queuedReply, 202)
    const duplicate = await data(await gradeRequest(device, first.id, saved.attempt.id, hold, 'DEEPSEEK'))
    assert.equal(duplicate.attempt.jobId, queued.attempt.jobId)
    await show(learner.getByText('正在判分…'))
    await capture('grading-wait')

    const passiveExpiry = waitForExpiry(learner)
    await expireAccountSession(learner)
    await problem(await passiveExpiry, 401, 'SESSION_EXPIRED')
    assert.equal(await learner.getByText('登录已过期，请重新登录', { exact: true }).count(), 0)
    const repeats = []
    const observe = req => {
      if (req.method() === 'POST' && /\/answers(\/.*\/grade)?$/.test(new URL(req.url()).pathname)) repeats.push(req.url())
    }
    learner.on('request', observe)
    await reloginFromRound(learner, account, url)
    await show(learner.getByText(answer, { exact: true }))
    const restored = await getRound(learner, first.id)
    assert.equal(restored.pendingAttempt.id, saved.attempt.id)
    assert.equal(restored.pendingAttempt.jobId, queued.attempt.jobId)
    assert.equal(restored.timing.deadlineAt, first.timing.deadlineAt)
    assert.deepEqual(repeats, [])
    learner.off('request', observe)
    await release(hold)
    await waitForJob(learner, queued.attempt.jobId, 'SUCCEEDED')
    await show(heading(learner, /^第 2 题/))
    await show(learner.getByRole('timer'))
    const next = await getRound(learner, first.id)
    assert.equal(next.answeredCount, 1)
    assert.equal(next.correctCount, 1)
    assert.notEqual(next.timing.deadlineAt, first.timing.deadlineAt)
    const settled = await data(await gradeRequest(learner, first.id, saved.attempt.id, hold, 'DEEPSEEK'))
    assert.equal(settled.attempt.correct, true)
    assert.match(settled.attempt.gradingReason, /定位/)

    const missing = '遗漏'
    await learner.getByLabel('主观答案').fill(missing)
    const nextSubmitted = reply(learner, replyPath, 'POST')
    await button(learner, '提交答案').click()
    const accepted = await data(await nextSubmitted, 202)
    await show(state(learner, 'REVIEWING'))
    const reviewed = await getRound(learner, first.id)
    assert.equal(reviewed.review.id, accepted.attempt.id)
    assert.equal(reviewed.review.correct, false)
    assert.match(reviewed.review.gradingReason, /遗漏/)
    assert.ok(reviewed.review.referenceAnswer && reviewed.review.requiredPoints.length && reviewed.review.sources.length)
    await capture('subjective-review')
    await advance(learner, first.id, true)
    const result = await readScore(learner, first.id, 1, 2)
    assert.equal(result.questionCount, 2)
    assert.equal(result.accuracy, 0.5)
    assert.deepEqual(result.items.map(entry => entry.attempt.answerText), [answer, missing])
    await capture('subjective-result')
    t.diagnostic(`round ${first.id}; answer ${saved.attempt.id}; recovered job ${queued.attempt.jobId}; final 1/2`)
    t.diagnostic(`screenshots ${screenshotDir}`)
  } finally {
    await browser.close()
  }
})

test('stage 4 E-108 uses one server deadline across devices and settles the mixed round once', {
  timeout: 180_000, skip: !process.env.STAUDY_TEST_STAGE4,
}, async t => {
  assert.ok(accountClock, 'Use the isolated server clock file')
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  try {
    const admin = await browser.newPage()
    const learner = await browser.newPage()
    const second = await browser.newPage()
    const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10)
    const account = `Browser.Stage4Timing.${run}`
    const model = `fixture-next-${run}`
    const evidence = resolve(gateDirectory, '..', 'stage4-evidence', run)
    await mkdir(evidence, { recursive: true })
    const capture = label => learner.getByRole('main').screenshot({ path: join(evidence, `${label}.png`) })
    const at = (instant, offset = 0) => setControlledClock(new Date(Date.parse(instant) + offset).toISOString())
    await login(admin, process.env.STAUDY_TEST_INITIAL_ADMIN, process.env.STAUDY_TEST_ADMIN_PASSWORD)
    await show(heading(admin, '账号管理'))
    await invite(admin, browser, account)
    await login(learner, account, learnerPassword)
    await skipIntro(learner)
    const testId = await createTest(learner, false, '限时混合轮样本')
    await button(learner.getByRole('dialog', { name: '新轮设置' }), '取消').click()
    await allowProvider(learner, 'OPENAI')
    const before = await requestRound(learner, testId, model, 'MIXED', 2)
    const roundId = before.id
    const url = `${origin}/learning/${testId}`
    const roundPath = `/rounds/${roundId}`
    assert.equal(before.timing.status, 'PENDING_ACTIVATION')
    assert.equal(before.question, null)
    await learner.addInitScript(() => {
      if (sessionStorage.getItem('visible-test')) return
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    })
    await learner.goto(url)
    await show(learner.getByText('正在准备本题…', { exact: true }))
    assert.equal(await stem(learner).count(), 0)
    const { idleExpiresAt } = await data(await tabApi(learner).get(api('/auth/session')))
    await at(idleExpiresAt, -30_000)
    assert.equal((await getRound(learner, roundId)).timing.deadlineAt, null)
    await login(second, account, learnerPassword)
    await skipIntro(second)
    await problem(await tabApi(second).post(api(`${roundPath}/activate`), {
      headers: await csrf(tabApi(second)),
      data: { position: before.currentPosition + 1, progressVersion: before.progressVersion },
    }), 409, 'PROGRESS_STALE')
    const [activation, repeated] = await Promise.all([activateCurrent(learner, before), activateCurrent(second, before)])
    assert.equal(repeated.deadlineAt, activation.deadlineAt)
    assert.equal(activation.round.progressVersion, before.progressVersion + 1)
    assert.equal(Date.parse(activation.deadlineAt) - Date.parse(activation.round.serverNow), 60_000)
    await learner.evaluate(() => sessionStorage.setItem('visible-test', '1'))
    await learner.goto(url)
    await show(learner.getByRole('timer'))
    await capture('choice-timer')
    await learner.reload()
    await show(learner.getByRole('timer'))
    assert.equal((await getRound(learner, roundId)).timing.deadlineAt, activation.deadlineAt)
    assert.equal((await data(await tabApi(learner).get(api('/auth/session')))).idleExpiresAt, idleExpiresAt)

    const passiveExpiry = waitForExpiry(learner)
    await setControlledClock(idleExpiresAt)
    await problem(await passiveExpiry, 401, 'SESSION_EXPIRED')
    await reloginFromRound(learner, account, url)
    await show(learner.getByRole('timer'))
    assert.equal((await getRound(learner, roundId)).timing.deadlineAt, activation.deadlineAt)
    assert.equal(await learner.getByRole('timer').textContent(), '0:30')
    const send = async (page, answer, gradingModel) => tabApi(page).post(api(`${roundPath}/answers`), {
      headers: { ...await csrf(tabApi(page)), ...(gradingModel ? { 'X-Model-Api-Key': fixtureKey } : {}) },
      data: { ...answer, gradingModel },
    })
    const options = question => ({
      itemId: question.itemId, selectedOptionIds: question.kind === 'SINGLE' ? ['A'] : ['A', 'C'],
    })
    async function showCurrent(position) {
      await show(heading(learner, new RegExp(`^第 ${position} 题`)))
      await show(learner.getByRole('timer'))
      return getRound(learner, roundId)
    }

    await at(activation.deadlineAt, -1)
    const first = activation.round.question
    const firstAnswer = await submit(learner, roundId, options(first).selectedOptionIds, first.kind)
    assert.equal(firstAnswer.attempt.correct, true)
    assert.equal(firstAnswer.round.timing.status, 'PENDING_ACTIVATION')
    assert.ok(Date.parse(firstAnswer.attempt.submittedAt) < Date.parse(activation.deadlineAt))
    const exact = await showCurrent(2)
    await at(exact.timing.deadlineAt)
    const timeout = options(exact.question)
    const exactResults = await Promise.all([send(learner, timeout), send(second, timeout)])
    for (const response of exactResults) {
      const decision = await data(response)
      assert.equal(decision.attempt.status, 'TIMED_OUT')
      assert.equal(decision.attempt.submittedAt, null)
      assert.equal(decision.attempt.selectedOptionIds, null)
      assert.equal(decision.round.answeredCount, 2)
      assert.equal(decision.round.correctCount, 1)
    }
    assert.equal((await getRound(learner, roundId)).review.status, 'TIMED_OUT')
    await show(learner.getByText('超时未答', { exact: true }))
    assert.equal(await learner.getByRole('timer').count(), 0)
    await capture('choice-timeout')
    await advance(learner, roundId)
    const later = await showCurrent(3)
    await learner.context().setOffline(true)
    await at(later.timing.deadlineAt, 1)
    await wait(1100)
    await learner.context().setOffline(false)
    await learner.reload()
    await show(learner.getByText('超时未答', { exact: true }))
    const late = await data(await send(learner, options(later.question)))
    assert.equal(late.attempt.status, 'TIMED_OUT')
    assert.equal(late.round.answeredCount, 3)
    await advance(learner, roundId)

    // Send fast API answers for the remaining choice positions. The first three and final two use the actual page.
    await learner.goto(`${origin}/home`)
    for (let position = 4; position <= 18; position++) {
      const pending = await getRound(learner, roundId)
      assert.equal(pending.currentPosition, position)
      assert.equal(pending.state, 'ANSWERING')
      const current = pending.question ? pending : (await activateCurrent(learner, pending)).round
      const answered = await data(await send(learner, options(current.question)))
      assert.equal(answered.attempt.correct, true)
    }
    await learner.goto(url)
    const written = await showCurrent(19)
    assert.equal(written.question.kind, 'SUBJECTIVE')
    assert.equal(Date.parse(written.timing.deadlineAt) - Date.parse(written.serverNow), 1_200_000)
    await at(written.timing.deadlineAt, -1)
    const equiv = '等价解法：定位一组匹配记录，减少全量扫描。'
    const graded = await data(await send(learner, {
      itemId: written.question.itemId, kind: 'SUBJECTIVE', answerText: equiv,
    }, { provider: 'OPENAI', model }), 202)
    assert.equal(graded.round.timing.status, 'STOPPED')
    await waitForJob(learner, graded.attempt.jobId, 'SUCCEEDED')
    const last = await showCurrent(20)
    assert.equal(last.question.kind, 'SUBJECTIVE')
    const activity = reply(learner, '/auth/activity', 'POST')
    await learner.getByLabel('主观答案').fill('未提交的输入')
    await data(await activity)
    await at(last.timing.deadlineAt)
    await show(learner.getByText('超时未答', { exact: true }))
    const final = await data(await send(learner, {
      itemId: last.question.itemId, kind: 'SUBJECTIVE', answerText: '截止后提交',
    }, { provider: 'OPENAI', model }))
    assert.equal(final.attempt.answerText, null)
    assert.equal(final.attempt.status, 'TIMED_OUT')
    assert.equal(final.round.answeredCount, 20)
    assert.equal(final.round.correctCount, 17)
    await capture('subjective-timeout')
    await advance(learner, roundId, true)
    const result = await readScore(learner, roundId, 17, 20)
    assert.equal(result.accuracy, 0.85)
    assert.deepEqual(result.items.filter(entry => entry.attempt.status === 'TIMED_OUT').map(entry => entry.question.position), [2, 3, 20])
    assert.equal(result.items[18].attempt.answerText, equiv)
    assert.match(result.items[18].attempt.gradingReason, /定位/)
    await capture('mixed-score')
    t.diagnostic(`round ${roundId}; original deadline ${activation.deadlineAt}; boundary 59.999s/60s/60.001s; 17/20`)
    t.diagnostic(`screenshots ${evidence}`)
  } finally {
    await browser.close()
  }
})

test('最终浏览器验收 · 窄屏与延迟下的完整邀请学习流程', {
  timeout: 240_000, skip: !process.env.STAUDY_TEST_FINAL,
}, async t => {
  assert.match(origin ?? '', /^http:\/\/127[.]0[.]0[.]1:\d+$/)
  assert.ok(gateDirectory)
  const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10)
  const evidence = resolve(gateDirectory, '..', 'final-evidence')
  await mkdir(evidence, { recursive: true })
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  const adminContext = await browser.newContext({ viewport: { width: 1120, height: 800 } })
  const learnerContext = await browser.newContext({ viewport: { width: 390, height: 850 } })
  const observed = { reads: 0, writes: 0 }
  for (const context of [adminContext, learnerContext]) {
    await context.route('**/api/v1/**', async route => {
      const read = route.request().method() === 'GET'
      observed[read ? 'reads' : 'writes']++
      await wait(read ? 350 : 500)
      await route.continue()
    })
  }
  const admin = await adminContext.newPage()
  const a = await learnerContext.newPage()
  a.setDefaultTimeout(12000)
  admin.setDefaultTimeout(12000)
  const screenshot = name => a.getByRole('main').screenshot({ path: join(evidence, name + '.png') })
  const nav = a.getByRole('navigation', { name: '学习导航' })
  const main = a.getByRole('main')
  const account = `Browser.Final.${run}`
  const provider = 'OpenAI'
  const firstModel = `fixture-first-${run}`
  try {
    await login(admin, process.env.STAUDY_TEST_INITIAL_ADMIN, process.env.STAUDY_TEST_INITIAL_PASSWORD)
    await changePassword(admin, process.env.STAUDY_TEST_ADMIN_PASSWORD)
    await show(heading(admin, '账号管理'))
    await registerFromInvitation(admin, a, account)
    await login(a, account, learnerPassword)
    await skipIntro(a)
    const homeAction = main.getByRole('link', { name: '新建学习测试', exact: true })
    await noHorizontalScroll(a, homeAction)
    await screenshot('P01-home')
    const testId = await createTest(a, true)
    await button(a.getByRole('dialog', { name: '新轮设置' }), '取消').click()
    await openSavedTest(a)
    await button(a.getByRole('dialog', { name: '新轮设置' }), '取消').click()
    await openConfig(a)
    await configure(a, provider, firstModel, { invalidKey: true, probe: true, observePending: true })
    await button(a, '开始答题').click()
    await confirmRoundSettings(a)
    await consent(a, '取消', testId)
    assert.equal((await getResume(a, testId)).round, null)
    await button(a, '开始答题').click()
    await confirmRoundSettings(a)
    const started = await consent(a, '同意并继续', testId)
    const roundId = started.round.id
    await show(a.getByText('正在生成题目，请稍候。'))
    await release(firstModel)
    const first = await getVisibleQuestion(a, roundId, 1)
    const answerPath = `/rounds/${roundId}/answers`
    let committed
    await a.route(api(answerPath), async route => {
      await wait(500)
      committed = await data(await route.fetch())
      await route.abort()
    }, { times: 1 })
    await select(a, ['B'], first.question.kind)
    await noHorizontalScroll(a, button(a, '提交答案'))
    await screenshot('P03-question')
    await button(a, '提交答案').click()
    await show(button(a, '提交中…'))
    assert.equal(await button(a, '提交中…').isEnabled(), false)
    const repeated = reply(a, answerPath, 'POST')
    await button(a, '重试提交').click()
    const graded = await data(await repeated)
    assert.equal(graded.attempt.id, committed.attempt.id)
    assert.equal(graded.round.answeredCount, 1)
    await show(state(a, 'REVIEWING'))
    await advance(a, roundId)
    const correct = question => question.kind === 'SINGLE' ? ['A'] : ['A', 'C']
    await answerRemaining(a, roundId, 1, question => ({ ids: correct(question), correct: true }))
    const result = await getResult(a, roundId, 19)
    await main.getByRole('button', { name: '查看解析' }).first().click()
    const detail = a.getByRole('dialog', { name: '第 1 题解析' })
    await show(detail.locator('pre code').first())
    await button(detail, '关闭').click()
    await screenshot('score')

    // A fresh wrong answer provides the conversation entry after the first score is visible.
    await openConfig(a)
    await configure(a, provider, `fixture-next-${run}`)
    const nextRound = reply(a, `/tests/${testId}/rounds`, 'POST')
    await button(a, '继续答题').click()
    await confirmRoundSettings(a)
    const next = (await data(await nextRound, 202)).round
    const nextQuestion = (await getVisibleQuestion(a, next.id, 1)).question
    const wrong = (await submit(a, next.id, ['B'], nextQuestion.kind)).attempt
    await show(state(a, 'REVIEWING'))
    const question = `首条 等待[${run}] 请说明这道合成题的资料出处。`
    await a.getByLabel('追问内容', { exact: true }).fill(question)
    await button(a, '发送追问').click()
    await show(a.getByText('正在等待回复…'))
    await release(`chat-${run}`)
    await show(a.locator('.chat-reply pre code'))
    assert.equal(await a.locator('.chat-user').count(), 1)
    await screenshot('follow-up')

    await nav.getByRole('link', { name: '继续学习', exact: true }).click()
    const reviewLink = main.getByRole('link', { name: `复习 ${testName}`, exact: true })
    await noHorizontalScroll(a, reviewLink)
    await noHorizontalScroll(a, button(a, `删除 ${testName}`))
    await screenshot('P02-list')
    await reviewLink.click()
    await show(heading(a, '错题复习'))
    const practiceRequest = reply(a, `/tests/${testId}/practice-rounds`, 'POST')
    await button(a, '复习加练').click()
    const practice = (await data(await practiceRequest, 201)).round
    assert.equal(practice.questionCount, 2)
    await show(state(a, 'ANSWERING'))
    await submit(a, practice.id, correct(practice.question), practice.question.kind)
    await show(heading(a, /^第 2 题/))
    await button(a, '退出登录').click()
    await a.waitForURL('**/login')
    await login(a, account, learnerPassword)
    await skipIntro(a)
    await nav.getByRole('link', { name: '继续学习', exact: true }).click()
    await reviewLink.click()
    await main.getByRole('link', { name: '继续加练', exact: true }).click()
    await show(heading(a, /^第 2 题/))
    const resumed = await getRound(a, practice.id)
    assert.equal(resumed.answeredCount, 1)
    await submit(a, practice.id, correct(resumed.question), resumed.question.kind)
    await show(heading(a, '本轮成绩'))
    assert.equal((await data(await tabApi(a).get(api(`/rounds/${practice.id}/result`)))).correctCount, 2)
    await main.getByRole('link', { name: '返回错题复习', exact: true }).click()
    await main.getByRole('link', { name: '查看详情', exact: true }).first().click()
    await show(a.locator('.chat-reply pre code'))
    await show(main.getByText(question, { exact: true }))
    await show(main.getByText('已掌握', { exact: true }))
    assert.equal((await data(await tabApi(a).get(api(`/rounds/${roundId}/result`)))).correctCount, result.correctCount)

    await nav.getByRole('link', { name: '继续学习', exact: true }).click()
    await button(a, `删除 ${testName}`).click()
    await button(a.getByRole('dialog', { name: '删除测试' }), '取消').click()
    await button(a, `删除 ${testName}`).click()
    const deletion = reply(a, `/tests/${testId}`, 'DELETE')
    await button(a.getByRole('dialog', { name: '删除测试' }), '确认删除').click()
    const accepted = await data(await deletion, 202)
    await show(main.getByText('测试清理完成，容量已更新。'))
    await problem(await tabApi(a).get(api(`/tests/${testId}`)), 404, 'RESOURCE_NOT_FOUND')
    await screenshot('delete-complete')
    t.diagnostic(`350 ms read and 500 ms write delays. Reads=${observed.reads}, writes=${observed.writes}. Answer ${graded.attempt.id} replayed once. Round ${roundId} scored 19/20. Wrong item ${wrong.wrongQuestionId}. Practice ${practice.id} resumed and scored 2/2. Deleted ${testId}, job ${accepted.jobId}.`)
  } finally {
    await browser.close()
  }
})

test('出题中断恢复 · 后端重启后重试原轮次', { timeout: 180_000, skip: !process.env.STAUDY_TEST_RESTART }, async t => {
  assert.match(origin ?? '', /^http:\/\/127[.]0[.]0[.]1:\d+$/)
  assert.ok(gateDirectory)
  const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10)
  const account = `Browser.Restart.${run}`
  const firstModel = `fixture-first-${run}`
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  try {
    const admin = await browser.newPage()
    const learner = await browser.newPage()
    learner.setDefaultTimeout(12000)
    await login(admin, process.env.STAUDY_TEST_INITIAL_ADMIN, process.env.STAUDY_TEST_INITIAL_PASSWORD)
    await changePassword(admin, process.env.STAUDY_TEST_ADMIN_PASSWORD)
    await show(heading(admin, '账号管理'))
    await registerFromInvitation(admin, learner, account)
    await login(learner, account, learnerPassword)
    await skipIntro(learner)
    const testId = await createTest(learner)
    await button(learner.getByRole('dialog', { name: '新轮设置' }), '取消').click()
    await openSavedTest(learner)
    await button(learner.getByRole('dialog', { name: '新轮设置' }), '取消').click()
    await openConfig(learner)
    await configure(learner, 'OpenAI', firstModel)
    await button(learner, '开始答题').click()
    await confirmRoundSettings(learner)
    const started = await consent(learner, '同意并继续', testId)
    await waitForJob(learner, started.jobId, 'RUNNING')
    await show(state(learner, 'GENERATING'))
    await writeFile(join(gateDirectory, 'restart-requested'), '')
    const deadline = Date.now() + 100000
    while (true) {
      try { await stat(join(gateDirectory, 'restart-ready')); break } catch (failure) {
        if (failure.code !== 'ENOENT' || Date.now() >= deadline) throw failure
      }
      await wait(250)
    }
    await login(learner, account, learnerPassword)
    await skipIntro(learner)
    await openSavedTest(learner)
    const interrupted = await getResume(learner, testId)
    assert.equal(interrupted.round.id, started.round.id)
    assert.equal(interrupted.round.state, 'FAILED')
    assert.equal(interrupted.round.progressVersion, 1)
    const failedJob = await data(await tabApi(learner).get(api(`/jobs/${started.jobId}`)))
    assert.equal(failedJob.failure.code, 'MODEL_TASK_INTERRUPTED')
    assert.equal(failedJob.failure.retryable, true)
    const retry = reply(learner, `/tests/${testId}/rounds`, 'POST')
    await button(learner, '重新生成').click()
    const resumed = await data(await retry, 202)
    assert.equal(resumed.round.id, started.round.id)
    assert.equal(resumed.jobId, started.jobId)
    assert.equal(resumed.round.progressVersion, 2)
    await release(firstModel)
    const finished = await getVisibleQuestion(learner, started.round.id, 1)
    assert.equal(finished.questionCount, 20)
    assert.equal(finished.answeredCount, 0)
    assert.equal(finished.progressVersion, 4)
    t.diagnostic(`Round ${started.round.id}, job ${started.jobId}: GENERATING v0 → restart → FAILED v1 → retry GENERATING v2 → ANSWERING v3 with 20 questions.`)
  } finally {
    await browser.close()
  }
})
