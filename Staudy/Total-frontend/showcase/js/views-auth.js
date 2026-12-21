/* 登录、邀请码注册、修改密码、模型配置引导、模型配置弹窗、内容发送确认 */
;(function () {
  const { ref, reactive, computed, watch, onMounted, onBeforeUnmount } = Vue
  const C = S.components

  /* ---------- 登录类页面的共用布局（左：动态示意，右：表单） ---------- */
  C.AuthLayout = {
    template: `<div class="auth">
      <section class="auth__hero" aria-hidden="true">
        <div class="auth__brand"><brand-mark :size="40"/><span><b>Staudy</b><small>{{ t('app.tagline') }}</small></span></div>
        <h1 class="auth__title">{{ t('auth.heroTitle') }}</h1>
        <p class="auth__lead">{{ t('auth.heroBody') }}</p>
        <div class="demo-sheet sheet sheet--grid">
          <div class="demo-sheet__no">{{ t('quiz.qOf', { i: 1 }) }}<pen-mark type="circle" :size="64" class="demo-sheet__no-mark"/></div>
          <p class="demo-sheet__q exam">{{ t('auth.heroQ') }}</p>
          <ol class="demo-sheet__opts">
            <li class="is-picked"><b>A</b><span class="hl">SYN</span><pen-mark type="circle" :size="92" class="demo-sheet__mark"/></li>
            <li><b>B</b><span>SYN-ACK</span></li>
            <li><b>C</b><span>ACK</span></li>
            <li><b>D</b><span>FIN</span></li>
          </ol>
          <p class="demo-sheet__src">{{ t('auth.heroSource') }}</p>
        </div>
      </section>
      <section class="auth__panel">
        <div class="auth__tools"><pref-toggles/></div>
        <div class="auth__form"><slot/></div>
      </section>
    </div>`,
  }

  /* ---------- 登录 ---------- */
  C.LoginView = {
    setup() {
      const form = reactive({ account: '', password: '' })
      const busy = ref(false)
      const error = ref('')
      const fieldError = ref('')
      const lockLeft = ref(0)
      let timer
      const tickLock = () => {
        lockLeft.value = Math.max(0, Math.ceil((S.db.lockUntil - Date.now()) / 1000))
        if (lockLeft.value === 0) { clearInterval(timer); error.value = '' }
      }
      onMounted(() => { if (S.db.lockUntil > Date.now()) { error.value = 'locked'; tickLock(); timer = setInterval(tickLock, 500) } })
      onBeforeUnmount(() => clearInterval(timer))
      const created = computed(() => S.route.query.created === '1')

      async function submit() {
        if (busy.value || lockLeft.value) return
        fieldError.value = ''
        error.value = ''
        if (!form.account.trim() || !form.password) { fieldError.value = S.t('authErr.required'); return }
        busy.value = true
        const result = await S.api.login(form.account, form.password)
        busy.value = false
        if (result.error === 'locked') {
          error.value = 'locked'
          tickLock(); clearInterval(timer); timer = setInterval(tickLock, 500)
          return
        }
        if (result.error) { error.value = S.t('authErr.wrong', { n: result.left }); form.password = ''; return }
        const user = result.user
        if (user.mustChange) S.go('/change-password', true)
        else if (user.role === 'USER' && !S.modelConfig()) S.go('/welcome', true)
        else S.go(S.landing(user), true)
      }
      const fill = (account, password) => { form.account = account; form.password = password; error.value = ''; fieldError.value = '' }
      return { form, busy, error, fieldError, lockLeft, created, submit, fill }
    },
    template: `<auth-layout>
      <p v-if="created" class="banner banner--ok" role="status"><icon name="check" :size="18"/>{{ t('auth.created') }}</p>
      <h2 class="auth__h">{{ t('auth.login') }}</h2>
      <p class="muted">{{ t('auth.loginLead') }}</p>
      <form class="stack" novalidate @submit.prevent="submit">
        <div class="field">
          <label for="login-account">{{ t('auth.account') }}</label>
          <input id="login-account" v-model="form.account" autocomplete="username" spellcheck="false" autocapitalize="off"
            :aria-invalid="fieldError && !form.account.trim() ? 'true' : null">
        </div>
        <password-input id="login-password" v-model="form.password" :label="t('auth.password')" autocomplete="current-password"
          :error="fieldError && !form.password ? fieldError : ''"/>
        <p v-if="error" class="banner banner--error" role="alert"><icon name="alert" :size="18"/>{{ error === 'locked' ? t('authErr.locked', { s: lockLeft }) : error }}</p>
        <button type="submit" class="btn btn--primary btn--block" :disabled="busy || lockLeft > 0">
          <spinner v-if="busy"/>{{ busy ? t('auth.loggingIn') : lockLeft ? lockLeft + 's' : t('auth.login') }}
        </button>
      </form>
      <p class="muted small">{{ t('auth.forgot') }}</p>
      <p class="auth__switch">{{ t('auth.noAccount') }}<a href="#/register">{{ t('auth.createAccount') }}</a></p>
      <aside class="demo-hint" :aria-label="t('auth.demoAccounts')">
        <p class="demo-hint__title"><icon name="sliders" :size="16"/>{{ t('auth.demoAccounts') }}</p>
        <div class="demo-hint__row">
          <button type="button" class="chip" @click="fill('sakura', 'study123')"><b>{{ t('auth.demoLearner') }}</b> sakura / study123</button>
          <button type="button" class="chip" @click="fill('admin', 'admin123')"><b>{{ t('auth.demoAdmin') }}</b> admin / admin123</button>
        </div>
      </aside>
    </auth-layout>`,
  }

  /* ---------- 邀请码注册 ---------- */
  C.RegisterView = {
    setup() {
      const form = reactive({ code: '', account: '', password: '', confirmation: '' })
      const errors = ref({})
      const busy = ref(false)
      const demoCode = computed(() => S.db.invitations.find(i => !i.usedBy)?.code)
      async function submit() {
        if (busy.value) return
        busy.value = true
        errors.value = {}
        const result = await S.api.register(form)
        busy.value = false
        if (result.errors) { errors.value = result.errors; return }
        S.go('/login?created=1', true)
      }
      const msg = (key) => errors.value[key] ? S.t('authErr.' + errors.value[key]) : ''
      return { form, errors, busy, submit, msg, demoCode }
    },
    template: `<auth-layout>
      <h2 class="auth__h">{{ t('auth.registerTitle') }}</h2>
      <p class="muted">{{ t('auth.registerLead') }}</p>
      <form class="stack" novalidate @submit.prevent="submit">
        <div class="field">
          <label for="reg-code">{{ t('auth.invitation') }}</label>
          <input id="reg-code" v-model="form.code" autocomplete="off" spellcheck="false" class="mono-ish" placeholder="STDY-XXXX-XXXX"
            :aria-invalid="msg('code') ? 'true' : null" :aria-describedby="msg('code') ? 'reg-code-err' : null">
          <p v-if="msg('code')" id="reg-code-err" class="field__error" role="alert"><icon name="alert" :size="16"/>{{ msg('code') }}</p>
        </div>
        <div class="field">
          <label for="reg-account">{{ t('auth.account') }}</label>
          <input id="reg-account" v-model="form.account" autocomplete="username" spellcheck="false" autocapitalize="off"
            :aria-invalid="msg('account') ? 'true' : null" aria-describedby="reg-account-desc">
          <p id="reg-account-desc" :class="msg('account') ? 'field__error' : 'field__hint'" :role="msg('account') ? 'alert' : null">
            <icon v-if="msg('account')" name="alert" :size="16"/>{{ msg('account') || t('auth.accountHint') }}</p>
        </div>
        <password-input id="reg-password" v-model="form.password" :label="t('auth.password')" autocomplete="new-password"
          :error="msg('password')" :hint="t('auth.passwordHint')"/>
        <password-input id="reg-confirm" v-model="form.confirmation" :label="t('auth.confirmPassword')" autocomplete="new-password" :error="msg('confirmation')"/>
        <button type="submit" class="btn btn--primary btn--block" :disabled="busy"><spinner v-if="busy"/>{{ busy ? t('auth.creating') : t('auth.createAccount') }}</button>
      </form>
      <p class="auth__switch"><a href="#/login"><icon name="left" :size="16"/>{{ t('auth.backToLogin') }}</a></p>
      <aside v-if="demoCode" class="demo-hint">
        <p class="demo-hint__title"><icon name="sliders" :size="16"/>{{ t('auth.demoCode') }}</p>
        <div class="demo-hint__row"><button type="button" class="chip" @click="form.code = demoCode">{{ demoCode }}</button></div>
      </aside>
    </auth-layout>`,
  }

  /* ---------- 修改密码（管理员重置后） ---------- */
  C.ChangePasswordView = {
    setup() {
      const form = reactive({ password: '', confirmation: '' })
      const errors = ref({})
      const busy = ref(false)
      const user = S.currentUser
      async function submit() {
        if (busy.value) return
        busy.value = true
        errors.value = {}
        const result = await S.api.changePassword(form.password, form.confirmation)
        busy.value = false
        if (result.errors) { errors.value = result.errors; return }
        S.toast(S.t('toast.saved'), 'ok')
        const current = user.value
        S.go(current.role === 'USER' && !S.modelConfig() ? '/welcome' : S.landing(current), true)
      }
      async function logout() { await S.api.logout(); S.go('/login', true) }
      const msg = (key) => errors.value[key] ? S.t('authErr.' + errors.value[key]) : ''
      return { form, busy, submit, logout, msg, user }
    },
    template: `<auth-layout>
      <h2 class="auth__h">{{ t('auth.changeTitle') }}</h2>
      <p class="muted">{{ t('auth.changeLead') }}</p>
      <p class="pill pill--quiet"><icon name="lock" :size="16"/>{{ user?.account }}</p>
      <form class="stack" novalidate @submit.prevent="submit">
        <password-input id="cp-new" v-model="form.password" toggle :label="t('auth.newPassword')" autocomplete="new-password"
          :error="msg('password')" :hint="t('auth.passwordHint')"/>
        <password-input id="cp-confirm" v-model="form.confirmation" toggle :label="t('auth.confirmNewPassword')" autocomplete="new-password" :error="msg('confirmation')"/>
        <button type="submit" class="btn btn--primary btn--block" :disabled="busy"><spinner v-if="busy"/>{{ busy ? t('common.saving') : t('auth.saveNewPassword') }}</button>
      </form>
      <p class="auth__switch"><button type="button" class="link" @click="logout">{{ t('nav.logout') }}</button></p>
    </auth-layout>`,
  }

  /* ---------- 首次登录后的模型配置引导 ---------- */
  C.WelcomeView = {
    setup() {
      const open = () => { S.ui.modelDialog = { after: '/home' } }
      return { open, user: S.currentUser }
    },
    template: `<div class="page page--narrow welcome">
      <div class="welcome__sheet sheet sheet--grid">
        <p class="welcome__hello">{{ t('home.hello', { name: user?.account }) }}</p>
        <h1 class="page-title">{{ t('onboard.title') }}</h1>
        <p>{{ t('onboard.body') }}</p>
        <ol class="steps">
          <li v-for="(step, i) in t('onboard.steps')" :key="i"><span class="steps__n">{{ i + 1 }}</span>{{ step }}</li>
        </ol>
        <p class="muted">{{ t('onboard.body2') }}</p>
        <div class="actions">
          <button type="button" class="btn btn--primary" @click="open"><icon name="chip" :size="18"/>{{ t('onboard.start') }}</button>
          <a class="btn btn--ghost" href="#/home">{{ t('onboard.later') }}</a>
        </div>
      </div>
    </div>`,
  }

  /* ---------- 模型配置弹窗 ---------- */
  C.ModelDialog = {
    emits: ['close', 'saved'],
    setup(_, { emit }) {
      const saved = S.modelConfig()
      const provider = ref(saved?.provider ?? 'OPENAI')
      const drafts = reactive({ OPENAI: { apiKey: '', model: S.providers.OPENAI.models[0] }, DEEPSEEK: { apiKey: '', model: S.providers.DEEPSEEK.models[0] } })
      if (saved) drafts[saved.provider] = { apiKey: saved.apiKey, model: saved.model }
      const manual = reactive({ OPENAI: false, DEEPSEEK: false })
      if (saved && !S.providers[saved.provider].models.includes(saved.model)) manual[saved.provider] = true
      const draft = computed(() => drafts[provider.value])
      const busy = ref(false)
      const result = ref(null)
      let version = 0
      watch([provider, () => draft.value.apiKey, () => draft.value.model], () => { version++; busy.value = false; result.value = null }, { flush: 'sync' })
      const select = computed({
        get: () => manual[provider.value] ? '__manual' : draft.value.model,
        set: (value) => {
          if (value === '__manual') { manual[provider.value] = true; draft.value.model = '' }
          else { manual[provider.value] = false; draft.value.model = value }
        },
      })
      function valid() {
        if (!draft.value.apiKey.trim() || !draft.value.model.trim()) { result.value = { tone: 'error', key: 'model.missing' }; return false }
        return true
      }
      async function probe() {
        if (busy.value || !valid()) return
        const mine = ++version
        busy.value = true
        result.value = null
        const r = await S.api.probe({ apiKey: draft.value.apiKey, model: draft.value.model })
        if (mine !== version) return
        busy.value = false
        result.value = r.ok ? { tone: 'ok', key: 'model.ok' } : { tone: 'error', key: 'model.' + r.error }
      }
      function save() {
        if (busy.value || !valid()) return
        const config = { provider: provider.value, apiKey: draft.value.apiKey.trim(), model: draft.value.model.trim() }
        S.db.models[S.db.session] = config
        S.toast(S.t('model.saved'), 'ok')
        emit('saved', config)
      }
      return { provider, draft, busy, result, select, manual, probe, save, providers: S.providers }
    },
    template: `<app-modal :title="t('model.title')" icon="chip" @close="$emit('close')">
      <p class="muted">{{ t('model.lead') }}</p>
      <form id="model-form" class="stack" novalidate @submit.prevent="save">
        <fieldset class="seg-cards">
          <legend>{{ t('model.provider') }}</legend>
          <label v-for="(p, key) in providers" :key="key" class="seg-card" :class="{ 'is-on': provider === key }">
            <input v-model="provider" type="radio" name="provider" :value="key">
            <span class="seg-card__name">{{ p.name }}</span>
            <span class="seg-card__url">{{ p.endpoint.replace('https://', '') }}</span>
          </label>
        </fieldset>
        <password-input :key="provider" :id="'api-key-' + provider" v-model="draft.apiKey" toggle :label="t('model.apiKey')" autocomplete="off" :hint="t('model.keyHint')"/>
        <div class="field">
          <label :for="'model-select-' + provider">{{ t('model.recommended') }}</label>
          <select :id="'model-select-' + provider" v-model="select">
            <option v-for="m in providers[provider].models" :key="m" :value="m">{{ m }}（{{ t('model.candidate') }}）</option>
            <option value="__manual">{{ t('model.manual') }}</option>
          </select>
        </div>
        <div v-if="manual[provider]" class="field">
          <label :for="'model-name-' + provider">{{ t('model.modelName') }}</label>
          <input :id="'model-name-' + provider" v-model="draft.model" autocomplete="off" spellcheck="false">
        </div>
        <p v-if="result" class="banner" :class="'banner--' + result.tone" role="status"><icon :name="result.tone === 'ok' ? 'check' : 'alert'" :size="18"/>{{ t(result.key) }}</p>
      </form>
      <template #actions>
        <button type="button" class="btn btn--ghost" :disabled="busy" @click="probe"><spinner v-if="busy"/>{{ busy ? t('model.probing') : t('model.probe') }}</button>
        <span class="grow"></span>
        <button type="button" class="btn btn--quiet" @click="$emit('close')">{{ t('common.cancel') }}</button>
        <button type="submit" form="model-form" class="btn btn--primary" :disabled="busy">{{ t('common.save') }}</button>
      </template>
    </app-modal>`,
  }

  /* ---------- 内容发送确认弹窗 ---------- */
  C.ConsentDialog = {
    props: { provider: String, operation: String },
    emits: ['close', 'accept'],
    setup(props, { emit }) {
      const busy = ref(false)
      async function accept() {
        busy.value = true
        await S.api.acceptConsent(props.provider)
        busy.value = false
        emit('accept')
      }
      return { busy, accept, name: computed(() => S.providers[props.provider].name) }
    },
    template: `<app-modal :title="t('consent.title')" icon="info" :busy="busy" @close="$emit('close')">
      <p>{{ t('consent.lead', { provider: name }) }}</p>
      <ul class="scope">
        <li v-for="op in ['gen', 'grade', 'chat']" :key="op" :class="{ 'is-current': operation === op }">
          <strong>{{ t('consent.' + op) }}</strong><span>{{ t('consent.' + op + 'Body') }}</span>
        </li>
      </ul>
      <template #actions>
        <span class="grow"></span>
        <button type="button" class="btn btn--quiet" :disabled="busy" @click="$emit('close')">{{ t('common.cancel') }}</button>
        <button type="button" class="btn btn--primary" :disabled="busy" @click="accept"><spinner v-if="busy"/>{{ busy ? t('consent.accepting') : t('consent.accept') }}</button>
      </template>
    </app-modal>`,
  }

  /* ---------- 需要模型的操作（出题 / 判分 / 追问）之前，统一检查「是否已配置」和「是否已同意发送」 ---------- */
  const gate = reactive({ stage: null, operation: 'gen', provider: null, resolve: null })
  S.requireModel = (operation) => new Promise(resolve => {
    const config = S.modelConfig()
    Object.assign(gate, { operation, resolve })
    if (!config) gate.stage = 'missing'
    else if (!S.hasConsent(config.provider)) { gate.provider = config.provider; gate.stage = 'consent' }
    else { gate.stage = null; resolve(true) }
  })
  C.ModelGate = {
    setup() {
      const finish = (ok) => { const r = gate.resolve; gate.stage = null; gate.resolve = null; r?.(ok) }
      const saved = (config) => {
        if (S.hasConsent(config.provider)) finish(true)
        else { gate.provider = config.provider; gate.stage = 'consent' }
      }
      const needKey = computed(() => ({ gen: 'model.needGenerate', grade: 'model.needGrade', chat: 'model.needChat' }[gate.operation]))
      return { gate, finish, saved, needKey }
    },
    template: `<app-modal v-if="gate.stage === 'missing'" :title="t('model.needTitle')" icon="chip" tone="warn" @close="finish(false)">
        <p>{{ t(needKey) }}</p>
        <template #actions><span class="grow"></span>
          <button type="button" class="btn btn--quiet" @click="finish(false)">{{ t('model.notNow') }}</button>
          <button type="button" class="btn btn--primary" @click="gate.stage = 'edit'">{{ t('model.goSetup') }}</button>
        </template>
      </app-modal>
      <model-dialog v-else-if="gate.stage === 'edit'" @close="finish(false)" @saved="saved"/>
      <consent-dialog v-else-if="gate.stage === 'consent'" :provider="gate.provider" :operation="gate.operation" @close="finish(false)" @accept="finish(true)"/>`,
  }
})()
