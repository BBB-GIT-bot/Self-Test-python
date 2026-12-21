/* 课堂演示用的控制面板（正式版不显示） */
;(function () {
  const { computed } = Vue
  const C = S.components

  C.DemoPanel = {
    setup() {
      const prefs = S.prefs
      const sims = ['failGen', 'failGrade', 'failChat', 'failProbe', 'failList']
      const simKey = { failGen: 'simGen', failGrade: 'simGrade', failChat: 'simChat', failProbe: 'simProbe', failList: 'simList' }
      function loginAs(account) {
        const user = S.db.users.find(u => u.account === account)
        if (!user) return
        user.mustChange = false
        user.lastLogin = Date.now()
        S.db.session = user.id
        S.go(S.landing(user))
      }
      function jump(where) {
        if (where === 'login') { S.db.session = null; S.go('/login'); return }
        const sakura = S.db.users.find(u => u.account === 'sakura')
        if (S.db.session !== sakura.id) { sakura.mustChange = false; S.db.session = sakura.id }
        const net = S.testById('t-net')
        const dbTest = S.testById('t-db')
        if (where === 'quiz') S.go(net ? '/learning/t-net' : '/learning')
        else if (where === 'score') { const r = dbTest && S.lastFinished(dbTest); S.go(r ? '/learning/t-db/score/' + r.id : '/learning') }
        else if (where === 'review') S.go(dbTest ? '/learning/t-db/review' : '/learning')
        else if (where === 'upload') S.go('/new')
      }
      function reset() {
        S.resetData()
        sims.forEach(k => { prefs.demo[k] = false })
        prefs.demo.fast = false
        S.toast(S.t('demo.resetDone'), 'ok')
        S.go('/login')
      }
      const activeCount = computed(() => sims.filter(k => prefs.demo[k]).length + (prefs.demo.fast ? 1 : 0))
      return { prefs, sims, simKey, loginAs, jump, reset, activeCount }
    },
    template: `<div class="demo" :class="{ 'is-open': prefs.demoOpen }">
      <button type="button" class="demo__fab" :aria-expanded="prefs.demoOpen" aria-controls="demo-panel" @click="prefs.demoOpen = !prefs.demoOpen">
        <icon :name="prefs.demoOpen ? 'x' : 'sliders'" :size="18"/><span>{{ t('demo.open') }}</span><b v-if="activeCount && !prefs.demoOpen" class="demo__badge">{{ activeCount }}</b>
      </button>
      <section v-if="prefs.demoOpen" id="demo-panel" class="demo__panel" :aria-label="t('demo.title')">
        <h2>{{ t('demo.title') }}</h2>
        <p class="muted small">{{ t('demo.lead') }}</p>
        <h3>{{ t('demo.switchRole') }}</h3>
        <div class="demo__row">
          <button type="button" class="chip" @click="loginAs('sakura')">{{ t('demo.asLearner') }}</button>
          <button type="button" class="chip" @click="loginAs('admin')">{{ t('demo.asAdmin') }}</button>
        </div>
        <h3>{{ t('demo.jump') }}</h3>
        <div class="demo__row">
          <button v-for="key in ['login', 'upload', 'quiz', 'score', 'review']" :key="key" type="button" class="chip" @click="jump(key)">{{ t('demo.jumps.' + key) }}</button>
        </div>
        <h3>{{ t('demo.sim') }}</h3>
        <label v-for="key in sims" :key="key" class="switch"><input type="checkbox" v-model="prefs.demo[key]"><span class="switch__ui" aria-hidden="true"></span>{{ t('demo.' + simKey[key]) }}</label>
        <label class="switch"><input type="checkbox" v-model="prefs.demo.fast"><span class="switch__ui" aria-hidden="true"></span>{{ t('demo.fast') }}</label>
        <button type="button" class="btn btn--small btn--ghost btn--block demo__reset" @click="reset"><icon name="refresh" :size="16"/>{{ t('demo.reset') }}</button>
      </section>
    </div>`,
  }
})()
