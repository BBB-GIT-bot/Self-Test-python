<script setup lang="ts">
import RichStudyText from './RichStudyText.vue'
import QuestionDetails from './QuestionDetails.vue'
import { sourceLabel } from './questionSources'
import type { GradedAttempt } from './roundView'

defineProps<{ attempt: GradedAttempt; testId: string; questionId: string }>()
</script>

<template>
  <section class="attempt-review">
    <h3>答案与解析</h3>
    <p v-if="attempt.status === 'TIMED_OUT'">未在本题截止前提交答案。</p>
    <dl v-if="attempt.kind === 'SUBJECTIVE'" class="answer-summary">
      <div v-if="attempt.answerText !== null"><dt>你的答文</dt><dd class="saved-answer">{{ attempt.answerText }}</dd></div>
      <div v-if="attempt.referenceAnswer"><dt>参考答案</dt><dd><RichStudyText :text="attempt.referenceAnswer" /></dd></div>
      <div v-if="attempt.requiredPoints?.length"><dt>必答要点</dt><dd>
        <ul><li v-for="point in attempt.requiredPoints" :key="point">{{ point }}</li></ul>
      </dd></div>
      <div v-if="attempt.gradingReason"><dt>判分理由</dt><dd><RichStudyText :text="attempt.gradingReason" /></dd></div>
    </dl>
    <dl v-else class="answer-summary">
      <div v-if="attempt.selectedOptionIds"><dt>你的选择</dt><dd>{{ attempt.selectedOptionIds.join('、') }}</dd></div>
      <div><dt>正确答案</dt><dd>{{ attempt.correctOptionIds?.join('、') }}</dd></div>
    </dl>
    <RichStudyText :text="attempt.explanation" />
    <div v-if="attempt.sources.length" class="source-references">
      <h4>资料出处</h4>
      <ul>
        <li v-for="(source, index) in attempt.sources" :key="index">{{ sourceLabel(source) }}</li>
      </ul>
    </div>
    <QuestionDetails :key="questionId" :test-id="testId" :question-id="questionId" />
  </section>
</template>
