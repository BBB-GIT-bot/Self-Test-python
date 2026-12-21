import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { tabApi } from './tab-api.mjs'

const origin = process.env.STAUDY_TEST_WEB_URL
const evidence = process.env.STAUDY_TEST_EVIDENCE_DIR
const account = process.env.STAUDY_TEST_ADMIN_ACCOUNT
const password = process.env.STAUDY_TEST_ADMIN_CHANGED_PASSWORD
const heading = (page, name) => page.getByRole('heading', { name, exact: true })
const contextId = page => page.evaluate(() => sessionStorage.getItem('staudy:tab-context'))

test('U3-N03 browser-native duplicate keeps the original tab authenticated', { timeout: 45000 }, async t => {
  assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.ok(account && password, 'Configure a synthetic administrator that has already changed its password')
  const root = await mkdtemp(join(tmpdir(), 'staudy-tab-duplication-'))
  const extension = join(root, 'extension')
  await mkdir(extension)
  await writeFile(join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Staudy tab test', version: '1.0.0',
    background: { service_worker: 'worker.js' }, host_permissions: ['http://127.0.0.1/*'],
  }))
  await writeFile(join(extension, 'worker.js'), 'chrome.runtime.onInstalled.addListener(() => {});')
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const profile = await chromium.launchPersistentContext(join(root, 'profile'), {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  })
  try {
    const worker = profile.serviceWorkers()[0] ?? await profile.waitForEvent('serviceworker')
    const original = profile.pages()[0]
    await original.goto(`${origin}/login`)
    await heading(original, '登录').waitFor()
    await original.getByLabel('账号', { exact: true }).fill(account)
    await original.getByLabel('密码', { exact: true }).fill(password)
    await original.getByRole('button', { name: '登录', exact: true }).click()
    await heading(original, '账号管理').waitFor()
    const originalId = await contextId(original)
    await original.evaluate(() => sessionStorage.setItem('staudy:native-duplicate-fixture', 'original-tab'))
    const originalTab = await worker.evaluate(async url => {
      const tab = (await chrome.tabs.query({})).find(item => item.url === url + '/admin/users')
      return tab.id
    }, origin)

    async function verifyDuplicate({ reload = false } = {}) {
      const pending = profile.waitForEvent('page')
      const reloaded = reload ? original.waitForEvent('framenavigated', frame => frame === original.mainFrame()) : null
      await worker.evaluate(async ({ originalTab, reload }) => {
        await chrome.tabs.duplicate(originalTab)
        if (reload) await chrome.tabs.reload(originalTab)
      }, { originalTab, reload })
      const copied = await pending
      await heading(copied, '登录').waitFor()
      assert.notEqual(await contextId(copied), originalId)
      assert.equal(await copied.evaluate(() => sessionStorage.getItem('staudy:native-duplicate-fixture')), 'original-tab')
      await reloaded
      await heading(original, '账号管理').waitFor()
      assert.equal(await contextId(original), originalId)
      assert.equal((await (await tabApi(original).get(`${origin}/api/v1/auth/session`)).json()).data.user.account, account)
      if (evidence) await copied.screenshot({ path: join(evidence, `stage1-native-duplicate${reload ? '-reload' : ''}.png`) })
      await copied.close()
    }

    await verifyDuplicate()
    await profile.newPage()
    await verifyDuplicate({ reload: true })
    t.diagnostic('Chromium tabs.duplicate copied sessionStorage in the same persistent browser profile; original retained access during native reload.')
  } finally {
    await profile.close()
  }
})
