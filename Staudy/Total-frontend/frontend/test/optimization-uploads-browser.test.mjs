import { tabApi } from './tab-api.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'

const origin = process.env.STAUDY_TEST_WEB_URL
const gates = process.env.STAUDY_TEST_MODEL_GATES
const storage = process.env.STAUDY_STORAGE_DIR
const journal = process.env.STAUDY_DELETION_JOURNAL_DIR
const password = 'Fixture!Optimization12'
const api = path => `${origin}/api/v1${path}`
const button = (root, name) => root.getByRole('button', { name, exact: true })
const link = (root, name) => root.getByRole('link', { name, exact: true })
const show = node => node.waitFor({ state: 'visible' })
const payload = (name, size) => ({ name, mimeType: 'text/plain', buffer: Buffer.alloc(size, 'x') })

async function data(response, expected = 200) {
  const body = await response.json()
  assert.equal(response.status(), expected, JSON.stringify({ error: body.error, requestId: body.requestId }))
  return body.data
}

async function get(page, path) {
  return data(await tabApi(page).get(api(path)))
}

async function csrf(page, headers = {}) {
  return { 'X-CSRF-TOKEN': (await get(page, '/auth/session')).csrfToken, ...headers }
}

async function post(page, path, body, expected = 201) {
  return data(await tabApi(page).post(api(path), {
    data: body, headers: await csrf(page, { 'Idempotency-Key': crypto.randomUUID() }),
  }), expected)
}

async function until(read, condition) {
  for (let count = 0; count < 120; count++) {
    const value = await read()
    if (condition(value)) return value
    await wait(200)
  }
  assert.fail('Server did not reach the expected state')
}

async function login(page, account, secret = password) {
  await page.goto(origin)
  await page.getByLabel('账号', { exact: true }).fill(account)
  await page.getByLabel('密码', { exact: true }).fill(secret)
  await button(page, '登录').click()
}

async function register(admin, page, account) {
  const { code } = await post(admin, '/admin/invitations')
  await post(page, '/auth/register', { invitationCode: code, account, password, passwordConfirmation: password })
  await login(page, account)
  await link(page, '暂不配置').click()
}

async function choose(page, action, files) {
  const chooser = page.waitForEvent('filechooser')
  await action.click()
  await (await chooser).setFiles(files)
}

async function openUpload(page) {
  await link(page, '新建学习测试').click()
  await show(page.getByLabel('上传容量'))
}

async function begin(page, name, files, directory = false) {
  const action = directory ? '选择文件夹' : '选择上传文件'
  await button(page, action).click()
  const dialog = page.getByRole('dialog', { name: '测试名称' })
  await dialog.getByLabel('测试名称').fill(name)
  assert.equal(await dialog.getByLabel('难度').count(), 0)
  await choose(page, button(dialog, directory ? '选择文件夹' : '选择文件'), files)
}

async function batchUpload(page, batch, name, size) {
  const response = await tabApi(page).post(api(`/upload-batches/${batch}/files`), {
    headers: await csrf(page, { 'Idempotency-Key': crypto.randomUUID() }),
    multipart: { file: { name, mimeType: 'text/plain', buffer: Buffer.alloc(size, 'x') } },
  })
  return data(response, 202)
}

async function createStoredTest(page, name, size) {
  const batch = await post(page, '/upload-batches', { name })
  const file = await batchUpload(page, batch.id, 'existing.txt', size)
  await until(() => get(page, `/upload-batches/${batch.id}`), value => value.files[0]?.status === 'READY')
  const saved = await post(page, '/tests', { name, batchId: batch.id, fileIds: [file.id] })
  return { ...saved, batchId: batch.id, fileId: file.id }
}

test('N-106～N-111, E-103 and E-104 through Vue and an isolated MySQL database', { timeout: 180_000 }, async t => {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.ok(gates && storage && journal, 'Use the isolated upload and deletion fixture')
  assert.match(process.env.STAUDY_TEST_INITIAL_ADMIN ?? '', /^Browser\./)
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  const fixture = await mkdtemp(join(gates, 'upload-cases-'))
  const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10)
  try {
    const admin = await browser.newPage()
    const firstPassword = process.env.STAUDY_TEST_INITIAL_PASSWORD
    await login(admin, process.env.STAUDY_TEST_INITIAL_ADMIN, firstPassword || password)
    if (firstPassword) {
      await admin.getByLabel('新密码', { exact: true }).fill(password)
      await admin.getByLabel('确认新密码', { exact: true }).fill(password)
      await button(admin, '保存新密码').click()
    }
    await show(admin.getByRole('heading', { name: '账号管理' }))

    await t.test('E-103 recursive preview, lost response, sources and ordinary-file fallback', async t => {
      const a = await browser.newPage()
      const account = `Browser.Directory.${run}`
      a.setDefaultTimeout(12000)
      await register(admin, a, account)
      await openUpload(a)
      const directoryInput = a.getByLabel('上传文件夹', { exact: true })
      await directoryInput.dispatchEvent('change')
      await show(a.getByText(/目录为空或未选择文件夹/))
      const invalidFolder = join(fixture, '无效目录')
      await mkdir(invalidFolder)
      await writeFile(join(invalidFolder, 'bad.zip'), 'bad')
      await directoryInput.setInputFiles(invalidFolder)
      await show(a.getByText('没有可上传的文件。'))
      const folder = join(fixture, '资料目录')
      await mkdir(join(folder, 'a'), { recursive: true })
      await mkdir(join(folder, 'b'), { recursive: true })
      const nestedA = Buffer.from('学习资料 A 的合成索引说明。')
      const nestedB = Buffer.from('参数化查询的合成事务说明。')
      await writeFile(join(folder, 'a', 'same.txt'), nestedA)
      await writeFile(join(folder, 'b', 'same.txt'), nestedB)
      await writeFile(join(folder, 'b', 'guide.markdown'), '# 合成标题\n说明。')
      await writeFile(join(folder, 'skip.txt'), 'exclude me')
      await writeFile(join(folder, 'bad.zip'), 'bad')
      await writeFile(join(folder, 'large.txt'), Buffer.alloc(901, 'x'))
      await begin(a, '目录资料', folder, true)
      const preview = a.getByRole('region', { name: '上传预览' })
      const readyName = path => a.getByRole('list', { name: '草稿资料' }).getByRole('checkbox', { name: path })
      const aPath = '资料目录/a/same.txt'
      const bPath = '资料目录/b/same.txt'
      assert.equal(await preview.getByRole('checkbox', { name: aPath }).isChecked(), true)
      assert.equal(await preview.getByRole('checkbox', { name: bPath }).isChecked(), true)
      assert.equal(await preview.getByRole('checkbox', { name: /bad.zip/ }).isDisabled(), true)
      await show(preview.getByText('暂不支持该文件格式。'))
      await show(preview.getByText('文件超过单文件容量上限。'))
      await preview.getByRole('checkbox', { name: /skip.txt/ }).uncheck()
      const before = await get(a, '/storage/quota')
      assert.equal(before.usedBytes + before.reservedBytes, 0)
      await a.evaluate(() => {
        const fetchOriginal = window.fetch
        window.fetch = async (url, options) => {
          const response = await fetchOriginal(url, options)
          if (typeof url === 'string' && url.endsWith('/files') && options?.method === 'POST') {
            window.fetch = fetchOriginal
            throw new TypeError('Synthetic response loss after multipart arrived at the server')
          }
          return response
        }
      })
      const lost = a.waitForResponse(response => response.url().endsWith('/files') && response.status() === 202)
      await button(a, '上传所选文件').click()
      const batchPath = new URL((await lost).url()).pathname.replace('/api/v1', '').replace(/\/files$/, '')
      await show(readyName(aPath))
      await show(readyName(bPath))
      const stored = await until(() => get(a, batchPath), value => value.files.length === 3)
      assert.notEqual(stored.files.find(file => file.relativePath === aPath).id,
        stored.files.find(file => file.relativePath === bPath).id)
      await a.reload({ waitUntil: 'domcontentloaded' })
      await show(a.getByText('已恢复此浏览器中的上传草稿。'))
      await readyName(aPath).check()
      await readyName(bPath).check()
      assert.equal(await a.getByRole('list', { name: '草稿资料' }).getByText(/skip.txt/).count(), 0)
      const after = await get(a, '/storage/quota')
      assert.equal(after.usedBytes + after.reservedBytes, nestedA.length + nestedB.length + Buffer.byteLength('# 合成标题\n说明。'))
      await choose(a, button(a, '重新选择'), payload('legacy.txt', 7))
      await show(readyName('legacy.txt'))

      await button(a, '模型配置').click()
      const model = a.getByRole('dialog', { name: '模型配置' })
      const modelName = `fixture-next-${run}`
      await model.getByRole('textbox', { name: '模型名称', exact: true }).fill(modelName)
      await model.getByLabel('API Key', { exact: true }).fill('browser-fixture-model-key')
      await button(model, '确定').click()
      const saved = a.waitForResponse(response => response.url() === api('/tests') && response.request().method() === 'POST')
      await button(a, '使用成功文件创建').click()
      const detail = await data(await saved, 201)
      assert.equal('difficulty' in (await saved).request().postDataJSON(), false)
      assert.deepEqual(detail.files.map(file => file.relativePath).sort(), [aPath, bPath])
      await show(a.getByRole('list', { name: '所选学习资料' }).getByText(aPath, { exact: true }))
      await show(a.getByRole('list', { name: '所选学习资料' }).getByText(bPath, { exact: true }))
      await button(a.getByRole('dialog', { name: '新轮设置' }), '确认设置').click()
      await button(a.getByRole('dialog', { name: '学习内容发送确认' }), '同意并继续').click()
      await show(a.locator('[data-round-state="ANSWERING"]'))
      await a.getByRole('radio', { name: /^B\b/ }).or(a.getByRole('checkbox', { name: /^B\b/ })).check()
      await button(a, '提交答案').click()
      await show(a.locator('[data-round-state="REVIEWING"]'))
      await show(a.getByText(new RegExp(`(?:${aPath}|${bPath})`)).last())
      const { round } = await get(a, `/tests/${detail.id}/resume`)
      assert.ok(round.review.sources.every(source => [aPath, bPath].includes(source.relativePath)))
      t.diagnostic(`test ${detail.id}; distinct stored paths retained in round ${round.id}`)
      await a.close()

      const fallback = await browser.newContext()
      await fallback.addInitScript(() => { delete HTMLInputElement.prototype.webkitdirectory })
      const page = await fallback.newPage()
      await login(page, account)
      await link(page, '暂不配置').click()
      await openUpload(page)
      await show(page.getByText(/当前浏览器无法选择文件夹/))
      assert.equal(await button(page, '选择文件夹').count(), 0)
      await begin(page, '文件回退', payload('fallback.md', 7))
      const fallbackFile = page.getByRole('list', { name: '草稿资料' }).getByRole('checkbox', { name: 'fallback.md' })
      await show(fallbackFile)
      const add = Array.from({ length: 100 }, (_, index) => payload(`additional-${index}.txt`, 1))
      await choose(page, button(page, '重新选择'), add)
      await show(page.getByText(/每份草稿最多可添加 100 个文件/))
      assert.equal(await button(page, '上传所选文件').isDisabled(), true)
      await page.getByRole('region', { name: '上传预览' }).getByRole('checkbox', { name: 'additional-0.txt', exact: true }).uncheck()
      assert.equal(await button(page, '上传所选文件').isEnabled(), true)
      await until(() => get(page, '/storage/quota'), quota => quota.usedBytes === nestedA.length + nestedB.length + 7)
      await fallback.close()
    })

    await t.test('E-104 byte boundaries, concurrent reservation and delayed cleanup', async t => {
      const a = await browser.newPage()
      a.setDefaultTimeout(12000)
      const account = `Browser.Quota.${run}`
      await register(admin, a, account)
      const existing = await createStoredTest(a, '可清理测试', 799)
      await openUpload(a)
      const quotaDisplay = a.getByLabel('上传容量')
      const warning = quotaDisplay.getByText(/即将饱和/)
      await show(quotaDisplay.getByText(/已使用 799 字节/))
      assert.equal(await warning.count(), 0)
      await begin(a, '继续上传的草稿', payload('one.txt', 1))
      await a.getByRole('list', { name: '草稿资料' }).getByRole('checkbox', { name: 'one.txt' }).check()
      await show(warning)
      await choose(a, button(a, '重新选择'), payload('over.txt', 201))
      await show(a.getByText(/可用 200 字节，还差 1 字节/))
      assert.equal(await button(a, '上传所选文件').isDisabled(), true)
      assert.equal((await get(a, '/storage/quota')).usedBytes, 800)
      await button(a, '取消本次选择').click()

      const second = await browser.newPage()
      await login(second, account)
      await show(second.getByRole('heading', { name: '模型配置引导' }))
      const competingBatch = await post(second, '/upload-batches', { name: '并发占用' })
      let uploads = 0
      let quotaRejected
      await a.route('**/api/v1/upload-batches/*/files', async route => {
        if (++uploads === 2) await batchUpload(second, competingBatch.id, 'competing.txt', 120)
        const response = await route.fetch()
        if (response.status() === 409) quotaRejected = (await response.json()).error.code
        await route.fulfill({ response })
      })
      await choose(a, button(a, '重新选择'), [
        payload('accepted.txt', 80), payload('rejected.txt', 80), payload('unsent.txt', 40),
      ])
      await a.waitForURL('**/storage')
      await a.unroute('**/api/v1/upload-batches/*/files')
      assert.equal(quotaRejected, 'QUOTA_EXCEEDED')
      assert.equal(uploads, 2)
      await show(quotaDisplay.getByText(/可用容量 0 字节/))
      assert.equal(await button(a, '返回上传').isDisabled(), true)
      await show(a.getByText('预计可释放 799 字节'))
      await show(a.getByText(/继续上传的草稿 · 占用 81 字节/))
      await show(button(a, '使用已有资料创建'))

      const owner = (await get(a, '/auth/session')).user.id
      const original = join(storage, owner, existing.batchId, existing.fileId)
      const obstacleDir = original + '.part'
      const obstacle = join(obstacleDir, 'synthetic-fixture')
      const marker = join(journal, '.staudy-archive-id')
      const archiveId = await readFile(marker)
      await mkdir(obstacleDir)
      await writeFile(obstacle, 'synthetic failure')
      const dialog = a.getByRole('dialog', { name: '删除测试' })
      try {
        await button(a, '删除 可清理测试').click()
        await show(dialog.getByText(/资料、题目、答题进度、成绩、错题和追问/))
        await button(dialog, '取消').click()
        assert.equal((await get(a, `/tests/${existing.id}`)).id, existing.id)

        await writeFile(marker, 'synthetic-journal-failure')
        const pending = a.waitForResponse(response => response.url() === api(`/tests/${existing.id}`) && response.status() === 503)
        await button(a, '删除 可清理测试').click()
        await button(dialog, '确认删除').click()
        assert.equal((await (await pending).json()).error.code, 'DELETE_PENDING_PERSISTENCE')
        await show(button(a, '重试删除'))
        assert.equal(await button(a, '返回上传').isDisabled(), true)
        await writeFile(marker, archiveId)
        const retry = a.waitForResponse(response => response.url() === api(`/tests/${existing.id}`) && response.status() === 202)
        await button(a, '重试删除').click()
        const accepted = await data(await retry, 202)
        await until(() => get(a, `/jobs/${accepted.jobId}`),
          job => job.status === 'FAILED' && job.failure.code === 'TEST_CLEANUP_FAILED')
        await show(a.getByText(/系统将重试清理/))
        assert.ok((await stat(original)).isFile())
        assert.equal(await button(a, '返回上传').isDisabled(), true)
        await unlink(obstacle)
        await rmdir(obstacleDir)
        await until(() => get(a, `/jobs/${accepted.jobId}`), job => job.status === 'SUCCEEDED')
        await show(a.getByText('测试清理完成，容量已更新。'))
        await show(quotaDisplay.getByText(/可用容量 799 字节/))
        await link(a, '返回上传').click()
        const preview = a.getByRole('region', { name: '上传预览' })
        await show(preview.getByRole('checkbox', { name: 'rejected.txt' }))
        assert.equal(await preview.getByRole('checkbox', { name: 'unsent.txt' }).isChecked(), true)
        assert.equal(await a.getByRole('checkbox', { name: 'one.txt' }).isChecked(), true)
        await button(a, '上传所选文件').click()
        const draftFiles = a.getByRole('list', { name: '草稿资料' })
        await show(draftFiles.getByRole('checkbox', { name: 'unsent.txt' }))
        await show(draftFiles.getByRole('checkbox', { name: 'accepted.txt' }))
        await show(draftFiles.getByRole('checkbox', { name: 'rejected.txt' }))
        t.diagnostic(`delete job ${accepted.jobId}: journal failure, cleanup failure, then SUCCEEDED with a 799-byte release`)
      } finally {
        await writeFile(marker, archiveId)
      }
      await link(a, '存储管理').click()
      await show(a.getByRole('heading', { name: '存储管理', exact: true }))
      await button(a, '放弃草稿').click()
      await button(a.getByRole('dialog', { name: '放弃这份草稿？' }), '确认放弃').click()
      await show(a.getByText('草稿已清理，容量已更新。'))
      await show(quotaDisplay.getByText(/可用容量 880 字节/))
      await a.close()
      await second.close()
    })

    await t.test('N-110 partial allocation stays on the upload page and reload asks to reselect', async () => {
      const a = await browser.newPage()
      a.setDefaultTimeout(12000)
      const account = `Browser.Partial.${run}`
      await register(admin, a, account)
      await createStoredTest(a, '已有资料', 800)
      await openUpload(a)
      await begin(a, '保留余量', payload('ready.txt', 10))
      const ready = a.getByRole('list', { name: '草稿资料' })
      await ready.getByRole('checkbox', { name: 'ready.txt' }).check()
      const second = await browser.newPage()
      await login(second, account)
      await show(second.getByRole('heading', { name: '模型配置引导' }))
      const other = await post(second, '/upload-batches', { name: '抢占余量' })
      let sent = 0
      await a.route('**/api/v1/upload-batches/*/files', async route => {
        if (++sent === 2) await batchUpload(second, other.id, 'reserve.txt', 60)
        await route.continue()
      })
      await choose(a, button(a, '重新选择'), [
        payload('first.txt', 30), payload('rejected.txt', 130), payload('unsent.txt', 20),
      ])
      await show(a.getByText(/可用 100 字节，还差 50 字节/))
      assert.match(a.url(), /\/new-test$/)
      assert.equal(sent, 2)
      assert.equal(await ready.getByRole('checkbox', { name: 'ready.txt' }).isChecked(), true)
      await show(ready.getByRole('checkbox', { name: 'first.txt' }))
      const preview = a.getByRole('region', { name: '上传预览' })
      await preview.getByRole('checkbox', { name: 'rejected.txt' }).uncheck()
      assert.equal(await button(a, '上传所选文件').isEnabled(), true)
      await a.reload()
      await show(a.getByText('请重新选择尚未上传的本地文件。'))
      assert.equal(await ready.getByRole('checkbox', { name: 'ready.txt' }).isChecked(), true)
      await a.close()
      await second.close()
    })
  } finally {
    await browser.close()
  }
})
