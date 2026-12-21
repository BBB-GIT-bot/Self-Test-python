import type { RoundSummary } from './roundView'

export const difficulties = { BASIC: '基础', COURSE_EXAM: '结课考试', ADVANCED: '进阶' } as const
export type Difficulty = keyof typeof difficulties

export interface Failure { code: string; message: string; retryable: boolean }
export interface Quota {
  usedBytes: number
  reservedBytes: number
  maxFileBytes: number
  maxTotalBytes: number
  supportedExtensions: string[]
}
export interface FileDetail { id: string; fileName: string; relativePath: string | null; sizeBytes: number }
export interface UploadFile extends FileDetail {
  uploadRequestId: string
  status: 'WAITING' | 'PROCESSING' | 'READY' | 'FAILED'
  stage: 'UPLOAD' | 'REGISTER' | 'PARSE' | 'DONE'
  failure: Failure | null
  retryMode: 'RETRY' | 'REUPLOAD' | null
}
export interface Batch {
  id: string
  name: string
  difficulty: Difficulty
  status: 'OPEN' | 'COMMITTED' | 'DISCARDED'
  testId: string | null
  occupiedBytes: number
  files: UploadFile[]
}
export interface TestSummary {
  id: string
  name: string
  difficulty: Difficulty
  fileCount: number
  createdAt: string
  normalRound: RoundSummary | null
  lastFinishedRoundId: string | null
  releasableBytes: number
}
export interface TestDetail extends TestSummary { files: FileDetail[] }
export interface CleanupJob {
  id: string
  status: 'WAITING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED'
  failure: Failure | null
}

export function bytes(value: number) {
  if (value < 1024) return `${value} 字节`
  if (value < 1024 ** 2) return `${(value / 1024).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} KB`
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} MB`
  return `${(value / 1024 ** 3).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} GB`
}

export function availableBytes(quota: Quota) {
  return Math.max(0, quota.maxTotalBytes - quota.usedBytes - quota.reservedBytes)
}

export function displayFileName(file: { fileName: string; relativePath?: string | null }) {
  return file.relativePath ?? file.fileName
}

export interface UploadSelection { file: File; relativePath?: string | null }

export function fileBody(file: File, relativePath?: string | null) {
  const body = new FormData()
  body.append('file', file)
  if (relativePath != null) body.append('relativePath', relativePath)
  return body
}
