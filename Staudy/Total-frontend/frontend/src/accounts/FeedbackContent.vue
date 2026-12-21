<script setup lang="ts">
import { computed } from 'vue'
import { reportCategories, withdrawnFeedbackContent, type FeedbackRecord } from './feedback'

const props = defineProps<{ entry: FeedbackRecord; admin?: boolean; preview?: boolean }>()
const body = computed(() => {
  if (props.entry.status === 'WITHDRAWN') return withdrawnFeedbackContent
  const report = props.entry.questionReport
  return report ? report.description ?? '说明未填写' : props.entry.content
})
</script>

<template>
  <div class="feedback-times muted">
    <span v-if="entry.status === 'WITHDRAWN'" class="feedback-withdrawn">
      {{ admin ? '已取消（用户撤回）' : '已撤回' }}
    </span>
    <span>提交于 <time :datetime="entry.createdAt">{{ new Date(entry.createdAt).toLocaleString() }}</time></span>
    <span v-if="entry.withdrawnAt">
      撤回于 <time :datetime="entry.withdrawnAt">{{ new Date(entry.withdrawnAt).toLocaleString() }}</time>
    </span>
  </div>
  <template v-if="entry.questionReport">
    <p class="report-kind"><strong>题目报告 · {{ reportCategories[entry.questionReport.category] }}</strong></p>
    <p class="muted report-location">
      {{ entry.questionReport.originalRoundNo === null ? '原普通轮号未记录' : '原普通轮第 ' + entry.questionReport.originalRoundNo + ' 轮' }}
      · 第 {{ entry.questionReport.originalPosition }} 题
    </p>
    <p v-if="admin" class="muted report-location">题目编号 {{ entry.questionReport.questionId }}</p>
    <p v-if="entry.questionReport.resourceState === 'DELETED'" class="muted report-location">原测试已删除</p>
  </template>
  <p class="feedback-content" :class="{ 'feedback-preview': preview }">{{ body }}</p>
</template>

<style scoped>
.feedback-content { white-space: pre-wrap; overflow-wrap: anywhere; }
.feedback-times { display: flex; flex-wrap: wrap; align-items: baseline; gap: .25rem .75rem; font-size: .875rem; }
.feedback-withdrawn { color: var(--ink); background: var(--paper); padding: .15rem .45rem; border-radius: .3rem; font-weight: 600; }
.feedback-preview { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.report-kind { margin-bottom: .25rem; }
.report-location { margin: .25rem 0; overflow-wrap: anywhere; }
</style>
