<script setup lang="ts">
import { onMounted, onUnmounted, ref, shallowRef } from 'vue'
import ActionDialog from '../accounts/ActionDialog.vue'
import { api, message, RequestError, session, sessionExpired } from '../accounts/api'
import type { CleanupJob, TestSummary } from './types'

const props = defineProps<{ reload: () => Promise<void>; refreshQuota: () => Promise<unknown> }>()
const items = defineModel<TestSummary[]>({ required: true })
const selected = shallowRef<TestSummary>()
const submitting = ref<string>()
const error = ref('')
const notice = ref('')
const storageKey = `staudy:test-deletions:${session.value?.user?.id}`
type Deletion = { testId: string; jobId?: string }
const deletions = shallowRef<Deletion[]>(readDeletions())
const jobs = ref<Record<string, CleanupJob>>({})
let alive = true
let timer: ReturnType<typeof setTimeout> | undefined

function readDeletions(): Deletion[] {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    if (Array.isArray(saved)) return saved.filter(item => typeof item?.testId === 'string')
  } catch { /* Browser storage can be unavailable. */ }
  return []
}

function save(records: Deletion[]) {
  deletions.value = records
  try { localStorage.setItem(storageKey, JSON.stringify(records)) } catch { /* The current page state still works. */ }
}

function select(item: TestSummary) {
  error.value = ''
  selected.value = item
}
defineExpose({ select })

async function remove(testId: string) {
  if (submitting.value) return
  submitting.value = testId
  error.value = ''
  notice.value = ''
  const others = () => deletions.value.filter(entry => entry.testId !== testId)
  const prior = deletions.value.find(entry => entry.testId === testId)
  save([...others(), prior ?? { testId }])
  const previous = items.value
  items.value = previous.filter(item => item.id !== testId)
  try {
    const result = await api<{ jobId: string }>(`/tests/${testId}`, { method: 'DELETE' })
    save([...others(), { testId, jobId: result.jobId }])
    selected.value = undefined
    await props.reload()
  } catch (failure) {
    const rejected = failure instanceof RequestError && failure.status < 500
    if (!rejected) {
      save([...others(), { testId }])
      selected.value = undefined
      await props.reload()
    } else if (failure.status === 404) {
      save(others())
      selected.value = undefined
      await props.reload()
    } else {
      if (!prior) save(others())
      items.value = previous
    }
    error.value = message(failure)
  } finally {
    submitting.value = undefined
  }
}

async function poll() {
  if (sessionExpired.value) return
  for (const operation of deletions.value) {
    const { jobId, testId } = operation
    if (!alive || !jobId) continue
    try {
      const job = await api<CleanupJob>(`/jobs/${jobId}`)
      if (!alive || !deletions.value.includes(operation)) continue
      jobs.value[testId] = job
      if (job.status === 'SUCCEEDED') {
        await props.refreshQuota()
        if (!alive) return
        save(deletions.value.filter(entry => entry !== operation))
        delete jobs.value[testId]
        notice.value = '测试清理完成，容量已更新。'
      }
    } catch (failure) {
      if (!alive) return
      if (failure instanceof RequestError && failure.status === 404) {
        save(deletions.value.filter(entry => entry !== operation))
      } else {
        error.value = message(failure)
      }
    }
  }
  if (alive && !sessionExpired.value) timer = setTimeout(poll, 850)
}

onMounted(poll)
onUnmounted(() => { alive = false; clearTimeout(timer) })
</script>

<template>
  <p v-if="notice" role="status">{{ notice }}</p>
  <p v-if="error && !selected" class="error" role="alert">{{ error }}</p>
  <ul v-if="deletions.length && !selected" class="records" aria-label="测试删除状态">
    <li v-for="operation in deletions" :key="operation.testId">
      <p v-if="jobs[operation.testId]?.status === 'FAILED'" class="error" role="alert">
        {{ jobs[operation.testId]?.failure?.message ?? '测试清理失败。' }} 系统将重试清理。
      </p>
      <p v-else-if="jobs[operation.testId]?.status === 'RUNNING'" role="status">正在清理测试…</p>
      <p v-else-if="operation.jobId" role="status">删除已受理，等待清理…</p>
      <template v-else>
        <p role="status">删除尚未确认，可重试原请求。</p>
        <button type="button" :disabled="!!submitting" @click="remove(operation.testId)">
          {{ submitting === operation.testId ? '删除中…' : '重试删除' }}
        </button>
      </template>
    </li>
  </ul>
  <ActionDialog v-if="selected" title="删除测试" :busy="!!submitting" @close="selected = undefined">
    <p>确定删除「{{ selected.name }}」？相关资料、题目、答题进度、成绩、错题和追问都会被清理。</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div class="actions">
      <button type="button" autofocus :disabled="!!submitting" @click="selected = undefined">取消</button>
      <button type="button" :disabled="!!submitting" @click="remove(selected.id)">
        {{ submitting ? '删除中…' : '确认删除' }}
      </button>
    </div>
  </ActionDialog>
</template>
