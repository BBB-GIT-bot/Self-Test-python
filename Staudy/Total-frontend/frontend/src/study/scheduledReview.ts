import type { RoundView } from './roundView'

export interface ReviewGroup {
  testId: string
  testName: string
  dueCount: number
  oldestDueOn: string | null
  activeRoundId: string | null
  activePracticePurpose: 'SCHEDULED' | null
}

export interface TodayReviewPage {
  today: string
  timeZone: string
  totalDue: number
  items: ReviewGroup[]
  page: number
  pageSize: number
  total: number
}

export type ScheduledReviewStart =
  | { outcome: 'STARTED' | 'RESUMED' | 'EXISTING_PRACTICE'; round: RoundView }
  | { outcome: 'NO_DUE'; round: null }
