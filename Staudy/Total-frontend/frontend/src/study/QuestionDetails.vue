<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue'
import { api, message } from '../accounts/api'
import QuestionReportDialog from './QuestionReportDialog.vue'
import SourceExcerptContent from './SourceExcerptContent.vue'
import type { SourcePage } from './questionSources'

const props = defineProps<{ testId: string; questionId: string }>()
const path = computed(() => '/tests/' + encodeURIComponent(props.testId) + '/questions/' + encodeURIComponent(props.questionId))
const expanded = ref(false)
const loading = ref(false)
const sources = ref<SourcePage>()
const error = ref('')
const requestedPage = ref(1)
const panelId = useId()
const reportButton = ref<HTMLButtonElement>()
const reporting = ref(false)
const reported = ref(false)

async function load(page = requestedPage.value) {
  if (loading.value) return
  requestedPage.value = page
  loading.value = true
  error.value = ''
  try {
    sources.value = await api<SourcePage>(path.value + '/sources?pageSize=1&page=' + page)
  } catch (failure) {
    error.value = message(failure)
  } finally {
    loading.value = false
  }
}

function toggle() {
  expanded.value = !expanded.value
  if (expanded.value) void load()
}

function finishReport(success = false) {
  reporting.value = false
  reported.value = success
  void nextTick(() => reportButton.value?.focus({ preventScroll: true }))
}
</script>

<template>
  <div class="question-details">
    <div class="actions source-actions">
      <button type="button" class="secondary" :aria-expanded="expanded" :aria-controls="panelId" @click="toggle">
        {{ expanded ? '收起原文片段' : '查看原文片段' }}
      </button>
      <button ref="reportButton" type="button" class="secondary"
        @click="reported = false; reporting = true">报告此题</button>
    </div>
    <p v-if="reported" class="notice" role="status">
      已提交题目反馈 <RouterLink to="/feedback#feedback-history-title">查看我的反馈</RouterLink>
    </p>
    <section v-show="expanded" :id="panelId" class="source-panel" aria-label="原文片段">
      <h4>原文片段</h4>
      <p v-if="loading" role="status">正在读取原文片段…</p>
      <div v-else-if="error">
        <p class="error" role="alert">{{ error }}</p>
        <button type="button" class="secondary" @click="load()">重试加载</button>
      </div>
      <template v-else-if="sources">
        <p v-if="!sources.items.length">暂无可查看的原文片段</p>
        <SourceExcerptContent v-for="source in sources.items" :key="source.chunkId" :source="source" />
        <nav v-if="sources.total > 1" class="actions" aria-label="原文片段分页">
          <button type="button" class="secondary" :disabled="sources.page <= 1" @click="load(sources.page - 1)">上一条</button>
          <span>第 {{ sources.page }} / {{ sources.total }} 条</span>
          <button type="button" class="secondary" :disabled="sources.page >= sources.total"
            @click="load(sources.page + 1)">下一条</button>
        </nav>
      </template>
    </section>
    <QuestionReportDialog v-if="reporting" :path="path" @close="finishReport()" @submitted="finishReport(true)" />
  </div>
</template>

<style scoped>
.question-details { min-width: 0; }
.source-actions { margin: .75rem 0; }
.source-panel { min-width: 0; padding: .8rem; border: 1px solid var(--rule); border-radius: var(--r-sheet); background: var(--sheet-2); }
.source-panel h4 { margin: 0; }
@media (max-width: 560px) {
  button { min-height: 44px; }
}
</style>
