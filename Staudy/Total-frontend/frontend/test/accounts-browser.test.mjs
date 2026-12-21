import { tabApi } from './tab-api.mjs'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { rename, writeFile } from 'node:fs/promises'
import { test } from 'node:test'
import { promisify } from 'node:util'

const origin = process.env.STAUDY_TEST_WEB_URL
const admin = process.env.STAUDY_TEST_INITIAL_ADMIN
const firstPassword = process.env.STAUDY_TEST_INITIAL_PASSWORD
const adminPassword = 'PageFixture!Admin2'
const learner = 'Browser.Learner'
const learnerPassword = 'PageFixture!Learner3'
const temporaryPassword = 'PageFixture!Reset4'
const nextPassword = 'PageFixture!Changed5'
const clockFile = process.env.STAUDY_TEST_ACCOUNT_CLOCK_FILE
const otherLearner = 'Browser.IdleOther'

async function visible(locator) {
  await locator.waitFor({ state: 'visible' })
}

async function login(page, account, password) {
  await page.getByLabel('账号', { exact: true }).fill(account)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
}

async function change(page, password, confirmation = password) {
  await page.getByLabel('新密码', { exact: true }).fill(password)
  await page.getByLabel('确认新密码', { exact: true }).fill(confirmation)
  await page.getByRole('button', { name: '保存新密码' }).click()
}

async function sessionData(context) {
  const response = await tabApi(context).get(`${origin}/api/v1/auth/session`)
  assert.equal(response.status(), 200)
  return (await response.json()).data
}

async function moveClock(instant) {
  const pending = `${clockFile}.next`
  await writeFile(pending, `${instant}\n`)
  await rename(pending, clockFile)
}

async function activityFrom(page, action) {
  const renewed = page.waitForResponse(response => response.url().endsWith('/api/v1/auth/activity'))
  await action()
  const response = await renewed
  assert.equal(response.status(), 200)
  return (await response.json()).data
}

async function authenticatedContext(browser, account, password) {
  const context = await browser.newContext()
  const { csrfToken } = await sessionData(context)
  const response = await tabApi(context).post(`${origin}/api/v1/auth/login`, {
    data: { account, password }, headers: { 'X-CSRF-TOKEN': csrfToken },
  })
  assert.equal(response.status(), 200)
  return context
}

async function changeFixtureRole(role) {
  const schema = process.env.STAUDY_TEST_ROLE_SCHEMA
  const port = process.env.STAUDY_TEST_ROLE_DB_PORT
  assert.match(schema ?? '', /^staudy_(?:python_)?test_[a-z0-9_]+$/)
  assert.match(port ?? '', /^\d+$/)
  assert.ok(['ADMIN', 'USER'].includes(role))
  const sql = `UPDATE users SET role = '${role}', session_version = session_version + 1 WHERE account = '${otherLearner}'`
  await promisify(execFile)(process.env.STAUDY_TEST_MYSQL || 'mysql.exe', [
    '--no-defaults', '--protocol=TCP', '--host=127.0.0.1', `--port=${port}`,
    `--database=${schema}`, `--user=${process.env.STAUDY_TEST_ROLE_DB_USER}`, `--execute=${sql}`,
  ], { env: { ...process.env, MYSQL_PWD: process.env.STAUDY_TEST_ROLE_DB_PASSWORD } })
}

test('E-01 and E-02 through the Vue login and administrator pages', { timeout: 120_000 }, async (t) => {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/, 'Configure a loopback acceptance instance')
  assert.ok(admin?.startsWith('Browser.') && firstPassword, 'Use a synthetic initial administrator')
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })

  try {
    const adminContext = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] })
    const learnerContext = await browser.newContext()
    const secondContext = await browser.newContext()
    const adminPage = await adminContext.newPage()
    const learnerPage = await learnerContext.newPage()
    const secondPage = await secondContext.newPage()
    for (const page of [adminPage, learnerPage, secondPage]) page.setDefaultTimeout(9000)
    let invitationCode

    await t.test('Initial password change and administrator loading, error and empty states', async () => {
      await adminPage.goto(origin)
      await adminPage.waitForURL('**/login')
      await visible(adminPage.getByRole('heading', { name: '登录', exact: true }))
      const password = adminPage.getByLabel('密码', { exact: true })
      assert.equal(await password.getAttribute('type'), 'password')
      assert.equal(await password.getAttribute('autocomplete'), 'current-password')
      assert.equal(await adminPage.getByLabel('账号', { exact: true }).getAttribute('autocomplete'), 'username')
      assert.equal(await adminPage.getByRole('button', { name: /显示|隐藏/ }).count(), 0)
      await login(adminPage, admin, firstPassword)
      await visible(adminPage.getByRole('heading', { name: '修改密码' }))
      const newPassword = adminPage.getByLabel('新密码', { exact: true })
      await adminPage.getByRole('button', { name: '显示新密码' }).click()
      assert.equal(await newPassword.getAttribute('type'), 'text')
      await adminPage.getByRole('button', { name: '隐藏新密码' }).click()
      assert.equal(await newPassword.getAttribute('type'), 'password')
      await adminPage.goto(`${origin}/admin/users`)
      await adminPage.waitForURL('**/change-password')
      await change(adminPage, adminPassword, firstPassword)
      await visible(adminPage.getByText('两次输入的密码不一致。'))

      let releaseList
      const pendingList = new Promise(resolve => { releaseList = resolve })
      await adminPage.route('**/api/v1/admin/users', async route => {
        await pendingList
        await route.abort()
      }, { times: 1 })
      try {
        await change(adminPage, adminPassword)
        await visible(adminPage.getByText('正在读取账号…'))
      } finally {
        releaseList()
      }
      await adminPage.getByRole('button', { name: '重新加载' }).click()
      await visible(adminPage.getByText('还没有受邀账号。'))
    })

    await t.test('E-01 issues, copies, corrects registration errors and signs in', async () => {
      await adminPage.getByRole('link', { name: '前往邀请码' }).click()
      await visible(adminPage.getByText('还没有邀请码。'))

      // The first request reaches MySQL but the browser loses its response.
      await adminPage.route('**/api/v1/admin/invitations', async route => {
        if (route.request().method() !== 'POST') return route.continue()
        assert.equal((await route.fetch()).status(), 201)
        await route.abort()
      }, { times: 1 })
      await adminPage.getByRole('button', { name: '生成邀请码', exact: true }).click()
      await visible(adminPage.getByRole('heading', { name: '邀请码生成失败' }))
      await adminPage.getByRole('button', { name: '重试生成' }).click()
      const issueDialog = adminPage.getByRole('dialog')
      await visible(issueDialog.getByRole('heading', { name: '邀请码已生成' }))
      invitationCode = await issueDialog.getByLabel('邀请码', { exact: true }).inputValue()
      await issueDialog.getByRole('button', { name: '复制邀请码' }).click()
      await visible(issueDialog.getByText('已复制。'))
      assert.ok(await adminPage.evaluate(async code => (await navigator.clipboard.readText()) === code, invitationCode))
      await issueDialog.getByRole('button', { name: '关闭' }).click()
      await visible(adminPage.getByRole('list', { name: '邀请码记录' }).getByText('未使用'))
      assert.equal(await adminPage.getByRole('list', { name: '邀请码记录' }).getByRole('listitem').count(), 1)
      await adminPage.getByRole('list', { name: '邀请码记录' }).getByRole('button', { name: '复制邀请码' }).click()
      await visible(adminPage.getByRole('dialog').getByText('已复制。'))
      await adminPage.getByRole('dialog').getByRole('button', { name: '关闭' }).click()

      await learnerPage.goto(origin)
      await learnerPage.getByRole('link', { name: '创建账号' }).click()
      for (const name of ['密码', '确认密码']) {
        const field = learnerPage.getByLabel(name, { exact: true })
        assert.equal(await field.getAttribute('type'), 'password')
        assert.equal(await field.getAttribute('autocomplete'), 'new-password')
      }
      assert.equal(await learnerPage.getByRole('button', { name: /显示|隐藏/ }).count(), 0)
      const submit = learnerPage.getByRole('button', { name: '创建账号', exact: true })
      await learnerPage.getByLabel('邀请码', { exact: true }).fill('invalid-invite')
      await learnerPage.getByLabel('账号', { exact: true }).fill(learner)
      await learnerPage.getByLabel('密码', { exact: true }).fill(learnerPassword)
      await learnerPage.getByLabel('确认密码', { exact: true }).fill(learnerPassword)
      await submit.click()
      await visible(learnerPage.getByText('邀请码无效，请核对后重试。'))
      await learnerPage.getByLabel('邀请码', { exact: true }).fill(invitationCode)
      await learnerPage.getByLabel('确认密码', { exact: true }).fill(temporaryPassword)
      await submit.click()
      await visible(learnerPage.getByText('两次输入的密码不一致。'))
      await learnerPage.getByLabel('确认密码', { exact: true }).fill(learnerPassword)
      await submit.click()
      await visible(learnerPage.getByText('账号创建成功，请使用新账号登录。'))
      await login(learnerPage, learner, learnerPassword)
      await visible(learnerPage.getByRole('heading', { name: '模型配置引导' }))
      await adminPage.reload()
      await visible(adminPage.getByText(`已关联账号 ${learner}`))
      assert.equal(await adminPage.getByRole('list', { name: '邀请码记录' }).getByRole('button').count(), 0)
      await adminPage.getByRole('link', { name: '账号管理' }).click()
      await visible(adminPage.getByRole('list').getByText(learner))
    })

    await t.test('E-02 cancels reset, revokes two sessions, forces change and supports re-login', async () => {
      await secondPage.goto(origin)
      await login(secondPage, learner, learnerPassword)
      await visible(secondPage.getByRole('heading', { name: '模型配置引导' }))
      const reset = adminPage.getByRole('button', { name: '重置密码', exact: true })
      await reset.click()
      await adminPage.getByRole('dialog').getByLabel('临时密码', { exact: true }).fill(temporaryPassword)
      await adminPage.getByRole('dialog').getByRole('button', { name: '取消' }).click()
      await secondPage.reload()
      await visible(secondPage.getByRole('heading', { name: '模型配置引导' }))

      await reset.click()
      const resetDialog = adminPage.getByRole('dialog')
      await resetDialog.getByRole('button', { name: '显示临时密码' }).click()
      assert.equal(await resetDialog.getByLabel('临时密码', { exact: true }).getAttribute('type'), 'text')
      await resetDialog.getByRole('button', { name: '隐藏临时密码' }).click()
      await resetDialog.getByLabel('临时密码', { exact: true }).fill('singleclass')
      await resetDialog.getByRole('button', { name: '确认重置' }).click()
      await visible(resetDialog.getByRole('alert'))
      await resetDialog.getByLabel('临时密码', { exact: true }).fill(temporaryPassword)
      await resetDialog.getByRole('button', { name: '确认重置' }).click()
      await visible(resetDialog.getByRole('heading', { name: '密码已重置' }))
      await resetDialog.getByRole('button', { name: '完成' }).click()
      await visible(adminPage.getByText('下次登录需改密'))
      await Promise.all([learnerPage.reload(), secondPage.reload()])
      await Promise.all([learnerPage.waitForURL('**/login'), secondPage.waitForURL('**/login')])

      await login(learnerPage, learner, learnerPassword)
      await visible(learnerPage.getByText('账号或密码不正确。'))
      await login(learnerPage, learner, temporaryPassword)
      await visible(learnerPage.getByRole('heading', { name: '修改密码' }))
      await change(learnerPage, nextPassword)
      await visible(learnerPage.getByRole('heading', { name: '模型配置引导' }))
      await learnerPage.getByRole('button', { name: '退出登录' }).click()
      await learnerPage.waitForURL('**/login')
      await login(learnerPage, learner, nextPassword)
      await visible(learnerPage.getByRole('heading', { name: '模型配置引导' }))
    })

    await t.test('E-101 submits feedback once after a lost response and displays it as plain text', async () => {
      const adminLink = adminPage.getByRole('link', { name: '用户反馈', exact: true })
      let releaseList
      const pendingList = new Promise(resolve => { releaseList = resolve })
      await adminPage.route('**/api/v1/admin/feedback?page=1', async route => {
        await pendingList
        await route.abort()
      }, { times: 1 })
      try {
        await adminLink.click()
        await visible(adminPage.getByText('正在读取反馈…'))
      } finally {
        releaseList()
      }
      await visible(adminPage.getByRole('alert'))
      await adminPage.getByRole('button', { name: '重新加载' }).click()
      await visible(adminPage.getByText('暂无用户反馈'))

      await learnerPage.setViewportSize({ width: 390, height: 850 })
      await learnerPage.getByRole('link', { name: '用户反馈', exact: true }).click()
      const body = learnerPage.getByLabel('反馈正文')
      const submit = learnerPage.getByRole('button', { name: '提交反馈' })
      await body.fill('字段'.repeat(1001))
      assert.equal(await submit.isDisabled(), true)
      const sample = '<b>合成反馈</b>\n第二行'
      await body.fill(sample)
      let initialKey
      await learnerPage.route('**/api/v1/feedback', async route => {
        initialKey = route.request().headers()['idempotency-key']
        const saved = await route.fetch()
        assert.equal(saved.status(), 201)
        await route.abort()
      }, { times: 1 })
      await submit.click()
      await visible(learnerPage.getByText(/正文已保留/))
      assert.equal(await body.inputValue(), sample)
      const retry = learnerPage.waitForRequest(request => request.url().endsWith('/api/v1/feedback'))
      await learnerPage.getByRole('button', { name: '重试提交' }).click()
      assert.equal((await retry).headers()['idempotency-key'], initialKey)
      await visible(learnerPage.getByText('已提交', { exact: true }))
      assert.equal(await body.inputValue(), '')

      const stored = await tabApi(adminContext).get(origin + '/api/v1/admin/feedback')
      assert.equal((await stored.json()).data.total, 1)
      await adminPage.reload()
      await adminPage.getByRole('button', { name: '查看详情' }).click()
      await visible(adminPage.getByRole('heading', { name: learner, exact: true }))
      const full = adminPage.locator('p.feedback-content')
      assert.equal(await full.textContent(), sample)
      assert.equal(await full.locator('b').count(), 0)
      await adminPage.getByRole('button', { name: '返回反馈列表' }).click()
      await visible(adminPage.getByRole('button', { name: '查看详情' }))
      assert.equal((await tabApi(learnerContext).get(origin + '/api/v1/admin/feedback')).status(), 403)

      const sessionResponse = await tabApi(learnerContext).get(origin + '/api/v1/auth/session')
      assert.equal(sessionResponse.status(), 200)
      const csrf = (await sessionResponse.json()).data.csrfToken
      for (let index = 1; index <= 20; index++) {
        const response = await tabApi(learnerContext).post(origin + '/api/v1/feedback', {
          headers: { 'X-CSRF-TOKEN': csrf, 'Idempotency-Key': crypto.randomUUID() },
          data: { content: `分页反馈 ${index}` },
        })
        assert.equal(response.status(), 201)
      }
      await adminPage.reload()
      await visible(adminPage.getByText('第 1 / 2 页', { exact: true }))
      assert.equal(await adminPage.locator('.feedback-preview').count(), 20)
      assert.equal(await adminPage.locator('.feedback-preview').first().textContent(), '分页反馈 20')
      await adminPage.getByRole('button', { name: '下一页', exact: true }).click()
      await visible(adminPage.getByText('第 2 / 2 页', { exact: true }))
      assert.equal(await adminPage.locator('.feedback-preview').count(), 1)
      await adminPage.getByRole('button', { name: '查看详情' }).click()
      assert.equal(await adminPage.locator('p.feedback-content').textContent(), sample)
      await adminPage.getByRole('button', { name: '返回反馈列表' }).click()
      await visible(adminPage.getByText('第 2 / 2 页', { exact: true }))
    })

    await t.test('E-102 active renewal, passive expiry and account-safe draft recovery', { skip: !clockFile }, async () => {
      const pageErrors = []
      secondPage.on('pageerror', failure => pageErrors.push(failure.message))
      await adminPage.getByRole('link', { name: '邀请码', exact: true }).click()
      await adminPage.getByRole('button', { name: '生成邀请码', exact: true }).click()
      const issued = adminPage.getByRole('dialog', { name: '邀请码已生成' })
      const code = await issued.getByLabel('邀请码', { exact: true }).inputValue()
      await issued.getByRole('button', { name: '关闭' }).click()

      const other = await browser.newPage()
      await other.goto(`${origin}/register`)
      await other.getByLabel('邀请码').fill(code)
      await other.getByLabel('账号', { exact: true }).fill(otherLearner)
      await other.getByLabel('密码', { exact: true }).fill(learnerPassword)
      await other.getByLabel('确认密码', { exact: true }).fill(learnerPassword)
      await other.getByRole('button', { name: '创建账号', exact: true }).click()
      await visible(other.getByText('账号创建成功，请使用新账号登录。'))
      await other.close()

      await secondPage.goto(origin)
      await login(secondPage, learner, nextPassword)
      await secondPage.getByRole('link', { name: '暂不配置' }).click()
      await secondPage.getByRole('link', { name: '新建学习测试', exact: true }).click()
      await secondPage.getByRole('button', { name: '选择上传文件' }).click()
      const dialog = secondPage.getByRole('dialog')
      await dialog.getByLabel('测试名称').fill('会话恢复草稿')
      const chooser = secondPage.waitForEvent('filechooser')
      await dialog.getByRole('button', { name: '选择文件', exact: true }).click()
      const registered = secondPage.waitForResponse(response => response.request().method() === 'POST'
        && response.url().endsWith('/api/v1/upload-batches'))
      await (await chooser).setFiles({ name: '会话恢复.txt', mimeType: 'text/plain', buffer: Buffer.from('会话恢复合成资料。') })
      const batch = (await (await registered).json()).data
      const fileCheckbox = secondPage.getByRole('list', { name: '草稿资料' }).getByRole('checkbox', { name: /会话恢复/ })
      await visible(fileCheckbox)
      await activityFrom(secondPage, () => fileCheckbox.check())

      const before = await sessionData(secondContext)
      const learnerDeadline = (await sessionData(learnerContext)).idleExpiresAt
      const edge = new Date(Math.min(Date.parse(before.idleExpiresAt), Date.parse(learnerDeadline)) - 1000).toISOString()
      await moveClock(edge)
      const renewed = await activityFrom(learnerPage, () => learnerPage.getByRole('link', { name: '首页', exact: true }).click())
      assert.equal(Date.parse(renewed.idleExpiresAt), Date.parse(edge) + 1_800_000)
      assert.equal((await sessionData(secondContext)).idleExpiresAt, before.idleExpiresAt)
      await activityFrom(learnerPage, () => learnerPage.getByRole('button', { name: '模型配置', exact: true }).click())
      const model = learnerPage.getByRole('dialog', { name: '模型配置' })
      const key = model.getByLabel('API Key', { exact: true })
      await activityFrom(learnerPage, () => key.fill('synthetic-input-only'))
      await model.getByRole('button', { name: '显示API Key' }).click()
      assert.equal(await key.getAttribute('type'), 'text')
      await activityFrom(learnerPage, () => model.getByRole('button', { name: '取消' }).click())
      await activityFrom(learnerPage, () => learnerPage.getByRole('link', { name: '用户反馈', exact: true }).click())
      const requestOrder = []
      let releaseActivity
      const waitToRenew = new Promise(resolve => { releaseActivity = resolve })
      await learnerPage.route('**/api/v1/auth/activity', async route => {
        await waitToRenew
        await route.continue()
      }, { times: 1 })
      const trace = request => {
        if (request.method() === 'POST') requestOrder.push(new URL(request.url()).pathname)
      }
      learnerPage.on('request', trace)
      try {
        const activity = learnerPage.waitForRequest(request => request.url().endsWith('/api/v1/auth/activity'), { timeout: 8000 })
        await learnerPage.getByLabel('反馈正文').fill('验证续期后再写入')
        await activity
        await learnerPage.getByRole('button', { name: '提交反馈' }).click()
        assert.deepEqual(requestOrder, ['/api/v1/auth/activity'])
      } finally {
        releaseActivity()
      }
      await visible(learnerPage.getByText('已提交', { exact: true }))
      assert.deepEqual(requestOrder, ['/api/v1/auth/activity', '/api/v1/feedback'])
      learnerPage.off('request', trace)

      const stale = secondPage.waitForResponse(response => response.status() === 401
        && response.url().endsWith(`/api/v1/upload-batches/${batch.id}`), { timeout: 10_000 })
      const idleTab = await sessionData(secondContext)
      assert.equal(idleTab.idleExpiresAt, before.idleExpiresAt)
      await moveClock(idleTab.idleExpiresAt)
      const expired = await (await stale).json()
      assert.equal(expired.error.code, 'SESSION_EXPIRED')
      assert.ok(expired.requestId)
      assert.match(secondPage.url(), /\/new-test$/)
      assert.equal(await secondPage.getByText('登录已过期，请重新登录', { exact: true }).count(), 0)
      assert.equal((await sessionData(learnerContext)).authenticated, true)

      const writes = []
      secondPage.on('request', request => {
        if (request.method() === 'POST' && request.url().endsWith('/api/v1/tests')) writes.push(request.url())
      })
      await secondPage.getByRole('button', { name: '使用成功文件创建', exact: true }).click()
      await secondPage.waitForURL('**/login')
      const notice = secondPage.getByText('登录已过期，请重新登录', { exact: true })
      await visible(notice)
      assert.equal(await notice.count(), 1)
      await login(secondPage, learner, nextPassword)
      await secondPage.waitForURL('**/new-test')
      await visible(secondPage.getByText('已恢复此浏览器中的上传草稿。'))
      assert.equal(await fileCheckbox.isChecked(), false)
      assert.equal(writes.length, 0)
      assert.equal(await notice.count(), 0)

      await adminPage.getByRole('link', { name: '账号管理' }).click()
      await adminPage.waitForURL('**/login')
      await visible(adminPage.getByText('登录已过期，请重新登录', { exact: true }))
      await login(adminPage, admin, adminPassword)
      await adminPage.waitForURL('**/admin/invitations')

      await moveClock((await sessionData(secondContext)).idleExpiresAt)
      await secondPage.reload()
      assert.match(secondPage.url(), /\/new-test$/)
      assert.equal(await notice.count(), 0)
      await secondPage.getByRole('button', { name: '继续', exact: true }).click()
      await secondPage.waitForURL('**/login')
      await login(secondPage, otherLearner, learnerPassword)
      await secondPage.waitForURL('**/model-intro')
      assert.equal(await fileCheckbox.count(), 0)

      await secondPage.getByRole('button', { name: '退出登录' }).click()
      await secondPage.waitForURL('**/login')
      await login(secondPage, learner, nextPassword)
      await secondPage.getByRole('link', { name: '暂不配置' }).click()
      await secondPage.getByRole('link', { name: '新建学习测试', exact: true }).click()
      await visible(fileCheckbox)
      await moveClock((await sessionData(secondContext)).idleExpiresAt)
      const owner = await authenticatedContext(browser, learner, nextPassword)
      const removal = await tabApi(owner).delete(`${origin}/api/v1/upload-batches/${batch.id}`, {
        headers: { 'X-CSRF-TOKEN': (await sessionData(owner)).csrfToken },
      })
      assert.equal(removal.status(), 202)
      await owner.close()
      await secondPage.getByRole('link', { name: '首页', exact: true }).click()
      await secondPage.waitForURL('**/login')
      await login(secondPage, learner, nextPassword)
      await secondPage.waitForURL('**/model-intro')

      await secondPage.getByRole('navigation', { name: '学习导航' }).getByRole('link', { name: '继续学习' }).click()
      await secondPage.waitForURL('**/learning')
      const current = await sessionData(secondContext)
      await moveClock(current.idleExpiresAt)
      const operator = await authenticatedContext(browser, admin, adminPassword)
      const reset = await tabApi(operator).post(`${origin}/api/v1/admin/users/${current.user.id}/reset-password`, {
        data: { temporaryPassword }, headers: {
          'X-CSRF-TOKEN': (await sessionData(operator)).csrfToken, 'Idempotency-Key': crypto.randomUUID(),
        },
      })
      assert.equal(reset.status(), 200)
      await operator.close()
      await secondPage.getByRole('link', { name: '首页', exact: true }).click()
      await secondPage.waitForURL('**/login')
      await login(secondPage, learner, temporaryPassword)
      await secondPage.waitForURL('**/change-password')
      await change(secondPage, nextPassword)
      await secondPage.waitForURL('**/model-intro')
      assert.deepEqual(pageErrors, [])
    })

    await t.test('N-104 expiry after the same account loses its original page permission', {
      skip: !clockFile || !process.env.STAUDY_TEST_ROLE_SCHEMA,
    }, async () => {
      const page = await browser.newPage()
      await page.goto(origin)
      await login(page, otherLearner, learnerPassword)
      await page.getByRole('navigation', { name: '学习导航' }).getByRole('link', { name: '继续学习' }).click()
      await page.waitForURL('**/learning')
      await moveClock((await sessionData(page)).idleExpiresAt)
      await changeFixtureRole('ADMIN')
      try {
        await page.getByRole('link', { name: '首页', exact: true }).click()
        await page.waitForURL('**/login')
        await login(page, otherLearner, learnerPassword)
        await page.waitForURL('**/admin/users')
        assert.equal(await page.getByRole('navigation', { name: '学习导航' }).count(), 0)
      } finally {
        await changeFixtureRole('USER')
        await page.close()
      }
    })
  } finally {
    await browser.close()
  }
})
