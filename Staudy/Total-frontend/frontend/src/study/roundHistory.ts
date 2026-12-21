import { ref, shallowRef, watch } from 'vue'
import { api, message, RequestError } from '../accounts/api'
import type { QuestionKind, QuestionMode, RoundSummary } from './roundView'
import type { Difficulty } from './types'

export type HistoryKind = RoundSummary['kind'] | 'SCHEDULED'

export const historyKinds: Record<HistoryKind, string> = {
  NORMAL: '普通轮', PRACTICE: '随机加练', REDO: '单题重做', SCHEDULED: '今日复习',
}

export const historyModes: Record<QuestionMode, string> = {
  CHOICE_ONLY: '只出选择题', SUBJECTIVE_ONLY: '只出主观题', MIXED: '混合出题',
}

export interface PerformanceCounts {
  sampleCount: number
  correctCount: number
  timedOutCount: number
  accuracy: number | null
}

export interface KindPerformance extends PerformanceCounts {
  kind: QuestionKind
}

export interface RoundTrendPoint {
  roundId: string
  roundNo: number | null
  finishedAt: string | null
  mode: QuestionMode | null
  difficulty: Difficulty | null
  accuracy: number
}

export interface HistoryItem extends RoundTrendPoint {
  kind: HistoryKind
  difficulties: Difficulty[]
  questionCount: number
  correctCount: number
  timedOutCount: number
  byKind: KindPerformance[]
}

export interface RoundHistoryPage {
  items: HistoryItem[]
  page: number
  pageSize: number
  total: number
}

export interface SourceLocator {
  questionId: string
  chunkId: string
  page: number
}

export interface SourcePerformance extends PerformanceCounts {
  fileId: string
  displayPath: string
  sectionTitle: string | null
  sourceLocator: SourceLocator | null
}

export interface TestPerformance {
  roundCount: number
  trend: RoundTrendPoint[]
  byKind: KindPerformance[]
  byFile: SourcePerformance[]
  bySection: SourcePerformance[]
}

const percent = new Intl.NumberFormat('zh-CN', {
  style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1,
})
const timestamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

export const displayAccuracy = (value: number | null) => value === null ? '—' : percent.format(value)
export const displayFinishedAt = (value: string | null) => value ? timestamp.format(new Date(value)) : '未记录'

export function useHistoryRead<T>(path: () => string | null) {
  const data = shallowRef<T>()
  const loading = ref(false)
  const error = ref('')
  const missing = ref(false)
  let current = 0
  async function reload() {
    const target = path()
    const id = ++current
    error.value = ''
    missing.value = false
    loading.value = !!target
    if (!target) return
    try {
      const value = await api<T>(target)
      if (id === current) data.value = value
    } catch (failure) {
      if (id !== current) return
      error.value = message(failure)
      missing.value = failure instanceof RequestError && failure.status === 404
    } finally {
      if (id === current) loading.value = false
    }
  }
  watch(path, () => {
    data.value = undefined
    void reload()
  }, { immediate: true })
  return { data, loading, error, missing, reload }
}
