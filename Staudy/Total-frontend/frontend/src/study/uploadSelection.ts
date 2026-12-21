import { availableBytes, type Quota, type UploadSelection } from './types'
import { tabStorageKey } from '../accounts/tabContext'

export interface PreviewFile extends UploadSelection {
  id: number
  name: string
  reason: string
  checked: boolean
}

interface UploadPreview {
  name: string
  files: PreviewFile[]
}

// File objects stay in this tab. Persistent storage carries only a reminder to reselect.
const previews = new Map<string, UploadPreview>()

export function clearUploadPreview(account: string) {
  previews.delete(account)
}

export function getUploadPreview(account: string) {
  return previews.get(account)
}

export function saveUploadPreview(account: string, value: UploadPreview) {
  if (value.files.length) previews.set(account, value)
  else previews.delete(account)
  try {
    const key = tabStorageKey(`edit:reselect-upload:${account}`)
    if (value.files.some(file => file.checked)) sessionStorage.setItem(key, '1')
    else sessionStorage.removeItem(key)
  } catch {
    // Navigation still retains the current tab's File objects.
  }
}

export function shouldReselect(account: string) {
  try {
    return !previews.has(account) && sessionStorage.getItem(tabStorageKey(`edit:reselect-upload:${account}`)) === '1'
  } catch {
    return false
  }
}

export function previewFiles(files: File[], quota: Quota, directory: boolean): PreviewFile[] {
  const extensions = new Set(quota.supportedExtensions)
  return files.map((file, id) => {
    const relativePath = directory ? file.webkitRelativePath || null : null
    const dot = file.name.lastIndexOf('.')
    const extension = dot < 0 ? '' : file.name.slice(dot).toLowerCase()
    const reason = !extensions.has(extension) ? '暂不支持该文件格式。'
      : file.size > quota.maxFileBytes ? '文件超过单文件容量上限。'
      : directory && !relativePath ? '浏览器无法读取目录相对路径，请使用选择文件。' : ''
    return { id, file, relativePath, name: relativePath ?? file.name, reason, checked: !reason }
  }).sort((left, right) => directory ? left.name.localeCompare(right.name) : left.id - right.id)
}

export function excessBytes(files: PreviewFile[], quota: Quota) {
  return Math.max(0, files.reduce((total, item) => total + item.file.size, 0) - availableBytes(quota))
}
