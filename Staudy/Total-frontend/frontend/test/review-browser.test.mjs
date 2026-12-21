import { tabApi } from './tab-api.mjs'
import assert from 'node:assert/strict'
import { mkdir, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { sampleFile } from './sample-files.mjs'
import { writeControlledClock } from './controlled-clock.mjs'

const origin = process.env.STAUDY_TEST_WEB_URL
const gates = process.env.STAUDY_TEST_MODEL_GATES
const modelKey = 'browser-fixture-model-key'
const password = 'Browser!ReviewLearner6'
const changed = 'Browser!ReviewChanged7'
const testName = '第四阶段合成测试'
const sampleNames = ['资料A-索引基础.txt', '资料B-事务与查询.md']
const api = path => `${origin}/api/v1${path}`
const button = (page, name) => page.getByRole('button', { name, exact: true })
const link = (page, name) => page.getByRole('link', { name, exact: true })
const show = locator => locator.waitFor({ state: 'visible' })

async function data(response, status = 200) {
  const body = await response.json()
  assert.equal(response.status(), status, JSON.stringify({ path: new URL(response.url()).pathname, error: body.error }))
  return body.data
}

async function problem(response, status, code) {
  assert.equal(response.status(), status, new URL(response.url()).pathname)
  assert.equal((await response.json()).error.code, code)
}

function get(page, path) {
  return tabApi(page).get(api(path)).then(response => data(response))
}

async function write(page, path, body, headers = {}, method = 'POST') {
  const { csrfToken } = await get(page, '/auth/session')
  return tabApi(page).fetch(api(path), { method, data: body, headers: { 'X-CSRF-TOKEN': csrfToken, ...headers } })
}

function key() { return { 'Idempotency-Key': crypto.randomUUID() } }

async function login(page, account, secret, skip = true) {
  await page.goto(origin)
  await page.getByLabel('账号', { exact: true }).fill(account)
  await page.getByLabel('密码', { exact: true }).fill(secret)
  await button(page, '登录').click()
  if (skip) await link(page, '暂不配置').click()
}

async function changePassword(page, value) {
  await page.getByLabel('新密码', { exact: true }).fill(value)
  await page.getByLabel('确认新密码', { exact: true }).fill(value)
  await button(page, '保存新密码').click()
}

async function invite(admin, learner, account) {
  const invitation = await data(await write(admin, '/admin/invitations', {}, key()), 201)
  await data(await write(learner, '/auth/register', {
    account, password, passwordConfirmation: password, invitationCode: invitation.code,
  }), 201)
  await login(learner, account, password)
}

async function until(read, predicate) {
  for (let i = 0; i < 90; i++) {
    const found = await read()
    if (predicate(found)) return found
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail('Timed out waiting for fixture state')
}

async function createTest(page, name = testName) {
  const batch = await data(await write(page, '/upload-batches', { name }, key()), 201)
  const { csrfToken } = await get(page, '/auth/session')
  const files = []
  for (const name of sampleNames) {
    const response = await tabApi(page).post(api(`/upload-batches/${batch.id}/files`), {
      headers: { ...key(), 'X-CSRF-TOKEN': csrfToken },
      multipart: { file: { name, mimeType: 'text/plain', buffer: await readFile(sampleFile(name)) } },
    })
    files.push((await data(response, 202)).id)
  }
  await until(() => get(page, `/upload-batches/${batch.id}`), value => value.files.every(file => file.status === 'READY'))
  const created = await data(await write(page, '/tests', { name, batchId: batch.id, fileIds: files }, key()), 201)
  return { ...created, batchId: batch.id }
}

async function generate(page, testId, model, settings) {
  await allowOpenAI(page)
  const started = await data(await startGeneration(page, testId, model, key(), settings), 202)
  const round = await until(() => get(page, `/rounds/${started.round.id}`), value => value.state === 'ANSWERING')
  return activate(page, round)
}

async function allowOpenAI(page) {
  const provider = 'OPENAI'
  const consent = await get(page, `/models/consents/${provider}`)
  await data(await write(page, `/models/consents/${provider}`,
    { accepted: true, consentVersion: consent.consentVersion }, {}, 'PUT'))
}

function startGeneration(page, testId, model, requestKey = key(), settings) {
  return write(page, `/tests/${testId}/rounds`, { provider: 'OPENAI', model, ...settings },
    { ...requestKey, 'X-Model-Api-Key': modelKey })
}

async function activate(page, round) {
  if (round.timing?.status !== 'PENDING_ACTIVATION') return round
  return (await data(await write(page, `/rounds/${round.id}/activate`, {
    position: round.currentPosition, progressVersion: round.progressVersion,
  }))).round
}

async function answer(page, snapshot, correct) {
  const round = await activate(page, snapshot)
  const ids = correct ? (round.question.kind === 'SINGLE' ? ['A'] : ['A', 'C']) : ['B']
  return write(page, `/rounds/${round.id}/answers`, { itemId: round.question.itemId, selectedOptionIds: ids }).then(data)
}

function advance(page, round) {
  return write(page, `/rounds/${round.id}/advance`,
    { itemId: round.question.itemId, progressVersion: round.progressVersion }).then(data)
}

function wrongUrl(test, wrong) { return `/tests/${test}/wrong-questions${wrong ? `/${wrong}` : ''}` }
function messages(test, wrong) { return `${wrongUrl(test, wrong)}/messages` }
function followUp(page, url, input, model, provider = 'DEEPSEEK') {
  return write(page, url, { ...input, model, provider }, { 'X-Model-Api-Key': modelKey })
}

function uiRound(page, value) { return page.locator(`[data-round-state="${value}"]`) }

test('U3-A05/A06 streaming text, snapshot and retry in the official Vue', { timeout: 180_000 }, async t => {
  const streamGates = process.env.STAUDY_TEST_STREAM_GATES
  const adminName = process.env.STAUDY_TEST_INITIAL_ADMIN
  const adminSecret = process.env.STAUDY_TEST_ADMIN_PASSWORD
  const run = crypto.randomUUID().slice(0, 8)
  const proxy = process.env.STAUDY_TEST_STREAM_TARGET ?? 'vite'
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE })
  const profile = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const [admin, desktop, phone] = await Promise.all([profile.newPage(), profile.newPage(), mobile.newPage()])
  for (const page of [admin, desktop, phone]) page.setDefaultTimeout(12000)
  const writtenGates = []
  const browserEvidence = process.env.STAUDY_TEST_EVIDENCE_DIR
  try {
    await login(admin, adminName, adminSecret, false)
    const adminHeading = admin.getByRole('heading', { name: '账号管理' })
    const rejected = admin.getByText('账号或密码不正确。', { exact: true })
    await show(adminHeading.or(rejected))
    if (await rejected.isVisible()) {
      await login(admin, adminName, process.env.STAUDY_TEST_INITIAL_PASSWORD, false)
      await changePassword(admin, adminSecret)
    }
    await show(admin.getByRole('heading', { name: '账号管理' }))
    for (const [index, page] of [desktop, phone].entries()) {
      await invite(admin, page, 'Stage6.Stream.' + run + '.' + index)
      const created = await createTest(page, 'Stream ' + run + '.' + index)
      const round = await generate(page, created.id, 'fixture-stream')
      const review = (await answer(page, round, false)).attempt
      const root = origin + '/learning/' + created.id
      const detail = root + '/review/item/' + review.wrongQuestionId
      const path = messages(created.id, review.wrongQuestionId)
      await page.goto(root)
      await show(uiRound(page, 'REVIEWING'))
      const input = page.getByLabel('追问内容')
      const name = run + index
      const directory = join(streamGates, name)
      writtenGates.push(directory)
      const posts = []
      const subscriptions = []
      page.on('request', request => {
        if (request.url() === api(path) && request.method() === 'POST') posts.push(request)
        if (request.url().includes(path + '/') && request.url().includes('/events?')) subscriptions.push(request)
      })
      await input.fill('怎么理解 [stream:' + name + ':' + (index ? 'fail' : 'ok') + ']')
      await input.press('Shift+Enter')
      await input.type('再解释一行')
      await input.dispatchEvent('compositionstart')
      await input.press('Enter')
      assert.equal(posts.length, 0)
      await input.dispatchEvent('compositionend')
      await input.press('Enter')
      const config = page.getByRole('dialog', { name: '请先配置模型' })
      await button(config, '去配置').click()
      const modal = page.getByRole('dialog', { name: '模型配置' })
      await modal.getByLabel('API Key', { exact: true }).fill(modelKey)
      await modal.getByLabel('推荐模型').selectOption('gpt-5-mini')
      const firstResponse = page.waitForResponse(response => response.url().includes(path + '/') && response.url().includes('/events?'))
      await button(modal, '确定').click()
      const first = await firstResponse
      assert.equal(first.headers()['content-type'], 'text/event-stream; charset=utf-8')
      assert.equal(first.headers()['cache-control'], 'no-store')
      assert.equal(first.request().headers()['x-model-api-key'], undefined)
      assert.equal(first.request().headers().accept, 'text/event-stream')
      const bubble = page.locator('.chat-turn .chat-reply')
      const firstText = bubble.getByText('第一段中文，先核对条件。')
      await show(firstText)
      const browserSeen = Date.now()
      const upstreamSeen = Number(await readFile(join(directory, 'first'), 'ascii')) * 1000
      assert.ok(browserSeen >= upstreamSeen)
      const active = (await get(page, path)).items[0]
      assert.equal(active.reply, null)
      assert.equal((await get(page, '/jobs/' + active.jobId)).status, 'RUNNING')
      assert.equal(await bubble.count(), 1)
      const deadlines = (await get(page, '/auth/session')).idleExpiresAt
      const readonly = await tabApi(page).get(first.url(), { headers: { Accept: 'text/event-stream' }, timeout: 1000 })
        .catch(() => null)
      assert.equal(readonly, null) // A held live response cannot be read to EOF.
      assert.equal((await get(page, '/auth/session')).idleExpiresAt, deadlines)
      if (browserEvidence) await page.screenshot({ path: join(browserEvidence, 'sse-' + proxy + '-' + index + '-partial.png') })
      await page.context().setOffline(true)
      await page.waitForTimeout(300)
      await page.context().setOffline(false)
      await page.reload()
      await show(firstText)
      assert.equal(await firstText.count(), 1)
      assert.equal(posts.length, 1)
      assert.ok(subscriptions.length >= 2)
      if (!index) {
        const eventUrl = first.url()
        const frame = (event, seq, payload) => `event: ${event}\nid: ${seq}\ndata: ${JSON.stringify({
          jobId: active.jobId, turnId: active.id, seq, ...payload,
        })}\n\n`
        await page.route(eventUrl, route => route.fulfill({
          contentType: 'text/event-stream',
          body: frame('snapshot', 1, { status: 'RUNNING', text: '第一段中文，先核对条件。\n\n', failure: null })
            + frame('delta', 1, { text: '不应重复' }) + frame('delta', 3, { text: '不应跳段' }),
        }), { times: 1 })
        const reread = page.waitForResponse(response => response.url() === api(path)
          && response.request().method() === 'GET')
        await page.reload()
        await reread
        await until(() => subscriptions.length, length => length >= 4)
        await show(firstText)
        assert.equal((await bubble.innerText()).includes('不应'), false)
      }
      await page.goto(detail)
      await show(firstText)
      assert.equal(await page.getByLabel('追问内容').count(), 0)
      assert.equal((await get(page, path)).items[0].jobId, active.jobId)
      await writeFile(join(directory, 'release'), '')
      let finished
      if (index) {
        await show(bubble.getByText('回复未完成', { exact: true }))
        assert.equal(await firstText.count(), 0)
        const failed = (await get(page, path)).items[0]
        assert.equal(failed.reply, null)
        assert.equal(failed.failure.code, 'MODEL_REPLY_INVALID')
        const retry = page.waitForResponse(response => response.url() === api(path) && response.request().method() === 'POST')
        await button(page, '重试发送').click()
        finished = (await data(await retry, 202)).turn
        assert.equal(finished.id, failed.id)
        assert.equal(finished.clientMessageId, failed.clientMessageId)
        assert.notEqual(finished.jobId, active.jobId)
        await problem(await tabApi(page).get(api(path + '/' + active.id + '/events?jobId=' + active.jobId)), 404, 'RESOURCE_NOT_FOUND')
      } else finished = active
      await show(bubble.locator('pre code').filter({ hasText: 'SELECT 1;' }))
      const end = await get(page, '/jobs/' + finished.jobId)
      assert.equal(end.status, 'SUCCEEDED')
      assert.ok(browserSeen < Date.parse(end.updatedAt))
      assert.equal(await bubble.locator('b').count(), 0)
      assert.equal((await bubble.innerText()).includes('思考内容'), false)
      const history = (await get(page, path)).items
      assert.equal(history.length, 1)
      assert.match(history[0].reply, /第一段中文，先核对条件。\n\n第二段。/)
      await page.reload()
      await show(bubble.locator('pre code'))
      assert.equal(await bubble.count(), 1)
      if (browserEvidence) await page.screenshot({ path: join(browserEvidence, 'sse-' + proxy + '-' + index + '-complete.png') })
      t.diagnostic(JSON.stringify({ proxy, viewport: index ? 390 : 1440, upstreamSeen, browserSeen,
        committedAt: end.updatedAt, job: finished.jobId, streamRequest: first.headers()['x-request-id'] }))
    }
  } finally {
    for (const directory of writtenGates) {
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'release'), '')
    }
    await browser.close()
  }
})

async function selectUi(page, ids, kind) {
  for (const id of ids) await page.getByRole(kind === 'SINGLE' ? 'radio' : 'checkbox', { name: new RegExp(`^${id}\\b`) }).check()
  await button(page, '提交答案').click()
}

async function configure(page, model) {
  await button(page, '去配置').click()
  const dialog = page.getByRole('dialog', { name: '模型配置' })
  await dialog.getByRole('radio', { name: 'DeepSeek', exact: true }).check()
  await dialog.getByLabel('API Key', { exact: true }).fill(modelKey)
  await dialog.getByLabel('推荐模型').selectOption('')
  await dialog.getByRole('textbox', { name: '模型名称', exact: true }).fill(model)
  await button(dialog, '确定').click()
}

async function seeReview(page) {
  await page.getByRole('navigation', { name: '学习导航' }).getByRole('link', { name: '继续学习', exact: true }).click()
  await link(page, `复习 ${testName}`).click()
  await show(page.getByRole('heading', { name: '错题复习' }))
}

test('E-08, E-09, E-02 and E-10 with the real UI and controlled model', { timeout: 180_000 }, async t => {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.ok(gates)
  const browser = await createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
    .chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10)
  const evidence = resolve(gates, '..', 'review-evidence', run)
  await mkdir(evidence, { recursive: true })
  const save = (page, name) => page.getByRole('main').screenshot({ path: join(evidence, `${name}.png`) })
  const adminName = process.env.STAUDY_TEST_INITIAL_ADMIN
  const adminSecret = process.env.STAUDY_TEST_ADMIN_PASSWORD
  const initialSecret = process.env.STAUDY_TEST_INITIAL_PASSWORD
  const aName = `Review.UserA.${run}`
  const bName = `Review.UserB.${run}`
  const model = `fixture-next-${run}`
  const admin = await browser.newPage()
  const a = await browser.newPage()
  const b = await browser.newPage()
  const second = await browser.newPage({ viewport: { width: 390, height: 844 } })
  for (const page of [admin, a, b, second]) page.setDefaultTimeout(12_000)
  try {
    await login(admin, adminName, initialSecret || adminSecret, false)
    if (initialSecret) await changePassword(admin, adminSecret)
    await show(admin.getByRole('heading', { name: '账号管理' }))
    await invite(admin, a, aName)
    await invite(admin, b, bName)
    const { id: testA } = await createTest(a)
    const { id: testB } = await createTest(b)
    let releaseList
    const heldList = new Promise(resolve => { releaseList = resolve })
    await a.route(`**/api/v1${wrongUrl(testA)}`, async route => {
      await heldList
      await route.abort()
    }, { times: 1 })
    await seeReview(a)
    await show(a.getByText('正在读取错题…'))
    releaseList()
    await button(a, '重新加载').click()
    await show(a.getByText('还没有错题。'))
    await button(a, '复习加练').click()
    await show(a.getByText('暂无待掌握错题。'))
    const ordinary = await generate(a, testA, model)
    const otherRound = await generate(b, testB, model)
    const aUrl = `${origin}/learning/${testA}`
    await a.goto(aUrl)
    await show(uiRound(a, 'ANSWERING'))
    await selectUi(a, ['B'], ordinary.question.kind)
    await show(uiRound(a, 'REVIEWING'))
    const first = (await get(a, `/rounds/${ordinary.id}`)).review
    const chat = messages(testA, first.wrongQuestionId)
    const detailUrl = `${aUrl}/review/item/${first.wrongQuestionId}`
    const firstText = `首条 等待[${run}a] **合成提问** <i>纯文本</i>`
    await a.getByLabel('追问内容').fill(firstText)
    await button(a, '发送追问').click()
    await configure(a, model)
    const authorization = a.getByRole('dialog', { name: '学习内容发送确认' })
    await show(authorization.getByText(/本次将向 DeepSeek/))
    await button(authorization, '取消').click()
    assert.equal(await a.getByLabel('追问内容').inputValue(), firstText)
    assert.deepEqual((await get(a, chat)).items, [])
    await button(a, '发送追问').click()
    await button(authorization, '同意并继续').click()
    await show(a.getByText('正在等待回复…'))
    const running = (await get(a, chat)).items[0]
    const payload = { clientMessageId: running.clientMessageId, attemptId: running.attemptId, content: running.content }
    assert.equal((await data(await followUp(a, chat, payload, model), 202)).jobId, running.jobId)
    await problem(await followUp(a, chat, { ...payload, content: '替换同一消息' }, model), 409, 'IDEMPOTENCY_CONFLICT')
    await problem(await followUp(a, chat, { ...payload, clientMessageId: crypto.randomUUID() }, model),
      409, 'FOLLOW_UP_IN_PROGRESS')
    await writeFile(join(gates, `chat-${run}a`), '')
    await show(a.locator('.chat-reply pre code').filter({ hasText: 'SELECT 4;' }))
    assert.equal(await a.locator('.chat-user i, .chat-user strong, .chat-reply b').count(), 0)
    await show(a.getByText(firstText, { exact: true }))
    assert.equal((await data(await followUp(a, chat, payload, model))).turn.status, 'SUCCEEDED')

    const failedText = `第二条 重试[${run}b]`
    await a.getByLabel('追问内容').fill(failedText)
    await button(a, '发送追问').click()
    await show(button(a, '重试发送'))
    assert.equal(await a.getByLabel('追问内容').inputValue(), failedText)
    const failed = (await get(a, chat)).items[1]
    assert.equal(failed.failure.code, 'MODEL_TIMEOUT')
    await button(a, '下一题').click()
    await show(uiRound(a, 'ANSWERING'))
    await problem(await followUp(a, chat, { ...payload, clientMessageId: crypto.randomUUID() }, model),
      409, 'FOLLOW_UP_CONTEXT_INVALID')
    let ordinaryProgress = await get(a, `/rounds/${ordinary.id}`)
    const secondWrong = (await answer(a, ordinaryProgress, false)).attempt
    await problem(await followUp(a, chat, { ...payload, attemptId: secondWrong.id, clientMessageId: crypto.randomUUID() }, model),
      409, 'FOLLOW_UP_CONTEXT_INVALID')
    assert.equal((await get(a, chat)).items.length, 2)
    await seeReview(a)
    await a.getByRole('link', { name: '查看详情' }).and(a.locator(`[href="${new URL(detailUrl).pathname}"]`)).click()
    await show(a.getByRole('heading', { name: '错题详情' }))
    await show(a.getByText('练习历史', { exact: true }))
    await writeFile(join(gates, `chat-${run}b`), '')
    await button(a, '重试发送').click()
    await show(a.locator('.chat-reply pre code').nth(1))
    const retried = (await get(a, chat)).items[1]
    assert.equal(retried.id, failed.id)
    assert.notEqual(retried.jobId, failed.jobId)
    assert.equal(retried.clientMessageId, failed.clientMessageId)
    assert.equal(retried.attemptId, failed.attemptId)
    assert.equal(retried.content, failed.content)
    const job = await get(a, `/jobs/${retried.jobId}`)
    assert.equal(job.kind, 'FOLLOW_UP')
    assert.equal(job.targetId, retried.id)
    assert.equal(job.status, 'SUCCEEDED')
    await save(a, 'follow-up-retried')
    t.diagnostic(`E-08 retained turn ${retried.id} and started retry job ${retried.jobId} after advancing`)

    await a.goto(aUrl)
    await show(uiRound(a, 'REVIEWING'))
    const lateText = `延迟回复 等待[${run}c]`
    await a.getByLabel('追问内容').fill(lateText)
    await button(a, '发送追问').click()
    await show(a.getByText('正在等待回复…'))
    const secondChat = messages(testA, secondWrong.wrongQuestionId)
    await button(a, '下一题').click()
    await show(uiRound(a, 'ANSWERING'))
    await writeFile(join(gates, `chat-${run}c`), '')
    const finishedLate = await until(() => get(a, secondChat), value => value.items[0]?.status === 'SUCCEEDED')
    assert.equal(finishedLate.items[0].content, lateText)

    await admin.reload()
    const adminRow = admin.getByRole('listitem').filter({ hasText: aName })
    await button(adminRow, '重置密码').click()
    const reset = admin.getByRole('dialog')
    const temporary = 'Browser!ReviewTemporary8'
    await reset.getByLabel('临时密码', { exact: true }).fill(temporary)
    await button(reset, '确认重置').click()
    await button(reset, '完成').click()
    await problem(await tabApi(a).get(api(chat)), 401, 'AUTH_REQUIRED')
    await login(a, aName, temporary, false)
    await show(a.getByLabel('确认新密码', { exact: true }))
    await problem(await tabApi(a).get(api(chat)), 403, 'PASSWORD_CHANGE_REQUIRED')
    await changePassword(a, changed)
    await show(a.getByRole('heading', { name: '模型配置引导' }))
    await button(a, '退出登录').click()
    await a.waitForURL('**/login')
    await login(a, aName, changed)
    await a.goto(detailUrl)
    await show(a.locator('.chat-reply pre code').nth(1))
    assert.deepEqual((await get(a, wrongUrl(testA, first.wrongQuestionId))).originalAttempt, first)

    await login(second, aName, changed)
    await second.goto(detailUrl)
    await show(second.locator('.chat-reply pre code').nth(1))
    await second.waitForFunction(() => {
      const history = document.querySelector('.chat-history')
      return history && history.scrollHeight > history.clientHeight && history.scrollTop > 0
    })
    const scroll = second.locator('.chat-history')
    await scroll.evaluate(element => { element.scrollTop = 0 })
    assert.equal(await scroll.evaluate(element => element.scrollTop), 0)
    await scroll.evaluate(element => { element.scrollTop = element.scrollHeight })
    assert.equal(await second.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('staudy:model-config:'))), false)
    await save(second, 'mobile-restored-conversation')
    await seeReview(second)
    await button(second, '复习加练').click()
    await show(uiRound(second, 'ANSWERING'))
    const practice = (await get(second, `/tests/${testA}/resume?mode=practice`)).round
    assert.equal(practice.questionCount, 2)
    const replay = await data(await write(a, `/tests/${testA}/practice-rounds`, {}, key()))
    assert.equal(replay.outcome, 'RESUMED')
    assert.equal(replay.round.id, practice.id)
    await a.goto(aUrl)
    await show(uiRound(a, 'ANSWERING'))
    assert.equal(Number(await uiRound(a, 'ANSWERING').getAttribute('data-round-version')),
      (await get(a, `/tests/${testA}/resume?mode=normal`)).round.progressVersion)
    await seeReview(a)
    await link(a, '继续加练').click()
    await show(uiRound(a, 'ANSWERING'))
    assert.equal(await uiRound(a, 'ANSWERING').getAttribute('data-round-id'), practice.id)
    await selectUi(second, practice.question.kind === 'SINGLE' ? ['A'] : ['A', 'C'], practice.question.kind)
    await show(second.getByRole('heading', { name: /^第 2 题/ }))
    const next = await get(second, `/rounds/${practice.id}`)
    await selectUi(second, next.question.kind === 'SINGLE' ? ['A'] : ['A', 'C'], next.question.kind)
    await show(second.getByRole('heading', { name: '本轮成绩' }))
    assert.equal((await get(a, `/rounds/${practice.id}/result`)).correctCount, 2)
    await link(second, '返回错题复习').click()
    await button(second, '复习加练').click()
    await show(second.getByText('暂无待掌握错题。'))
    await second.goto(detailUrl)
    await show(second.getByText('已掌握', { exact: true }))
    await button(second, '再做此题').click()
    await show(uiRound(second, 'ANSWERING'))
    const redo = (await get(second, `/tests/${testA}/resume?mode=practice`)).round
    assert.equal(redo.kind, 'REDO')
    assert.equal(redo.questionCount, 1)
    assert.equal(redo.question.questionId, (await get(a, wrongUrl(testA, first.wrongQuestionId))).questionId)
    await selectUi(second, ['B'], redo.question.kind)
    await show(second.locator('.chat-reply pre code').nth(1))
    await button(second, '查看结果').click()
    await show(second.getByText('已恢复为待掌握'))
    await second.goto(detailUrl)
    await show(second.getByText('待掌握', { exact: true }))
    const history = await get(a, wrongUrl(testA, first.wrongQuestionId))
    assert.deepEqual(history.practiceHistory.map(entry => [entry.kind, entry.attempt.correct]),
      [['PRACTICE', true], ['REDO', false]])
    assert.deepEqual(history.originalAttempt, first)
    await problem(await followUp(a, chat, { ...payload, attemptId: history.practiceHistory[0].attempt.id,
      clientMessageId: crypto.randomUUID() }, model), 409, 'FOLLOW_UP_CONTEXT_INVALID')
    await save(second, 'redo-original-history')
    t.diagnostic(`E-09 practice ${practice.id} (2 questions), redo ${redo.id} (1), ordinary ${ordinary.id} preserved`)

    const bWrong = (await answer(b, otherRound, false)).attempt
    const bChat = messages(testB, bWrong.wrongQuestionId)
    const bInput = { attemptId: bWrong.id, clientMessageId: crypto.randomUUID(), content: '另一账号的合成追问' }
    await data(await followUp(b, bChat, bInput, model, 'OPENAI'), 202)
    const bMessage = (await until(() => get(b, bChat), value => value.items[0]?.status === 'SUCCEEDED')).items[0]
    for (const [viewer, foreign] of [[b, [wrongUrl(testA), wrongUrl(testA, first.wrongQuestionId), chat,
      `/rounds/${practice.id}`, `/jobs/${retried.jobId}`]],
    [a, [wrongUrl(testB), bChat, `/rounds/${otherRound.id}`, `/jobs/${bMessage.jobId}`]]]) {
      for (const path of foreign) await problem(await tabApi(viewer).get(api(path)), 404, 'RESOURCE_NOT_FOUND')
    }
    await problem(await followUp(b, bChat, { ...bInput, attemptId: first.id, clientMessageId: crypto.randomUUID() }, model),
      404, 'RESOURCE_NOT_FOUND')
    await problem(await followUp(b, bChat, { ...bInput, attemptId: crypto.randomUUID(),
      clientMessageId: crypto.randomUUID() }, model), 404, 'RESOURCE_NOT_FOUND')
    await problem(await followUp(b, chat, bInput, model), 404, 'RESOURCE_NOT_FOUND')
    await problem(await write(b, `/rounds/${practice.id}/answers`, { itemId: practice.question.itemId, selectedOptionIds: ['B'] }),
      404, 'RESOURCE_NOT_FOUND')
    await problem(await write(b, `/tests/${testA}/practice-rounds`, {}, key()), 404, 'RESOURCE_NOT_FOUND')
    assert.equal((await get(a, chat)).items.length, 2)
    assert.equal((await get(b, bChat)).items.length, 1)

    let nextOrdinary = await get(a, `/rounds/${ordinary.id}`)
    while (nextOrdinary.state !== 'FINISHED') nextOrdinary = await advance(a, (await answer(a, nextOrdinary, false)).round)
    const originalResult = await get(a, `/rounds/${ordinary.id}/result`)
    nextOrdinary = await generate(a, testA, model)
    for (let i = 0; i < 3; i++) {
      nextOrdinary = (await answer(a, nextOrdinary, false)).round
      if (i < 2) nextOrdinary = await advance(a, nextOrdinary)
    }
    assert.equal(nextOrdinary.state, 'REVIEWING')
    const pendingList = await get(a, wrongUrl(testA))
    assert.equal(pendingList.pendingCount, 22)
    await seeReview(second)
    await button(second, '复习加练').click()
    await show(uiRound(second, 'ANSWERING'))
    let capped = (await get(second, `/tests/${testA}/resume?mode=practice`)).round
    const cappedId = capped.id
    assert.equal(capped.questionCount, 20)
    await a.goto(aUrl)
    await show(uiRound(a, 'REVIEWING'))
    assert.equal(await uiRound(a, 'REVIEWING').getAttribute('data-round-id'), nextOrdinary.id)
    await second.reload()
    await show(uiRound(second, 'ANSWERING'))
    assert.equal(await uiRound(second, 'ANSWERING').getAttribute('data-round-id'), cappedId)
    const drawn = new Set()
    const pendingIds = new Set(pendingList.items.filter(item => item.masteryState === 'PENDING').map(item => item.questionId))
    while (capped.state !== 'FINISHED') {
      assert.ok(pendingIds.has(capped.question.questionId))
      drawn.add(capped.question.questionId)
      capped = (await answer(second, capped, true)).round
    }
    assert.equal(drawn.size, 20)
    assert.deepEqual(await get(a, `/rounds/${ordinary.id}/result`), originalResult)
    t.diagnostic(`E-09 capped practice ${cappedId} sampled 20 unique questions out of 22 pending while normal ${nextOrdinary.id} remained REVIEWING`)
    t.diagnostic(`E-02 restored saved attempts and turns after reset; E-10 cross-account requests returned 404. Screenshots: ${evidence}`)
  } finally {
    await browser.close()
  }
})

test('优化阶段 5 E-109 追问、错题下一题及主观复习联动', {
  timeout: 220_000, skip: !process.env.STAUDY_TEST_STAGE5,
}, async t => {
  assert.match(origin ?? '', /^http:\/\/127[.]0[.]0[.]1:\d+$/)
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  try {
    const admin = await browser.newPage()
    const learner = await browser.newPage()
    const second = await browser.newPage({ viewport: { width: 390, height: 844 } })
    const other = await browser.newPage()
    const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10)
    const model = `fixture-next-${run}`
    const account = `Browser.Stage5.${run}`
    const evidence = resolve(gates, '..', 'stage5-evidence', run)
    await mkdir(evidence, { recursive: true })
    const capture = label => learner.getByRole('main').screenshot({ path: join(evidence, `${label}.png`) })
    const clock = process.env.STAUDY_TEST_ACCOUNT_CLOCK_FILE
    assert.ok(clock, 'Use the isolated server clock')
    const expireQuestion = deadline => writeControlledClock(clock, deadline)
    const initial = process.env.STAUDY_TEST_INITIAL_PASSWORD
    await login(admin, process.env.STAUDY_TEST_INITIAL_ADMIN, initial || process.env.STAUDY_TEST_ADMIN_PASSWORD, false)
    if (initial) await changePassword(admin, process.env.STAUDY_TEST_ADMIN_PASSWORD)
    await show(admin.getByRole('heading', { name: '账号管理' }))
    await invite(admin, learner, account)
    await invite(admin, other, `Browser.Stage5.Other.${run}`)
    const { id } = await createTest(learner, '阶段五追问样本')
    const { id: otherTest } = await createTest(learner, '独立测试隔离对照')
    const round = await generate(learner, id, model, { mode: 'MIXED', subjectiveCount: 2, difficulty: 'ADVANCED' })
    const wrong = (await answer(learner, round, false)).attempt
    const root = `${origin}/learning/${id}`
    const review = `${root}/review`
    const roundApi = `/rounds/${round.id}`
    const chatUrl = messages(id, wrong.wrongQuestionId)
    const chatPane = learner.getByRole('region', { name: '题内追问' })
    const readRound = () => get(learner, roundApi)
    const readPractice = () => get(learner, `/tests/${id}/resume?mode=practice`).then(value => value.round)
    async function readChatResult(jobId, status = 'SUCCEEDED') {
      const job = await until(() => get(learner, `/jobs/${jobId}`), value => ['SUCCEEDED', 'FAILED'].includes(value.status))
      assert.equal(job.status, status, JSON.stringify(job.failure))
      return job
    }
    function postedTo(url) {
      return learner.waitForResponse(response => response.url() === api(url) && response.request().method() === 'POST')
    }
    async function ask(attempt, message) {
      const url = messages(id, attempt.wrongQuestionId)
      await learner.getByLabel('追问内容').fill(message)
      const posted = postedTo(url)
      await button(learner, '发送追问').click()
      return data(await posted, 202)
    }
    async function writeAnswer(snapshot, answerText, chosenModel = model) {
      const ready = await activate(learner, snapshot)
      return data(await write(learner, `/rounds/${ready.id}/answers`, {
        itemId: ready.question.itemId, kind: 'SUBJECTIVE', answerText,
        gradingModel: { provider: 'OPENAI', model: chosenModel },
      }, { 'X-Model-Api-Key': modelKey }), 202)
    }
    const { user } = await get(learner, '/auth/session')
    await learner.evaluate(({ id, apiKey, model }) => localStorage.setItem(`staudy:model-config:${id}`,
      JSON.stringify({ provider: 'OPENAI', apiKey, model })), { id: user.id, apiKey: modelKey, model })
    await learner.goto(root)
    await show(chatPane.getByText('还没有追问。', { exact: true }))
    const input = learner.getByLabel('追问内容')
    const chatPosts = []
    learner.on('request', request => {
      if (request.method() === 'POST' && request.url() === api(chatUrl)) chatPosts.push(request.postDataJSON())
    })
    await input.fill('　 ')
    await input.press('Enter')
    assert.equal(await button(learner, '发送追问').isDisabled(), true)
    await input.fill(`首条 等待[${run}p] <b>合成追问</b>`)
    await input.press('End')
    await input.press('Shift+Enter')
    await input.pressSequentially('Line2')
    await input.dispatchEvent('compositionstart', { data: '组词' })
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })
    await input.dispatchEvent('compositionend', { data: '组词' })
    await input.dispatchEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true })
    const originalBody = await input.inputValue()
    assert.match(originalBody, /\nLine2$/)
    assert.equal(chatPosts.length, 0)
    let lost
    await learner.route(api(chatUrl), async route => {
      lost = await data(await route.fetch(), 202)
      await route.abort()
    }, { times: 1 })
    await input.press('Enter')
    await show(chatPane.getByText('暂时无法连接服务，请稍后重试。', { exact: true }))
    assert.equal(await input.inputValue(), originalBody)
    const repeated = postedTo(chatUrl)
    await input.press('Enter')
    const replay = await data(await repeated, 202)
    assert.equal(replay.turn.id, lost.turn.id)
    assert.equal(replay.jobId, lost.jobId)
    await show(chatPane.getByText('正在等待回复…'))
    await input.dispatchEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
    assert.equal(await button(learner, '发送追问').isDisabled(), true)
    assert.equal(chatPosts.length, 2)
    assert.deepEqual(chatPosts[1], chatPosts[0])
    await problem(await followUp(learner, chatUrl, { ...chatPosts[0], clientMessageId: crypto.randomUUID() }, model, 'OPENAI'),
      409, 'FOLLOW_UP_IN_PROGRESS')
    await writeFile(join(gates, `chat-${run}p`), '')
    await readChatResult(replay.jobId)
    await show(chatPane.locator('.chat-reply pre code'))
    assert.equal(await chatPane.locator('.chat-user b').count(), 0)
    assert.equal((await get(learner, chatUrl)).items.length, 1)
    await until(() => input.inputValue(), value => value === '')

    const failed = await ask(wrong, `请重试[${run}q]解释此处`)
    assert.equal((await readChatResult(failed.jobId, 'FAILED')).failure.code, 'MODEL_TIMEOUT')
    await show(button(chatPane, '重试发送'))
    await advance(learner, await readRound())
    await learner.goto(`${review}/item/${wrong.wrongQuestionId}`)
    await show(button(learner, '重试发送'))
    assert.equal(await learner.getByLabel('追问内容').count(), 0)
    await writeFile(join(gates, `chat-${run}q`), '')
    const retryResponse = postedTo(chatUrl)
    await button(learner, '重试发送').click()
    const retried = await data(await retryResponse, 202)
    assert.notEqual(retried.jobId, failed.jobId)
    assert.equal(retried.turn.id, failed.turn.id)
    assert.equal(retried.turn.attemptId, wrong.id)
    assert.equal(retried.turn.content, failed.turn.content)
    await readChatResult(retried.jobId)
    await until(() => get(learner, chatUrl), value => value.items.every(turn => turn.status === 'SUCCEEDED'))
    await problem(await followUp(learner, chatUrl, { ...chatPosts[0], clientMessageId: crypto.randomUUID() }, model, 'OPENAI'),
      409, 'FOLLOW_UP_CONTEXT_INVALID')
    await problem(await followUp(other, chatUrl, chatPosts[0], model, 'OPENAI'), 404, 'RESOURCE_NOT_FOUND')

    // Let a choice and a subjective question time out with unsent answers.
    await learner.goto(root)
    const choice = await until(readRound, value => value.currentPosition === 2 && value.timing?.status === 'ACTIVE')
    await learner.getByRole(choice.question.kind === 'SINGLE' ? 'radio' : 'checkbox', { name: /^B\b/ }).check()
    await expireQuestion(choice.timing.deadlineAt)
    await show(learner.getByText('超时未答', { exact: true }))
    const choiceTimeout = (await readRound()).review
    assert.equal(choiceTimeout.selectedOptionIds, null)
    const choiceChat = await ask(choiceTimeout, '选择超时上下文')
    await readChatResult(choiceChat.jobId)
    await advance(learner, await readRound())
    await learner.goto(`${origin}/home`)
    for (let position = 3; position <= 18; position++) {
      const current = await readRound()
      assert.equal(current.currentPosition, position)
      assert.equal((await answer(learner, current, true)).attempt.correct, true)
    }

    await learner.goto(root)
    const subjective = await until(readRound, value => value.currentPosition === 19 && value.timing?.status === 'ACTIVE')
    const accepted = await writeAnswer(subjective, '首份答文遗漏了要点')
    const subjectReview = await until(readRound, value => value.state === 'REVIEWING')
    assert.equal(subjectReview.review.id, accepted.attempt.id)
    assert.equal(subjectReview.review.answerText, '首份答文遗漏了要点')
    await show(chatPane)
    await problem(await followUp(learner, chatUrl, {
      clientMessageId: crypto.randomUUID(), attemptId: subjectReview.review.id, content: '错配原题',
    }, model, 'OPENAI'), 409, 'FOLLOW_UP_CONTEXT_INVALID')
    const subjectChat = await ask(subjectReview.review, '主观答错上下文')
    await readChatResult(subjectChat.jobId)
    await button(learner, '下一题').click()
    const last = await until(readRound, value => value.currentPosition === 20 && value.timing?.status === 'ACTIVE')
    await learner.getByLabel('主观答案').fill('未提交的合成选项和答文')
    await expireQuestion(last.timing.deadlineAt)
    await show(learner.getByText('超时未答', { exact: true }))
    const subjectTimeout = (await readRound()).review
    assert.equal(subjectTimeout.answerText, null)
    const timeoutChat = await ask(subjectTimeout, '主观超时上下文')
    await readChatResult(timeoutChat.jobId)
    await button(learner, '查看成绩').click()
    await show(learner.getByRole('heading', { name: '本轮成绩' }))
    const score = await get(learner, `${roundApi}/result`)
    assert.equal(score.correctCount, 16)
    assert.deepEqual(score.items.filter(entry => entry.attempt.status === 'TIMED_OUT').map(entry => entry.question.position), [2, 20])
    await button(learner, '查看解析').nth(18).click()
    const scoreDetail = learner.getByRole('dialog', { name: '第 19 题解析' })
    await show(scoreDetail.getByText('首份答文遗漏了要点'))
    await show(scoreDetail.getByText('判分理由', { exact: true }))
    await button(scoreDetail, '关闭').click()
    await capture('mixed-score')

    // Browse the same order with a second normal round and a practice round both open.
    const newer = await generate(learner, id, `fixture-next-${run}new`, { mode: 'SUBJECTIVE_ONLY', subjectiveCount: 2 })
    await writeAnswer(newer, '新轮遗漏要点')
    const ordinaryBefore = await until(() => get(learner, `/rounds/${newer.id}`), value => value.state === 'REVIEWING')
    await learner.goto(review)
    const listed = (await get(learner, wrongUrl(id))).items
    assert.deepEqual(listed.map(item => [item.originRoundNo, item.originPosition]), [[2, 1], [1, 1], [1, 2], [1, 19], [1, 20]])
    await button(learner, '复习加练').click()
    const practice = await until(readPractice, value => value?.state === 'ANSWERING')
    assert.equal(practice.questionCount, 5)
    assert.equal(practice.timing.status, 'UNTIMED')
    const interact = await get(learner, `/rounds/${practice.id}`)
    const original = listed.find(item => item.questionId === interact.question.questionId)
    if (interact.question.kind === 'SUBJECTIVE') {
      await writeAnswer(interact, '练习正确作答')
      await until(readPractice, value => value?.currentPosition === 2)
    } else {
      await answer(learner, interact, true)
    }
    const practiceBefore = await readPractice()
    await learner.goto(`${review}/item/${listed[0].id}`)
    for (let index = 0; index < listed.length; index++) {
      const item = listed[index]
      await learner.waitForURL(`${review}/item/${item.id}`)
      await show(learner.getByText(`原第 ${item.originRoundNo} 轮第 ${item.originPosition} 题`, { exact: false }))
      const detail = await get(learner, wrongUrl(id, item.id))
      assert.equal(detail.nextWrongQuestionId, listed[index + 1]?.id ?? null)
      assert.equal(detail.originalQuestion.questionId, item.questionId)
      assert.ok(detail.originalAttempt.sources.length > 0)
      await show(learner.getByText(detail.originalAttempt.sources[0].fileName, { exact: false }).first())
      if (item.id === original.id) {
        assert.equal(detail.masteryState, 'MASTERED')
        await show(learner.getByText('已掌握', { exact: true }))
      }
      const conversation = await get(learner, messages(id, item.id))
      for (const turn of conversation.items) await show(chatPane.getByText(turn.content, { exact: true }))
      await button(learner, '下一题').click()
    }
    await show(learner.getByText('后面没有错题了', { exact: true }))
    assert.equal(learner.url(), `${review}/item/${listed.at(-1).id}`)
    assert.equal((await readPractice()).progressVersion, practiceBefore.progressVersion)
    assert.equal((await get(learner, `/rounds/${newer.id}`)).progressVersion, ordinaryBefore.progressVersion)
    await problem(await tabApi(learner).get(api(wrongUrl(otherTest, listed[0].id))), 404, 'RESOURCE_NOT_FOUND')
    await capture('last-wrong')

    const target = listed[3]
    const source = await get(learner, wrongUrl(id, target.id))
    let recoveredPending = false
    while (await readPractice()) {
      const current = await readPractice()
      if (current.question.kind === 'SUBJECTIVE') {
        const original = listed.find(item => item.questionId === current.question.questionId)
        const sameQuestion = (await get(learner, wrongUrl(id, original.id))).originalQuestion
        assert.equal(current.question.difficulty, sameQuestion.difficulty)
        assert.equal(current.question.stem, sameQuestion.stem)
        const holdModel = `fixture-grade-hold${run}s`
        const hold = !recoveredPending
        const attempt = await writeAnswer(current, '练习中完整作答', hold ? holdModel : model)
        if (hold) {
          await login(second, account, password)
          await second.goto(review)
          await link(second, '继续加练').click()
          await show(second.getByText('练习中完整作答', { exact: true }))
          assert.equal(await second.getByRole('timer').count(), 0)
          assert.match(second.url(), new RegExp(`${practice.id}$`))
          await writeFile(join(gates, holdModel), '')
          recoveredPending = true
        }
        await readChatResult(attempt.attempt.jobId)
      } else {
        await answer(learner, current, true)
      }
    }
    await learner.goto(review)
    await button(learner, '复习加练').click()
    await show(learner.getByText('暂无待掌握错题。'))
    await learner.goto(`${review}/item/${target.id}`)
    await show(learner.getByText('已掌握', { exact: true }))
    await button(learner, '再做此题').click()
    const redo = await until(readPractice, value => value?.kind === 'REDO')
    assert.equal(redo.question.questionId, source.originalQuestion.questionId)
    assert.equal(redo.question.difficulty, 'ADVANCED')
    assert.equal(redo.timing.status, 'UNTIMED')
    await learner.getByLabel('主观答案').fill('错误重做')
    const answered = postedTo(`/rounds/${redo.id}/answers`)
    await button(learner, '提交答案').click()
    await data(await answered, 202)
    await show(uiRound(learner, 'REVIEWING'))
    await show(chatPane.getByText('主观答错上下文', { exact: true }))
    const redoReview = (await readPractice()).review
    const redoChat = await ask(redoReview, '重做主观上下文')
    await readChatResult(redoChat.jobId)
    await button(learner, '查看结果').click()
    await show(learner.getByText('已恢复为待掌握', { exact: true }))
    await learner.goto(`${review}/item/${target.id}`)
    await show(learner.getByText('待掌握', { exact: true }))
    const history = await get(learner, wrongUrl(id, target.id))
    assert.deepEqual(history.originalAttempt, source.originalAttempt)
    assert.deepEqual(history.practiceHistory.map(entry => [entry.kind, entry.attempt.correct]), [['PRACTICE', true], ['REDO', false]])
    assert.equal((await get(learner, messages(id, target.id))).items.length, 2)
    assert.deepEqual(await get(learner, `${roundApi}/result`), score)
    await learner.getByText('查看练习解析', { exact: true }).last().click()
    await show(learner.getByText('错误重做', { exact: true }))
    await capture('subjective-practice-history')
    t.diagnostic(`original round ${round.id}; mixed score ${score.correctCount}/20; lost-response job ${replay.jobId}; retry ${retried.jobId}; practice ${practice.id}; redo ${redo.id}`)
    t.diagnostic(`sanitized screenshots ${evidence}`)
  } finally {
    await browser.close()
  }
})

test('第5阶段 E-10、E-11、E-12', { timeout: 180_000, skip: !process.env.STAUDY_TEST_PHASE_FIVE }, async t => {
  assert.match(origin ?? '', /^http:\/\/127[.]0[.]0[.]1:\d+$/)
  const storage = process.env.STAUDY_STORAGE_DIR
  const journal = process.env.STAUDY_DELETION_JOURNAL_DIR
  assert.ok(gates && storage && journal)
  const marker = join(journal, '.staudy-archive-id')
  const archiveId = await readFile(marker)
  const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10)
  const evidence = resolve(gates, '..', 'phase-five-evidence', run)
  await mkdir(evidence, { recursive: true })
  const browser = await createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
    .chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  const contexts = await Promise.all(Array.from({ length: 6 }, (_, index) =>
    browser.newContext(index === 1 ? { viewport: { width: 390, height: 844 } } : {})))
  const [admin, a, b, c, d, e] = await Promise.all(contexts.map(context => context.newPage()))
  for (const page of [admin, a, b, c, d, e]) page.setDefaultTimeout(12000)
  const report = (page, label) => page.screenshot({ path: join(evidence, `${label}.png`) })
  try {
    await login(admin, process.env.STAUDY_TEST_INITIAL_ADMIN, process.env.STAUDY_TEST_INITIAL_PASSWORD, false)
    await changePassword(admin, process.env.STAUDY_TEST_ADMIN_PASSWORD)
    await show(admin.getByRole('heading', { name: '账号管理' }))
    const learners = [a, b, c, d, e]
    for (const [index, learner] of learners.entries()) await invite(admin, learner, `Phase.Five.${run}.${index}`)
    const mine = await createTest(a, '删除演练资料')
    const other = await createTest(b, '账户 B 保留资料')
    const ordinary = await generate(a, mine.id, `fixture-next-${run}`)
    const otherRound = await generate(b, other.id, `fixture-next-${run}`)
    await answer(b, otherRound, true)
    const { attempt } = await answer(a, ordinary, false)
    const practice = await data(await write(a, `/tests/${mine.id}/practice-rounds`, {}, key()), 201)
    const chat = messages(mine.id, attempt.wrongQuestionId)
    const incoming = await data(await followUp(a, chat, { attemptId: attempt.id, clientMessageId: crypto.randomUUID(),
      content: `首条 等待[${run}delete]` }, `fixture-next-${run}`, 'OPENAI'), 202)
    await until(() => get(a, `/jobs/${incoming.jobId}`), job => job.status === 'RUNNING')
    const originalQuota = await get(a, '/storage/quota')
    const otherQuota = await get(b, '/storage/quota')

    await t.test('E-10/E-12 账号隔离、取消、持久化失败、清理失败、重试', async () => {
      const path = `/tests/${mine.id}`
      await problem(await write(b, path, undefined, {}, 'DELETE'), 404, 'RESOURCE_NOT_FOUND')
      await problem(await write(a, `/tests/${other.id}`, undefined, {}, 'DELETE'), 404, 'RESOURCE_NOT_FOUND')
      assert.deepEqual(await get(a, '/storage/quota'), originalQuota)
      assert.deepEqual(await get(b, '/storage/quota'), otherQuota)
      let releaseList
      const loading = new Promise(resolve => { releaseList = resolve })
      await a.route(api('/tests'), async route => { await loading; await route.abort() }, { times: 1 })
      await a.goto(`${origin}/learning`)
      await show(a.getByText('正在读取测试…'))
      releaseList()
      await button(a, '重新加载').click()
      const deleteButton = button(a, '删除 删除演练资料')
      const dialog = a.getByRole('dialog', { name: '删除测试' })
      let deletes = 0
      a.on('request', request => { if (request.method() === 'DELETE' && request.url() === api(path)) deletes++ })
      await deleteButton.click()
      await show(dialog.getByText(/资料、题目、答题进度、成绩、错题和追问都会被清理/))
      await button(dialog, '取消').click()
      assert.equal(deletes, 0)
      assert.equal((await get(a, path)).id, mine.id)
      await writeFile(marker, 'temporarily-unavailable')
      const owner = (await get(a, '/auth/session')).user.id
      const first = join(storage, owner, mine.batchId, mine.files[0].id)
      const second = join(storage, owner, mine.batchId, mine.files[1].id)
      const blocked = second + '.part'
      await mkdir(blocked)
      await writeFile(join(blocked, 'fixture'), 'synthetic fault')
      let release
      let responseDelivered
      const hold = new Promise(resolve => { release = resolve })
      const received = new Promise(resolve => { responseDelivered = resolve })
      await a.route(api(path), async route => {
        const response = await route.fetch()
        responseDelivered(response)
        await hold
        await route.fulfill({ response })
      }, { times: 1 })
      try {
        await deleteButton.click()
        await button(dialog, '确认删除').click()
        await show(button(dialog, '删除中…'))
        assert.equal(await button(dialog, '取消').isEnabled(), false)
        const unavailable = await received
        assert.equal(unavailable.status(), 503)
        assert.equal((await unavailable.json()).error.code, 'DELETE_PENDING_PERSISTENCE')
        assert.ok((await get(a, '/tests')).items.every(item => item.id !== mine.id))
        for (const url of [path, `${path}/resume`, `/rounds/${ordinary.id}`, `/rounds/${practice.round.id}`,
          `/upload-batches/${mine.batchId}`, chat, `/jobs/${incoming.jobId}`]) {
          await problem(await tabApi(a).get(api(url)), 404, 'RESOURCE_NOT_FOUND')
        }
        const direct = await a.context().newPage()
        await login(direct, (await get(a, '/auth/session')).user.account, password)
        await direct.goto(`${origin}/learning/${mine.id}`)
        await show(direct.getByText('该测试不可用。'))
        await show(link(direct, '返回继续学习'))
        await direct.close()
        assert.ok((await stat(first)).isFile())
        await assert.rejects(stat(join(journal, `${mine.id}.json`)), { code: 'ENOENT' })
        assert.deepEqual(await get(a, '/storage/quota'), originalQuota)
        await report(a, 'delete-submitting')
        release()
        await show(a.getByText(/删除记录暂未保存/))
        await show(button(a, '重试删除'))
        await report(a, 'delete-journal-failed')
        await writeFile(marker, archiveId)
        const retry = a.waitForResponse(response => response.url() === api(path) && response.request().method() === 'DELETE')
        await button(a, '重试删除').click()
        const accepted = await data(await retry, 202)
        const duplicate = await data(await write(a, path, undefined, {}, 'DELETE'), 202)
        assert.deepEqual(duplicate, accepted)
        const entry = JSON.parse(await readFile(join(journal, `${mine.id}.json`), 'utf8'))
        assert.equal(entry.testId, mine.id)
        assert.equal(entry.ownerId, owner)
        await problem(await tabApi(b).get(api(`/jobs/${accepted.jobId}`)), 404, 'RESOURCE_NOT_FOUND')
        const failed = await until(() => get(a, `/jobs/${accepted.jobId}`), job => job.failure?.code === 'TEST_CLEANUP_FAILED')
        assert.equal(failed.failure.retryable, true)
        await show(a.getByText(/测试清理暂未完成/))
        await report(a, 'delete-cleanup-failed')
        await assert.rejects(stat(first), { code: 'ENOENT' })
        assert.ok((await stat(second)).isFile())
        assert.deepEqual(await get(a, '/storage/quota'), originalQuota)
        await writeFile(join(gates, `chat-${run}delete`), '')
        await unlink(join(blocked, 'fixture'))
        await rmdir(blocked)
        await until(() => get(a, `/jobs/${accepted.jobId}`), job => job.status === 'SUCCEEDED')
        await show(a.getByText('测试清理完成，容量已更新。'))
        await show(a.getByText('还没有测试。'))
        await report(a, 'delete-complete')
        await assert.rejects(stat(second), { code: 'ENOENT' })
        assert.equal((await get(a, '/storage/quota')).usedBytes, 0)
        assert.deepEqual(await get(b, '/storage/quota'), otherQuota)
        assert.equal((await get(b, `/tests/${other.id}`)).id, other.id)
        assert.equal((await get(b, `/rounds/${otherRound.id}`)).answeredCount, 1)
        assert.deepEqual(await data(await write(a, path, undefined, {}, 'DELETE'), 202), accepted)
        const generatingTest = await createTest(a, '删除正在出题的测试')
        const model = `fixture-first-${run}deleted`
        const generating = await data(await startGeneration(a, generatingTest.id, model), 202)
        await until(() => get(a, `/jobs/${generating.jobId}`), job => job.status === 'RUNNING')
        const generationCleanup = await data(await write(a, `/tests/${generatingTest.id}`, undefined, {}, 'DELETE'), 202)
        await writeFile(join(gates, model), '')
        await until(() => get(a, `/jobs/${generationCleanup.jobId}`), job => job.status === 'SUCCEEDED')
        await problem(await tabApi(a).get(api(`/jobs/${generating.jobId}`)), 404, 'RESOURCE_NOT_FOUND')
        assert.equal((await get(a, '/storage/quota')).usedBytes, 0)
        t.diagnostic(`E-10/E-12 test=${mine.id} job=${accepted.jobId} E-12 evidence=${evidence}`)
      } finally {
        release()
        await writeFile(marker, archiveId)
      }
    })

    await t.test('E-11 5 会话，解析、排队出题和答题重叠', async () => {
      const models = ['a', 'b', 'c', 'd'].map(suffix => `fixture-first-${run}${suffix}`)
      const creates = await Promise.all([a, b, c, d].map((page, i) => createTest(page, `并发出题 ${i + 1}`)))
      const forAnswer = await createTest(e, '并发作答资料')
      const ready = await generate(e, forAnswer.id, `fixture-next-${run}ready`)
      const forChat = await createTest(d, '并发追问资料')
      const chatRound = await generate(d, forChat.id, `fixture-next-${run}chat`)
      const wrong = (await answer(d, chatRound, false)).attempt
      const forGrade = await createTest(d, '并发判分资料')
      const gradeRound = await generate(d, forGrade.id, `fixture-next-${run}grade`, {
        mode: 'SUBJECTIVE_ONLY', subjectiveCount: 2,
      })
      await Promise.all([a, b, c, d].map(allowOpenAI))
      const dOwner = (await get(d, '/auth/session')).user.id
      await d.evaluate(({ userId, config }) => localStorage.setItem(`staudy:model-config:${userId}`, JSON.stringify(config)),
        { userId: dOwner, config: { provider: 'OPENAI', model: models[3], apiKey: modelKey } })
      await d.goto(`${origin}/learning/${creates[3].id}`)

      for (const [index, page] of [a, b].entries()) {
        await page.goto(`${origin}/new-test`)
        await button(page, '选择上传文件').click()
        const uploadDialog = page.getByRole('dialog')
        await uploadDialog.getByLabel('测试名称').fill(`并发上传 ${index + 1}`)
        const chooser = page.waitForEvent('filechooser')
        await button(uploadDialog, '选择文件').click()
        await (await chooser).setFiles({ name: `hold-${run}${index}.txt`, mimeType: 'text/plain',
          buffer: Buffer.from(`Synthetic parser acceptance ${index}`) })
      }
      await Promise.all([0, 1].map(index => until(
        () => stat(join(gates, `entered-hold-${run}${index}`)).then(() => true, () => false), Boolean)))
      const first = await Promise.all([a, b].map((page, i) => startGeneration(page, creates[i].id, models[i]).then(r => data(r, 202))))
      await Promise.all(first.map((item, i) => until(() => get([a, b][i], `/jobs/${item.jobId}`), job => job.status === 'RUNNING')))
      const queued = await data(await startGeneration(c, creates[2].id, models[2]), 202)
      assert.equal((await get(c, `/jobs/${queued.jobId}`)).status, 'WAITING')
      const roundsUrl = api(`/tests/${creates[3].id}/rounds`)
      const rejected = d.waitForResponse(response => response.url() === roundsUrl && response.request().method() === 'POST')
      await button(d, '开始答题').click()
      await button(d.getByRole('dialog', { name: '新轮设置' }), '确认设置').click()
      const full = await rejected
      await problem(full, 429, 'TASK_QUEUE_FULL')
      assert.equal(Number(full.headers()['retry-after']), 3)
      await show(d.getByText(/出题任务较多/))
      assert.equal(await button(d, '开始答题').isEnabled(), false)
      assert.equal((await get(d, `/tests/${creates[3].id}/resume`)).round, null)

      const gradeModel = `fixture-grade-hold${run}`
      const graded = await data(await write(d, `/rounds/${gradeRound.id}/answers`, {
        kind: 'SUBJECTIVE', itemId: gradeRound.question.itemId, answerText: '通过索引定位匹配的记录。',
        gradingModel: { provider: 'OPENAI', model: gradeModel },
      }, { 'X-Model-Api-Key': modelKey }), 202)
      const chatModel = `fixture-next-${run}chat`
      const chatPath = messages(forChat.id, wrong.wrongQuestionId)
      const chat = await data(await followUp(d, chatPath, {
        clientMessageId: crypto.randomUUID(), attemptId: wrong.id, content: `等待[${run}]说明资料出处`,
      }, chatModel, 'OPENAI'), 202)
      const running = [[a, first[0].jobId], [b, first[1].jobId], [d, graded.attempt.jobId], [d, chat.jobId]]
      await Promise.all(running.map(([page, id]) => until(() => get(page, `/jobs/${id}`), job => job.status === 'RUNNING')))
      const allRunningAt = new Date().toISOString()
      const overlap = performance.now()
      const sampleMarker = join(gates, 'measure-load')
      await writeFile(sampleMarker, run)
      await e.goto(`${origin}/learning/${forAnswer.id}`)
      await show(uiRound(e, 'ANSWERING'))
      await selectUi(e, ready.question.kind === 'SINGLE' ? ['A'] : ['A', 'C'], ready.question.kind)
      await until(() => get(e, `/rounds/${ready.id}`), round => round.answeredCount === 1)
      const answerMs = Math.round(performance.now() - overlap)
      const answerAt = new Date().toISOString()
      await Promise.all(running.map(async ([page, id]) => assert.equal((await get(page, `/jobs/${id}`)).status, 'RUNNING')))
      await new Promise(resolve => setTimeout(resolve, 1600))
      await unlink(sampleMarker)
      await Promise.all([...models, gradeModel, `chat-${run}`].map(model => writeFile(join(gates, model), '')))
      await Promise.all([0, 1].map(index => writeFile(join(gates, `release-hold-${run}${index}`), '')))
      await Promise.all([...first, queued].map((item, i) =>
        until(() => get([a, b, c][i], `/jobs/${item.jobId}`), job => job.status === 'SUCCEEDED')))
      const retried = d.waitForResponse(response => response.url() === roundsUrl && response.request().method() === 'POST')
      await button(d, '开始答题').click()
      await button(d.getByRole('dialog', { name: '新轮设置' }), '确认设置').click()
      const resumed = await data(await retried, 202)
      await until(() => get(d, `/jobs/${resumed.jobId}`), job => job.status === 'SUCCEEDED')
      await show(uiRound(d, 'ANSWERING'))
      await Promise.all([graded.attempt.jobId, chat.jobId].map(id =>
        until(() => get(d, `/jobs/${id}`), job => job.status === 'SUCCEEDED')))
      assert.equal((await get(d, `/rounds/${gradeRound.id}`)).answeredCount, 1)
      assert.equal((await get(d, chatPath)).items.length, 1)
      assert.equal((await get(e, `/rounds/${ready.id}`)).answeredCount, 1)
      for (const page of [a, b]) {
        await show(page.getByText(/已就绪/))
        assert.equal((await get(page, '/storage/quota')).reservedBytes, 0)
      }
      const timeline = { allRunningAt, answerAt, answerMs, generation: first.map(item => item.jobId),
        queued: queued.jobId, grading: graded.attempt.jobId, followUp: chat.jobId, answerRound: ready.id }
      await writeFile(join(evidence, 'mixed-load.json'), JSON.stringify(timeline, null, 2))
      t.diagnostic(`S-105 overlap: 5 learner sessions, 2 parsers, 2 generation jobs, grading and follow-up running, 1 waiting, 1 rejected with Retry-After=3, UI answer persisted in ${answerMs} ms`)
    })
  } finally {
    await browser.close()
  }
})
