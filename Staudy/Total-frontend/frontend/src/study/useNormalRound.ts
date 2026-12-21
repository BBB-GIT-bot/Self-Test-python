import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { api, message, RequestError, session, sessionExpired } from '../accounts/api'
import { modelProbe, readModelConfig, recordGenerationOrigin, settleGenerationProbe, type ModelConfig } from './modelConfig'
import {
  acceptsRoundView, matchesGenerationJob, type AnswerBody, type AnswerResult, type GenerationJob,
  type NewRoundInput, type ResumeView, type RoundResult, type RoundStart, type RoundView,
} from './roundView'
import type { Difficulty } from './types'

const pollInterval = 900
const correctFeedbackTime = 700

export function useNormalRound(testId: string, accountId: string, isCurrentPage: () => boolean,
                               practiceRoundId?: string, scoreRoundId?: string) {
  const testPath = `/tests/${encodeURIComponent(testId)}`
  const roundPath = (id: string) => `/rounds/${encodeURIComponent(id)}`
  const round = shallowRef<RoundView>()
  const lastFinishedId = ref<string | null>(null)
  const defaultDifficulty = ref<Difficulty>('COURSE_EXAM')
  const resumedFailure = shallowRef<ResumeView['generationFailure']>(null)
  const generationJob = shallowRef<GenerationJob>()
  const diagnosedRound = shallowRef<{ id: string; version: number }>()
  const savedResult = shallowRef<RoundResult>()
  const roundError = ref('')
  const pollError = ref('')
  const resultError = ref('')
  const resultLoading = ref(false)
  const answering = ref(false)
  const answerRetry = ref(false)
  const advancing = ref(false)
  const correctFeedback = ref(false)
  const answerArea = ref<HTMLElement>()
  const areaVisible = ref(false)
  const tabVisible = ref(document.visibilityState === 'visible')
  const timingError = ref('')
  const activating = ref(false)
  const grading = ref(false)
  const remaining = ref<number | null>(null)
  let disposed = false
  let pollTimer: number | undefined
  let resultRequest = 0
  let pendingStart: { key: string; signature: string } | undefined
  let pendingGrade: { key: string; signature: string } | undefined
  let clock: { serverNow: number; deadline: number; at: number } | undefined

  const active = () => !disposed && isCurrentPage()
  const generating = computed(() => round.value?.state === 'GENERATING')
  const awaitingActivation = computed(() => round.value?.state === 'ANSWERING'
    && round.value.timing?.status === 'PENDING_ACTIVATION')
  const generationProbeInvalid = computed(() => {
    const snapshot = round.value
    const diagnosed = diagnosedRound.value
    if (!diagnosed || snapshot?.state !== 'FAILED' || diagnosed.id !== snapshot.id
        || diagnosed.version !== snapshot.progressVersion) return false
    const current = readModelConfig(accountId)
    return !!current && modelProbe(accountId, current)?.status === 'invalid'
  })
  const generationFailure = computed(() => {
    if (round.value?.state === 'FAILED') {
      const failure = generationJob.value?.failure ?? resumedFailure.value?.failure ?? {
        code: 'GENERATION_FAILED', message: '题目生成失败，请重试。', retryable: true,
      }
      return generationProbeInvalid.value
        ? { ...failure, message: `${failure.message} 请重新测试连接。` }
        : failure
    }
    return round.value ? null : resumedFailure.value?.failure ?? null
  })
  watch([round, generationJob, resumedFailure], ([snapshot, job, restored]) => {
    if (!active() || !snapshot?.jobId || snapshot.state === 'GENERATING') return
    const error = job?.failure?.code ?? restored?.failure.code
    if (snapshot.state === 'FAILED' && !error) return
    if (settleGenerationProbe(accountId, testId, snapshot.jobId, snapshot.progressVersion, error)) {
      diagnosedRound.value = { id: snapshot.id, version: snapshot.progressVersion }
    }
  })
  const resultId = computed(() => {
    if (scoreRoundId) return lastFinishedId.value
    const current = round.value
    if (current?.state === 'ANSWERING' || current?.state === 'GRADING' || current?.state === 'REVIEWING') return null
    return current?.state === 'FINISHED' ? current.id : lastFinishedId.value
  })
  const result = computed(() => savedResult.value?.roundId === resultId.value ? savedResult.value : undefined)

  function cancelPoll() {
    window.clearTimeout(pollTimer)
    pollTimer = undefined
  }

  const syncVisibility = () => { tabVisible.value = document.visibilityState === 'visible' }
  document.addEventListener('visibilitychange', syncVisibility)
  watch(answerArea, (element, _old, cleanup) => {
    areaVisible.value = false
    if (!element) return
    const observer = new IntersectionObserver(([entry]) => { areaVisible.value = !!entry?.isIntersecting })
    observer.observe(element)
    cleanup(() => observer.disconnect())
  })
  const countdown = window.setInterval(updateCountdown, 250)

  onScopeDispose(() => {
    disposed = true
    cancelPoll()
    window.clearInterval(countdown)
    document.removeEventListener('visibilitychange', syncVisibility)
  })

  function updateCountdown() {
    remaining.value = clock ? Math.max(0, Math.ceil((clock.deadline - clock.serverNow - (performance.now() - clock.at)) / 1000)) : null
  }

  function syncClock(snapshot: RoundView) {
    const deadline = snapshot.timing?.status === 'ACTIVE' ? snapshot.timing.deadlineAt : null
    const serverNow = Date.parse(snapshot.serverNow)
    if (!deadline) clock = undefined
    else if (!clock || clock.deadline !== Date.parse(deadline) || serverNow > clock.serverNow) {
      clock = { serverNow, deadline: Date.parse(deadline), at: performance.now() }
    }
    updateCountdown()
  }

  function apply(snapshot: RoundView, replace = false) {
    const current = round.value
    const correctMode = practiceRoundId ? snapshot.kind !== 'NORMAL' && snapshot.id === practiceRoundId : snapshot.kind === 'NORMAL'
    if (!active() || snapshot.testId !== testId || !correctMode) return false
    if (!acceptsRoundView(current, snapshot, replace)) {
      if (current?.id === snapshot.id && current.progressVersion === snapshot.progressVersion) syncClock(snapshot)
      return false
    }

    if (current?.jobId !== snapshot.jobId || snapshot.state === 'GENERATING'
        || (current?.state === 'FAILED' && current.progressVersion !== snapshot.progressVersion)) generationJob.value = undefined
    if (snapshot.state !== 'FAILED' || snapshot.jobId !== resumedFailure.value?.jobId) resumedFailure.value = null
    if (snapshot.state === 'FINISHED') lastFinishedId.value = snapshot.id
    if (snapshot.question?.itemId !== current?.question?.itemId || snapshot.state !== 'ANSWERING') {
      answerRetry.value = false
    }
    round.value = snapshot
    syncClock(snapshot)
    timingError.value = ''
    roundError.value = ''
    pollError.value = ''
    if (polls(snapshot)) schedulePoll()
    else {
      cancelPoll()
      if (snapshot.state === 'FAILED' && !generationJob.value?.failure && !resumedFailure.value) {
        void refreshJob(snapshot)
      }
    }
    return true
  }

  async function refreshRound(expected: RoundView) {
    try {
      const snapshot = await api<RoundView>(roundPath(expected.id))
      if (round.value?.id === expected.id && snapshot.id === expected.id) {
        const previous = round.value
        if (apply(snapshot) && previous.state === 'GRADING' && snapshot.correctCount > previous.correctCount) {
          correctFeedback.value = true
          window.setTimeout(() => { correctFeedback.value = false }, correctFeedbackTime)
        }
      }
      if (active() && round.value?.id === expected.id && round.value.jobId === expected.jobId) pollError.value = ''
    } catch (failure) {
      if (active() && round.value === expected) pollError.value = message(failure)
    }
  }

  async function refreshJob(expected: RoundView, readTerminalRound = false) {
    if (!expected.jobId) return
    try {
      const job = await api<GenerationJob>(`/jobs/${encodeURIComponent(expected.jobId)}`)
      const current = round.value
      if (!active() || !current || !matchesGenerationJob(current, expected, job.status)
          || job.id !== expected.jobId || job.targetId !== expected.id || job.kind !== 'ROUND_GENERATION') return
      const terminal = job.status === 'SUCCEEDED' || job.status === 'FAILED'
      if (terminal || !['SUCCEEDED', 'FAILED'].includes(generationJob.value?.status ?? '')) generationJob.value = job
      if (terminal && readTerminalRound && current.state === 'GENERATING') await refreshRound(expected)
    } catch {
      // Round reads continue even if the job status is temporarily unavailable.
    }
  }

  function polls(current: RoundView) {
    return current.state === 'GENERATING' || current.state === 'GRADING' || current.timing?.status === 'ACTIVE'
  }

  function schedulePoll() {
    if (pollTimer !== undefined || sessionExpired.value || !active() || !round.value || !polls(round.value)) return
    const timer = window.setTimeout(async () => {
      const current = round.value
      if (!sessionExpired.value && active() && current && polls(current)) {
        if (current.state === 'GENERATING') await Promise.allSettled([refreshRound(current), refreshJob(current, true)])
        else await refreshRound(current)
      }
      if (pollTimer !== timer) return
      pollTimer = undefined
      schedulePoll()
    }, pollInterval)
    pollTimer = timer
  }

  async function activateQuestion() {
    const current = round.value
    if (!current || !awaitingActivation.value || !active() || activating.value
        || !tabVisible.value || !areaVisible.value || sessionExpired.value) return
    activating.value = true
    timingError.value = ''
    try {
      const activation = await api<{ deadlineAt: string; round: RoundView }>(`${roundPath(current.id)}/activate`, {
        write: true, body: { position: current.currentPosition, progressVersion: current.progressVersion },
      })
      if (round.value?.id === current.id && activation.round.id === current.id) apply(activation.round)
    } catch (failure) {
      if (failure instanceof RequestError && failure.problem.code === 'PROGRESS_STALE') await refreshRound(current)
      if (active() && round.value === current) timingError.value = message(failure)
    } finally {
      activating.value = false
      if (round.value !== current && awaitingActivation.value) void activateQuestion()
    }
  }

  watch([awaitingActivation, areaVisible, tabVisible], () => { void activateQuestion() })

  async function restore() {
    if (scoreRoundId) {
      const snapshot = await api<RoundView>(roundPath(scoreRoundId))
      if (!active()) return
      if (snapshot.testId !== testId || snapshot.kind !== 'NORMAL' || snapshot.state !== 'FINISHED') {
        throw new RequestError({ code: 'RESOURCE_NOT_FOUND', field: null, message: '该成绩不可用。' }, 404, 0)
      }
      lastFinishedId.value = scoreRoundId
      return
    }
    if (practiceRoundId) {
      const snapshot = await api<RoundView>(roundPath(practiceRoundId))
      if (!active()) return
      if (snapshot.testId !== testId || snapshot.kind === 'NORMAL' || snapshot.id !== practiceRoundId) {
        throw new RequestError({ code: 'RESOURCE_NOT_FOUND', field: null, message: '该轮次不可用。' }, 404, 0)
      }
      apply(snapshot)
      return
    }
    const resumed = await api<ResumeView>(`${testPath}/resume?mode=normal`)
    if (!active()) return
    if (resumed.testId !== testId || resumed.mode !== 'normal') return
    const current = round.value
    if (current && resumed.round?.id === current.id && resumed.round.progressVersion < current.progressVersion) return
    lastFinishedId.value = resumed.lastFinishedRoundId
    defaultDifficulty.value = resumed.defaultDifficulty ?? 'COURSE_EXAM'
    resumedFailure.value = resumed.generationFailure
    if (resumed.round) apply(resumed.round, true)
  }

  async function loadResult() {
    const id = resultId.value
    if (!id || !active()) return
    const request = ++resultRequest
    resultLoading.value = true
    resultError.value = ''
    try {
      const value = await api<RoundResult>(`${roundPath(id)}/result`)
      if (active() && resultId.value === id && resultRequest === request && value.roundId === id) savedResult.value = value
    } catch (failure) {
      if (active() && resultId.value === id && resultRequest === request) resultError.value = message(failure)
    } finally {
      if (active() && resultRequest === request) resultLoading.value = false
    }
  }

  watch(resultId, id => {
    if (id && savedResult.value?.roundId !== id) void loadResult()
  })

  async function start(model: ModelConfig, input: NewRoundInput | { retryRoundId: string }) {
    const currentId = round.value?.id
    if (!active() || practiceRoundId || generating.value) return
    const body = { provider: model.provider, model: model.model, ...input }
    const probe = modelProbe(accountId, model)
    const signature = JSON.stringify(body)
    if (!pendingStart || pendingStart.signature !== signature) {
      pendingStart = { key: crypto.randomUUID(), signature }
    }
    try {
      const started = await api<RoundStart>(`${testPath}/rounds`, {
        write: true,
        body,
        modelApiKey: model.apiKey,
        key: pendingStart.key,
      })
      pendingStart = undefined
      if (probe?.status === 'passed' && started.jobId && started.generationVersion !== undefined
          && session.value?.user?.id === accountId) {
        recordGenerationOrigin(testId, started.jobId, started.generationVersion, probe)
      }
      if (round.value?.id === currentId) apply(started.round, true)
    } catch (failure) {
      if (failure instanceof RequestError && failure.status < 500) pendingStart = undefined
      throw failure
    }
  }

  async function submitAnswer(answer: AnswerBody, model?: ModelConfig) {
    const expected = round.value
    if (!active() || answering.value || expected?.state !== 'ANSWERING' || !expected.question) return
    const itemId = expected.question.itemId
    answering.value = true
    roundError.value = ''
    try {
      const value = await api<AnswerResult>(`${roundPath(expected.id)}/answers`, {
        write: true, body: { itemId, ...answer, ...(model ? { gradingModel: { provider: model.provider, model: model.model } } : {}) },
        modelApiKey: model?.apiKey,
      })
      if (!active() || round.value?.id !== expected.id || value.round.id !== expected.id
          || value.attempt.itemId !== itemId || !acceptsRoundView(round.value, value.round)) return
      if (value.attempt.correct) {
        correctFeedback.value = true
        await new Promise(resolve => window.setTimeout(resolve, correctFeedbackTime))
      }
      if (round.value?.id === expected.id) apply(value.round)
    } catch (failure) {
      if (active() && round.value === expected && (!(failure instanceof RequestError) || failure.status >= 500)) {
        answerRetry.value = true
      }
      await recoverProgress(failure, expected)
    } finally {
      correctFeedback.value = false
      answering.value = false
    }
  }

  async function requestGrade(model: ModelConfig) {
    const current = round.value
    const attempt = current?.pendingAttempt
    if (!active() || !current || current.state !== 'GRADING' || !attempt || attempt.status === 'GRADING' || grading.value) return
    const body = { provider: model.provider, model: model.model }
    const signature = JSON.stringify([attempt.id, body])
    if (!pendingGrade || pendingGrade.signature !== signature) pendingGrade = { signature, key: crypto.randomUUID() }
    grading.value = true
    roundError.value = ''
    try {
      const value = await api<AnswerResult>(`${roundPath(current.id)}/answers/${encodeURIComponent(attempt.id)}/grade`, {
        write: true, body, key: pendingGrade.key, modelApiKey: model.apiKey,
      })
      pendingGrade = undefined
      if (round.value?.id === current.id && value.attempt.id === attempt.id) apply(value.round)
    } catch (failure) {
      if (failure instanceof RequestError && failure.status < 500) pendingGrade = undefined
      throw failure
    } finally {
      grading.value = false
    }
  }

  async function advance() {
    const expected = round.value
    if (!active() || advancing.value || expected?.state !== 'REVIEWING' || !expected.review) return
    advancing.value = true
    roundError.value = ''
    try {
      const snapshot = await api<RoundView>(`${roundPath(expected.id)}/advance`, {
        write: true, body: { itemId: expected.review.itemId, progressVersion: expected.progressVersion },
      })
      if (round.value?.id === expected.id && snapshot.id === expected.id) apply(snapshot)
    } catch (failure) {
      await recoverProgress(failure, expected)
    } finally {
      advancing.value = false
    }
  }

  async function recoverProgress(failure: unknown, expected: RoundView) {
    if (!active() || round.value !== expected) return
    if (failure instanceof RequestError && failure.problem.code === 'PROGRESS_STALE') {
      await refreshRound(expected)
      if (active() && round.value === expected && !roundError.value) roundError.value = message(failure)
    } else {
      roundError.value = message(failure)
    }
  }

  return {
    round, roundError, pollError, result, resultId, resultError, resultLoading,
    generationFailure, generationProbeInvalid, generating, answering, answerRetry, advancing, correctFeedback, active,
    restore, loadResult, start, submitAnswer, advance, defaultDifficulty, answerArea, awaitingActivation,
    activateQuestion, remaining, timingError, requestGrade, grading,
  }
}
