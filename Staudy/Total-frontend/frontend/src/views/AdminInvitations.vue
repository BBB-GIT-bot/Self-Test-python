<script setup lang="ts">
import { ref } from 'vue'
import ActionDialog from '../accounts/ActionDialog.vue'
import { api, message, type Invitation } from '../accounts/api'
import { useList } from '../accounts/useList'

const { items, loading, error, reload } = useList<Invitation>('/admin/invitations')
const dialog = ref(false)
const pending = ref(false)
const actionError = ref('')
const code = ref('')
const copied = ref(false)
const action = ref<'issue' | 'copy'>('issue')
let requestKey = ''

async function issue() {
  if (pending.value) return
  requestKey ||= crypto.randomUUID()
  dialog.value = true
  action.value = 'issue'
  pending.value = true
  actionError.value = ''
  try {
    const result = await api<{ invitation: Invitation; code: string }>('/admin/invitations', {
      write: true, key: requestKey,
    })
    code.value = result.code
    void reload()
  } catch (failure) {
    actionError.value = message(failure)
  } finally {
    pending.value = false
  }
}

async function copyCode() {
  try {
    await navigator.clipboard.writeText(code.value)
    copied.value = true
    actionError.value = ''
  } catch {
    actionError.value = '无法写入剪贴板，请手动复制显示的邀请码。'
  }
}

async function copySaved(id: string) {
  if (pending.value) return
  action.value = 'copy'
  dialog.value = true
  pending.value = true
  try {
    code.value = (await api<{ code: string }>(`/admin/invitations/${id}/code`)).code
    await copyCode()
  } catch (failure) {
    actionError.value = message(failure)
    void reload()
  } finally {
    pending.value = false
  }
}

function close() {
  dialog.value = false
  requestKey = ''
  code.value = ''
  copied.value = false
  actionError.value = ''
}

function timestamp(value: string) {
  return new Date(value).toLocaleString('zh-CN')
}
</script>

<template>
  <section class="panel">
    <div class="section-heading">
      <div><h1>邀请码</h1><p>生成一次性邀请码，由管理员发放。</p></div>
      <button type="button" :disabled="pending" @click="issue">生成邀请码</button>
    </div>
    <p v-if="loading" role="status">正在读取邀请码…</p>
    <div v-else-if="error" role="alert">
      <p class="error">{{ error }}</p><button type="button" @click="reload">重新加载</button>
    </div>
    <p v-else-if="items.length === 0">还没有邀请码。</p>
    <ul v-else class="records" aria-label="邀请码记录">
      <li v-for="item in items" :key="item.id">
        <div>
          <strong>{{ item.status === 'USED' ? '已使用' : '未使用' }}</strong>
          <div class="muted">生成于 {{ timestamp(item.createdAt) }}</div>
          <div v-if="item.usedByAccount">已关联账号 {{ item.usedByAccount }}</div>
        </div>
        <button v-if="item.status === 'UNUSED'" type="button" class="secondary" :disabled="pending"
          @click="copySaved(item.id)">复制邀请码</button>
      </li>
    </ul>
    <ActionDialog v-if="dialog" :busy="pending" @close="close"
      :title="action === 'copy' ? '复制邀请码' : pending ? '正在生成邀请码' : code ? '邀请码已生成' : '邀请码生成失败'">
      <p v-if="pending" role="status">{{ action === 'issue' ? '生成中…' : '正在读取邀请码…' }}</p>
      <template v-if="code">
        <label for="invitation-code">邀请码</label>
        <input id="invitation-code" :value="code" readonly>
        <p v-if="copied" class="notice" role="status">已复制。</p>
      </template>
      <p v-if="actionError" class="error" role="alert">{{ actionError }}</p>
      <div class="actions">
        <button type="button" class="secondary" :disabled="pending" @click="close">关闭</button>
        <button v-if="code" type="button" :disabled="pending" @click="copyCode">复制邀请码</button>
        <button v-else-if="!pending && action === 'issue'" type="button" @click="issue">重试生成</button>
      </div>
    </ActionDialog>
  </section>
</template>
