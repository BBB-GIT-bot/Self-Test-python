/* 应用外框（侧边栏 / 手机底部标签栏）、语言与主题切换、路由与页面的对应、挂载 */
;(function () {
  const { createApp, computed, ref } = Vue
  const C = S.components

  /* ---------- 语言 / 主题切换 ---------- */
  C.PrefToggles = {
    props: { stacked: Boolean },
    setup() {
      const prefs = S.prefs
      return {
        prefs,
        toggleLang: () => { prefs.lang = prefs.lang === 'ja' ? 'zh' : 'ja' },
        toggleTheme: () => { prefs.theme = prefs.theme === 'notebook' ? 'board' : 'notebook' },
      }
    },
    template: `<div class="prefs" :class="{ 'prefs--stacked': stacked }">
      <button type="button" class="pref" :aria-label="'Language: ' + t('common.langName')" @click="toggleLang">
        <icon name="globe" :size="18"/><span><b>{{ t('common.langName') }}</b><small>{{ t('common.otherLang') }}</small></span>
      </button>
      <button type="button" class="pref" :aria-label="t('theme.label')" :aria-pressed="prefs.theme === 'board'" @click="toggleTheme">
        <icon :name="prefs.theme === 'board' ? 'board' : 'notebook'" :size="18"/><span><b>{{ t('theme.' + prefs.theme) }}</b><small>{{ t('theme.' + (prefs.theme === 'board' ? 'notebook' : 'board')) }}</small></span>
      </button>
    </div>`,
  }

  /* ---------- 路由名 → 页面组件 ---------- */
  const VIEWS = {
    login: 'LoginView', register: 'RegisterView', change: 'ChangePasswordView', welcome: 'WelcomeView',
    home: 'HomeView', upload: 'UploadView', storage: 'StorageView', list: 'ListView', feedback: 'FeedbackView',
    room: 'TestRoom', score: 'TestRoom', practice: 'TestRoom', review: 'ReviewView', wrong: 'WrongDetailView',
    adminUsers: 'AdminUsersView', adminInvites: 'AdminInvitesView', adminFeedback: 'AdminFeedbackView',
  }
  const GUEST = ['login', 'register', 'change']
  const SECTION = { room: 'list', score: 'list', practice: 'list', review: 'list', wrong: 'list', welcome: 'home' }

  const App = {
    setup() {
      const route = S.route
      const user = S.currentUser
      const view = computed(() => VIEWS[route.name])
      const guest = computed(() => GUEST.includes(route.name))
      const section = computed(() => SECTION[route.name] ?? route.name)
      const loggingOut = ref(false)
      const nav = computed(() => user.value?.role === 'ADMIN'
        ? [['adminUsers', '/admin/users', 'users', 'nav.users'], ['adminInvites', '/admin/invitations', 'ticket', 'nav.invites'], ['adminFeedback', '/admin/feedback', 'inbox', 'nav.adminFeedback']]
        : [['home', '/home', 'home', 'nav.home'], ['upload', '/new', 'plus', 'nav.newTest'], ['list', '/learning', 'book', 'nav.learning'],
          ['storage', '/storage', 'storage', 'nav.storage'], ['feedback', '/feedback', 'message', 'nav.feedback']])
      const model = computed(() => S.modelConfig())
      async function logout() {
        loggingOut.value = true
        await S.api.logout()
        loggingOut.value = false
        S.go('/login', true)
      }
      function modelSaved() {
        const after = S.ui.modelDialog?.after
        S.ui.modelDialog = false
        if (after) S.go(after)
      }
      return { route, user, view, guest, section, nav, model, logout, loggingOut, ui: S.ui, modelSaved, providers: S.providers }
    },
    template: `<a class="skip" href="#main" @click.prevent="$refs.main?.focus()">{{ t('nav.main') }}</a>
      <component v-if="guest && view" :is="view" :key="route.path"/>
      <div v-else-if="view" class="shell">
        <aside class="rail">
          <a class="rail__brand" :href="user?.role === 'ADMIN' ? '#/admin/users' : '#/home'"><brand-mark :size="34"/><span><b>Staudy</b><small>{{ t('app.tagline') }}</small></span></a>
          <nav class="rail__nav" :aria-label="t('nav.main')">
            <a v-for="[name, href, icon, label] in nav" :key="name" :href="'#' + href" class="rail__link" :aria-current="section === name ? 'page' : null"><icon :name="icon"/><span>{{ t(label) }}</span></a>
            <button v-if="user?.role === 'USER'" type="button" class="rail__link" @click="ui.modelDialog = {}"><icon name="chip"/><span>{{ t('nav.model') }}</span>
              <i class="dot" :class="model ? 'dot--ok' : 'dot--warn'" :title="model ? model.model : t('model.notSet')"></i></button>
          </nav>
          <div class="rail__foot">
            <p v-if="user?.role === 'USER'" class="rail__model"><small>{{ t('model.current') }}</small><span>{{ model ? providers[model.provider].name + ' / ' + model.model : t('model.notSet') }}</span></p>
            <pref-toggles stacked/>
            <div class="rail__user">
              <span class="avatar" aria-hidden="true">{{ user?.account.slice(0, 1).toUpperCase() }}</span>
              <span class="rail__who"><b>{{ user?.account }}</b><small>{{ user?.role === 'ADMIN' ? t('nav.admin') : t('nav.learner') }}</small></span>
              <button type="button" class="icon-btn" :disabled="loggingOut" :aria-label="t('nav.logout')" :title="t('nav.logout')" @click="logout"><spinner v-if="loggingOut" :size="16"/><icon v-else name="logout" :size="18"/></button>
            </div>
          </div>
        </aside>
        <header class="topbar">
          <a class="rail__brand" :href="user?.role === 'ADMIN' ? '#/admin/users' : '#/home'"><brand-mark :size="30"/><b>Staudy</b></a>
          <span class="grow"></span>
          <pref-toggles/>
          <button v-if="user?.role === 'USER'" type="button" class="icon-btn" :aria-label="t('nav.model')" @click="ui.modelDialog = {}"><icon name="chip"/></button>
          <button type="button" class="icon-btn" :aria-label="t('nav.logout')" @click="logout"><icon name="logout"/></button>
        </header>
        <main id="main" ref="main" class="main" tabindex="-1"><component :is="view" :key="route.path"/></main>
        <nav class="tabbar" :aria-label="t('nav.main')">
          <a v-for="[name, href, icon, label] in nav.slice(0, 4)" :key="name" :href="'#' + href" :aria-current="section === name ? 'page' : null"><icon :name="icon"/><span>{{ t(label) }}</span></a>
        </nav>
      </div>
      <model-gate/>
      <model-dialog v-if="ui.modelDialog" @close="ui.modelDialog = false" @saved="modelSaved"/>
      <toast-host/>
      <demo-panel/>`,
  }

  const app = createApp(App)
  Object.entries(C).forEach(([name, component]) => app.component(name, component))
  Object.assign(app.config.globalProperties, {
    t: S.t, L: S.L, D: S.D, fmtBytes: S.fmtBytes, fmtDate: S.fmtDate, fmtPercent: S.fmtPercent, $S: S,
  })
  app.config.errorHandler = (err, _vm, info) => { console.error('[Staudy]', info, err) }
  S.startRouter()
  app.mount('#app')
})()
