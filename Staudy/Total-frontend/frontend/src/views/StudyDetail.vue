<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import PenMark from '../presentation/PenMark.vue'
import ActionDialog from '../accounts/ActionDialog.vue'
import { api, message, RequestError, session } from '../accounts/api'
import AttemptReview from '../study/AttemptReview.vue'
import FollowUpConversation from '../study/FollowUpConversation.vue'
import GenerationControls from '../study/GenerationControls.vue'
import NewRoundDialog from '../study/NewRoundDialog.vue'
import type { AnswerBody, NewRoundInput } from '../study/roundView'
import ModelConfigDialog from '../study/ModelConfigDialog.vue'
import ModelConsentDialog from '../study/ModelConsentDialog.vue'
import QuestionContent from '../study/QuestionContent.vue'
import RoundScore from '../study/RoundScore.vue'
import { readModelConfig, type ModelConfig, type ProviderConsent } from '../study/modelConfig'
import { reviewPath } from '../study/reviewTypes'
import { useNormalRound } from '../study/useNormalRound'
import { bytes, difficulties, displayFileName, type TestDetail } from '../study/types'

const route = useRoute()
const router = useRouter()
const testId = String(route.params.id)
const practiceId = typeof route.params.roundId === 'string' ? route.params.roundId : undefined
const scoreId = typeof route.params.scoreId === 'string' ? route.params.scoreId : undefined
const pagePath = route.path
const accountId = session.value?.user?.id ?? ''
const testPath = `/tests/${encodeURIComponent(testId)}`
const {
  round, roundError, pollError, result, resultId, resultError, resultLoading, generationFailure, generationProbeInvalid, generating,
  answering, answerRetry, advancing, correctFeedback, active, restore, loadResult, start, submitAnswer, advance, defaultDifficulty,
  answerArea, awaitingActivation, activateQuestion, remaining, timingError, requestGrade, grading,
} = useNormalRound(testId, accountId, () => route.path === pagePath && session.value?.user?.id === accountId, practiceId, scoreId)
const detail = shallowRef<TestDetail>()
const loading = ref(true)
const error = ref('')
const missing = ref(false)
const generationError = ref('')
const preparing = ref(false)
const cooldown = ref(false)
type ModelOperation = 'generate' | 'grade'
const modelDialog = ref<'missing' | 'edit' | 'retest'>()
const modelOperation = ref<ModelOperation>('generate')
const consentDialog = shallowRef<{ config: ModelConfig; consent: ProviderConsent; operation: ModelOperation }>()
const consentError = ref('')
const settingsDialog = ref(false)
const createdNotice = ref(false)
let startInput: NewRoundInput | { retryRoundId: string } | undefined
const question = computed(() => round.value?.question ?? null)
const pendingAttempt = computed(() => round.value?.pendingAttempt)
const fromToday = computed(() => !!practiceId && (route.query.from === 'today' || round.value?.practicePurpose === 'SCHEDULED'))
const back = computed(() => fromToday.value ? '/today-review' : practiceId ? reviewPath(testId) : '/learning')
const backLabel = computed(() => fromToday.value ? '返回今日复习' : practiceId ? '返回错题复习' : '返回继续学习')
const countdownText = computed(() => remaining.value === null ? ''
  : `${Math.floor(remaining.value / 60)}:${String(remaining.value % 60).padStart(2, '0')}`)
const questionHeading = ref<HTMLHeadingElement>()
let retryTimer: number | undefined
onScopeDispose(() => window.clearTimeout(retryTimer))

const generationProps = computed(() => ({
  generating: generating.value,
  failure: generationFailure.value,
  busy: preparing.value,
  hasResult: Boolean(resultId.value),
  error: generationError.value,
  pollError: pollError.value,
  cooldown: cooldown.value,
  retestAvailable: generationProbeInvalid.value,
}))

watch([() => question.value?.itemId, loading], async ([itemId, pending]) => {
  if (itemId && !pending) {
    await nextTick()
    if (active()) questionHeading.value?.focus()
  }
})

async function load() {
  loading.value = true
  error.value = ''
  missing.value = false
  try {
    const [test] = await Promise.all([api<TestDetail>(testPath), restore()])
    if (!active()) return
    detail.value = test
  } catch (failure) {
    if (!active()) return
    error.value = message(failure)
    missing.value = failure instanceof RequestError && failure.status === 404
  } finally {
    loading.value = false
  }
  if (active() && !practiceId && !error.value && route.query.start === '1') {
    const query = { ...route.query }
    createdNotice.value = query.created === '1'
    delete query.start
    delete query.created
    await router.replace({ path: pagePath, query })
    if (active()) await openRound(true)
  }
}
onMounted(load)

function consentPath(config: ModelConfig) {
  return `/models/consents/${config.provider}`
}

function showModelError(failure: unknown, operation: ModelOperation = 'generate') {
  const target = operation === 'grade' ? roundError : generationError
  target.value = message(failure)
  if (failure instanceof RequestError && failure.retryAfter > 0) {
    window.clearTimeout(retryTimer)
    cooldown.value = true
    target.value += ` 请在 ${failure.retryAfter} 秒后重试。`
    retryTimer = window.setTimeout(() => { cooldown.value = false }, failure.retryAfter * 1000)
  }
}

async function openRound(restoreFailureOnly = false) {
  if (scoreId) {
    await router.push({ path: `/learning/${testId}`, query: { start: '1' } })
    return
  }
  if (!active() || preparing.value || generating.value || cooldown.value) return
  preparing.value = true
  generationError.value = ''
  try {
    await restore()
  } catch (failure) {
    if (active()) showModelError(failure)
    return
  } finally {
    preparing.value = false
  }
  if (!active()) return
  const current = round.value
  if (current?.state === 'FAILED') {
    if (restoreFailureOnly) return
    startInput = { retryRoundId: current.id }
    await begin()
  } else if (!current || current.state === 'FINISHED') {
    settingsDialog.value = true
  }
}

function confirmSettings(input: NewRoundInput) {
  settingsDialog.value = false
  startInput = input
  void begin()
}

function submit(answer: AnswerBody) {
  return submitAnswer(answer, 'answerText' in answer ? readModelConfig(accountId) : undefined)
}

function editGradingModel() {
  modelOperation.value = 'grade'
  modelDialog.value = 'edit'
}

async function begin(saved?: ModelConfig, operation: ModelOperation = 'generate') {
  if (!active() || preparing.value || generating.value || cooldown.value || consentDialog.value) return
  if (operation === 'generate' && !startInput
      || operation === 'grade' && (!pendingAttempt.value || pendingAttempt.value.status === 'GRADING')) return
  modelOperation.value = operation
  if (operation === 'generate') generationError.value = ''
  else roundError.value = ''
  const config = saved ?? readModelConfig(accountId)
  if (!config) {
    modelDialog.value = 'missing'
    return
  }
  preparing.value = true
  try {
    const consent = await api<ProviderConsent>(consentPath(config))
    if (!active()) return
    if (consent.accepted) {
      await runModel(config, operation)
    } else consentDialog.value = { config, consent, operation }
  } catch (failure) {
    if (!active()) return
    if (failure instanceof RequestError && failure.problem.code === 'MODEL_CONSENT_REQUIRED') {
      try {
        const consent = await api<ProviderConsent>(consentPath(config))
        if (active() && !consent.accepted) consentDialog.value = { config, consent, operation }
        else if (active()) showModelError(failure, operation)
      } catch (consentFailure) {
        if (active()) showModelError(consentFailure, operation)
      }
    } else if (failure instanceof RequestError && failure.problem.code === 'MODEL_CONFIG_REQUIRED') {
      modelDialog.value = 'edit'
    } else {
      showModelError(failure, operation)
    }
  } finally {
    preparing.value = false
  }
}

function configSaved(config: ModelConfig) {
  const retestOnly = modelDialog.value === 'retest'
  modelDialog.value = undefined
  if (!retestOnly) void begin(config, modelOperation.value)
}

function cancelModel() {
  modelDialog.value = undefined
  startInput = undefined
}

function closeConsent() {
  consentDialog.value = undefined
  consentError.value = ''
  startInput = undefined
}

async function runModel(config: ModelConfig, operation: ModelOperation, input = startInput) {
  if (operation === 'grade') await requestGrade(config)
  else if (input) {
    await start(config, input)
    startInput = undefined
  }
}

async function acceptConsent() {
  const pending = consentDialog.value
  const input = startInput
  if (!active() || preparing.value || !pending) return
  preparing.value = true
  consentError.value = ''
  try {
    const accepted = await api<ProviderConsent>(consentPath(pending.config), {
      method: 'PUT', body: { consentVersion: pending.consent.consentVersion, accepted: true },
    })
    if (!active()) return
    if (!accepted.accepted) {
      consentError.value = '未能保存授权，请重试。'
      return
    }
    closeConsent()
    await runModel(pending.config, pending.operation, input)
  } catch (failure) {
    if (!active()) return
    if (consentDialog.value) consentError.value = message(failure)
    else showModelError(failure, pending.operation)
  } finally {
    preparing.value = false
  }
}
</script>

<template>
  <section class="panel quiz-panel" :data-round-id="round?.id" :data-round-version="round?.progressVersion"
    :data-round-state="round?.state">
    <h1>{{ detail?.name ?? '测试详情' }}</h1>
    <p v-if="createdNotice && detail" class="notice" role="status">已创建测试，包含 {{ detail.files.length }} 份学习资料。</p>
    <p v-if="loading" role="status">正在读取测试和答题进度…</p>
    <div v-else-if="error" role="alert">
      <p class="error">{{ missing ? '该测试不可用。' : error }}</p>
      <div class="actions">
        <button v-if="!missing" type="button" @click="load">重新加载</button>
        <RouterLink :to="back">{{ backLabel }}</RouterLink>
      </div>
    </div>
    <template v-else-if="detail">
      <template v-if="round && (round.state === 'ANSWERING' || round.state === 'GRADING' || round.state === 'REVIEWING')">
        <div ref="answerArea" class="round-progress">
          <span v-if="round.practicePurpose === 'SCHEDULED'">今日复习 · 不限时</span>
          <span v-else-if="round.kind === 'REDO'">单题重做</span>
          <span v-else>{{ round.kind === 'PRACTICE' ? '复习加练 · ' : '' }}第 {{ round.roundNo }} 轮</span>
          <h2 ref="questionHeading" tabindex="-1">第 {{ round.currentPosition }} 题 <span>/ {{ round.questionCount }} 题</span></h2>
          <progress :value="round.answeredCount" :max="round.questionCount" aria-label="本轮答题进度" />
          <p v-if="remaining !== null" class="round-countdown">
            剩余时间 <time role="timer" aria-label="本题剩余时间" :datetime="`PT${remaining}S`">{{ countdownText }}</time>
          </p>
        </div>
        <div v-if="awaitingActivation">
          <p v-if="!timingError" role="status">正在准备本题…</p>
          <p v-else class="error" role="alert">{{ timingError }}</p>
          <button v-if="timingError" type="button" @click="activateQuestion">重新读取题目</button>
        </div>
        <QuestionContent v-if="question" :key="question.itemId" :question="question" :read-only="round.state !== 'ANSWERING'"
          :pending="answering" :retry="answerRetry" @submit="submit" />
        <p v-if="correctFeedback" class="notice success-text marked-outcome" role="status">
          <PenMark />回答正确
        </p>
        <p v-if="roundError" class="error" role="alert">{{ roundError }}</p>
        <p v-if="pollError" class="error" role="alert">{{ pollError }}</p>
        <section v-if="pendingAttempt" aria-labelledby="pending-answer-heading">
          <h3 id="pending-answer-heading">已保存的答文</h3>
          <p class="saved-answer">{{ pendingAttempt.answerText }}</p>
          <p v-if="pendingAttempt.status === 'GRADING'" role="status">正在判分…</p>
          <p v-else-if="pendingAttempt.failure" class="notice" role="status">{{ pendingAttempt.failure.message }}</p>
          <p v-else role="status">答文已保存，等待发起判分。</p>
          <p v-if="pendingAttempt.gradingModel" class="muted">上次判分模型 {{ pendingAttempt.gradingModel.model }}</p>
          <div v-if="pendingAttempt.status !== 'GRADING'" class="actions">
            <button type="button" :disabled="preparing || grading || cooldown" @click="begin(undefined, 'grade')">
              {{ pendingAttempt.status === 'GRADING_FAILED' ? '重试判分' : '开始判分' }}
            </button>
            <button type="button" class="secondary" :disabled="preparing || grading || cooldown" @click="editGradingModel">更换模型</button>
          </div>
        </section>
        <template v-if="round.state === 'REVIEWING' && round.review && question">
          <p class="review-outcome error marked-outcome" role="status">
            <PenMark kind="check" />{{ round.review.status === 'TIMED_OUT' ? '超时未答' : '回答错误' }}
          </p>
          <AttemptReview :attempt="round.review" :test-id="testId" :question-id="question.questionId" />
          <FollowUpConversation v-if="round.review.wrongQuestionId" :key="round.review.id" :test-id="testId"
            :wrong-id="round.review.wrongQuestionId" :attempt-id="round.review.id" />
          <div class="actions">
            <button type="button" :disabled="advancing" @click="advance">
              {{ advancing ? '正在保存…' : question.position === round.questionCount ? (round.kind === 'REDO' ? '查看结果' : '查看成绩') : '下一题' }}
            </button>
            <RouterLink :to="back">{{ backLabel }}</RouterLink>
          </div>
        </template>
        <div v-else class="actions"><RouterLink :to="back">{{ backLabel }}</RouterLink></div>
      </template>
      <RoundScore v-else-if="result" :key="result.roundId" :result="result" :test-id="testId">
        <template v-if="practiceId">
          <p v-if="result.kind === 'REDO'" role="status">{{ result.correctCount ? '已掌握' : '已恢复为待掌握' }}</p>
          <div class="actions"><RouterLink :to="back">{{ backLabel }}</RouterLink></div>
        </template>
        <GenerationControls v-else v-bind="generationProps" @begin="openRound" @retest="modelDialog = 'retest'" />
      </RoundScore>
      <template v-else>
        <template v-if="resultId">
          <p v-if="resultLoading" role="status">正在读取本轮成绩…</p>
          <div v-else-if="resultError" role="alert">
            <p class="error">{{ resultError }}</p>
            <button class="secondary" type="button" @click="loadResult">重新读取成绩</button>
          </div>
        </template>
        <template v-else-if="!generating && !generationFailure">
          <p>{{ difficulties[detail.difficulty] }} · {{ detail.fileCount }} 份资料</p>
          <ul class="records" aria-label="所选学习资料">
            <li v-for="file in detail.files" :key="file.id">
              <strong class="file-path">{{ displayFileName(file) }}</strong><span>{{ bytes(file.sizeBytes) }}</span>
            </li>
          </ul>
        </template>
        <GenerationControls v-if="!practiceId" v-bind="generationProps" @begin="openRound" @retest="modelDialog = 'retest'" />
      </template>
    </template>
  </section>
  <NewRoundDialog v-if="settingsDialog" :default-difficulty="defaultDifficulty"
    @close="settingsDialog = false" @confirm="confirmSettings" />
  <ActionDialog v-if="modelDialog === 'missing'" title="请先配置模型" @close="cancelModel">
    <p v-if="modelOperation === 'generate'">生成题目需要配置 OpenAI 或 DeepSeek。当前测试及资料已保存。</p>
    <p v-else>判分需要配置 OpenAI 或 DeepSeek。答文已保存。</p>
    <div class="actions">
      <button type="button" @click="modelDialog = 'edit'">去配置</button>
      <button type="button" class="secondary" @click="cancelModel">暂不配置</button>
    </div>
  </ActionDialog>
  <ModelConfigDialog v-if="modelDialog === 'edit' || modelDialog === 'retest'" :account-id="accountId"
    @close="cancelModel" @saved="configSaved" />
  <ModelConsentDialog v-if="consentDialog" :provider="consentDialog.config.provider" :operation="consentDialog.operation"
    :busy="preparing" :error="consentError" @close="closeConsent" @accept="acceptConsent" />
</template>
