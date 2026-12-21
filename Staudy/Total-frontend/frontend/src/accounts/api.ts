import { shallowRef } from 'vue'
import { tabContext } from './tabContext'

export interface User {
  id: string
  account: string
  role: 'ADMIN' | 'USER'
  mustChangePassword: boolean
}

export interface Session {
  authenticated: boolean
  user: User | null
  csrfToken: string
  serverNow: string
  idleExpiresAt: string | null
}

type SessionActivity = Pick<Session, 'serverNow' | 'idleExpiresAt'>

export interface Invitation {
  id: string
  status: 'UNUSED' | 'USED'
  createdAt: string
  usedAt: string | null
  usedByAccount: string | null
}

interface Problem {
  code: string
  field: string | null
  message: string
  details?: { testId?: string; maxFileBytes?: number } | null
}

export class RequestError extends Error {
  constructor(readonly problem: Problem, readonly status: number, readonly retryAfter: number) {
    super(problem.message)
  }
}

interface RequestOptions {
  write?: boolean
  method?: 'DELETE' | 'PUT'
  body?: object
  key?: string
  modelApiKey?: string
  timeoutMs?: number
}

export const session = shallowRef<Session | null>(null)
export const sessionError = shallowRef('')
export const sessionExpired = shallowRef(false)
export const accountUnavailable = shallowRef(false)
let sessionRequest: Promise<Session> | undefined
let activityRequest: Promise<void> | undefined
let sessionGeneration = 0
let sessionRequests = new AbortController()

export function setSession(value: Session | null) {
  sessionGeneration++
  sessionRequests.abort()
  sessionRequests = new AbortController()
  session.value = value
  sessionExpired.value = false
  if (value?.user) accountUnavailable.value = false
  sessionRequest = undefined
  activityRequest = undefined
}

function ensureCurrentSession(generation: number) {
  if (generation !== sessionGeneration) {
    throw new RequestError({ code: 'SESSION_CHANGED', field: null, message: '' }, 401, 0)
  }
}

async function send<T>(path: string, options: RequestOptions = {}, observe?: (response: Response) => void): Promise<T> {
  const generation = sessionGeneration
  const requests = sessionRequests
  const context = await tabContext()
  ensureCurrentSession(generation)
  const headers = new Headers()
  headers.set('X-Tab-Context-Id', context)
  if ((options.write || options.method) && session.value) headers.set('X-CSRF-TOKEN', session.value.csrfToken)
  if (options.key) headers.set('Idempotency-Key', options.key)
  if (options.modelApiKey) headers.set('X-Model-Api-Key', options.modelApiKey)
  const multipart = options.body instanceof FormData
  if (options.body && !multipart) headers.set('Content-Type', 'application/json')

  const timeout = AbortSignal.timeout(options.timeoutMs ?? (multipart ? 120000 : 12000))
  let response: Response
  let payload
  try {
    response = await fetch(`/api/v1${path}`, {
      method: options.method ?? (options.write ? 'POST' : 'GET'),
      headers,
      body: multipart ? options.body as FormData : options.body ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.any([requests.signal, timeout]),
    })
    if (response.status !== 204) payload = await response.json()
  } catch (error) {
    ensureCurrentSession(generation)
    throw error
  }
  ensureCurrentSession(generation)
  observe?.(response)
  if (response.status === 204) return undefined as T
  if (!response.ok) throw responseError(response, payload, path)
  return payload.data as T
}

function responseError(response: Response, payload: { error?: Problem } | null, path: string) {
  if (payload?.error?.code === 'SESSION_EXPIRED') sessionExpired.value = true
  if (payload?.error?.code === 'ACCOUNT_UNAVAILABLE' && session.value?.user && path !== '/auth/login') {
    setSession(null)
    accountUnavailable.value = true
  }
  return new RequestError(payload?.error ?? { code: 'NETWORK', field: null, message: '服务暂不可用，请重试。' },
    response.status, Number(response.headers.get('Retry-After')) || 0)
}

export async function openEventStream(path: string, signal: AbortSignal) {
  checkExpiration()
  const generation = sessionGeneration
  const streamSignal = AbortSignal.any([signal, sessionRequests.signal])
  const context = await tabContext()
  ensureCurrentSession(generation)
  const response = await fetch(`/api/v1${path}`, {
    headers: { 'X-Tab-Context-Id': context, Accept: 'text/event-stream' },
    signal: streamSignal,
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    ensureCurrentSession(generation)
    throw responseError(response, payload, path)
  }
  ensureCurrentSession(generation)
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    await response.body?.cancel()
    throw new Error('Invalid event stream')
  }
  return response.body
}

export function readSession(recognizeExpiry = true) {
  if (!sessionRequest) {
    const generation = sessionGeneration
    let expired = false
    let deleted = false
    sessionError.value = ''
    const request = send<Session>('/auth/session', {}, response => {
      expired = recognizeExpiry && response.headers.get('X-Session-Expired') === '1'
      deleted = response.headers.get('X-Account-Unavailable') === '1'
    }).then(value => {
      if (generation !== sessionGeneration) return session.value ?? value
      if (deleted) {
        setSession(value)
        accountUnavailable.value = true
        return value
      }
      if (expired) sessionExpired.value = true
      if (sessionExpired.value && session.value?.user) return session.value
      const before = session.value?.user
      if (before?.id !== value.user?.id || before?.mustChangePassword !== value.user?.mustChangePassword
        || before?.role !== value.user?.role) {
        setSession(value)
      } else {
        session.value = value
      }
      return value
    }).catch((error: unknown) => {
      if (generation === sessionGeneration) sessionError.value = message(error)
      throw error
    }).finally(() => { if (sessionRequest === request) sessionRequest = undefined })
    sessionRequest = request
  }
  return sessionRequest
}

function checkExpiration() {
  if (sessionExpired.value) throw new RequestError({ code: 'SESSION_EXPIRED', field: null, message: '' }, 401, 0)
}

async function sendActivity(generation: number) {
  try {
    return await send<SessionActivity>('/auth/activity', { write: true })
  } catch (error) {
    if (generation !== sessionGeneration || !(error instanceof RequestError)) throw error
    if (error.problem.code === 'CSRF_INVALID') {
      const refreshed = await readSession()
      checkExpiration()
      if (generation === sessionGeneration && refreshed.user) return send<SessionActivity>('/auth/activity', { write: true })
    }
    if (error.problem.code === 'AUTH_REQUIRED') await readSession()
    throw error
  }
}

export function recordActivity() {
  if (!activityRequest) {
    const generation = sessionGeneration
    const request = sendActivity(generation).then(state => {
      if (generation === sessionGeneration && session.value && !sessionExpired.value) {
        session.value = { ...session.value, ...state }
      }
    }).finally(() => { if (activityRequest === request) activityRequest = undefined })
    activityRequest = request
  }
  return activityRequest
}

export function pendingActivity() {
  return activityRequest
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  checkExpiration()
  const write = options.write || options.method
  const generation = sessionGeneration
  if (write && !session.value) await readSession()
  ensureCurrentSession(generation)
  if (write && activityRequest) {
    await activityRequest
    checkExpiration()
    ensureCurrentSession(generation)
  }
  try {
    return await send<T>(path, options)
  } catch (error) {
    ensureCurrentSession(generation)
    if (error instanceof RequestError) {
      if (error.problem.code === 'CSRF_INVALID') {
        const before = session.value?.user
        const refreshed = await readSession()
        // An operation belongs to the account that originally submitted it.
        checkExpiration()
        if (generation === sessionGeneration && before?.id === refreshed.user?.id
          && before?.mustChangePassword === refreshed.user?.mustChangePassword) {
          return send<T>(path, options)
        }
      }
      if (['AUTH_REQUIRED', 'PASSWORD_CHANGE_REQUIRED'].includes(error.problem.code)) await readSession()
    }
    throw error
  }
}

export function message(error: unknown) {
  if (error instanceof RequestError && error.problem.code === 'SESSION_EXPIRED') return ''
  return error instanceof RequestError ? error.message : '暂时无法连接服务，请稍后重试。'
}

export function landing(user: User) {
  return user.mustChangePassword ? '/change-password' : user.role === 'ADMIN' ? '/admin/users' : '/model-intro'
}

export function guardedPath(path: string, user: User | null) {
  if (path === '/environment') return path
  const guestPage = path === '/login' || path === '/register'
  if (!user) return guestPage ? path : '/login'
  if (user.mustChangePassword || guestPage || path === '/change-password' || path === '/') return landing(user)
  const adminPage = path.startsWith('/admin/')
  return adminPage !== (user.role === 'ADMIN') ? landing(user) : path
}
