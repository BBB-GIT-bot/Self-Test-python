<script setup lang="ts">
import { computed, ref } from 'vue'
import ActionDialog from '../accounts/ActionDialog.vue'
import PasswordField from '../accounts/PasswordField.vue'
import { api, message, RequestError, type User } from '../accounts/api'
import { useList } from '../accounts/useList'

interface AdminUser extends User {
  accountStatus: 'ACTIVE' | 'DELETED'
  deletedAt: string | null
  deletionPending: boolean
}

type AccountDeletion = Pick<AdminUser, 'id'> & { accountStatus: 'DELETED'; deletedAt: string }

const { items: users, loading, error, reload } = useList<AdminUser>('/admin/users')
const hasLearners = computed(() => users.value.some(user => user.role === 'USER'))
const target = ref<User | null>(null)
const temporaryPassword = ref('')
const pending = ref(false)
const completed = ref(false)
const actionError = ref('')
let lastRequest: { password: string; key: string } | null = null
const deleteTarget = ref<AdminUser | null>(null)
const deletePending = ref(false)
const deleteError = ref('')
const deleteNeedsRetry = ref(false)
const deleteSuccess = ref(false)

function openDeletion(user: AdminUser) {
  deleteTarget.value = user
  deleteNeedsRetry.value = user.deletionPending
  deleteError.value = ''
  deleteSuccess.value = false
}

function showDeleted(id: string, pending: boolean, deletedAt?: string) {
  users.value = users.value.map(user => user.id === id ? {
    ...user, accountStatus: 'DELETED', deletionPending: pending, deletedAt: deletedAt ?? user.deletedAt,
  } : user)
}

async function deleteAccount() {
  if (deletePending.value || !deleteTarget.value) return
  const id = deleteTarget.value.id
  deletePending.value = true
  deleteError.value = ''
  try {
    const deletion = await api<AccountDeletion>(`/admin/users/${id}`, { method: 'DELETE' })
    showDeleted(deletion.id, false, deletion.deletedAt)
    deleteSuccess.value = true
    deleteTarget.value = null
  } catch (failure) {
    if (failure instanceof RequestError && failure.problem.code === 'DELETE_PENDING_PERSISTENCE') {
      deleteNeedsRetry.value = true
      showDeleted(id, true)
    }
    deleteError.value = message(failure)
  } finally {
    deletePending.value = false
  }
}

function open(user: User) {
  target.value = user
  temporaryPassword.value = ''
  lastRequest = null
  completed.value = false
  actionError.value = ''
}

function close() {
  target.value = null
  temporaryPassword.value = ''
  lastRequest = null
}

async function reset() {
  if (pending.value || !target.value) return
  const password = temporaryPassword.value
  if (lastRequest?.password !== password) lastRequest = { password, key: crypto.randomUUID() }
  pending.value = true
  actionError.value = ''
  try {
    await api(`/admin/users/${target.value.id}/reset-password`, {
      write: true, key: lastRequest.key, body: { temporaryPassword: password },
    })
    completed.value = true
    void reload()
  } catch (failure) {
    if (failure instanceof RequestError && failure.problem.code === 'ACCOUNT_DELETED') void reload()
    actionError.value = message(failure)
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <section class="panel">
    <h1>账号管理</h1>
    <p>查看受邀账号，重置密码或删除普通账号。</p>
    <div v-if="deleteSuccess" class="notice" role="status">
      <strong>账号已删除</strong>
      <div>该账号的登录资格已取消，其历史记录仍保留。</div>
    </div>
    <p v-if="loading" role="status">正在读取账号…</p>
    <div v-else-if="error" role="alert">
      <p class="error">{{ error }}</p><button type="button" @click="reload">重新加载</button>
    </div>
    <template v-else>
      <div v-if="!hasLearners">
        <p>还没有受邀账号。</p><RouterLink to="/admin/invitations">前往邀请码</RouterLink>
      </div>
      <ul class="records">
        <li v-for="user in users" :key="user.id">
          <div>
            <strong>{{ user.account }}</strong>
            <div v-if="user.role === 'ADMIN'" class="muted">管理员 · 受保护</div>
            <div v-else-if="user.accountStatus === 'DELETED'">
              <span class="deleted-status">已删除</span>
              <time v-if="user.deletedAt" class="muted" :datetime="user.deletedAt">
                {{ new Date(user.deletedAt).toLocaleString('zh-CN') }} 删除
              </time>
            </div>
            <div v-else class="muted">{{ user.mustChangePassword ? '下次登录需改密' : '已开通' }}</div>
          </div>
          <div v-if="user.role === 'USER'" class="account-actions">
            <button type="button" class="secondary" :disabled="user.accountStatus === 'DELETED'" @click="open(user)">重置密码</button>
            <button type="button" class="secondary delete-account" :disabled="user.accountStatus === 'DELETED'"
              @click="openDeletion(user)">删除账号</button>
            <button v-if="user.deletionPending" type="button" class="secondary" @click="openDeletion(user)">补写删除记录</button>
          </div>
        </li>
      </ul>
    </template>

    <ActionDialog v-if="deleteTarget" :title="deleteNeedsRetry ? '补写删除记录' : `删除 ${deleteTarget.account}？`"
      :busy="deletePending" @close="deleteTarget = null">
      <form @submit.prevent="deleteAccount">
        <p v-if="deleteNeedsRetry">账号已停用。重试将保存本次删除的原记录。</p>
        <p v-else>删除后，{{ deleteTarget.account }} 将永久失去登录资格，并退出所有设备和标签页。已有学习数据、文件和反馈仍会保留。</p>
        <p class="delete-target"><small>目标账号</small><br><strong>{{ deleteTarget.account }}</strong></p>
        <p v-if="deleteError" class="error" role="alert">{{ deleteError }}</p>
        <div class="actions">
          <button type="button" class="secondary" :disabled="deletePending" @click="deleteTarget = null">取消</button>
          <button type="submit" class="confirm-deletion" :disabled="deletePending">
            {{ deletePending ? '处理中…' : deleteNeedsRetry ? '重试补写' : '确认删除' }}
          </button>
        </div>
      </form>
    </ActionDialog>

    <ActionDialog v-if="target" :title="completed ? '密码已重置' : `重置 ${target.account} 的密码`"
      :busy="pending" @close="close">
      <form v-if="!completed" @submit.prevent="reset">
        <p>用户下一次登录必须修改密码。</p>
        <PasswordField v-model="temporaryPassword" label="临时密码" :readonly="pending" />
        <small>至少 6 位，包含至少两类字符。</small>
        <p v-if="actionError" class="error" role="alert">{{ actionError }}</p>
        <div class="actions">
          <button type="button" class="secondary" :disabled="pending" @click="close">取消</button>
          <button type="submit" :disabled="pending">{{ pending ? '重置中…' : '确认重置' }}</button>
        </div>
      </form>
      <template v-else>
        <p role="status">请将临时密码交给该用户。用户下次登录必须改密。</p>
        <PasswordField :key="target.id + '-result'" v-model="temporaryPassword" label="临时密码" readonly />
        <div class="actions"><button type="button" @click="close">完成</button></div>
      </template>
    </ActionDialog>
  </section>
</template>

<style scoped>
.account-actions { display: flex; flex-wrap: wrap; gap: .45rem; }
.delete-account:not(:disabled), .deleted-status { color: var(--err); }
.deleted-status { margin-inline-end: .55rem; font-weight: 600; }
.delete-target { background: var(--paper); border: 1px solid var(--rule); padding: .6rem; overflow-wrap: anywhere; }
.confirm-deletion:not(:disabled) { background: var(--err); border-color: var(--err); color: var(--paper); }
</style>
