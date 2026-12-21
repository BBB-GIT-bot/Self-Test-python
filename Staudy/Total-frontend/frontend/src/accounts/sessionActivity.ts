import { shallowRef, watch } from 'vue'
import type { Router } from 'vue-router'
import { accountUnavailable, api, guardedPath, landing, readSession, recordActivity, RequestError, session, sessionExpired, setSession, type User } from './api'
import { savedDraftId } from '../study/useDraft'
import { rotateTabContext, suspendTabContext, tabContext, tabStorageKey } from './tabContext'

interface ReturnLocation {
  userId: string
  role: User['role']
  path: string
  state: 'active' | 'expired' | 'login'
}

const activeEvents = ['click', 'input', 'submit'] as const
export const expiryNotice = shallowRef('')
let returnLocation: ReturnLocation | null = null

function readLocation(): ReturnLocation | null {
  try {
    return JSON.parse(sessionStorage.getItem(tabStorageKey('session-location')) ?? 'null')
  } catch {
    return null
  }
}

function saveLocation(value: ReturnLocation | null) {
  returnLocation = value
  try {
    const locationKey = tabStorageKey('session-location')
    if (value) sessionStorage.setItem(locationKey, JSON.stringify(value))
    else sessionStorage.removeItem(locationKey)
  } catch {
    // Recovery in the current page still works without browser storage.
  }
}

function clearReturnLocation() {
  saveLocation(null)
}

export async function resetSessionForLogin() {
  const previous = returnLocation
  clearReturnLocation()
  setSession(null)
  await rotateTabContext()
  if (previous) saveLocation({ ...previous, state: 'login' })
}

export function deferExpiredLogin(path: string) {
  if (returnLocation?.path !== path) return false
  if (sessionExpired.value || returnLocation.state === 'expired') {
    sessionExpired.value = true
    return true
  }
  return false
}

export function installSessionActivity(router: Router) {
  const initialContext = tabContext().then(() => { returnLocation = readLocation() }).catch(() => undefined)

  function enterLogin() {
    if (!sessionExpired.value || expiryNotice.value) return
    if (returnLocation) saveLocation({ ...returnLocation, state: 'login' })
    expiryNotice.value = '登录已过期，请重新登录'
    setSession(null)
    void readSession(false).catch(() => undefined)
    void router.replace('/login')
  }

  function handleActivity(event: Event) {
    if (!event.isTrusted) return
    if (sessionExpired.value) {
      event.preventDefault()
      event.stopImmediatePropagation()
      enterLogin()
      return
    }
    if (session.value?.user) void recordActivity().catch(enterLogin)
  }

  for (const name of activeEvents) document.addEventListener(name, handleActivity, true)
  window.addEventListener('popstate', handleActivity, true)

  window.addEventListener('pagehide', suspendTabContext)
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return
    const previous = tabStorageKey('session-location')
    void tabContext().then(() => {
      if (tabStorageKey('session-location') !== previous) {
        returnLocation = null
        setSession(null)
      }
      return readSession()
    }).catch(() => undefined)
  })

  watch(sessionExpired, expired => {
    if (expired && returnLocation?.state === 'active') {
      saveLocation({ ...returnLocation, state: 'expired' })
    }
  }, { flush: 'sync' })
  watch(accountUnavailable, deleted => {
    if (deleted) {
      clearReturnLocation()
      expiryNotice.value = ''
    }
  }, { flush: 'sync' })

  router.afterEach((to, from, failure) => {
    if (failure) return
    if (from.path === '/login' && to.path !== '/login') expiryNotice.value = ''
    const user = session.value?.user
    if (user && !sessionExpired.value && to.path !== '/environment') {
      // Persist only the route path. A transient ?start=1 must not replay generation.
      saveLocation({ userId: user.id, role: user.role, path: to.path, state: 'active' })
    }
  })
  return initialContext
}

export async function locationAfterLogin(router: Router, user: User) {
  const saved = returnLocation
  clearReturnLocation()
  const fallback = landing(user)
  if (!saved || saved.state === 'active' || saved.userId !== user.id || saved.role !== user.role || user.mustChangePassword) {
    return fallback
  }
  if (typeof saved.path !== 'string' || !saved.path.startsWith('/') || saved.path.startsWith('//')) return fallback
  const target = router.resolve(saved.path)
  if (!target.matched.length || target.matched.some(record => record.redirect)
    || guardedPath(target.path, user) !== target.path) return fallback

  try {
    const { id, wrongId, roundId, scoreId } = target.params
    const testPath = `/tests/${encodeURIComponent(String(id))}`
    if (id) await api(testPath)
    if (wrongId) await api(`${testPath}/wrong-questions/${encodeURIComponent(String(wrongId))}`)
    if (scoreId) {
      const score = await api<{ testId: string; state: string }>(`/rounds/${encodeURIComponent(String(scoreId))}`)
      if (score.testId !== id || score.state !== 'FINISHED') return fallback
    }
    if (roundId) {
      const round = await api<{ testId: string; kind: string }>(`/rounds/${encodeURIComponent(String(roundId))}`)
      if (round.testId !== id || !['PRACTICE', 'REDO'].includes(round.kind)) return fallback
    }
    if (target.path === '/new-test') {
      const draftId = savedDraftId(user.id)
      if (draftId) {
        const draft = await api<{ status: string }>(`/upload-batches/${encodeURIComponent(draftId)}`)
        if (draft.status === 'DISCARDED') return fallback
      }
    }
    return target.path
  } catch (failure) {
    if (failure instanceof RequestError && [401, 403, 404].includes(failure.status)) return fallback
    // The original page already provides a retry for temporary read failures.
    return target.path
  }
}
