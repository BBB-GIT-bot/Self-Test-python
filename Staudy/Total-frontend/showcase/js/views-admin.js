/* 管理员页面：账号管理、邀请码、用户反馈 */
;(function () {
  const { ref, computed, onMounted } = Vue
  const C = S.components

  const useLoad = (ms = 500) => {
    const loading = ref(true)
    onMounted(async () => { await S.wait(ms); loading.value = false })
    return loading
  }

  C.AdminUsersView = {
    setup() {
      const loading = useLoad()
      const users = computed(() => S.db.users.filter(u => u.role === 'USER').sort((a, b) => b.createdAt - a.createdAt))
      const target = ref(null)
      const temp = ref('')
      const busy = ref(false)
      const error = ref('')
      const done = ref(null)
      function open(user) { target.value = user; temp.value = ''; error.value = '' }
      async function reset() {
        if (busy.value) return
        busy.value = true
        error.value = ''
        const result = await S.api.resetPassword(target.value.id, temp.value)
        busy.value = false
        if (result.error) { error.value = S.t('authErr.weak'); return }
        done.value = target.value
        target.value = null
      }
      return { loading, users, target, temp, busy, error, done, open, reset }
    },
    template: `<div class="page admin">
      <header class="page-head"><div><h1 class="page-title">{{ t('admin.usersTitle') }}</h1><p class="muted">{{ t('admin.usersLead') }}</p></div></header>
      <div v-if="loading" class="skeletons" role="status"><i v-for="n in 3" :key="n" class="skeleton skeleton--row"></i></div>
      <div v-else-if="!users.length" class="empty sheet"><icon name="users" :size="28"/><p>{{ t('admin.noUsers') }}</p><a class="btn btn--primary" href="#/admin/invitations">{{ t('admin.goInvite') }}</a></div>
      <div v-else class="table-wrap sheet">
        <table class="table">
          <thead><tr><th scope="col">{{ t('admin.account') }}</th><th scope="col">{{ t('admin.created') }}</th><th scope="col">{{ t('admin.lastLogin') }}</th><th scope="col">{{ t('admin.state') }}</th><th scope="col"><span class="sr-only">{{ t('admin.actions') }}</span></th></tr></thead>
          <tbody>
            <tr v-for="u in users" :key="u.id">
              <th scope="row" :data-label="t('admin.account')"><span class="avatar" aria-hidden="true">{{ u.account.slice(0, 1).toUpperCase() }}</span>{{ u.account }}</th>
              <td :data-label="t('admin.created')">{{ fmtDate(u.createdAt) }}</td>
              <td :data-label="t('admin.lastLogin')">{{ u.lastLogin ? fmtDate(u.lastLogin, true) : t('admin.never') }}</td>
              <td :data-label="t('admin.state')"><span class="status" :class="u.mustChange ? 'status--processing' : 'status--ready'">{{ u.mustChange ? t('admin.mustChange') : t('admin.active') }}</span></td>
              <td class="table__act"><button type="button" class="btn btn--small btn--ghost" @click="open(u)"><icon name="lock" :size="16"/>{{ t('admin.reset') }}</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <app-modal v-if="target" :title="t('admin.resetTitle', { account: target.account })" icon="lock" :busy="busy" @close="target = null">
        <p class="muted">{{ t('admin.resetLead') }}</p>
        <form id="reset-form" @submit.prevent="reset">
          <password-input id="temp-password" v-model="temp" toggle :label="t('admin.tempPassword')" autocomplete="new-password" :error="error" :hint="t('auth.passwordHint')" :disabled="busy"/>
        </form>
        <template #actions><span class="grow"></span>
          <button type="button" class="btn btn--quiet" :disabled="busy" @click="target = null">{{ t('common.cancel') }}</button>
          <button type="submit" form="reset-form" class="btn btn--primary" :disabled="busy"><spinner v-if="busy"/>{{ busy ? t('admin.resetting') : t('admin.doReset') }}</button>
        </template>
      </app-modal>
      <app-modal v-if="done" :title="t('admin.resetDone')" icon="check" tone="ok" @close="done = null">
        <p>{{ t('admin.resetDoneBody', { account: done.account }) }}</p>
        <template #actions><span class="grow"></span><button type="button" class="btn btn--primary" @click="done = null">{{ t('admin.done') }}</button></template>
      </app-modal>
    </div>`,
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true } catch {
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      let ok = false
      try { ok = document.execCommand('copy') } catch { ok = false }
      area.remove()
      return ok
    }
  }

  C.AdminInvitesView = {
    setup() {
      const loading = useLoad()
      const busy = ref(false)
      const issued = ref(null)
      const copied = ref('')
      async function issue() {
        if (busy.value) return
        busy.value = true
        issued.value = await S.api.issueInvite()
        busy.value = false
        copied.value = ''
      }
      async function copy(code) {
        if (await copyText(code)) { copied.value = code; S.toast(S.t('common.copied') + '：' + code, 'ok') }
      }
      return { loading, invites: computed(() => S.db.invitations), busy, issued, copied, issue, copy }
    },
    template: `<div class="page admin">
      <header class="page-head">
        <div><h1 class="page-title">{{ t('admin.invitesTitle') }}</h1><p class="muted">{{ t('admin.invitesLead') }}</p></div>
        <button type="button" class="btn btn--primary page-head__aside" :disabled="busy" @click="issue"><spinner v-if="busy"/><icon v-else name="plus" :size="18"/>{{ busy ? t('admin.issuing') : t('admin.issue') }}</button>
      </header>
      <div v-if="loading" class="skeletons" role="status"><i v-for="n in 3" :key="n" class="skeleton skeleton--row"></i></div>
      <div v-else-if="!invites.length" class="empty sheet"><icon name="ticket" :size="28"/><p>{{ t('admin.noInvites') }}</p></div>
      <ul v-else class="invites">
        <li v-for="inv in invites" :key="inv.code" class="invite sheet" :class="{ 'is-used': inv.usedBy }">
          <code class="invite__code">{{ inv.code }}</code>
          <span class="invite__meta"><small class="muted">{{ t('admin.issuedAt') }}</small>{{ fmtDate(inv.createdAt, true) }}</span>
          <span class="status" :class="inv.usedBy ? 'status--muted' : 'status--ready'">{{ inv.usedBy ? t('admin.usedBy', { account: inv.usedBy }) : t('admin.unused') }}</span>
          <button v-if="!inv.usedBy" type="button" class="btn btn--small btn--ghost" @click="copy(inv.code)"><icon :name="copied === inv.code ? 'check' : 'copy'" :size="16"/>{{ copied === inv.code ? t('common.copied') : t('common.copy') }}</button>
          <span v-else></span>
        </li>
      </ul>
      <app-modal v-if="issued" :title="t('admin.issued')" icon="ticket" tone="ok" @close="issued = null">
        <p class="muted">{{ t('admin.issuedBody') }}</p>
        <p class="issued-code"><code>{{ issued.code }}</code></p>
        <template #actions><span class="grow"></span>
          <button type="button" class="btn btn--quiet" @click="issued = null">{{ t('common.close') }}</button>
          <button type="button" class="btn btn--primary" @click="copy(issued.code)"><icon :name="copied === issued.code ? 'check' : 'copy'" :size="18"/>{{ copied === issued.code ? t('common.copied') : t('common.copy') }}</button>
        </template>
      </app-modal>
    </div>`,
  }

  C.AdminFeedbackView = {
    setup() {
      const loading = useLoad()
      const page = ref(1)
      const per = 5
      const list = computed(() => [...S.db.feedback].sort((a, b) => b.at - a.at))
      const pages = computed(() => Math.max(1, Math.ceil(list.value.length / per)))
      const slice = computed(() => list.value.slice((page.value - 1) * per, page.value * per))
      const open = ref(null)
      return { loading, page, pages, slice, open, total: computed(() => list.value.length) }
    },
    template: `<div class="page admin">
      <header class="page-head"><div><h1 class="page-title">{{ t('admin.fbTitle') }}</h1><p class="muted">{{ t('admin.fbLead') }}</p></div></header>
      <div v-if="loading" class="skeletons" role="status"><i v-for="n in 3" :key="n" class="skeleton skeleton--row"></i></div>
      <div v-else-if="!total" class="empty sheet"><icon name="inbox" :size="28"/><p>{{ t('admin.noFb') }}</p></div>
      <template v-else>
        <ul class="fb-list">
          <li v-for="fb in slice" :key="fb.id" class="fb sheet sheet--lined">
            <p class="fb__meta"><span class="avatar" aria-hidden="true">{{ fb.account.slice(0, 1).toUpperCase() }}</span><b>{{ fb.account }}</b><span class="muted small">{{ fmtDate(fb.at, true) }}</span></p>
            <p class="fb__body">{{ D(fb.body) }}</p>
            <button type="button" class="btn btn--small btn--quiet" @click="open = fb">{{ t('admin.open') }}<icon name="right" :size="16"/></button>
          </li>
        </ul>
        <nav class="pager" :aria-label="t('admin.page', { a: page, b: pages })">
          <button type="button" class="btn btn--small btn--ghost" :disabled="page <= 1" @click="page--"><icon name="left" :size="16"/>{{ t('admin.prev') }}</button>
          <span class="muted small" aria-live="polite">{{ t('admin.page', { a: page, b: pages }) }}</span>
          <button type="button" class="btn btn--small btn--ghost" :disabled="page >= pages" @click="page++">{{ t('admin.nextPage') }}<icon name="right" :size="16"/></button>
        </nav>
      </template>
      <app-modal v-if="open" :title="open.account" icon="message" @close="open = null">
        <p class="muted small">{{ fmtDate(open.at, true) }}</p>
        <p class="fb__full">{{ D(open.body) }}</p>
        <template #actions><span class="grow"></span><button type="button" class="btn btn--primary" @click="open = null">{{ t('common.close') }}</button></template>
      </app-modal>
    </div>`,
  }
})()
