<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { api, message } from '../accounts/api'
import ActionDialog from '../accounts/ActionDialog.vue'
import FeedbackContent from '../accounts/FeedbackContent.vue'
import { applyWithdrawal, normalizeFeedbackText, type FeedbackPage, type FeedbackRecord, type FeedbackWithdrawal } from '../accounts/feedback'

const limit = 2000
const text = ref('')
const pending = ref(false)
const sent = ref(false)
const error = ref('')
const content = computed(() => normalizeFeedbackText(text.value))
const length = computed(() => [...content.value].length)
const history = ref<FeedbackPage<FeedbackRecord>>()
const historyHeading = ref<HTMLElement>()
const route = useRoute()
const historyLoading = ref(true)
const historyError = ref('')
const withdrawTarget = ref<string>()
const withdrawing = ref(false)
const withdrawError = ref('')
const knownWithdrawals = new Map<string, FeedbackWithdrawal>()
const pageCount = computed(() => history.value ? Math.max(1, Math.ceil(history.value.total / history.value.pageSize)) : 1)
let submission: { content: string; key: string } | undefined
let requestedPage = 1
let requestNumber = 0

async function loadHistory(page = requestedPage) {
  const request = ++requestNumber
  requestedPage = page
  historyLoading.value = true
  historyError.value = ''
  try {
    const response = await api<FeedbackPage<FeedbackRecord>>(`/feedback?page=${page}`)
    if (request === requestNumber) history.value = { ...response, items: response.items.map(confirmedState) }
  } catch (failure) {
    if (request === requestNumber) historyError.value = message(failure)
  } finally {
    if (request === requestNumber) historyLoading.value = false
  }
}

function confirmedState(entry: FeedbackRecord) {
  const withdrawal = knownWithdrawals.get(entry.id)
  return withdrawal && entry.status === 'SUBMITTED' ? applyWithdrawal(entry, withdrawal) : entry
}

function openWithdrawal(id: string) {
  withdrawError.value = ''
  withdrawTarget.value = id
}

async function withdraw() {
  if (withdrawing.value || !withdrawTarget.value) return
  const id = withdrawTarget.value
  withdrawing.value = true
  withdrawError.value = ''
  try {
    const receipt = await api<FeedbackWithdrawal>(`/feedback/${id}/withdraw`, { write: true })
    knownWithdrawals.set(receipt.id, receipt)
    if (history.value) history.value = { ...history.value, items: history.value.items.map(confirmedState) }
    withdrawTarget.value = undefined
  } catch (failure) {
    withdrawError.value = message(failure)
  } finally {
    withdrawing.value = false
  }
}

onMounted(() => {
  void loadHistory()
  if (route.hash === '#feedback-history-title') historyHeading.value?.focus()
})

function edit() {
  sent.value = false
  error.value = ''
}

async function submit() {
  if (pending.value || length.value === 0 || length.value > limit) return
  if (submission?.content !== content.value) {
    submission = { content: content.value, key: crypto.randomUUID() }
  }
  pending.value = true
  edit()
  try {
    await api('/feedback', { write: true, key: submission.key, body: { content: submission.content } })
    text.value = ''
    submission = undefined
    sent.value = true
    void loadHistory(1)
  } catch (failure) {
    error.value = message(failure)
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <section class="panel">
    <h1>用户反馈</h1>
    <p>提交使用中的问题或建议。</p>
    <p v-if="sent" class="notice" role="status">已提交</p>
    <form class="chat-form" @submit.prevent="submit">
      <label for="feedback-content">反馈正文</label>
      <textarea id="feedback-content" v-model="text" rows="6" placeholder="请输入问题或建议"
        aria-describedby="feedback-length" :aria-invalid="length > limit" :readonly="pending" @input="edit"></textarea>
      <small id="feedback-length" :class="{ error: length > limit }">
        {{ length }} / {{ limit }}<template v-if="length > limit">，请缩短正文。</template>
      </small>
      <p v-if="error" class="error" role="alert">{{ error }} 正文已保留，可以重试提交。</p>
      <div class="actions">
        <button type="submit" :disabled="pending || length === 0 || length > limit">
          {{ pending ? '正在提交…' : error ? '重试提交' : '提交反馈' }}
        </button>
      </div>
    </form>
  </section>

  <section class="panel" aria-labelledby="feedback-history-title">
    <h2 id="feedback-history-title" ref="historyHeading" tabindex="-1">我的反馈</h2>
    <p v-if="historyLoading" role="status">正在读取反馈…</p>
    <div v-else-if="historyError">
      <p class="error" role="alert">{{ historyError }}</p>
      <button type="button" class="secondary" @click="loadHistory()">重新加载</button>
    </div>
    <div v-else-if="history">
      <p v-if="history.items.length === 0">暂无已提交的反馈</p>
      <ul v-else class="records">
        <li v-for="entry in history.items" :key="entry.id" class="feedback-row">
          <div class="feedback-entry">
            <FeedbackContent :entry="entry" />
          </div>
          <button v-if="entry.status === 'SUBMITTED'" type="button" class="secondary withdraw-button"
            @click="openWithdrawal(entry.id)">撤回</button>
        </li>
      </ul>
      <nav v-if="pageCount > 1" class="actions" aria-label="我的反馈分页">
        <button type="button" class="secondary" :disabled="history.page <= 1" @click="loadHistory(history.page - 1)">上一页</button>
        <span>第 {{ history.page }} / {{ pageCount }} 页</span>
        <button type="button" class="secondary" :disabled="history.page >= pageCount" @click="loadHistory(history.page + 1)">下一页</button>
      </nav>
    </div>
  </section>

  <ActionDialog v-if="withdrawTarget" title="撤回这条反馈？" :busy="withdrawing" @close="withdrawTarget = undefined">
    <form @submit.prevent="withdraw">
      <p>撤回后，正文将在「我的反馈」和管理员的反馈记录中隐藏。原提交时间仍会保留。</p>
      <p v-if="withdrawError" class="error" role="alert">{{ withdrawError }}</p>
      <div class="actions">
        <button type="button" class="secondary" :disabled="withdrawing" @click="withdrawTarget = undefined">取消</button>
        <button type="submit" :disabled="withdrawing">{{ withdrawing ? '正在撤回…' : withdrawError ? '重试撤回' : '确认撤回' }}</button>
      </div>
    </form>
  </ActionDialog>
</template>

<style scoped>
.feedback-row > .feedback-entry { min-width: 0; flex: 1 1 14rem; width: auto; }
.withdraw-button { margin-inline-start: auto; }
</style>
