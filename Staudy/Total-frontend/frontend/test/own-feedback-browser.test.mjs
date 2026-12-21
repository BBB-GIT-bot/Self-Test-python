import { tabApi } from './tab-api.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const origin = process.env.STAUDY_TEST_WEB_URL
const adminAccount = process.env.STAUDY_TEST_ADMIN_ACCOUNT
const adminPassword = process.env.STAUDY_TEST_ADMIN_PASSWORD
const changedPassword = process.env.STAUDY_TEST_ADMIN_CHANGED_PASSWORD ?? 'Fixture!Changed9'
const learnerPassword = 'Feedback!Browser9'

async function api(request, method, path, { data, expected = 200, keyed = false } = {}) {
  const headers = {}
  if (method !== 'GET') {
    const session = await request.get('/api/v1/auth/session')
    headers['X-CSRF-TOKEN'] = (await session.json()).data.csrfToken
  }
  if (keyed) headers['Idempotency-Key'] = randomUUID()
  const response = await request.fetch('/api/v1' + path, { method, headers, data })
  assert.equal(response.status(), expected, await response.text())
  return expected === 204 ? null : (await response.json()).data
}

test('Vue shows only the signed-in learner’s feedback and reloads it after login', {
  skip: !(origin && adminAccount && adminPassword), timeout: 60000,
}, async () => {
  const { chromium, request } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  const admin = await request.newContext({ baseURL: origin })
  const contexts = []
  const adminLogin = password => api(tabApi(admin), 'POST', '/auth/login', { data: { account: adminAccount, password } })
  try {
    const login = await adminLogin(adminPassword).catch(() => adminLogin(changedPassword))
    if (login.user.mustChangePassword) {
      await api(tabApi(admin), 'POST', '/auth/change-password', {
        data: { newPassword: changedPassword, newPasswordConfirmation: changedPassword },
      })
    }
    async function learner(label) {
      const created = await api(tabApi(admin), 'POST', '/admin/invitations', { expected: 201, keyed: true })
      const context = await browser.newContext({ baseURL: origin })
      contexts.push(context)
      const account = label + randomUUID().slice(0, 12)
      await api(tabApi(context), 'POST', '/auth/register', {
        expected: 201,
        data: { account, invitationCode: created.code, password: learnerPassword, passwordConfirmation: learnerPassword },
      })
      const page = await context.newPage()
      page.setDefaultTimeout(7000)
      const signIn = async () => {
        await page.goto('/login')
        await page.getByLabel('账号', { exact: true }).fill(account)
        await page.getByLabel('密码', { exact: true }).fill(learnerPassword)
        await page.getByRole('button', { name: '登录', exact: true }).click()
        await page.getByRole('link', { name: '用户反馈', exact: true }).click()
        await page.getByRole('heading', { name: '我的反馈' }).waitFor()
      }
      await signIn()
      return { context, page, signIn }
    }
    const first = await learner('browser-first-')
    const second = await learner('browser-second-')
    await first.page.getByText('暂无已提交的反馈').waitFor()
    await second.page.getByText('暂无已提交的反馈').waitFor()
    async function submit(page, content) {
      await page.getByLabel('反馈正文').fill(content)
      await page.getByRole('button', { name: '提交反馈', exact: true }).click()
      await page.getByText('已提交', { exact: true }).waitFor()
      const entry = page.getByRole('region', { name: '我的反馈' }).locator('.feedback-content')
      await entry.waitFor()
      assert.equal(await entry.textContent(), content)
    }
    await submit(first.page, '第一人\n第二行 <b>纯文本</b>')
    await submit(second.page, '第二人的反馈')
    await first.page.reload()
    await first.page.getByText('第一人', { exact: false }).waitFor()
    assert.equal(await first.page.getByText('第二人的反馈', { exact: true }).count(), 0)
    assert.equal(await first.page.locator('.feedback-content b').count(), 0)
    assert.equal(await second.page.getByText('第一人', { exact: false }).count(), 0)
    await api(tabApi(first.context), 'POST', '/auth/logout', { expected: 204 })
    await first.signIn()
    await first.page.getByText('第一人', { exact: false }).waitFor()
    const history = first.page.getByRole('region', { name: '我的反馈' })
    assert.ok(await history.locator('time').getAttribute('datetime'))
    for (let number = 1; number <= 20; number++) {
      await api(tabApi(first.context), 'POST', '/feedback', {
        expected: 201, keyed: true, data: { content: '分页记录 ' + number },
      })
    }
    await first.page.route('**/api/v1/feedback?page=1', route => route.fulfill({
      status: 503,
      json: { error: { code: 'TEST_FAILURE', field: null, message: '暂时无法读取反馈。' } },
    }), { times: 1 })
    await first.page.reload()
    await history.getByText('暂时无法读取反馈。').waitFor()
    await history.getByRole('button', { name: '重新加载' }).click()
    await history.getByText('第 1 / 2 页').waitFor()
    assert.equal(await history.locator('.feedback-content').count(), 20)
    await history.getByRole('button', { name: '下一页' }).click()
    await history.getByText('第 2 / 2 页').waitFor()
    await history.getByText('第一人', { exact: false }).waitFor()
    await first.page.getByLabel('反馈正文').fill('新提交后自动返回第一页')
    await first.page.getByRole('button', { name: '提交反馈', exact: true }).click()
    await history.getByText('第 1 / 2 页').waitFor()
    await history.getByText('新提交后自动返回第一页', { exact: true }).waitFor()
  } finally {
    await Promise.all(contexts.map(context => context.close()))
    await admin.dispose()
    await browser.close()
  }
})

