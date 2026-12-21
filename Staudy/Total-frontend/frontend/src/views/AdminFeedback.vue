<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api, message } from '../accounts/api'
import FeedbackContent from '../accounts/FeedbackContent.vue'
import type { AdminFeedbackRecord, FeedbackPage } from '../accounts/feedback'

const listing = ref<FeedbackPage<AdminFeedbackRecord>>()
const target = ref<string>()
const detail = ref<AdminFeedbackRecord>()
const loading = ref(true)
const error = ref('')
const pages = computed(() => listing.value ? Math.max(1, Math.ceil(listing.value.total / listing.value.pageSize)) : 1)
let requestedPage = 1

async function load(page = requestedPage) {
  requestedPage = page
  loading.value = true
  error.value = ''
  try {
    listing.value = await api<FeedbackPage<AdminFeedbackRecord>>(`/admin/feedback?page=${page}`)
  } catch (failure) {
    error.value = message(failure)
  } finally {
    loading.value = false
  }
}

async function open(id: string) {
  target.value = id
  detail.value = undefined
  loading.value = true
  error.value = ''
  try {
    detail.value = await api<AdminFeedbackRecord>(`/admin/feedback/${id}`)
  } catch (failure) {
    error.value = message(failure)
  } finally {
    loading.value = false
  }
}

function back() {
  target.value = undefined
  void load()
}

function reload() {
  if (target.value) return open(target.value)
  return load()
}

onMounted(() => load())
</script>

<template>
  <section class="panel">
    <h1>用户反馈</h1>
    <p>{{ target ? '查看反馈正文。' : '按提交时间从新到旧查看。' }}</p>
    <p v-if="loading" role="status">正在读取反馈…</p>
    <div v-else-if="error" role="alert">
      <p class="error">{{ error }}</p>
      <div class="actions">
        <button type="button" @click="reload">重新加载</button>
        <button v-if="target" type="button" class="secondary" @click="back">返回反馈列表</button>
      </div>
    </div>
    <template v-else-if="target && detail">
      <h2>{{ detail.account }}</h2>
      <FeedbackContent :entry="detail" admin />
      <button type="button" class="secondary" @click="back">返回反馈列表</button>
    </template>
    <template v-else-if="listing">
      <p v-if="listing.items.length === 0">暂无用户反馈</p>
      <ul v-else class="records">
        <li v-for="entry in listing.items" :key="entry.id">
          <div class="feedback-summary">
            <strong>{{ entry.account }}</strong>
            <FeedbackContent :entry="entry" admin preview />
          </div>
          <button type="button" class="secondary" @click="open(entry.id)">查看详情</button>
        </li>
      </ul>
      <nav v-if="pages > 1 || listing.page > 1" class="actions" aria-label="反馈分页">
        <button type="button" class="secondary" :disabled="listing.page <= 1" @click="load(listing.page - 1)">上一页</button>
        <span>第 {{ listing.page }} / {{ pages }} 页</span>
        <button type="button" class="secondary" :disabled="listing.page >= pages" @click="load(listing.page + 1)">下一页</button>
      </nav>
    </template>
  </section>
</template>

<style scoped>
.feedback-summary { flex: 1 1 16rem; }
</style>
