import type { Difficulty, Failure } from './types'
import type { ModelSelection } from './modelConfig'

export type OptionId = 'A' | 'B' | 'C' | 'D'
export type QuestionKind = 'SINGLE' | 'MULTI' | 'SUBJECTIVE'
export type QuestionMode = 'CHOICE_ONLY' | 'SUBJECTIVE_ONLY' | 'MIXED'
export interface NewRoundInput { mode: QuestionMode; difficulty: Difficulty; subjectiveCount?: number }
export interface RoundSettings {
  mode: QuestionMode
  difficulty: Difficulty
  timePolicy: 'UNTIMED' | 'PER_QUESTION'
  distribution: { single: number; multi: number; subjective: number }
}
export type RoundState = 'GENERATING' | 'ANSWERING' | 'GRADING' | 'REVIEWING' | 'FINISHED' | 'FAILED'

export type AnswerBody = { selectedOptionIds: OptionId[] } | { kind: 'SUBJECTIVE'; answerText: string }
export interface PendingAttempt {
  id: string
  itemId: string
  kind: 'SUBJECTIVE'
  status: 'NOT_STARTED' | 'GRADING' | 'GRADING_FAILED'
  correct: null
  answerText: string
  submittedAt: string
  jobId: string | null
  failure: Failure | null
  gradingModel: ModelSelection | null
}

export interface QuestionView {
  itemId: string
  questionId: string
  position: number
  kind: QuestionKind
  stem: string
  difficulty: Difficulty
  options?: { id: OptionId; text: string }[]
}

export interface SourceReference {
  fileId: string
  fileName: string
  relativePath: string | null
  pageNumber: number | null
  sectionTitle: string | null
  lineStart: number | null
  lineEnd: number | null
}

export interface GradedAttempt {
  id: string
  itemId: string
  kind: QuestionKind
  status: 'GRADED' | 'TIMED_OUT'
  selectedOptionIds: OptionId[] | null
  correctOptionIds: OptionId[] | null
  answerText: string | null
  referenceAnswer: string | null
  requiredPoints: string[] | null
  gradingReason: string | null
  correct: boolean
  explanation: string
  sources: SourceReference[]
  wrongQuestionId: string | null
  submittedAt: string | null
  settledAt: string
}

export interface AnswerResult { attempt: PendingAttempt | GradedAttempt; round: RoundView }

export interface RoundSummary {
  id: string
  testId: string
  kind: 'NORMAL' | 'PRACTICE' | 'REDO'
  practicePurpose?: 'SCHEDULED'
  state: RoundState
  roundNo: number | null
  questionCount: number
  answeredCount: number
  correctCount: number
  currentPosition: number | null
  progressVersion: number
}

export interface RoundView extends RoundSummary {
  question: QuestionView | null
  review: GradedAttempt | null
  jobId: string | null
  settings: RoundSettings | null
  serverNow: string
  timing: { status: 'UNTIMED' | 'PENDING_ACTIVATION' | 'ACTIVE' | 'STOPPED'; deadlineAt: string | null } | null
  pendingAttempt: PendingAttempt | null
}

export interface RoundStart {
  round: RoundView
  jobId: string | null
  generationVersion?: number
}

export interface ResumeView {
  testId: string
  mode: 'normal' | 'practice'
  round: RoundView | null
  lastFinishedRoundId: string | null
  defaultDifficulty: Difficulty | null
  generationFailure: { jobId: string; failure: Failure } | null
}

export interface ResultItem {
  question: QuestionView
  attempt: GradedAttempt
}

export interface RoundResult {
  roundId: string
  kind: RoundSummary['kind']
  practicePurpose?: 'SCHEDULED'
  settings: RoundSettings | null
  questionCount: number
  answeredCount: number
  correctCount: number
  accuracy: number
  items: ResultItem[]
}

export interface GenerationJob {
  id: string
  kind: 'ROUND_GENERATION'
  status: 'WAITING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED'
  targetId: string
  failure: Failure | null
}

type RoundVersion = Pick<RoundView, 'id' | 'progressVersion'>

export function acceptsRoundView(current: RoundVersion | undefined, incoming: RoundVersion, replace = false) {
  if (!current) return true
  if (current.id !== incoming.id) return replace
  return incoming.progressVersion > current.progressVersion
}

type GenerationVersion = Pick<RoundView, 'id' | 'jobId' | 'state' | 'progressVersion'>

export function matchesGenerationJob(
  current: GenerationVersion | undefined, expected: GenerationVersion, status: GenerationJob['status'],
) {
  if (!current || current.id !== expected.id || current.jobId !== expected.jobId) return false
  if (current.progressVersion === expected.progressVersion) return true
  return expected.state === 'GENERATING' && current.state === 'FAILED' && status === 'FAILED'
    && current.progressVersion === expected.progressVersion + 1
}

export const questionKinds: Record<QuestionKind, string> = { SINGLE: '单选', MULTI: '不定项选择', SUBJECTIVE: '主观题' }
