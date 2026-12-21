import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { api, message, RequestError, session, sessionExpired } from '../accounts/api'
import { tabStorageKey } from '../accounts/tabContext'
import { displayFileName, fileBody, type Batch, type CleanupJob, type Difficulty, type Quota, type TestDetail,
  type UploadFile, type UploadSelection } from './types'

export interface PendingUpload { key: string; name: string; size: number; relativePath?: string | null }
interface SavedDraft {
  id: string
  name: string
  difficulty: Difficulty
  nameOnly?: true
  selected: string[]
  pending: PendingUpload[]
  submission?: { signature: string; key: string }
}

type SharedDraft = Omit<SavedDraft, 'selected' | 'submission'>
interface LocalState { draft: SavedDraft | null; jobs: string[] }

function draftStorageKey(accountId: string) {
  return `staudy:upload:${accountId}`
}

export function savedDraftId(accountId: string) {
  return readLocal(draftStorageKey(accountId)).draft?.id
}

export function useDraft() {
  const accountId = session.value!.user!.id
  const key = draftStorageKey(accountId)
  const selectionKey = (batchId: string) => tabStorageKey(`edit:upload:${accountId}:${batchId}`)
  const editKey = tabStorageKey(`edit:upload-current:${accountId}`)
  const pendingKey = tabStorageKey(`edit:upload-create:${accountId}`)
  const restored = readLocal(key)
  const attempted = readPendingCreation(pendingKey)
  if (attempted && restored.draft?.id !== attempted.id) {
    restored.draft = { ...attempted, selected: [] }
  }
  const previousEdit = sessionStorage.getItem(editKey)
  if (previousEdit && restored.draft?.id !== previousEdit) sessionStorage.removeItem(selectionKey(previousEdit))
  if (restored.draft) {
    const edit = readSelection(selectionKey(restored.draft.id))
    restored.draft.selected = edit.selected
    restored.draft.submission = edit.submission ?? restored.draft.submission
  }
  const draft = ref<SavedDraft | null>(restored.draft)
  const cleaning = ref<string[]>(restored.jobs)
  const quota = shallowRef<Quota>()
  const batch = shallowRef<Batch>()
  const success = shallowRef<TestDetail>()
  const loading = ref(true)
  const busy = ref(false)
  const error = ref('')
  const notice = ref('')
  const cleanupStatus = ref('')
  const transferErrors = ref<{ key: string; name: string; message: string }[]>([])
  const readyIds = computed(() => new Set(batch.value?.id === draft.value?.id && batch.value?.status === 'OPEN'
    ? batch.value.files.filter(file => file.status === 'READY').map(file => file.id) : []))
  const selected = computed(() => (draft.value?.selected ?? []).filter(id => readyIds.value.has(id)))
  const working = computed(() => batch.value?.files.some(file => file.status === 'WAITING' || file.status === 'PROCESSING'))
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let batchRead = 0
  let quotaRead = 0
  let batchRequest: { signature: string; key: string } | undefined

  function saveSelection(current: SavedDraft) {
    sessionStorage.setItem(editKey, current.id)
    sessionStorage.setItem(selectionKey(current.id), JSON.stringify({
      selected: current.selected, submission: current.submission,
    }))
  }

  function save(replaceDraft = false, closedId?: string) {
    if (stopped) return
    const current = draft.value
    let shared: SharedDraft | null = readLocal(key).draft
    if (current) {
      const { selected, submission, ...sharedDraft } = current
      saveSelection(current)
      if (replaceDraft || shared?.id === current.id) shared = sharedDraft
    } else if (shared?.id === closedId) {
      shared = null
    }
    localStorage.setItem(key, JSON.stringify({ draft: shared, jobs: cleaning.value }))
  }

  async function loadQuota() {
    const read = ++quotaRead
    const fresh = await api<Quota>('/storage/quota')
    if (!stopped && read === quotaRead) quota.value = fresh
    return fresh
  }

  async function committed(testId: string) {
    success.value = await api<TestDetail>(`/tests/${testId}`)
    error.value = ''
  }

  async function closeDraft() {
    const id = draft.value?.id
    if (id) sessionStorage.removeItem(selectionKey(id))
    sessionStorage.removeItem(editKey)
    sessionStorage.removeItem(pendingKey)
    draft.value = null
    batch.value = undefined
    success.value = undefined
    transferErrors.value = []
    error.value = ''
    batchRequest = undefined
    save(false, id)
  }

  async function trackDiscard(id: string) {
    const result = await api<{ jobId: string }>(`/upload-batches/${id}`, { method: 'DELETE' })
    if (!cleaning.value.includes(result.jobId)) cleaning.value.push(result.jobId)
    cleanupStatus.value = '正在清理草稿…'
    await closeDraft()
  }

  async function refreshBatch() {
    const id = draft.value?.id
    if (!id) return
    const read = ++batchRead
    try {
      const result = await api<Batch>(`/upload-batches/${id}`)
      if (draft.value?.id !== id || read !== batchRead || stopped) return
      if (result.status === 'DISCARDED') {
        await trackDiscard(id)
        notice.value = '该草稿已放弃或过期，请重新创建。'
        return
      }
      batch.value = result
      if (result.status === 'COMMITTED' && result.testId) {
        if (!success.value) await committed(result.testId)
        return
      }
      const received = new Set(result.files.map(file => file.uploadRequestId))
      draft.value.pending = draft.value.pending.filter(item => !received.has(item.key))
      transferErrors.value = transferErrors.value.filter(item => !received.has(item.key))
      draft.value.selected = selected.value
      save()
    } catch (failure) {
      if (draft.value?.id !== id || read !== batchRead || stopped) return
      if (!(failure instanceof RequestError && failure.status === 404)) throw failure
      await closeDraft()
      notice.value = '该草稿已不可用，请重新创建。'
    }
  }

  async function pollCleanup() {
    if (!cleaning.value.length) return
    let lastFailure = ''
    let completed = false
    for (const id of [...cleaning.value]) {
      try {
        const job = await api<CleanupJob>(`/jobs/${id}`)
        if (job.status === 'SUCCEEDED') {
          await loadQuota()
          cleaning.value = cleaning.value.filter(value => value !== id)
          save()
          completed = true
        } else if (job.status === 'FAILED') {
          lastFailure = job.failure?.message ?? '草稿清理失败，后台将重试。'
        }
      } catch (failure) {
        if (failure instanceof RequestError && failure.status === 404) {
          cleaning.value = cleaning.value.filter(value => value !== id)
          save()
        } else {
          lastFailure = message(failure)
        }
      }
    }
    cleanupStatus.value = lastFailure || (cleaning.value.length ? '正在清理草稿…' : completed ? '草稿已清理，容量已更新。' : '')
  }

  async function load() {
    loading.value = true
    error.value = ''
    try {
      await loadQuota()
      await refreshBatch()
      if (batch.value?.status === 'OPEN') notice.value = '已恢复此浏览器中的上传草稿。'
      await pollCleanup()
    } catch (failure) {
      error.value = message(failure)
    } finally {
      loading.value = false
    }
  }

  async function poll() {
    if (stopped || sessionExpired.value) return
    try {
      if (!busy.value && !loading.value) {
        if (draft.value && !success.value) {
          const wasWorking = working.value
          await refreshBatch()
          if (wasWorking && !working.value) await loadQuota()
        }
        await pollCleanup()
      }
    } catch (failure) {
      error.value = message(failure)
    } finally {
      if (!stopped && !sessionExpired.value) timer = setTimeout(poll, 850)
    }
  }

  onMounted(async () => {
    await load()
    if (!stopped && !sessionExpired.value) timer = setTimeout(poll, 850)
  })
  onUnmounted(() => { stopped = true; clearTimeout(timer) })

  async function start(name: string) {
    const input = { name }
    const signature = JSON.stringify(input)
    if (batchRequest?.signature !== signature) batchRequest = { signature, key: crypto.randomUUID() }
    const result = await api<Batch>('/upload-batches', { write: true, body: input, key: batchRequest.key })
    if (draft.value && draft.value.id !== result.id) {
      sessionStorage.removeItem(selectionKey(draft.value.id))
      sessionStorage.removeItem(pendingKey)
    }
    draft.value = { id: result.id, name: result.name, difficulty: result.difficulty, nameOnly: true, pending: [], selected: [] }
    batch.value = result
    save(true)
  }

  async function transfer(file: File, pending: PendingUpload, id: string) {
    try {
      await api<UploadFile>(`/upload-batches/${id}/files`, {
        write: true, key: pending.key, body: fileBody(file, pending.relativePath),
      })
      if (draft.value?.id === id) {
        draft.value.pending = draft.value.pending.filter(item => item.key !== pending.key)
        save()
      }
    } catch (failure) {
      transferErrors.value.push({ key: pending.key, name: pending.relativePath ?? file.name, message: message(failure) })
      // Definitive validation and quota responses never accepted the bytes.
      if (failure instanceof RequestError && failure.status < 500 && failure.status !== 429 && draft.value?.id === id) {
        draft.value.pending = draft.value.pending.filter(item => item.key !== pending.key)
        save()
      }
      if (failure instanceof RequestError && failure.problem.code === 'QUOTA_EXCEEDED') throw failure
    }
  }

  async function append(files: UploadSelection[], previous?: PendingUpload, sent?: (selection: UploadSelection) => void) {
    if (!draft.value || busy.value) return
    const id = draft.value.id
    busy.value = true
    error.value = ''
    transferErrors.value = []
    try {
      await refreshBatch()
      if (draft.value?.id !== id || batch.value?.status !== 'OPEN') return
      if (previous && !draft.value.pending.some(item => item.key === previous.key)) return
      if (previous && (files[0]?.file.name !== previous.name || files[0]?.file.size !== previous.size)) {
        error.value = '请选择与原记录名称和大小一致的文件。'
        return
      }
      for (const selection of files) {
        if (stopped) break
        const { file, relativePath } = selection
        const pending = previous ?? { key: crypto.randomUUID(), name: file.name, size: file.size, relativePath }
        if (!previous) {
          draft.value.pending.push(pending)
          save()
        }
        await transfer(file, pending, id)
        sent?.(selection)
      }
      if (!stopped) await Promise.all([refreshBatch(), loadQuota()])
    } catch (failure) {
      error.value = message(failure)
      if (failure instanceof RequestError && failure.problem.code === 'QUOTA_EXCEEDED') {
        if (!stopped) await Promise.all([refreshBatch(), loadQuota()]).catch(problem => { error.value = message(problem) })
        return 'quota'
      }
    } finally {
      busy.value = false
    }
  }

  async function retry(file: UploadFile, replacement?: File) {
    if (!draft.value || busy.value) return
    if (replacement && (file.fileName !== replacement.name || file.sizeBytes !== replacement.size)) {
      error.value = `请选择原文件重新传输（${displayFileName(file)}）。`
      return
    }
    busy.value = true
    error.value = ''
    try {
      await api(`/upload-batches/${draft.value.id}/files/${file.id}/retry`, {
        write: true, key: crypto.randomUUID(), body: replacement ? fileBody(replacement, file.relativePath) : undefined,
      })
      await Promise.all([refreshBatch(), loadQuota()])
    } catch (failure) {
      error.value = message(failure)
    } finally {
      busy.value = false
    }
  }

  function toggle(id: string) {
    if (!draft.value || busy.value || !readyIds.value.has(id)) return
    draft.value.selected = selected.value.includes(id) ? selected.value.filter(value => value !== id) : [...selected.value, id]
    saveSelection(draft.value)
  }

  function toggleAll() {
    if (!draft.value || busy.value || !readyIds.value.size) return
    draft.value.selected = selected.value.length === readyIds.value.size ? [] : [...readyIds.value]
    saveSelection(draft.value)
  }

  async function submit() {
    if (!draft.value || !selected.value.length || busy.value) return
    busy.value = true
    error.value = ''
    const current = draft.value
    const input = { name: current.name, batchId: current.id, fileIds: [...selected.value].sort() }
    // Keep the V3 request signature so a restored draft can confirm an earlier creation.
    const signature = JSON.stringify({ name: input.name, difficulty: current.difficulty, batchId: input.batchId, fileIds: input.fileIds })
    if (current.submission?.signature !== signature) current.submission = { signature, key: crypto.randomUUID() }
    save()
    const { selected: _selected, submission: _submission, ...attemptedDraft } = current
    sessionStorage.setItem(pendingKey, JSON.stringify(attemptedDraft))
    try {
      const body = current.nameOnly ? input : { ...input, difficulty: current.difficulty }
      success.value = await api<TestDetail>('/tests', { write: true, body, key: current.submission.key })
    } catch (failure) {
      const testId = failure instanceof RequestError ? failure.problem.details?.testId : undefined
      if (testId) {
        try { await committed(testId) } catch (detailError) { error.value = message(detailError) }
      } else {
        const definitive = failure instanceof RequestError && failure.status < 500 && failure.status !== 429
        if (definitive) sessionStorage.removeItem(pendingKey)
        if (!definitive || (failure instanceof RequestError
            && (failure.problem.code === 'FILE_NOT_READY' || failure.status === 404))) {
          await refreshBatch().catch(() => undefined)
        }
        if (!success.value && draft.value?.id === current.id) error.value = message(failure)
      }
    } finally {
      busy.value = false
    }
  }

  async function discard() {
    if (!draft.value || busy.value) return
    busy.value = true
    error.value = ''
    try {
      await trackDiscard(draft.value.id)
      notice.value = '已放弃草稿。'
    } catch (failure) {
      error.value = message(failure)
    } finally {
      busy.value = false
    }
  }

  return {
    draft, batch, quota, success, loading, busy, error, notice, cleanupStatus, transferErrors, selected, readyIds, working,
    load, loadQuota, start, append, retry, toggle, toggleAll, submit, discard, closeDraft, save,
  }
}

function readPendingCreation(key: string): SharedDraft | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null') as SharedDraft | null
    if (value?.id && Array.isArray(value.pending)) return value
  } catch {
    // Account-level draft recovery is still available.
  }
  return null
}

function readSelection(key: string): Pick<SavedDraft, 'selected' | 'submission'> {
  try {
    const edit = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (Array.isArray(edit?.selected)) return edit
  } catch {
    // An unreadable selection leaves the account's draft available for reuse.
  }
  return { selected: [] }
}

function readLocal(key: string): LocalState {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? 'null') as LocalState | null
    if (data && Array.isArray(data.jobs)) return data
  } catch {
    // A malformed browser cache cannot override server state.
  }
  return { draft: null, jobs: [] }
}
