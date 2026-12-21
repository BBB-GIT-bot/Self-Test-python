<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { accountUnavailable, api, guardedPath, message, readSession, session, sessionError, sessionExpired } from './accounts/api'
import { expiryNotice, resetSessionForLogin } from './accounts/sessionActivity'
import { clearTabEdits, tabLoginRequired } from './accounts/tabContext'
import { clearUploadPreview } from './study/uploadSelection'
import ModelConfigDialog from './study/ModelConfigDialog.vue'
import AuthNotebook from './presentation/AuthNotebook.vue'
import BrandMark from './presentation/BrandMark.vue'
import StudyIcon from './presentation/StudyIcon.vue'
import ThemeToggle from './presentation/ThemeToggle.vue'

const adminLinks = [
  { path: '/admin/users', label: '账号管理', icon: 'users' },
  { path: '/admin/invitations', label: '邀请码', icon: 'ticket' },
  { path: '/admin/feedback', label: '用户反馈', icon: 'inbox' },
] as const
const learnerLinks = [
  { path: '/home', label: '首页', icon: 'home' },
  { path: '/new-test', label: '新建测试', icon: 'plus' },
  { path: '/learning', label: '继续学习', icon: 'book' },
  { path: '/storage', label: '存储', icon: 'storage' },
  { path: '/feedback', label: '用户反馈', icon: 'message' },
] as const

const route = useRoute()
const router = useRouter()
const logoutPending = ref(false)
const logoutError = ref('')
const modelSettings = ref(false)
const user = computed(() => session.value?.user ?? null)
const accountId = computed(() => user.value?.id)
const admin = computed(() => user.value?.role === 'ADMIN' && !user.value.mustChangePassword)
const learner = computed(() => user.value?.role === 'USER' && !user.value.mustChangePassword)
const environment = computed(() => route.path === '/environment')
const guestPage = computed(() => route.path === '/login' || route.path === '/register')
const canRenderRoute = computed(() => guestPage.value || guardedPath(route.path, user.value) === route.path)
const authLayout = computed(() => guestPage.value || (!admin.value && !learner.value))
const links = computed(() => admin.value ? adminLinks : learnerLinks)

watch(user, (current) => {
  if (!route.matched.length) return
  if (current && (route.path === '/login' || route.path === '/register')) return
  const target = guardedPath(route.path, current)
  if (target !== route.path) void router.replace(target)
})
watch([() => route.path, () => user.value?.id], () => { modelSettings.value = false })
watch(accountId, (current, previous) => {
  if (previous && previous !== current) {
    clearTabEdits()
    clearUploadPreview(previous)
    logoutError.value = ''
  }
}, { flush: 'sync' })

async function reload() {
  try {
    const current = await readSession()
    const target = guardedPath(route.path, current.user)
    if (target !== route.path) await router.replace(target)
  } catch {
    // A failed refresh remains visible with a retry button.
  }
}

async function logout() {
  logoutPending.value = true
  logoutError.value = ''
  try {
    await api('/auth/logout', { write: true })
    await resetSessionForLogin()
    await router.replace('/login')
  } catch (failure) {
    logoutError.value = message(failure)
  } finally {
    logoutPending.value = false
  }
}
</script>

<template>
  <RouterView v-if="environment" />
  <div v-else :class="authLayout ? 'auth' : 'shell'">
    <a class="skip-link" href="#main">跳转到正文</a>
    <AuthNotebook v-if="authLayout" />
    <header v-else class="rail">
      <RouterLink :to="admin ? '/admin/users' : '/home'" class="rail__brand" aria-label="学习自测">
        <BrandMark :size="34" /><span><b>Staudy</b><small>学习自测</small></span>
      </RouterLink>
      <nav class="rail__nav" :aria-label="admin ? '管理员导航' : '学习导航'">
        <RouterLink v-for="entry in links" :key="entry.path" :to="entry.path" class="rail__link"
          :class="{ 'rail__link--section': route.path.startsWith(entry.path + '/') }">
          <StudyIcon :name="entry.icon" /><span>{{ entry.label }}</span>
        </RouterLink>
        <button v-if="learner" type="button" class="rail__link" @click="modelSettings = true">
          <StudyIcon name="chip" /><span>模型配置</span>
        </button>
      </nav>
      <div v-if="user" class="rail__foot">
        <ThemeToggle />
        <div class="rail__user">
          <span class="avatar" aria-hidden="true">{{ user.account.slice(0, 1).toUpperCase() }}</span>
          <span class="rail__who"><b>{{ user.account }}</b><small>{{ admin ? '管理员' : '学习者' }}</small></span>
          <button type="button" class="logout-button" :disabled="logoutPending"
            :aria-label="logoutPending ? '正在退出…' : '退出登录'" title="退出登录" @click="logout">
            <StudyIcon name="logout" :size="18" />
          </button>
        </div>
      </div>
    </header>
    <div :class="authLayout ? 'auth__panel' : 'shell__body'">
      <div v-if="authLayout" class="auth__tools">
        <div class="auth__compact-brand"><BrandMark :size="30" /><b>Staudy</b></div>
        <ThemeToggle />
        <button v-if="user" type="button" class="secondary" :disabled="logoutPending" @click="logout">
          {{ logoutPending ? '正在退出…' : '退出登录' }}
        </button>
      </div>
      <main id="main" :class="authLayout ? 'auth__form' : 'main'" tabindex="-1">
        <div :class="{ page: !authLayout }">
          <p v-if="accountUnavailable && route.path === '/login'" class="notice" role="alert">账号已被删除，无法继续使用</p>
          <p v-else-if="expiryNotice && route.path === '/login'" class="notice" role="status">{{ expiryNotice }}</p>
          <p v-else-if="tabLoginRequired && route.path === '/login'" class="notice" role="status">请在此标签页登录</p>
          <p v-if="logoutError" class="error" role="alert">{{ logoutError }}</p>
          <section v-if="sessionError" class="panel" role="alert">
            <p class="error">{{ sessionError }}</p><button type="button" @click="reload">重新加载</button>
          </section>
          <section v-else-if="!session || !route.matched.length" class="panel" role="status">正在检查登录状态…</section>
          <section v-else-if="sessionExpired && !user && !guestPage" class="panel"><button type="button">继续</button></section>
          <section v-else-if="!canRenderRoute" class="panel" role="status">正在检查登录状态…</section>
          <RouterView v-else :key="`${route.path}:${accountId ?? ''}`" />
        </div>
      </main>
    </div>
    <ModelConfigDialog v-if="modelSettings && learner && user" :account-id="user.id"
      @close="modelSettings = false" @saved="modelSettings = false" />
  </div>
</template>
