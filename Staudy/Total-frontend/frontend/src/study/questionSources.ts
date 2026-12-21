import type { SourceReference } from './roundView'

export interface SourceExcerpt extends SourceReference {
  chunkId: string
  excerpt: string
  truncated: boolean
}

export interface SourcePage {
  items: SourceExcerpt[]
  page: number
  pageSize: number
  total: number
}

export function sourceLabel(source: SourceReference) {
  const parts = [source.relativePath ?? source.fileName]
  if (source.pageNumber !== null) parts.push('第 ' + source.pageNumber + ' 页')
  if (source.sectionTitle) parts.push(source.sectionTitle)
  if (source.lineStart !== null) {
    parts.push(source.lineEnd !== null && source.lineEnd !== source.lineStart
      ? '第 ' + source.lineStart + '–' + source.lineEnd + ' 行' : '第 ' + source.lineStart + ' 行')
  } else if (source.lineEnd !== null) {
    parts.push('第 ' + source.lineEnd + ' 行')
  }
  return parts.join(' · ')
}
