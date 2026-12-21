import type { GradedAttempt, QuestionKind, QuestionView, RoundView } from './roundView'
import type { Failure } from './types'

export interface WrongQuestion {
  id: string
  questionId: string
  stem: string
  kind: QuestionKind
  masteryState: 'PENDING' | 'MASTERED'
  originRoundNo: number
  originPosition: number
}

export interface WrongDetail extends WrongQuestion {
  nextWrongQuestionId: string | null
  originalQuestion: QuestionView
  originalAttempt: GradedAttempt
  practiceHistory: { roundId: string; kind: 'PRACTICE' | 'REDO'; attempt: GradedAttempt }[]
}

export interface WrongList {
  items: WrongQuestion[]
  pendingCount: number
}

export type PracticeStart =
  | { outcome: 'STARTED' | 'RESUMED'; round: RoundView }
  | { outcome: 'NO_PENDING_WRONG_QUESTIONS'; round: null }

export interface ChatInput {
  clientMessageId: string
  attemptId: string
  content: string
}

export interface ChatTurn extends ChatInput {
  id: string
  reply: string | null
  status: 'WAITING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED'
  jobId: string | null
  failure: Failure | null
  createdAt: string
}

export function wrongPath(testId: string, wrongId?: string) {
  const list = `/tests/${encodeURIComponent(testId)}/wrong-questions`
  return wrongId ? `${list}/${encodeURIComponent(wrongId)}` : list
}

export function reviewPath(testId: string) {
  return `/learning/${encodeURIComponent(testId)}/review`
}
