import { shallowRef } from 'vue'

const contextKey = 'staudy:tab-context'
const handoffKey = 'staudy:tab-handoff'
const contextPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
let contextId = ''
let pending: Promise<string> | undefined
let unlock: (() => void) | undefined
export const tabLoginRequired = shallowRef(false)

function acquire(id: string) {
  return new Promise<boolean>((resolve, reject) => {
    navigator.locks.request(`staudy:tab:${id}`, { ifAvailable: true }, lock => {
      if (!lock) {
        resolve(false)
        return
      }
      return new Promise<void>(release => {
        unlock = release
        resolve(true)
      })
    }).catch(reject)
  })
}

async function claim(preferred: string | null, copied = false) {
  if (!navigator.locks) throw new Error('当前页面无法建立独立标签页会话。请使用 HTTPS 或本机开发地址。')
  const saved = preferred && contextPattern.test(preferred) ? preferred : null
  let id = saved ?? crypto.randomUUID()
  while (!await acquire(id)) id = crypto.randomUUID()
  tabLoginRequired.value = copied || (saved !== null && saved !== id)
  contextId = id
  sessionStorage.setItem(contextKey, id)
  return id
}

export function tabContext() {
  return pending ??= Promise.resolve().then(() => {
    const saved = sessionStorage.getItem(contextKey)
    // A live tab's copied storage has no navigation handoff. It must not race
    // the original document for its context while the original reloads.
    const continuing = saved !== null && sessionStorage.getItem(handoffKey) === saved
    sessionStorage.removeItem(handoffKey)
    return claim(continuing ? saved : null, saved !== null && !continuing)
  })
}

function releaseTabContext() {
  unlock?.()
  unlock = undefined
  pending = undefined
}

export function suspendTabContext() {
  try {
    if (unlock && contextId) sessionStorage.setItem(handoffKey, contextId)
  } finally {
    releaseTabContext()
  }
}

export function rotateTabContext() {
  releaseTabContext()
  pending = claim(null)
  return pending
}

export function tabStorageKey(key: string) {
  return `staudy:tab:${contextId}:${key}`
}

export function clearTabEdits() {
  const prefix = tabStorageKey('edit:')
  try {
    for (let index = sessionStorage.length - 1; index >= 0; index--) {
      const key = sessionStorage.key(index)
      if (key?.startsWith(prefix)) sessionStorage.removeItem(key)
    }
  } catch {
    // A fresh context still prevents access to the previous tab's edits.
  }
}
