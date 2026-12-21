import { tabApi } from './tab-api.mjs'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'

const origin = process.env.STAUDY_TEST_WEB_URL
const restoration = process.env.STAUDY_TEST_RESTORED_FIXTURE
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const link = (scope, name) => scope.getByRole('link', { name, exact: true })
const heading = (scope, name) => scope.getByRole('heading', { name, exact: true })

async function login(page, account, password, admin = false) {
  await page.goto('/')
  await page.getByLabel('账号', { exact: true }).fill(account)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await button(page, '登录').click()
  if (!admin) await link(page, '暂不配置').click()
  else await heading(page, '账号管理').waitFor()
}

async function upload(page, name) {
  await page.goto('/home')
  await link(page, '新建学习测试').click()
  await button(page, '选择上传文件').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('测试名称').fill(name)
  const picker = page.waitForEvent('filechooser')
  await button(dialog, '选择文件').click()
  await (await picker).setFiles({ name: '事务索引.txt', mimeType: 'text/plain',
    buffer: Buffer.from('An index improves queries. A transaction commits or rolls back.') })
  await page.getByRole('list', { name: '草稿资料' }).getByRole('checkbox', { name: /事务索引/ }).check()
  const created = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/v1/tests'))
  await button(page, '使用成功文件创建').click()
  const response = await created
  assert.equal(response.status(), 201)
  const value = (await response.json()).data
  assert.deepEqual(value.files.map(file => file.fileName), ['事务索引.txt'])
  const settings = page.getByRole('dialog', { name: '新轮设置' })
  await settings.getByLabel('题型').selectOption('SUBJECTIVE_ONLY')
  await settings.getByLabel('主观题数量').selectOption('2')
  await button(settings, '确认设置').click()
  await button(page, '去配置').click()
  const model = page.getByRole('dialog', { name: '模型配置' })
  await model.getByRole('radio', { name: 'OpenAI', exact: true }).check()
  await model.getByLabel('推荐模型').selectOption('')
  await model.getByRole('textbox', { name: '模型名称', exact: true }).fill('fixture-study')
  await model.getByLabel('API Key', { exact: true }).fill('synthetic-credential-for-model-test')
  await button(model, '确定').click()
  const consent = page.getByRole('dialog', { name: '学习内容发送确认' })
  if (await consent.count()) await button(consent, '同意并继续').click()
  return value
}

async function finishOrdinary(page) {
  for (let position = 1; position <= 2; position++) {
    await page.getByLabel('主观答案').fill('Index and query')
    const saving = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/answers'))
    await button(page, '提交答案').click()
    const saved = await saving
    assert.ok(saved.ok())
    assert.ok((await saved.json()).data.attempt.jobId)
  }
  await heading(page, '本轮成绩').waitFor()
}

async function openDue(page, seed) {
  await page.goto('/today-review')
  const group = page.getByRole('listitem').filter({ hasText: seed.other.name })
  await button(group, '开始复习').waitFor()
  return group
}

async function upgradedWorkflow(browser, seed) {
  const page = await browser.newPage({ baseURL: origin, viewport: { width: 1440, height: 900 } })
  await login(page, seed.a.account, 'Learner!Python8')
  const ordinary = await upload(page, '升级后普通学习样本')
  await finishOrdinary(page)
  await page.getByText('100%', { exact: true }).waitFor()
  const entries = await tabApi(page).get('/api/v1/tests').then(response => response.json())
  const round = entries.data.items.find(item => item.id === ordinary.id).lastFinishedRoundId
  assert.ok(round)
  return { testId: ordinary.id, roundId: round }
}

test('U2-A10 formal Vue on the upgraded or restored database', {
  skip: !(origin && restoration), timeout: 120_000,
}, async t => {
  const { fixture: seed, scheduledRound } = JSON.parse(await readFile(restoration, 'utf8'))
  const { chromium } = createRequire(import.meta.url)(process.env.STAUDY_PLAYWRIGHT_CORE || 'playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.STAUDY_BROWSER_EXECUTABLE, headless: true })
  const newPage = mobile => browser.newPage({ baseURL: origin, viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile, hasTouch: mobile })
  try {
    if (process.env.STAUDY_TEST_UPGRADED_RESULT) {
      const result = await upgradedWorkflow(browser, seed)
      await writeFile(process.env.STAUDY_TEST_UPGRADED_RESULT, JSON.stringify(result))
      t.diagnostic(`upgraded normal test ${result.testId}, finished round ${result.roundId}`)
      return
    }
    const [a, aPhone, b, bPhone, admin] = await Promise.all([newPage(false), newPage(true), newPage(false), newPage(true), newPage(false)])
    for (const page of [a, aPhone, b, bPhone, admin]) page.setDefaultTimeout(12_000)
    await Promise.all([
      login(a, seed.a.account, 'Learner!Python8'), login(aPhone, seed.a.account, 'Learner!Python8'),
      login(b, seed.b.account, 'Learner!Python8'), login(bPhone, seed.b.account, 'Learner!Python8'),
      login(admin, 'stage3_recovery_admin', 'Synthetic!Changed8', true),
    ])
    await aPhone.goto('/learning')
    await link(aPhone, '轮次历史 ' + seed.kept.name).tap()
    await aPhone.getByLabel('轮次类型').selectOption('SCHEDULED')
    await button(aPhone, '查看明细').tap()
    await heading(aPhone, '本轮成绩').waitFor()
    assert.ok(aPhone.url().includes(scheduledRound))
    assert.equal(await aPhone.evaluate(() => document.documentElement.scrollWidth), 390)
    await aPhone.goto('/feedback')
    await aPhone.getByText('原测试已删除', { exact: true }).waitFor()
    await aPhone.getByText('合成 V10 反馈', { exact: true }).waitFor()
    await admin.goto('/admin/feedback')
    await admin.getByText('原测试已删除', { exact: true }).waitFor()
    await b.goto('/learning')
    assert.equal(await b.getByText(seed.kept.name, { exact: true }).count(), 0)
    await link(b, '开始学习 ' + seed.other.name).click()
    await b.getByText('回答错误', { exact: true }).waitFor()
    await b.getByText('Synthetic reply', { exact: true }).waitFor()
    const oldProgress = await tabApi(b).get('/api/v1' + seed.activeUrl).then(response => response.json())
    assert.equal(oldProgress.data.progressVersion, seed.active.progressVersion)
    await button(b, '下一题').click()
    await b.locator('[data-round-state="ANSWERING"]').waitFor()

    const [group, groupPhone] = await Promise.all([openDue(b, seed), openDue(bPhone, seed)])
    const starts = [b, bPhone].map(page => page.waitForResponse(response => response.url().endsWith('/scheduled-review-rounds')))
    const [ordinary, responses] = await Promise.all([
      upload(a, '恢复后普通学习样本'), Promise.all(starts), button(group, '开始复习').click(), button(groupPhone, '开始复习').tap(),
    ])
    assert.deepEqual(responses.map(response => response.status()).sort(), [200, 201])
    const rounds = await Promise.all(responses.map(response => response.json().then(body => body.data.round.id)))
    assert.equal(rounds[0], rounds[1])
    await bPhone.getByText('今日复习 · 不限时', { exact: true }).waitFor()
    await finishOrdinary(a)
    await aPhone.goto('/learning')
    await link(aPhone, '查看成绩 ' + ordinary.name).tap()
    await heading(aPhone, '本轮成绩').waitFor()
    await aPhone.getByText('100%', { exact: true }).waitFor()
    await aPhone.getByRole('button', { name: /查看解析/ }).first().tap()
    await aPhone.getByText('Required points comparison', { exact: true }).waitFor()
    if (process.env.STAUDY_TEST_EVIDENCE_DIR) await aPhone.screenshot({ path: join(process.env.STAUDY_TEST_EVIDENCE_DIR, 'u2-a10-restored-phone-score.png') })
    t.diagnostic(`restored normal test ${ordinary.id}, concurrent scheduled round ${rounds[0]}`)
  } finally {
    await browser.close()
  }
})
