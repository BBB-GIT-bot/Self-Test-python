import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { writeControlledClock } from './controlled-clock.mjs'
import { tabApi } from './tab-api.mjs'

const origin = process.env.STAUDY_TEST_WEB_URL
const clock = process.env.STAUDY_TEST_ACCOUNT_CLOCK_FILE
const evidence = process.env.STAUDY_TEST_EVIDENCE_DIR
const password = 'Browser!TabLearner9'
const button = (page, name) => page.getByRole('button', { name, exact: true })
const heading = (page, name) => page.getByRole('heading', { name, exact: true })
const link = (page, name) => page.getByRole('link', { name, exact: true })
const tabId = page => page.evaluate(() => sessionStorage.getItem('staudy:tab-context'))
const path = name => `${origin}/api/v1${name}`

async function data(response, status = 200) {
  assert.equal(response.status(), status, `${response.url()} ${await response.text()}`)
  return (await response.json()).data
}

const current = async page => data(await tabApi(page).get(path('/auth/session')))
const ownFeedback = async page => data(await tabApi(page).get(path('/feedback')))

async function login(page, account, secret = password) {
  await heading(page, '登录').waitFor()
  await page.getByLabel('账号', { exact: true }).fill(account)
  await page.getByLabel('密码', { exact: true }).fill(secret)
  await button(page, '登录').click()
}

async function setPassword(page, secret) {
  await heading(page, '修改密码').waitFor()
  await page.getByLabel('新密码', { exact: true }).fill(secret)
  await page.getByLabel('确认新密码', { exact: true }).fill(secret)
  await button(page, '保存新密码').click()
}

async function register(admin, page, account) {
  await link(admin, '邀请码').click()
  await button(admin, '生成邀请码').click()
  const invitation = admin.getByRole('dialog', { name: '邀请码已生成' })
  const code = await invitation.getByLabel('邀请码', { exact: true }).inputValue()
  await button(invitation, '关闭').click()
  await page.goto(`${origin}/register`)
  await heading(page, '创建账号').waitFor()
  await page.getByLabel('邀请码', { exact: true }).fill(code)
  await page.getByLabel('账号', { exact: true }).fill(account)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByLabel('确认密码', { exact: true }).fill(password)
  await button(page, '创建账号').click()
  await page.getByText('账号创建成功，请使用新账号登录。').waitFor()
}

async function configure(page, model) {
  await button(page, '模型配置').click()
  const modal = page.getByRole('dialog', { name: '模型配置' })
  await modal.getByLabel('推荐模型').selectOption('')
  await modal.getByRole('textbox', { name: '模型名称', exact: true }).fill(model)
  await modal.getByLabel('API Key', { exact: true }).fill('synthetic-stage1-model-key')
  await button(modal, '测试连接').click()
  await modal.getByText(/连接成功|连接可用/).waitFor()
  await button(modal, '确定').click()
  await modal.waitFor({ state: 'hidden' })
}

async function feedback(page, content) {
  await link(page, '用户反馈').click()
  await page.getByLabel('反馈正文').fill(content)
  await button(page, '提交反馈').click()
  await page.getByText(content, { exact: true }).waitFor()
  assert.deepEqual((await ownFeedback(page)).items.map(row => row.content), [content])
}

async function upload(page, testName) {
  await link(page, '新建测试').click()
  await button(page, '选择上传文件').click()
  const names = page.getByRole('dialog')
  await names.getByLabel('测试名称').fill(testName)
  const chooser = page.waitForEvent('filechooser')
  await button(names, '选择文件').click()
  await (await chooser).setFiles({
    name: `${testName}.txt`, mimeType: 'text/plain',
    buffer: Buffer.from('Index and query. Transactions and isolation. Synthetic study material.'),
  })
  const checkbox = page.getByRole('list', { name: '草稿资料' }).getByRole('checkbox', { name: `${testName}.txt` })
  await checkbox.check()
  return checkbox
}

async function study(page, testName, model) {
  const creation = page.waitForResponse(response => response.url() === path('/tests') && response.request().method() === 'POST')
  await button(page, '使用成功文件创建').click()
  const created = await creation
  const study = await data(created, 201)
  const settings = page.getByRole('dialog', { name: '新轮设置' })
  await settings.getByLabel('题型').selectOption('SUBJECTIVE_ONLY')
  await settings.getByLabel('主观题数量').selectOption('2')
  await button(settings, '确认设置').click()
  const consent = page.getByRole('dialog', { name: '学习内容发送确认' })
  const generation = page.waitForResponse(response => response.url() === path(`/tests/${study.id}/rounds`)
    && response.request().method() === 'POST')
  await button(consent, '同意并继续').click()
  const generated = await generation
  assert.equal(generated.request().postDataJSON().model, model)
  const { round } = await data(generated, 202)
  await page.getByLabel('主观答案').fill('Synthetic wrong answer')
  await button(page, '提交答案').click()
  const conversation = page.getByRole('region', { name: '题内追问' })
  await conversation.getByLabel('追问内容').fill(`${testName} 的合成追问`)
  const chatResponse = page.waitForResponse(response => response.url().endsWith('/messages') && response.request().method() === 'POST')
  await button(conversation, '发送追问').click()
  const chatPath = new URL((await chatResponse).url()).pathname.replace(/^\/api\/v1/, '')
  await conversation.getByText('Synthetic reply', { exact: true }).waitFor()
  await button(page, '下一题').click()
  await page.getByLabel('主观答案').fill('Index and query')
  await button(page, '提交答案').click()
  await heading(page, '本轮成绩').waitFor()
  const score = await data(await tabApi(page).get(path(`/rounds/${round.id}/result`)))
  assert.equal(score.correctCount, 1)
  await page.goto(`${origin}/learning/${study.id}/score/${round.id}`)
  await heading(page, '本轮成绩').waitFor()
  return { studyId: study.id, roundId: round.id, chatPath, requests: [created, generated].map(r => r.headers()['x-request-id']) }
}

async function capture(page, name) {
  if (evidence) await page.screenshot({ path: join(evidence, `stage1-${name}.png`) })
}

test('U3-A08/A09 real same-browser tabs, session races, study and revocation', { timeout: 180_000 }, async t => {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.ok(clock, 'Configure the isolated server clock fixture')
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const profilePath = await mkdtemp(join(tmpdir(), 'staudy-stage1-edge-'))
  const profile = await chromium.launchPersistentContext(profilePath, {
    executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true,
    viewport: { width: 1440, height: 900 }, ignoreDefaultArgs: ['--disable-back-forward-cache'],
  })
  const [admin, a, b] = await Promise.all([profile.newPage(), profile.newPage(), profile.newPage()])
  for (const page of [admin, a, b]) page.setDefaultTimeout(12000)
  await b.setViewportSize({ width: 390, height: 844 })
  const run = crypto.randomUUID().slice(0, 8)
  const aName = `Stage1.A.${run}`
  const bName = `Stage1.B.${run}`
  const aFeedback = `仅 A 的反馈 ${run}`
  const bFeedback = `仅 B 的反馈 ${run}`
  const changedAdminPassword = process.env.STAUDY_TEST_ADMIN_CHANGED_PASSWORD
  const adminAccount = process.env.STAUDY_TEST_ADMIN_ACCOUNT
  try {
    await writeControlledClock(clock, new Date().toISOString())
    await admin.goto(`${origin}/login`)
    await login(admin, adminAccount, changedAdminPassword)
    const adminEntry = heading(admin, '账号管理')
    const badPassword = admin.getByText('账号或密码不正确。', { exact: true })
    await adminEntry.or(badPassword).waitFor()
    if (await badPassword.isVisible()) {
      await login(admin, adminAccount, process.env.STAUDY_TEST_INITIAL_PASSWORD)
      await setPassword(admin, changedAdminPassword)
    }
    await adminEntry.waitFor()
    await register(admin, a, aName)
    await register(admin, b, bName)
    await login(a, aName)
    await login(b, bName)
    for (const page of [a, b]) await link(page, '暂不配置').click()
    assert.equal((await current(a)).user.account, aName)
    assert.equal((await current(b)).user.account, bName)
    assert.equal((await current(admin)).user.role, 'ADMIN')
    const aTab = await tabId(a)
    const bTab = await tabId(b)
    assert.equal(new Set([aTab, bTab, await tabId(admin)]).size, 3)
    assert.ok((await profile.cookies()).filter(cookie => cookie.name.startsWith('staudy_session_')).every(
      cookie => cookie.httpOnly && cookie.path === '/api/v1' && cookie.sameSite === 'Lax'))
    await Promise.all([configure(a, 'fixture-u3-a'), configure(b, 'fixture-u3-b')])
    await Promise.all([feedback(a, aFeedback), feedback(b, bFeedback)])
    await capture(a, 'desktop-feedback')
    await capture(b, 'narrow-feedback')

    const aTest = `阶段一 A ${run}`
    const bTest = `阶段一 B ${run}`
    await Promise.all([upload(a, aTest), upload(b, bTest)])
    const aUserId = (await current(a)).user.id
    const aBatchId = await a.evaluate(id => JSON.parse(localStorage.getItem(`staudy:upload:${id}`)).draft.id, aUserId)
    const fresh = await profile.newPage()
    await fresh.goto(`${origin}/new-test`)
    await heading(fresh, '登录').waitFor()
    await login(fresh, aName)
    await heading(fresh, '模型配置引导').waitFor()
    await fresh.goto(`${origin}/new-test`)
    const sameDraft = fresh.getByRole('list', { name: '草稿资料' }).getByRole('checkbox', { name: `${aTest}.txt` })
    await sameDraft.waitFor()
    assert.equal(await sameDraft.isChecked(), false)
    await a.reload()
    assert.equal(await tabId(a), aTab)
    assert.equal(await a.getByRole('list', { name: '草稿资料' }).getByRole('checkbox').isChecked(), true)

    const [aResult, bResult] = await Promise.all([study(a, aTest, 'fixture-u3-a'), study(b, bTest, 'fixture-u3-b')])
    const foreign = await tabApi(b).get(path(`/rounds/${aResult.roundId}/result`))
    assert.equal(foreign.status(), 404)
    assert.equal((await foreign.json()).error.code, 'RESOURCE_NOT_FOUND')
    assert.equal((await data(await tabApi(a).get(path(`/tests/${aResult.studyId}`)))).name, aTest)
    assert.equal((await data(await tabApi(b).get(path(`/tests/${bResult.studyId}`)))).name, bTest)
    await capture(a, 'desktop-score')
    await capture(b, 'narrow-score')
    assert.ok(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    t.diagnostic(`A/B upload and generation request IDs: ${[...aResult.requests, ...bResult.requests].join(', ')}`)

    const copiedState = await a.evaluate(() => Object.fromEntries(Object.entries(sessionStorage)))
    const opened = await Promise.all([
      profile.waitForEvent('page'), a.evaluate(url => { window.open(url, '_blank') }, `${origin}/feedback`),
    ]).then(([page]) => page)
    await heading(opened, '登录').waitFor()
    assert.notEqual(await tabId(opened), aTab)
    const copied = await profile.newPage()
    await copied.addInitScript(entries => {
      if (!sessionStorage.getItem('staudy:tab-context')) {
        for (const [key, value] of Object.entries(entries)) sessionStorage.setItem(key, value)
      }
    }, copiedState)
    await copied.goto(`${origin}/feedback`)
    await heading(copied, '登录').waitFor()
    assert.notEqual(await tabId(copied), aTab)
    await a.goto(`${origin}/environment`)
    await a.goBack()
    await a.goForward()
    await a.waitForURL('**/environment')
    await a.goBack()
    await a.waitForURL(`**/score/${aResult.roundId}`)
    await heading(a, aTest).waitFor()
    assert.equal(await tabId(a), aTab)
    assert.equal((await current(a)).user.account, aName)

    const aDeadline = (await current(a)).idleExpiresAt
    const bDeadline = (await current(b)).idleExpiresAt
    await writeControlledClock(clock, new Date(Date.parse(aDeadline) - 1000).toISOString())
    const renewal = b.waitForResponse(response => response.url() === path('/auth/activity'))
    await link(b, '用户反馈').click()
    const renewedB = (await data(await renewal)).idleExpiresAt
    assert.ok(Date.parse(renewedB) > Date.parse(bDeadline))
    const adminRenewal = admin.waitForResponse(response => response.url() === path('/auth/activity'))
    await link(admin, '账号管理').click()
    assert.ok(Date.parse((await data(await adminRenewal)).idleExpiresAt) > Date.parse(aDeadline))
    await writeControlledClock(clock, aDeadline)
    const passive = await tabApi(a).get(path('/feedback'))
    assert.equal((await passive.json()).error.code, 'SESSION_EXPIRED')
    assert.equal((await current(b)).user.account, bName)
    t.diagnostic(`A expired at ${aDeadline}; B's separate deadline was renewed to ${renewedB}`)
    await link(a, '用户反馈').click()
    await a.getByText('登录已过期，请重新登录', { exact: true }).waitFor()
    await login(a, aName)
    await a.waitForURL(`**/score/${aResult.roundId}`)

    await button(a, '退出登录').click()
    await heading(a, '登录').waitFor()
    assert.equal((await current(b)).user.account, bName)
    await login(a, aName)
    await a.waitForURL(`**/score/${aResult.roundId}`)
    await heading(a, aTest).waitFor()

    const delayedPaths = [`/upload-batches/${aBatchId}`, `/rounds/${aResult.roundId}/result`, aResult.chatPath]
    const outgoingContext = await tabId(a)
    let resumeResponse
    let oldResponse
    let delayed = 0
    const blocked = new Promise(resolve => { oldResponse = resolve })
    const resume = new Promise(resolve => { resumeResponse = resolve })
    const matcher = url => ['/api/v1/feedback', ...delayedPaths.map(name => `/api/v1${name}`)].includes(url.pathname)
    const holdResponse = async route => {
      if (route.request().headers()['x-tab-context-id'] !== outgoingContext) {
        await route.continue()
        return
      }
      const previous = await route.fetch()
      assert.equal(previous.status(), 200)
      if (++delayed === 4) oldResponse()
      await resume
      await route.fulfill({ response: previous }).catch(() => undefined)
    }
    await a.route(matcher, holdResponse)
    await a.evaluate(async ({ paths, user }) => {
      const modules = [...new Set(performance.getEntriesByType('resource').map(entry => entry.name))]
        .filter(url => new URL(url).pathname === '/src/accounts/api.ts').reverse()
      for (const url of modules) {
        const { api, session } = await import(url)
        if (session.value?.user?.id !== user) continue
        window.stage1LateReads = Promise.all(paths.map(path => api(path).then(() => 'applied', error => error.problem?.code)))
        return
      }
      throw new Error('Could not attach delayed reads to the active Vue session module')
    }, { paths: delayedPaths, user: aUserId })
    await link(a, '用户反馈').click()
    await blocked
    await button(a, '退出登录').click()
    await login(a, bName)
    await a.waitForURL('**/model-intro')
    await link(a, '用户反馈').click()
    await a.getByText(bFeedback, { exact: true }).waitFor()
    assert.deepEqual(await a.evaluate(() => window.stage1LateReads), ['SESSION_CHANGED', 'SESSION_CHANGED', 'SESSION_CHANGED'])
    resumeResponse()
    await a.unroute(matcher, holdResponse)
    assert.notEqual(await tabId(a), aTab)
    assert.equal(await a.getByText(aFeedback, { exact: true }).count(), 0)
    assert.equal((await current(b)).user.account, bName)

    const otherA = await profile.newPage()
    await otherA.goto(`${origin}/login`)
    await login(otherA, aName)
    await heading(otherA, '模型配置引导').waitFor()
    const anotherA = await profile.newPage()
    await anotherA.goto(`${origin}/login`)
    await login(anotherA, aName)
    await heading(anotherA, '模型配置引导').waitFor()
    const target = (await current(otherA)).user.id
    const csrf = (await current(admin)).csrfToken
    await data(await tabApi(admin).post(path(`/admin/users/${target}/reset-password`), {
      headers: { 'X-CSRF-TOKEN': csrf, 'Idempotency-Key': crypto.randomUUID() },
      data: { temporaryPassword: 'Browser!Temporary9' },
    }))
    for (const page of [anotherA, otherA]) {
      const denied = await tabApi(page).get(path('/feedback'))
      assert.equal(denied.status(), 401)
    }
    await otherA.goto(`${origin}/login`)
    await login(otherA, aName, 'Browser!Temporary9')
    await setPassword(otherA, 'Browser!Replacement9')
    await heading(otherA, '模型配置引导').waitFor()
    assert.equal((await current(b)).user.account, bName)
    assert.equal((await current(admin)).user.role, 'ADMIN')
  } finally {
    await profile.close()
  }
})
