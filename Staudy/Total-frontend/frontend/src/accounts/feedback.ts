export const reportCategories = {
  STEM: '题干有误',
  ANSWER: '答案有误',
  EXPLANATION: '解析有误',
  SOURCE: '出处有误',
  OTHER: '其他',
} as const

export type ReportCategory = keyof typeof reportCategories

export interface QuestionReport {
  category: ReportCategory
  description: string | null
  testId: string
  questionId: string
  originalRoundId: string
  originalRoundNo: number | null
  originalPosition: number
  resourceState: 'ACTIVE' | 'DELETED'
}

export interface FeedbackRecord {
  id: string
  createdAt: string
  content: string
  status: 'SUBMITTED' | 'WITHDRAWN'
  withdrawnAt: string | null
  kind: 'GENERAL' | 'QUESTION_REPORT'
  questionReport: QuestionReport | null
}

export interface FeedbackWithdrawal {
  id: string
  status: 'WITHDRAWN'
  withdrawnAt: string
}

export const withdrawnFeedbackContent = '反馈已由用户撤回'

export function applyWithdrawal(entry: FeedbackRecord, withdrawal: FeedbackWithdrawal): FeedbackRecord {
  return {
    ...entry,
    status: withdrawal.status,
    withdrawnAt: withdrawal.withdrawnAt,
    content: withdrawnFeedbackContent,
    questionReport: entry.questionReport ? { ...entry.questionReport, description: null } : null,
  }
}

export interface AdminFeedbackRecord extends FeedbackRecord {
  submitterId: string
  account: string
}

export interface FeedbackPage<T extends FeedbackRecord> {
  items: T[]
  page: number
  pageSize: number
  total: number
}

export function normalizeFeedbackText(value: string) {
  return value.replace(/^[\p{White_Space}\u001c-\u001f\uFEFF]+|[\p{White_Space}\u001c-\u001f\uFEFF]+$/gu, '')
}
