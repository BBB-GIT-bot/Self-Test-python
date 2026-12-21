/* 状态管理、持久化、路由、模拟 API
 * 暂不接后端：所有接口都在浏览器里用「带延迟的模拟函数」实现，接口形状参照 OpenAPI 文档。
 * 数据保存在 localStorage，刷新页面后进度仍然保留。以后接后端时，只需替换 S.api.* 的实现。 */
window.S = window.S || {}
;(function () {
  const { reactive, watch, computed } = Vue

  const DATA_KEY = 'staudy-showcase:data:v1'
  const PREFS_KEY = 'staudy-showcase:prefs:v1'
  const DAY = 864e5
  const MB = 1024 * 1024
  S.LIMITS = { maxTotal: 100 * MB, maxFile: 50 * MB, maxFiles: 100, ext: ['pdf', 'docx', 'pptx', 'txt', 'md'] }
  S.ROUND_CAP = 6

  const uid = (prefix) => prefix + '-' + Math.random().toString(36).slice(2, 9)
  const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))
  S.uid = uid
  S.wait = wait

  /* ---------- 演示数据的中文对照 ----------
   * 演示数据以日文原文保存，显示时用 S.D() 按当前语言转换。
   * 这样切换语言时，测试名、文件名、反馈等演示内容会一起切换；用户自己输入的内容保持原样。 */
  const SEED = {
    chatQ: '主キーを複数定義できないのはなぜですか？',
    chatA: '主キーは「その表の行を 1 つに特定する代表のキー」なので、表に 1 つだけと決められています。\n\n一意にしたい列がほかにもある場合は、`UNIQUE` 制約（一意キー）を使います。一意キーは複数定義でき、NULL も許容されます。',
    ans1: '複数の処理が同時に動いても、お互いに影響しないこと。',
    ans2: '同時に実行される複数のトランザクションが、互いの途中経過の影響を受けない性質。ダーティリードは他の処理がまだコミットしていないデータを読んでしまうこと。',
  }
  const DEMO_ZH = {
    'データベース基礎 期末対策': '数据库基础 期末复习',
    'ネットワーク概論': '网络概论',
    '第3章_正規化.pdf': '第3章_规范化.pdf',
    '第5章_SQL基礎.pdf': '第5章_SQL基础.pdf',
    '第6章_インデックス.pptx': '第6章_索引.pptx',
    '講義ノート_トランザクション.md': '课堂笔记_事务.md',
    'ネットワーク講義_第4回.pdf': '网络课程_第4讲.pdf',
    'HTTPとDNS.md': 'HTTP与DNS.md',
    '演習メモ/HTTPとDNS.md': '练习笔记/HTTP与DNS.md',
    '板書_scan_1015.pdf': '板书_scan_1015.pdf',
    '授業録音.m4a': '课堂录音.m4a',
    [SEED.chatQ]: '为什么不能定义多个主键？',
    [SEED.chatA]: '主键是「用来唯一确定表中某一行的代表键」，所以规定一张表只能有一个。\n\n如果还有其他需要保证唯一的列，可以使用 `UNIQUE` 约束（唯一键）。唯一键可以定义多个，并且允许 NULL。',
    [SEED.ans1]: '多个操作同时运行时，彼此互不影响。',
    [SEED.ans2]: '同时执行的多个事务，不受彼此中间状态影响的性质。脏读是指读取了其他操作尚未提交的数据。',
    '記述問題の採点理由がわかりやすかったです。必須ポイントごとに「含まれている／不足」が出るのが助かります。': '主观题的判分理由很清楚。每个必答要点都标出「已覆盖／缺失」，很有帮助。',
    'スマホで解いているとき、タイマーがスクロールで見えなくなることがあります。上に固定してほしいです。': '用手机答题时，滚动后计时器会看不到。希望能固定在顶部。',
    'PowerPoint の資料で、ノート欄の内容も問題に使われますか？': 'PowerPoint 资料里备注栏的内容也会用来出题吗？',
    'フォルダごとアップロードできるのが便利です。授業ごとのフォルダをそのまま使えました。': '可以整个文件夹上传很方便，按课程整理的文件夹可以直接用。',
    '追問の返事が長いときに、どこまで読んだかわからなくなります。': '追问的回复很长时，会搞不清读到哪里了。',
  }
  const DEMO_JA = {
    '希望错题本可以按章节筛选，复习的时候更方便。': '間違いノートを章ごとに絞り込めると、復習しやすくなると思います。',
    '中文界面里有几个按钮文字太长，在手机上换行了。': '中国語の画面で、いくつかのボタンの文字が長く、スマホで改行されてしまいます。',
  }
  S.D = (text) => {
    if (!text) return text
    const lang = S.prefs?.lang
    return (lang === 'zh' ? DEMO_ZH[text] : DEMO_JA[text]) ?? text
  }

  /* ---------- 初始演示数据 ---------- */
  function attempt(q, selected, extra = {}) {
    const correct = !!q && q.kind !== 'SUBJECTIVE' && sameSet(selected, q.answer)
    return { status: 'GRADED', selected, text: '', correct, hits: null, at: Date.now(), ...extra }
  }
  function seedRound(no, kind, qids, answers, opts = {}) {
    const items = qids.map((qid, i) => ({ qid, attempt: answers[i] ?? null, wrongId: null }))
    return {
      id: uid('r'), kind, no, timed: kind === 'NORMAL',
      settings: opts.settings ?? { mode: 'MIXED', difficulty: 'COURSE_EXAM', subjectiveCount: 2 },
      items, position: opts.position ?? qids.length - 1, state: opts.state ?? 'FINISHED',
      createdAt: opts.createdAt ?? Date.now(), finishedAt: opts.finishedAt ?? null, deadlines: {},
    }
  }
  function seed() {
    const now = Date.now()
    const q = S.findQuestion
    // 数据库基础：第 1 轮已完成（4 / 6）
    const dbR1 = seedRound(1, 'NORMAL', ['db-s1', 'db-m1', 'db-s2', 'db-m2', 'db-s3', 'db-j1'], [
      attempt(q('db-s1'), ['B'], { at: now - 2 * DAY }),
      attempt(q('db-m1'), ['A', 'C'], { at: now - 2 * DAY }),
      attempt(q('db-s2'), ['A'], { at: now - 2 * DAY }),
      attempt(q('db-m2'), ['A', 'B', 'D'], { at: now - 2 * DAY }),
      attempt(q('db-s3'), ['A'], { at: now - 2 * DAY }),
      { status: 'GRADED', selected: null, text: SEED.ans1, correct: false, hits: [true, true, false], at: now - 2 * DAY },
    ], { createdAt: now - 2 * DAY - 3e6, finishedAt: now - 2 * DAY })
    const w1 = { id: uid('w'), qid: 'db-m1', roundNo: 1, position: 2, mastery: 'PENDING', original: dbR1.items[1].attempt, history: [], createdAt: now - 2 * DAY,
      chat: [{ id: uid('c'), content: SEED.chatQ, reply: SEED.chatA, status: 'SUCCEEDED', at: now - 2 * DAY + 6e4 }] }
    const w2 = { id: uid('w'), qid: 'db-j1', roundNo: 1, position: 6, mastery: 'MASTERED', original: dbR1.items[5].attempt, chat: [], createdAt: now - 2 * DAY,
      history: [{ kind: 'PRACTICE', at: now - DAY, attempt: { status: 'GRADED', selected: null, text: SEED.ans2, correct: true, hits: [true, true, true], at: now - DAY } }] }
    dbR1.items[1].wrongId = w1.id
    dbR1.items[5].wrongId = w2.id

    // 网络概论：第 1 轮已完成（3 / 5），第 2 轮进行中
    const netR1 = seedRound(1, 'NORMAL', ['net-s1', 'net-m2', 'net-s2', 'net-m1', 'net-j2'], [
      attempt(q('net-s1'), ['A'], { at: now - 5 * DAY }),
      attempt(q('net-m2'), ['A'], { at: now - 5 * DAY }),
      attempt(q('net-s2'), ['B'], { at: now - 5 * DAY }),
      attempt(q('net-m1'), ['A', 'B', 'D'], { at: now - 5 * DAY }),
      { status: 'TIMED_OUT', selected: null, text: null, correct: false, hits: null, at: now - 5 * DAY },
    ], { createdAt: now - 5 * DAY - 2e6, finishedAt: now - 5 * DAY, settings: { mode: 'MIXED', difficulty: 'BASIC', subjectiveCount: 2 } })
    const w3 = { id: uid('w'), qid: 'net-m2', roundNo: 1, position: 2, mastery: 'PENDING', original: netR1.items[1].attempt, history: [], chat: [], createdAt: now - 5 * DAY }
    const w4 = { id: uid('w'), qid: 'net-j2', roundNo: 1, position: 5, mastery: 'PENDING', original: netR1.items[4].attempt, history: [], chat: [], createdAt: now - 5 * DAY }
    netR1.items[1].wrongId = w3.id
    netR1.items[4].wrongId = w4.id
    const netR2 = seedRound(2, 'NORMAL', ['net-s3', 'net-m1', 'net-s1', 'net-m2', 'net-j1'], [attempt(q('net-s3'), ['A'], { at: now - 3e5 })],
      { state: 'ANSWERING', position: 1, createdAt: now - 4e5, settings: { mode: 'MIXED', difficulty: 'BASIC', subjectiveCount: 2 } })

    const files = (bank) => S.banks[bank].files.map(f => ({ id: uid('f'), name: f.name, path: f.path, size: f.size }))
    return {
      users: [
        { id: 'u-admin', account: 'admin', password: 'admin123', role: 'ADMIN', mustChange: false, createdAt: now - 60 * DAY, lastLogin: now - DAY },
        { id: 'u-sakura', account: 'sakura', password: 'study123', role: 'USER', mustChange: false, createdAt: now - 21 * DAY, lastLogin: now - 2 * DAY },
        { id: 'u-kenta', account: 'kenta.m', password: 'kenta123', role: 'USER', mustChange: false, createdAt: now - 18 * DAY, lastLogin: now - 5 * DAY },
        { id: 'u-lin', account: 'lin_yue', password: 'linyue12', role: 'USER', mustChange: true, createdAt: now - 9 * DAY, lastLogin: now - 9 * DAY },
        { id: 'u-ota', account: 'ota.riku', password: 'otariku1', role: 'USER', mustChange: false, createdAt: now - 3 * DAY, lastLogin: null },
      ],
      invitations: [
        { code: 'STDY-7Q4K-M2PX', createdAt: now - 3 * DAY, usedBy: null, usedAt: null },
        { code: 'STDY-K9RA-4WEN', createdAt: now - 4 * DAY, usedBy: 'ota.riku', usedAt: now - 3 * DAY },
        { code: 'STDY-B3TL-8HQZ', createdAt: now - 10 * DAY, usedBy: 'lin_yue', usedAt: now - 9 * DAY },
        { code: 'STDY-2MXC-V6JD', createdAt: now - 19 * DAY, usedBy: 'kenta.m', usedAt: now - 18 * DAY },
        { code: 'STDY-P5GN-Y1RS', createdAt: now - 22 * DAY, usedBy: 'sakura', usedAt: now - 21 * DAY },
      ],
      feedback: [
        ['sakura', 0.2, '記述問題の採点理由がわかりやすかったです。必須ポイントごとに「含まれている／不足」が出るのが助かります。'],
        ['kenta.m', 0.9, 'スマホで解いているとき、タイマーがスクロールで見えなくなることがあります。上に固定してほしいです。'],
        ['lin_yue', 1.6, '希望错题本可以按章节筛选，复习的时候更方便。'],
        ['ota.riku', 2.3, 'PowerPoint の資料で、ノート欄の内容も問題に使われますか？'],
        ['sakura', 3.1, 'フォルダごとアップロードできるのが便利です。授業ごとのフォルダをそのまま使えました。'],
        ['kenta.m', 4.5, '追問の返事が長いときに、どこまで読んだかわからなくなります。'],
        ['lin_yue', 6.2, '中文界面里有几个按钮文字太长，在手机上换行了。'],
      ].map(([account, days, body]) => ({ id: uid('fb'), account, at: now - days * DAY, body })),
      tests: [
        { id: 't-db', owner: 'u-sakura', name: 'データベース基礎 期末対策', difficulty: 'COURSE_EXAM', bank: 'db', files: files('db'), createdAt: now - 3 * DAY, rounds: [dbR1], wrongs: [w1, w2], generation: null, deleted: false },
        { id: 't-net', owner: 'u-sakura', name: 'ネットワーク概論', difficulty: 'BASIC', bank: 'net', files: files('net'), createdAt: now - 6 * DAY, rounds: [netR1, netR2], wrongs: [w3, w4], generation: null, deleted: false },
      ],
      drafts: {},
      jobs: [],
      models: {},
      consents: {},
      session: null,
      loginFail: 0,
      lockUntil: 0,
    }
  }

  /* ---------- 持久化 ---------- */
  function load(key, fallback) {
    try {
      const raw = localStorage.getItem(key)
      return raw ? JSON.parse(raw) : fallback()
    } catch { return fallback() }
  }
  function persist(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* 无法写入存储时（如隐私模式）仍在内存中运行 */ }
  }

  const prefs = reactive(load(PREFS_KEY, () => ({
    lang: 'zh', // 默认中文；最终定稿展示时可在右上角切换为日文
    theme: 'notebook',
    demo: { failGen: false, failGrade: false, failChat: false, failProbe: false, failList: false, fast: false },
    demoOpen: false,
  })))
  const db = reactive(load(DATA_KEY, seed))
  const ui = reactive({ toasts: [], modelDialog: false, now: Date.now() })
  S.prefs = prefs
  S.db = db
  S.ui = ui

  let saveTimer
  watch(db, () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => persist(DATA_KEY, db), 150) }, { deep: true })
  watch(prefs, () => persist(PREFS_KEY, prefs), { deep: true })

  S.resetData = () => {
    const fresh = seed()
    for (const key of Object.keys(db)) delete db[key]
    Object.assign(db, fresh)
  }

  /* ---------- 语言与格式化 ---------- */
  function lookup(dict, key) {
    return key.split('.').reduce((node, part) => (node == null ? undefined : node[part]), dict)
  }
  S.t = (key, params) => {
    let text = lookup(S.i18n[prefs.lang], key)
    if (text === undefined) text = lookup(S.i18n.ja, key)
    if (text === undefined) return key
    if (typeof text !== 'string' || !params) return text
    return text.replace(/\{(\w+)\}/g, (_, name) => (params[name] ?? ''))
  }
  S.L = (value) => (value == null ? '' : typeof value === 'string' ? value : (value[prefs.lang] ?? value.ja))
  S.locale = () => (prefs.lang === 'zh' ? 'zh-CN' : 'ja-JP')
  S.fmtBytes = (n) => {
    if (n < 1024) return n + ' B'
    if (n < MB) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB'
    if (n < 1024 * MB) return (n / MB).toFixed(n < 10 * MB ? 1 : 0) + ' MB'
    return (n / 1024 / MB).toFixed(2) + ' GB'
  }
  S.fmtDate = (ts, withTime = false) => ts ? new Intl.DateTimeFormat(S.locale(), withTime
    ? { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }
    : { year: 'numeric', month: 'numeric', day: 'numeric' }).format(ts) : ''
  S.fmtPercent = (v) => new Intl.NumberFormat(S.locale(), { style: 'percent', maximumFractionDigits: 0 }).format(v)

  watch(() => prefs.lang, (lang) => { document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'ja' }, { immediate: true })
  watch(() => prefs.theme, (theme) => { document.documentElement.dataset.theme = theme }, { immediate: true })

  /* ---------- 轻提示（Toast） ---------- */
  S.toast = (text, tone = 'info') => {
    const id = uid('toast')
    ui.toasts.push({ id, text, tone })
    setTimeout(() => {
      const index = ui.toasts.findIndex(item => item.id === id)
      if (index >= 0) ui.toasts.splice(index, 1)
    }, 3800)
  }

  /* ---------- 路由（hash 模式，双击 index.html 也能用） ---------- */
  const routes = [
    ['login', '/login', 'GUEST'], ['register', '/register', 'GUEST'], ['change', '/change-password', 'ANY'],
    ['welcome', '/welcome', 'USER'], ['home', '/home', 'USER'], ['upload', '/new', 'USER'], ['storage', '/storage', 'USER'],
    ['list', '/learning', 'USER'], ['room', '/learning/:id', 'USER'], ['score', '/learning/:id/score/:roundId', 'USER'],
    ['review', '/learning/:id/review', 'USER'], ['wrong', '/learning/:id/review/item/:wrongId', 'USER'],
    ['practice', '/learning/:id/review/round/:roundId', 'USER'], ['feedback', '/feedback', 'USER'],
    ['adminUsers', '/admin/users', 'ADMIN'], ['adminInvites', '/admin/invitations', 'ADMIN'], ['adminFeedback', '/admin/feedback', 'ADMIN'],
  ].map(([name, pattern, access]) => ({
    name, access,
    keys: (pattern.match(/:\w+/g) || []).map(k => k.slice(1)),
    regex: new RegExp('^' + pattern.replace(/:\w+/g, '([^/]+)') + '$'),
  }))
  const route = reactive({ name: '', path: '/', params: {}, query: {}, key: 0 })
  S.route = route

  function parseHash() {
    const raw = decodeURI(location.hash.replace(/^#/, '')) || '/'
    const [path, search = ''] = raw.split('?')
    return { path, query: Object.fromEntries(new URLSearchParams(search)) }
  }
  S.currentUser = computed(() => db.users.find(u => u.id === db.session) ?? null)
  S.landing = (user) => !user ? '/login' : user.mustChange ? '/change-password' : user.role === 'ADMIN' ? '/admin/users' : '/home'

  function resolve() {
    const { path, query } = parseHash()
    const user = S.currentUser.value
    const match = routes.map(r => ({ r, m: path.match(r.regex) })).find(x => x.m)
    let target = null
    if (!match) target = S.landing(user)
    else {
      const { r } = match
      if (r.access === 'GUEST' && user) target = S.landing(user)
      else if (r.access !== 'GUEST' && !user) target = '/login'
      else if (user && user.mustChange && r.name !== 'change') target = '/change-password'
      else if (user && !user.mustChange && r.name === 'change') target = S.landing(user)
      else if (user && (r.access === 'USER' || r.access === 'ADMIN') && r.access !== user.role) target = S.landing(user)
    }
    if (target && target !== path) { location.replace('#' + target); return }
    const params = {}
    match.r.keys.forEach((key, i) => { params[key] = decodeURIComponent(match.m[i + 1]) })
    Object.assign(route, { name: match.r.name, path, params, query, key: route.key + 1 })
    window.scrollTo({ top: 0 })
  }
  S.go = (path, replace = false) => {
    if (replace) location.replace('#' + path)
    else if (location.hash === '#' + path) resolve()
    else location.hash = path
  }
  window.addEventListener('hashchange', resolve)
  S.startRouter = resolve

  /* ---------- 通用工具函数 ---------- */
  function sameSet(a = [], b = []) {
    if (!a || !b || a.length !== b.length) return false
    return [...a].sort().join() === [...b].sort().join()
  }
  S.sameSet = sameSet
  S.myTests = computed(() => db.tests.filter(t => t.owner === db.session && !t.deleted))
  S.testById = (id) => db.tests.find(t => t.id === id && t.owner === db.session && !t.deleted) ?? null
  S.normalRounds = (test) => test.rounds.filter(r => r.kind === 'NORMAL')
  S.activeNormal = (test) => S.normalRounds(test).find(r => r.state !== 'FINISHED') ?? null
  S.lastFinished = (test) => [...S.normalRounds(test)].reverse().find(r => r.state === 'FINISHED') ?? null
  S.activePractice = (test) => test.rounds.find(r => r.kind === 'PRACTICE' && r.state !== 'FINISHED') ?? null
  S.roundScore = (round) => {
    const answered = round.items.filter(i => i.attempt && ['GRADED', 'TIMED_OUT'].includes(i.attempt.status)).length
    const correct = round.items.filter(i => i.attempt?.correct).length
    return { answered, correct, total: round.items.length, accuracy: round.items.length ? correct / round.items.length : 0 }
  }
  S.pendingWrongCount = (test) => test.wrongs.filter(w => w.mastery === 'PENDING').length
  S.shuffle = (list) => {
    const copy = [...list]
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[copy[i], copy[j]] = [copy[j], copy[i]]
    }
    return copy
  }

  /* ---------- 账号与登录 ---------- */
  const LOCK_AFTER = 5
  S.api = {}
  S.api.login = async (account, password) => {
    await wait(650)
    if (db.lockUntil > Date.now()) return { error: 'locked', seconds: Math.ceil((db.lockUntil - Date.now()) / 1000) }
    const user = db.users.find(u => u.account === account.trim())
    if (!user || user.password !== password) {
      db.loginFail++
      if (db.loginFail >= LOCK_AFTER) {
        db.loginFail = 0
        db.lockUntil = Date.now() + 30_000
        return { error: 'locked', seconds: 30 }
      }
      return { error: 'wrong', left: LOCK_AFTER - db.loginFail }
    }
    db.loginFail = 0
    user.lastLogin = Date.now()
    db.session = user.id
    return { user }
  }
  S.api.logout = async () => { await wait(350); db.session = null }
  S.passwordStrong = (value) => value.length >= 6 && [/[a-zA-Z]/, /\d/, /[^a-zA-Z\d]/].filter(r => r.test(value)).length >= 2
  S.api.register = async ({ code, account, password, confirmation }) => {
    await wait(800)
    const errors = {}
    const invite = db.invitations.find(i => i.code === code.trim().toUpperCase() && !i.usedBy)
    if (!invite) errors.code = 'invite'
    if (account.trim().length < 5) errors.account = 'accountShort'
    else if (db.users.some(u => u.account === account.trim())) errors.account = 'accountTaken'
    if (!S.passwordStrong(password)) errors.password = 'weak'
    if (password !== confirmation) errors.confirmation = 'mismatch'
    if (Object.keys(errors).length) return { errors }
    db.users.push({ id: uid('u'), account: account.trim(), password, role: 'USER', mustChange: false, createdAt: Date.now(), lastLogin: null })
    invite.usedBy = account.trim()
    invite.usedAt = Date.now()
    return { ok: true }
  }
  S.api.changePassword = async (password, confirmation) => {
    await wait(700)
    const errors = {}
    if (!S.passwordStrong(password)) errors.password = 'weak'
    if (password !== confirmation) errors.confirmation = 'mismatch'
    if (Object.keys(errors).length) return { errors }
    const user = S.currentUser.value
    user.password = password
    user.mustChange = false
    return { ok: true }
  }

  /* ---------- 模型配置 ---------- */
  S.providers = {
    OPENAI: { name: 'OpenAI', endpoint: 'https://api.openai.com/v1/chat/completions', models: ['gpt-5-mini'] },
    DEEPSEEK: { name: 'DeepSeek', endpoint: 'https://api.deepseek.com/chat/completions', models: ['deepseek-flash', 'deepseek-v4-pro'] },
  }
  S.modelConfig = () => db.models[db.session] ?? null
  S.hasConsent = (provider) => !!db.consents[db.session]?.[provider]
  S.api.probe = async ({ apiKey }) => {
    await wait(1400)
    if (prefs.demo.failProbe) return { error: 'errPerm' }
    if (/limit/i.test(apiKey)) return { error: 'errLimit' }
    if (!/^sk-/.test(apiKey.trim()) || apiKey.trim().length < 8) return { error: 'errKey' }
    return { ok: true }
  }
  S.api.acceptConsent = async (provider) => {
    await wait(500)
    db.consents[db.session] = { ...(db.consents[db.session] ?? {}), [provider]: true }
  }

  /* ---------- 上传（草稿） ---------- */
  S.draft = () => db.drafts[db.session] ?? null
  const extOf = (name) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '')
  S.quota = computed(() => {
    const mine = db.tests.filter(t => t.owner === db.session)
    let used = mine.filter(t => !t.deleted || db.jobs.some(j => j.testId === t.id && j.status !== 'SUCCEEDED'))
      .reduce((sum, t) => sum + t.files.reduce((s, f) => s + f.size, 0), 0)
    let reserved = 0
    const draft = db.drafts[db.session]
    if (draft) for (const f of draft.files) {
      if (f.status === 'READY') used += f.size
      else if (f.status === 'PROCESSING') reserved += f.size
    }
    const max = S.LIMITS.maxTotal
    return { used, reserved, max, free: Math.max(0, max - used - reserved), ratio: (used + reserved) / max }
  })
  S.api.openDraft = (name, difficulty) => {
    const existing = db.drafts[db.session]
    if (existing) { existing.name = name; existing.difficulty = difficulty; return existing }
    db.drafts[db.session] = { id: uid('d'), name, difficulty, files: [], updatedAt: Date.now() }
    return db.drafts[db.session]
  }
  S.api.addFiles = (entries) => {
    const draft = db.drafts[db.session]
    if (!draft) return
    let free = S.quota.value.free
    for (const entry of entries) {
      const file = { id: uid('f'), name: entry.name, path: entry.path ?? null, size: entry.size, stage: 'WAITING', status: 'PROCESSING', failure: null, stageAt: Date.now(), selected: true, parseFailed: false }
      const ext = extOf(entry.name)
      if (draft.files.length >= S.LIMITS.maxFiles) file.failure = { key: 'upload.failLimit', retryable: false }
      else if (!S.LIMITS.ext.includes(ext)) file.failure = { key: 'upload.failType', params: { ext: ext ? '.' + ext : '?' }, retryable: false }
      else if (entry.size > S.LIMITS.maxFile) file.failure = { key: 'upload.failSize', retryable: false }
      else if (entry.size > free) file.failure = { key: 'quota.full', params: { n: S.fmtBytes(entry.size - free) }, retryable: false, quota: true }
      if (file.failure) { file.status = 'FAILED'; file.selected = false }
      else free -= entry.size
      draft.files.push(file)
    }
    draft.updatedAt = Date.now()
  }
  S.api.retryFile = (fileId) => {
    const file = S.draft()?.files.find(f => f.id === fileId)
    if (!file || !file.failure?.retryable) return
    Object.assign(file, { status: 'PROCESSING', stage: 'PARSE', stageAt: Date.now(), failure: null, selected: true })
  }
  S.api.removeFile = (fileId) => {
    const draft = S.draft()
    if (draft) draft.files = draft.files.filter(f => f.id !== fileId)
  }
  S.api.discardDraft = async () => {
    await wait(900)
    delete db.drafts[db.session]
  }
  S.api.createTest = async () => {
    await wait(900)
    const draft = S.draft()
    const name = draft.name.trim()
    if (S.myTests.value.some(t => t.name === name)) return { error: 'nameTaken' }
    const chosen = draft.files.filter(f => f.status === 'READY' && f.selected)
    const text = (name + chosen.map(f => f.name).join(' ')).toLowerCase()
    const bank = /net|tcp|http|dns|ネットワーク|网络|プロトコル|协议/.test(text) ? 'net' : 'db'
    const test = { id: uid('t'), owner: db.session, name, difficulty: draft.difficulty, bank,
      files: chosen.map(f => ({ id: f.id, name: f.name, path: f.path, size: f.size })),
      createdAt: Date.now(), rounds: [], wrongs: [], generation: null, deleted: false }
    db.tests.unshift(test)
    delete db.drafts[db.session]
    return { test }
  }

  /* ---------- 删除测试 ---------- */
  S.api.deleteTest = async (testId) => {
    await wait(900)
    const test = db.tests.find(t => t.id === testId)
    test.deleted = true
    db.jobs.unshift({ id: uid('job'), testId, name: test.name, status: 'WAITING', at: Date.now(), bytes: test.files.reduce((s, f) => s + f.size, 0) })
  }
  S.api.loadList = async () => {
    await wait(550)
    if (prefs.demo.failList) throw new Error('list')
  }

  /* ---------- 生成新一轮 ---------- */
  S.pickQuestions = (test, settings) => {
    const bank = S.banks[test.bank].questions
    const pick = (kind, n) => S.shuffle(bank.filter(q => q.kind === kind)).slice(0, n).map(q => q.id)
    const subjAvail = bank.filter(q => q.kind === 'SUBJECTIVE').length
    if (settings.mode === 'CHOICE_ONLY') return S.shuffle([...pick('SINGLE', 3), ...pick('MULTI', 3)])
    if (settings.mode === 'SUBJECTIVE_ONLY') return pick('SUBJECTIVE', Math.min(settings.subjectiveCount, subjAvail))
    const subj = Math.min(settings.subjectiveCount, subjAvail, 3)
    const choice = S.ROUND_CAP - subj
    return [...S.shuffle([...pick('SINGLE', Math.ceil(choice / 2)), ...pick('MULTI', Math.floor(choice / 2))]), ...pick('SUBJECTIVE', subj)]
  }
  const GEN_MS = 4200
  S.api.generate = (test, settings) => {
    test.generation = { state: 'RUNNING', settings: { ...settings }, startedAt: Date.now(), willFail: prefs.demo.failGen }
  }

  /* ---------- 复习加练 ---------- */
  S.api.startPractice = async (test, wrongId) => {
    await wait(900)
    const existing = S.activePractice(test)
    if (existing) return { round: existing }
    const pool = wrongId ? test.wrongs.filter(w => w.id === wrongId) : S.shuffle(test.wrongs.filter(w => w.mastery === 'PENDING')).slice(0, 20)
    if (!pool.length) return { round: null }
    const round = {
      id: uid('r'), kind: wrongId ? 'REDO' : 'PRACTICE', no: null, timed: false,
      settings: null, items: pool.map(w => ({ qid: w.qid, attempt: null, wrongId: w.id })),
      position: 0, state: 'ANSWERING', createdAt: Date.now(), finishedAt: null, deadlines: {},
    }
    test.rounds.push(round)
    return { round }
  }

  /* ---------- 作答与判分 ---------- */
  S.recordWrong = (test, round, index) => {
    const item = round.items[index]
    if (round.kind !== 'NORMAL') {
      const wrong = test.wrongs.find(w => w.id === item.wrongId)
      if (wrong) {
        wrong.history.push({ kind: round.kind, attempt: { ...item.attempt }, at: Date.now() })
        wrong.mastery = item.attempt.correct ? 'MASTERED' : 'PENDING'
      }
      return
    }
    if (item.attempt.correct) return
    const existing = test.wrongs.find(w => w.qid === item.qid)
    if (existing) {
      existing.mastery = 'PENDING'
      existing.history.push({ kind: 'NORMAL', attempt: { ...item.attempt }, at: Date.now() })
      item.wrongId = existing.id
      return
    }
    const wrong = { id: uid('w'), qid: item.qid, roundNo: round.no, position: index + 1, mastery: 'PENDING', original: { ...item.attempt }, history: [], chat: [], createdAt: Date.now() }
    test.wrongs.push(wrong)
    item.wrongId = wrong.id
  }
  S.gradeText = (q, text) => {
    const lower = (text || '').toLowerCase()
    const hits = q.points.map(point => point.kw.some(k => lower.includes(k.toLowerCase())))
    const count = hits.filter(Boolean).length
    return { hits, correct: count >= Math.ceil(q.points.length * 2 / 3) }
  }

  /* ---------- 题内追问（对话） ---------- */
  S.api.chat = async (wrong, content) => {
    await wait(1100)
    if (prefs.demo.failChat) throw new Error('chat')
    const q = S.findQuestion(wrong.qid)
    const n = wrong.chat.filter(c => c.status === 'SUCCEEDED').length
    const src = q.source
    const where = S.D(src.file) + (src.page ? '（' + S.t('quiz.page', { n: src.page }) + '）' : '')
    if (prefs.lang === 'zh') {
      if (/例|example/.test(content)) return '举个例子来说明：\n\n' + S.L(q.explanation) + '\n\n可以对照资料「' + where + '」中「' + S.L(src.section) + '」一节的图示再看一遍。'
      return n % 2 === 0
        ? '好问题。先把要点整理一下：\n\n' + S.L(q.explanation) + '\n\n**记忆技巧**：' + S.L(q.hint)
        : '换个角度想：这道题考的是「' + S.L(src.section) + '」。建议重新阅读「' + where + '」的相关段落，然后试着不看解析，用自己的话复述一遍答案。'
    }
    if (/例|example/.test(content)) return '具体例で説明します。\n\n' + S.L(q.explanation) + '\n\n資料「' + where + '」の「' + S.L(src.section) + '」の図と合わせて読むと理解しやすくなります。'
    return n % 2 === 0
      ? 'いい質問です。まずポイントを整理します。\n\n' + S.L(q.explanation) + '\n\n**覚え方のコツ**：' + S.L(q.hint)
      : '別の角度から考えてみましょう。この問題は「' + S.L(src.section) + '」の理解を確かめています。「' + where + '」の該当箇所を読み直してから、解説を見ずに自分の言葉で答えを説明してみてください。'
  }

  /* ---------- 反馈与管理员操作 ---------- */
  S.api.sendFeedback = async (body) => {
    await wait(800)
    db.feedback.unshift({ id: uid('fb'), account: S.currentUser.value.account, at: Date.now(), body: body.trim() })
  }
  S.api.resetPassword = async (userId, temp) => {
    await wait(900)
    if (!S.passwordStrong(temp)) return { error: 'weak' }
    const user = db.users.find(u => u.id === userId)
    user.password = temp
    user.mustChange = true
    return { ok: true }
  }
  S.api.issueInvite = async () => {
    await wait(1000)
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    const part = () => Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('')
    const invite = { code: 'STDY-' + part() + '-' + part(), createdAt: Date.now(), usedBy: null, usedAt: null }
    db.invitations.unshift(invite)
    return invite
  }

  /* ---------- 后台任务（模拟服务端：上传解析、出题、清理） ---------- */
  const STAGE_MS = { WAITING: 350, UPLOAD: 900, REGISTER: 500, PARSE: 1100 }
  const NEXT = { WAITING: 'UPLOAD', UPLOAD: 'REGISTER', REGISTER: 'PARSE', PARSE: 'DONE' }
  function tick() {
    const now = Date.now()
    ui.now = now
    for (const draft of Object.values(db.drafts)) {
      for (const f of draft.files) {
        if (f.status !== 'PROCESSING') continue
        const extra = f.stage === 'UPLOAD' ? Math.min(2600, f.size / (6 * MB) * 1000) : 0
        if (now - f.stageAt < STAGE_MS[f.stage] + extra) continue
        if (f.stage === 'PARSE' && /scan/i.test(f.name) && !f.parseFailed) {
          Object.assign(f, { status: 'FAILED', failure: { key: 'upload.failParse', retryable: true }, parseFailed: true, selected: false })
          continue
        }
        f.stage = NEXT[f.stage]
        f.stageAt = now
        if (f.stage === 'DONE') f.status = 'READY'
      }
    }
    for (const test of db.tests) {
      const g = test.generation
      if (!g || g.state !== 'RUNNING') continue
      if (now - g.startedAt < GEN_MS) continue
      if (g.willFail) { g.state = 'FAILED'; continue }
      const qids = S.pickQuestions(test, g.settings)
      test.rounds.push({
        id: uid('r'), kind: 'NORMAL', no: S.normalRounds(test).length + 1, timed: true, settings: g.settings,
        items: qids.map(qid => ({ qid, attempt: null, wrongId: null })), position: 0, state: 'ANSWERING',
        createdAt: now, finishedAt: null, deadlines: {},
      })
      test.difficulty = g.settings.difficulty
      test.generation = null
    }
    for (const job of db.jobs) {
      const age = now - job.at
      if (job.status === 'WAITING' && age > 900) job.status = 'RUNNING'
      else if (job.status === 'RUNNING' && age > 3600) {
        job.status = 'SUCCEEDED'
        const index = db.tests.findIndex(t => t.id === job.testId)
        if (index >= 0) db.tests.splice(index, 1)
      }
    }
  }
  S.genProgress = (test) => {
    const g = test.generation
    if (!g) return 0
    return Math.min(1, (ui.now - g.startedAt) / GEN_MS)
  }
  setInterval(tick, 200)
})()
