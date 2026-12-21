<script setup lang="ts">
import { nextTick, onMounted, shallowRef } from 'vue'
import ActionDialog from '../accounts/ActionDialog.vue'
import AttemptReview from './AttemptReview.vue'
import QuestionContent from './QuestionContent.vue'
import type { ResultItem, RoundResult } from './roundView'

defineProps<{ result: RoundResult; testId: string }>()
const detail = shallowRef<ResultItem>()
const heading = shallowRef<HTMLHeadingElement>()
const percentage = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })
onMounted(() => heading.value?.focus())

let detailTrigger: HTMLButtonElement | undefined

function openDetail(item: ResultItem, event: MouseEvent) {
  detailTrigger = event.currentTarget as HTMLButtonElement
  detail.value = item
}

function closeDetail() {
  detail.value = undefined
  void nextTick(() => detailTrigger?.focus({ preventScroll: true }))
}
</script>

<template>
  <section class="round-score" aria-labelledby="score-heading">
    <h2 id="score-heading" ref="heading" tabindex="-1">本轮成绩</h2>
    <p v-if="result.practicePurpose === 'SCHEDULED'" class="muted">今日复习</p>
    <dl class="score-summary">
      <div><dt>答对题数</dt><dd>{{ result.correctCount }} / {{ result.questionCount }}</dd></div>
      <div><dt>正确率</dt><dd>{{ percentage.format(result.accuracy) }}</dd></div>
      <div><dt>完成进度</dt><dd>{{ result.answeredCount }} / {{ result.questionCount }}</dd></div>
    </dl>
    <slot />
    <h3>成绩明细</h3>
    <ol class="records score-records" aria-label="成绩明细">
      <li v-for="item in result.items" :key="item.question.itemId">
        <div>
          <strong>第 {{ item.question.position }} 题</strong>
          <span :class="['score-outcome', item.attempt.correct ? 'success-text' : 'error']">
            {{ item.attempt.correct ? '答对' : item.attempt.status === 'TIMED_OUT' ? '超时未答' : '答错' }}
          </span>
        </div>
        <button type="button" class="secondary" @click="openDetail(item, $event)">查看解析</button>
      </li>
    </ol>
  </section>
  <ActionDialog v-if="detail" :title="`第 ${detail.question.position} 题解析`" @close="closeDetail">
    <QuestionContent :question="detail.question" read-only />
    <AttemptReview :attempt="detail.attempt" :test-id="testId" :question-id="detail.question.questionId" />
    <div class="actions"><button type="button" @click="closeDetail">关闭</button></div>
  </ActionDialog>
</template>
