<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import PasswordField from '../accounts/PasswordField.vue'
import { accountUnavailable, api, landing, message, RequestError, setSession, type Session } from '../accounts/api'
import { locationAfterLogin } from '../accounts/sessionActivity'

const route = useRoute()
const router = useRouter()
const register = computed(() => route.path === '/register')
const change = computed(() => route.path === '/change-password')

const account = ref('')
const invitationCode = ref('')
const password = ref('')
const confirmation = ref('')
const pending = ref(false)
const error = ref('')
const errorField = ref<string | null>(null)
const remaining = ref(0)
let cooldown: ReturnType<typeof setInterval> | undefined

onBeforeUnmount(() => clearInterval(cooldown))

async function submit() {
  if (pending.value || remaining.value > 0) return
  pending.value = true
  error.value = ''
  errorField.value = null
  if (!register.value && !change.value) accountUnavailable.value = false
  try {
    if (register.value) {
      await api('/auth/register', { write: true, body: {
        invitationCode: invitationCode.value, account: account.value,
        password: password.value, passwordConfirmation: confirmation.value,
      } })
      await router.replace({ path: '/login', query: { created: '1' } })
      return
    }
    const next = change.value
      ? await api<Session>('/auth/change-password', { write: true, body: {
        newPassword: password.value, newPasswordConfirmation: confirmation.value,
      } })
      : await api<Session>('/auth/login', { write: true, body: { account: account.value, password: password.value } })
    setSession(next)
    if (next.user) await router.replace(change.value ? landing(next.user) : await locationAfterLogin(router, next.user))
  } catch (failure) {
    error.value = message(failure)
    errorField.value = failure instanceof RequestError ? failure.problem.field : null
    if (failure instanceof RequestError && failure.retryAfter > 0) {
      remaining.value = failure.retryAfter
      clearInterval(cooldown)
      cooldown = setInterval(() => {
        remaining.value--
        if (remaining.value === 0) clearInterval(cooldown)
      }, 1000)
    }
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <section class="account-card">
    <p v-if="$route.query.created === '1' && !register && !change" class="notice" role="status">
      账号创建成功，请使用新账号登录。
    </p>
    <h1 class="auth__h">{{ change ? '修改密码' : register ? '创建账号' : '登录' }}</h1>
    <p v-if="register" class="muted">填写管理员发放的一次性邀请码。</p>
    <p v-else-if="change" class="muted">首次登录或管理员重置密码后，请先设置新密码。</p>
    <p v-else class="muted">请输入账号和密码。</p>

    <form @submit.prevent="submit">
      <div v-if="register" class="field">
        <label for="invitation">邀请码</label>
        <input id="invitation" v-model="invitationCode" autocomplete="off" required>
        <small v-if="errorField === 'invitationCode'" class="error" role="alert">{{ error }}</small>
      </div>
      <div v-if="!change" class="field">
        <label for="account">账号</label>
        <input id="account" v-model="account" autocomplete="username" required>
        <small v-if="errorField === 'account'" class="error" role="alert">{{ error }}</small>
        <small v-else-if="register">至少 5 个字符，区分大小写。</small>
      </div>
      <PasswordField v-model="password" :label="change ? '新密码' : '密码'" :native-only="!change"
        :autocomplete="register || change ? 'new-password' : 'current-password'" />
      <small v-if="errorField === (change ? 'newPassword' : 'password')" class="error" role="alert">{{ error }}</small>
      <small v-else-if="register || change">至少 6 位，包含至少两类字符。</small>
      <PasswordField v-if="register || change" v-model="confirmation" :label="change ? '确认新密码' : '确认密码'"
        :native-only="register" />
      <small v-if="errorField === 'passwordConfirmation' || errorField === 'newPasswordConfirmation'"
        class="error" role="alert">{{ error }}</small>
      <p v-if="error && !errorField" class="error" role="alert">{{ error }}</p>
      <p v-if="remaining > 0" class="muted">{{ remaining }} 秒后可以重试。</p>
      <div class="actions">
        <button type="submit" :disabled="pending || remaining > 0">
          {{ change ? (pending ? '保存中…' : '保存新密码') : register ? (pending ? '创建中…' : '创建账号') : (pending ? '登录中…' : '登录') }}
        </button>
      </div>
    </form>
    <p v-if="!register && !change" class="muted small">忘记密码时，请联系管理员。</p>
    <p v-if="register" class="auth__switch">已有账号？ <RouterLink to="/login">返回登录</RouterLink></p>
    <p v-else-if="!change" class="auth__switch">有邀请码？ <RouterLink to="/register">创建账号</RouterLink></p>
  </section>
</template>
