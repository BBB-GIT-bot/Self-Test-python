import { tabApi } from './tab-api.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { sampleFile } from './sample-files.mjs'

const origin = process.env.STAUDY_TEST_WEB_URL
const learnerA = 'Browser.UploadA'
const learnerB = 'Browser.UploadB'
const password = 'Browser!UploadFixture9'
const sampleA = sampleFile('资料A-索引基础.txt')
const sampleB = sampleFile('资料B-事务与查询.md')

async function show(locator, timeout = 9000) {
  await locator.waitFor({ state: 'visible', timeout })
}

async function login(page, name) {
  await page.goto(origin)
  await page.getByLabel('账号', { exact: true }).fill(name)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('link', { name: '暂不配置' }).click()
}

async function begin(page, name, files) {
  await page.getByRole('button', { name: '选择上传文件' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('测试名称').fill(name)
  const chooser = page.waitForEvent('filechooser')
  await dialog.getByRole('button', { name: '选择文件', exact: true }).click()
  await (await chooser).setFiles(files)
}

async function data(response, expected) {
  assert.equal(response.status(), expected)
  return (await response.json()).data
}

async function auth(request, account, password) {
  const { csrfToken } = await data(await request.get(`${origin}/api/v1/auth/session`), 200)
  return data(await request.post(`${origin}/api/v1/auth/login`, {
    data: { account, password }, headers: { 'X-CSRF-TOKEN': csrfToken },
  }), 200)
}

async function register(admin, browser, name) {
  const { csrfToken } = await data(await tabApi(admin).get(`${origin}/api/v1/auth/session`), 200)
  const { code } = await data(await tabApi(admin).post(`${origin}/api/v1/admin/invitations`, {
    headers: { 'X-CSRF-TOKEN': csrfToken, 'Idempotency-Key': crypto.randomUUID() },
  }), 201)
  const guest = await browser.newContext()
  try {
    const { csrfToken } = await data(await tabApi(guest).get(`${origin}/api/v1/auth/session`), 200)
    await data(await tabApi(guest).post(`${origin}/api/v1/auth/register`, {
      headers: { 'X-CSRF-TOKEN': csrfToken },
      data: { account: name, invitationCode: code, password, passwordConfirmation: password },
    }), 201)
  } finally { await guest.close() }
}

async function createCollision(browser, name) {
  const second = await browser.newContext()
  try {
    const { csrfToken } = await auth(tabApi(second), learnerA, password)
    const headers = () => ({ 'X-CSRF-TOKEN': csrfToken, 'Idempotency-Key': crypto.randomUUID() })
    const initial = await data(await tabApi(second).post(`${origin}/api/v1/upload-batches`, {
      headers: headers(), data: { name },
    }), 201)
    const file = await data(await tabApi(second).post(`${origin}/api/v1/upload-batches/${initial.id}/files`, {
      headers: headers(), multipart: { file: { name: 'collision.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic collision') } },
    }), 202)
    for (let i = 0; i < 30; i++) {
      const batch = await data(await tabApi(second).get(`${origin}/api/v1/upload-batches/${initial.id}`), 200)
      if (batch.files.some(item => item.id === file.id && item.status === 'READY')) {
        await data(await tabApi(second).post(`${origin}/api/v1/tests`, {
          headers: headers(), data: { name, batchId: initial.id, fileIds: [file.id] },
        }), 201)
        return
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.fail('Second draft did not parse')
  } finally { await second.close() }
}

test('E-04 and E-05 via Vue, FastAPI, MySQL and local file storage', { timeout: 120_000 }, async t => {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  const adminAccount = process.env.STAUDY_TEST_INITIAL_ADMIN
  assert.ok(adminAccount?.startsWith('Browser.') && process.env.STAUDY_TEST_ADMIN_PASSWORD,
    'Use an isolated instance with a synthetic administrator that already changed its initial password')
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  try {
    const admin = await browser.newContext()
    await auth(tabApi(admin), adminAccount, process.env.STAUDY_TEST_ADMIN_PASSWORD)
    await register(admin, browser, learnerA)
    await register(admin, browser, learnerB)
    const contextA = await browser.newContext()
    const contextB = await browser.newContext()
    const a = await contextA.newPage()
    const b = await contextB.newPage()
    a.setDefaultTimeout(12000)
    b.setDefaultTimeout(12000)
    let testUrl

    await t.test('E-04 mixed upload, lost responses, append, rename and immutable test detail', async () => {
      const originalName = '资料生命周期'
      await login(a, learnerA)
      await a.getByRole('main').getByRole('link', { name: '继续学习' }).click()
      await show(a.getByText('还没有测试。'))
      await a.getByRole('link', { name: '新建学习测试' }).click()
      await a.route('**/api/v1/upload-batches/*/files', async route => {
        assert.equal((await route.fetch()).status(), 202)
        await route.abort()
      }, { times: 1 })
      await begin(a, originalName, [
        { name: '资料A-索引基础.txt', mimeType: 'text/plain', buffer: await readFile(sampleA) },
        { name: 'broken.docx', mimeType: 'application/octet-stream', buffer: Buffer.from('bad Word file') },
      ])
      const index = a.getByRole('checkbox', { name: /资料A-索引基础/ })
      await show(index)
      await show(a.getByText('无法解析该资料。', { exact: false }))
      await a.reload()
      await show(a.getByText('已恢复此浏览器中的上传草稿。'))
      assert.equal(await index.count(), 1)
      await index.check()

      let missingKey
      await a.route('**/api/v1/upload-batches/*/files', async route => {
        missingKey = route.request().headers()['idempotency-key']
        await route.abort()
      }, { times: 1 })
      const add = a.waitForEvent('filechooser')
      await a.getByRole('button', { name: '重新选择' }).click()
      await (await add).setFiles(sampleB)
      await show(a.getByText('未收到文件，请重新选择原文件。'))
      await a.reload()
      const resendRequest = a.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/files'))
      const resend = a.waitForEvent('filechooser')
      await a.getByRole('button', { name: '重新传输' }).click()
      await (await resend).setFiles(sampleB)
      assert.equal((await resendRequest).headers()['idempotency-key'], missingKey)
      const markdown = a.getByRole('checkbox', { name: /资料B-事务与查询/ })
      await markdown.check()
      assert.equal(await index.isChecked(), true)

      await createCollision(browser, originalName)
      await a.getByRole('button', { name: '使用成功文件创建' }).click()
      await show(a.getByRole('alert').filter({ hasText: '该名称已存在' }))
      assert.equal(await index.isChecked(), true)
      assert.equal(await markdown.isChecked(), true)
      await a.getByLabel('测试名称', { exact: true }).fill('资料生命周期改名')
      await a.route('**/api/v1/tests', async route => {
        assert.equal((await route.fetch()).status(), 201)
        await route.abort()
      }, { times: 1 })
      await a.getByRole('button', { name: '使用成功文件创建' }).click()
      await show(a.getByRole('dialog', { name: '新轮设置' }))
      await show(a.getByRole('heading', { name: '资料生命周期改名' }))
      await a.getByRole('dialog', { name: '新轮设置' }).getByRole('button', { name: '确认设置' }).click()
      const modelRequired = a.getByRole('dialog', { name: '请先配置模型' })
      await show(modelRequired)
      await modelRequired.getByRole('button', { name: '暂不配置' }).click()
      assert.equal(await a.getByRole('list', { name: '所选学习资料' }).getByRole('listitem').count(), 2)
      testUrl = a.url()
      await a.getByRole('link', { name: '返回继续学习' }).click()
      await show(a.getByRole('link', { name: '开始学习 资料生命周期改名', exact: true }))

      await login(b, learnerB)
      await b.getByRole('main').getByRole('link', { name: '继续学习' }).click()
      await show(b.getByText('还没有测试。'))
      await b.goto(testUrl)
      await show(b.getByText('该测试不可用。'))
    })

    await t.test('E-05 same-browser recovery, abandon settlement, and expired-draft recovery', async () => {
      await a.getByRole('link', { name: '首页', exact: true }).click()
      await a.getByRole('link', { name: '新建学习测试' }).click()
      await show(a.getByText('还没有选择资料。'))
      const quota = a.getByLabel('上传容量')
      const initial = await quota.innerText()
      const saved = a.getByRole('list', { name: '草稿资料' })
      await begin(a, '待放弃资料', sampleA)
      await show(saved.getByRole('checkbox', { name: /资料A-索引基础/ }))
      await a.getByRole('link', { name: '退出', exact: true }).click()
      await a.getByRole('link', { name: '新建学习测试' }).click()
      await show(a.getByText('已恢复此浏览器中的上传草稿。'))
      await a.getByRole('button', { name: '退出登录' }).click()
      await a.waitForURL('**/login')
      await login(a, learnerB)
      await a.getByRole('link', { name: '新建学习测试' }).click()
      await show(a.getByText('还没有选择资料。'))
      await a.getByRole('button', { name: '退出登录' }).click()
      await a.waitForURL('**/login')
      await login(a, learnerA)
      await a.getByRole('link', { name: '新建学习测试' }).click()
      await show(saved.getByRole('checkbox', { name: /资料A-索引基础/ }))
      await a.getByRole('button', { name: '放弃草稿', exact: true }).click()
      await a.getByRole('dialog').getByRole('button', { name: '取消' }).click()
      await show(saved.getByRole('checkbox', { name: /资料A-索引基础/ }))
      await a.getByRole('button', { name: '放弃草稿', exact: true }).click()
      await a.getByRole('button', { name: '确认放弃' }).click()
      await show(a.getByText('草稿已清理，容量已更新。'))
      assert.equal(await quota.innerText(), initial)

      await begin(a, '等待过期资料', sampleB)
      await show(saved.getByRole('checkbox', { name: /资料B-事务与查询/ }))
      await show(a.getByText('该草稿已放弃或过期，请重新创建。'), 24000)
      await show(a.getByText('草稿已清理，容量已更新。'))
      assert.equal(await quota.innerText(), initial)
    })
  } finally { await browser.close() }
})
