<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import ActionDialog from '../accounts/ActionDialog.vue'
import { message, sessionExpired } from '../accounts/api'
import { useList } from '../accounts/useList'
import StorageQuota from '../study/StorageQuota.vue'
import TestDeletionControls from '../study/TestDeletionControls.vue'
import { availableBytes, bytes, type TestSummary } from '../study/types'
import { useDraft } from '../study/useDraft'

const router = useRouter()
const { items, loading: testsLoading, error: testsError, reload } = useList<TestSummary>('/tests')
const { batch, draft, quota, loading, busy, error, cleanupStatus, selected, success, load, loadQuota,
  discard, submit, closeDraft } = useDraft()
const deletion = ref<InstanceType<typeof TestDeletionControls>>()
const discardDialog = ref(false)
const quotaError = ref('')
const canReturn = computed(() => quota.value && availableBytes(quota.value) > 0)
let stopped = false
let timer: ReturnType<typeof setTimeout> | undefined

async function refreshQuota() {
  try {
    await loadQuota()
    quotaError.value = ''
  } catch (failure) {
    quotaError.value = message(failure)
    throw failure
  }
}

async function pollQuota() {
  if (stopped || sessionExpired.value) return
  await refreshQuota().catch(() => undefined)
  if (!stopped && !sessionExpired.value) timer = setTimeout(pollQuota, 1200)
}

onMounted(() => { timer = setTimeout(pollQuota, 1200) })
onUnmounted(() => { stopped = true; clearTimeout(timer) })

async function confirmDiscard() {
  await discard()
  if (!draft.value) discardDialog.value = false
}

async function createFromReady() {
  await submit()
  if (success.value) {
    await closeDraft()
    await router.push('/learning')
  }
}
</script>

<template>
  <section class="panel">
    <h1>存储管理</h1>
    <StorageQuota v-if="quota" :quota="quota" />
    <p v-if="loading" role="status">正在读取上传容量和草稿…</p>
    <p v-if="quotaError || error" class="error" role="alert">{{ quotaError || error }}</p>
    <button v-if="!quota && !loading" type="button" @click="load">重新读取容量和草稿</button>
    <p v-if="cleanupStatus" class="notice" role="status">{{ cleanupStatus }}</p>

    <h2>当前草稿</h2>
    <div v-if="draft && batch?.status === 'OPEN'" class="records">
      <p>{{ draft.name }} · 占用 {{ bytes(batch.occupiedBytes) }}</p>
      <div class="actions">
        <button type="button" class="secondary" :disabled="busy" @click="discardDialog = true">放弃草稿</button>
        <button v-if="selected.length" type="button" :disabled="busy" @click="createFromReady">使用已有资料创建</button>
      </div>
    </div>
    <p v-else-if="!loading">没有可清理的当前草稿。</p>

    <h2>我的测试</h2>
    <p v-if="testsLoading" role="status">正在读取测试…</p>
    <div v-else-if="testsError" role="alert">
      <p class="error">{{ testsError }}</p>
      <button type="button" @click="reload">重新读取测试</button>
    </div>
    <p v-else-if="!items.length">还没有测试。</p>
    <ul v-else class="records" aria-label="我的测试">
      <li v-for="item in items" :key="item.id">
        <div><strong class="file-path">{{ item.name }}</strong><p>预计可释放 {{ bytes(item.releasableBytes) }}</p></div>
        <button type="button" :aria-label="`删除 ${item.name}`" @click="deletion?.select(item)">删除</button>
      </li>
    </ul>
    <TestDeletionControls ref="deletion" v-model="items" :reload="reload" :refresh-quota="refreshQuota" />

    <div class="actions">
      <RouterLink v-if="canReturn" class="button-link" to="/new-test">返回上传</RouterLink>
      <button v-else type="button" disabled>返回上传</button>
    </div>

    <ActionDialog v-if="discardDialog" title="放弃这份草稿？" :busy="busy" @close="discardDialog = false">
      <p>确认后将清理这份草稿中未提交的资料。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="actions">
        <button type="button" class="secondary" :disabled="busy" @click="discardDialog = false">取消</button>
        <button type="button" :disabled="busy" @click="confirmDiscard">确认放弃</button>
      </div>
    </ActionDialog>
  </section>
</template>
