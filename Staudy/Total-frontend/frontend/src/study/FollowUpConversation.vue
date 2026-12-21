<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { api, message, openEventStream, RequestError, session, sessionExpired } from '../accounts/api'
import { tabStorageKey } from '../accounts/tabContext'
import ActionDialog from '../accounts/ActionDialog.vue'
import ModelConfigDialog from './ModelConfigDialog.vue'
import ModelConsentDialog from './ModelConsentDialog.vue'
import RichStudyText from './RichStudyText.vue'
import { followUpEvents } from './followUpEvents'
import { readModelConfig, type ModelConfig, type ProviderConsent } from './modelConfig'
import { wrongPath, type ChatInput, type ChatTurn } from './reviewTypes'

const props = defineProps<{ testId: string; wrongId: string; attemptId?: string }>()
const accountId = session.value?.user?.id ?? ''
const path = `${wrongPath(props.testId, props.wrongId)}/messages`
const storageKey = tabStorageKey(`edit:follow-up:${accountId}:${props.wrongId}:${props.attemptId}`)
const turns = shallowRef<ChatTurn[]>([])
const draft = ref('')
const composing = ref(false)
const reading = ref(true)
const busy = ref(false)
const error = ref('')
const readError = ref('')
const consentError = ref('')
const viewport = ref<HTMLElement>()
const modelDialog = ref<'missing' | 'edit'>()
const pending = shallowRef<ChatInput>()
const submitted = shallowRef<ChatInput>()
const consentDialog = shallowRef<{ config: ModelConfig; consent: ProviderConsent }>()
const partial = shallowRef<{ jobId: string; text: string }>()
const processing = computed(() => turns.value.find(turn => turn.status === 'WAITING' || turn.status === 'RUNNING'))
const tooLong = computed(() => Array.from(draft.value).length > 2000)
const canSubmit = computed(() => Boolean(draft.value.trim()) && !tooLong.value && !composing.value && !busy.value
  && !processing.value && !modelDialog.value && !consentDialog.value)
let disposed = false
let readVersion = 0
let recovery: number | undefined
let subscription: AbortController | undefined
let currentDraft: ChatInput | undefined

if (props.attemptId) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') as ChatInput | null
    if (saved && saved.attemptId === props.attemptId && typeof saved.content === 'string') {
      draft.value = saved.content
      currentDraft = saved
    }
  } catch {
    // The current message remains usable if browser storage is unavailable.
  }
}

function saveDraft(value: ChatInput | undefined) {
  currentDraft = value
  try {
    if (value) sessionStorage.setItem(storageKey, JSON.stringify(value))
    else sessionStorage.removeItem(storageKey)
  } catch {
    // Keep the draft in memory for this page.
  }
}

function clearCompletedDraft(items: ChatTurn[]) {
  const messageId = currentDraft?.clientMessageId
  if (!messageId || !items.some(turn => turn.clientMessageId === messageId && turn.status === 'SUCCEEDED')) return
  draft.value = ''
  saveDraft(undefined)
}

function onInput(event: Event) {
  if (!props.attemptId) return
  const content = (event.target as HTMLTextAreaElement).value
  if (content === draft.value) return
  draft.value = content
  saveDraft(content ? { attemptId: props.attemptId, clientMessageId: crypto.randomUUID(), content } : undefined)
}

const active = () => !disposed && !sessionExpired.value && session.value?.user?.id === accountId

async function scrollLatest() {
  await nextTick()
  if (active() && viewport.value) viewport.value.scrollTop = viewport.value.scrollHeight
}

function merge(turn: ChatTurn) {
  const index = turns.value.findIndex(it => it.id === turn.id)
  if (index < 0) turns.value = [...turns.value, turn]
  else turns.value = turns.value.map(it => it.id === turn.id ? turn : it)
}

function stopReading() {
  window.clearTimeout(recovery)
  subscription?.abort()
  subscription = undefined
}

async function subscribe(turn: ChatTurn, version: number) {
  const jobId = turn.jobId
  if (!jobId) return
  const controller = new AbortController()
  subscription = controller
  const relevant = () => active() && !controller.signal.aborted && version === readVersion
    && processing.value?.jobId === jobId
  let seq = -1
  let terminal = false
  try {
    const stream = await openEventStream(`${path}/${encodeURIComponent(turn.id)}/events?jobId=${encodeURIComponent(jobId)}`,
      controller.signal)
    for await (const { event, body } of followUpEvents(stream)) {
      if (!relevant()) return
      if (body.jobId !== jobId || body.turnId !== turn.id) continue
      if (event === 'snapshot' && seq === -1) {
        if (typeof body.text !== 'string' || !['WAITING', 'RUNNING', 'SUCCEEDED', 'FAILED'].includes(body.status)) break
        seq = body.seq
        partial.value = { jobId, text: body.text }
        terminal = body.status === 'SUCCEEDED' || body.status === 'FAILED'
      } else if (body.seq <= seq) {
        continue
      } else if (seq < 0 || body.seq !== seq + 1) {
        break
      } else if (event === 'delta' && typeof body.text === 'string' && partial.value?.jobId === jobId) {
        seq = body.seq
        const text = partial.value.text + body.text
        if (text.length > 16000) break
        partial.value = { jobId, text }
      } else if (event === 'done' || event === 'error') {
        terminal = true
      } else {
        break
      }
      if (terminal) break
      void scrollLatest()
    }
  } catch {
    // A failed subscription always goes through the saved conversation and job.
  } finally {
    if (relevant()) recovery = window.setTimeout(() => void load(), terminal ? 0 : 700)
    if (subscription === controller) subscription = undefined
  }
}

async function load() {
  if (!active()) return
  stopReading()
  const version = ++readVersion
  try {
    const data = await api<{ items: ChatTurn[] }>(path)
    if (!active() || version !== readVersion) return
    const changed = turns.value.length !== data.items.length
      || data.items.some((turn, index) => turn.reply !== turns.value[index]?.reply)
    turns.value = data.items
    const existing = processing.value
    if (!existing || partial.value?.jobId !== existing.jobId) partial.value = undefined
    clearCompletedDraft(data.items)
    readError.value = ''
    if (changed) void scrollLatest()
    if (existing?.jobId) {
      const job = await api<{ id: string; status: string }>(`/jobs/${encodeURIComponent(existing.jobId)}`)
      if (!active() || version !== readVersion) return
      if (job.id !== existing.jobId || ['FAILED', 'SUCCEEDED'].includes(job.status)) {
        recovery = window.setTimeout(() => void load(), 150)
      } else {
        void subscribe(existing, version)
      }
    }
  } catch (failure) {
    if (active() && version === readVersion) {
      readError.value = message(failure)
      if (failure instanceof RequestError && [401, 403, 404].includes(failure.status)) partial.value = undefined
      else if (processing.value) recovery = window.setTimeout(() => void load(), 1200)
    }
  } finally {
    if (active() && version === readVersion) {
      reading.value = false
    }
  }
}
onMounted(() => void load())
onScopeDispose(() => {
  disposed = true
  stopReading()
})
watch([sessionExpired, () => session.value?.user?.id], () => {
  if (!active()) {
    stopReading()
    partial.value = undefined
  }
})

function consentPath(config: ModelConfig) {
  return `/models/consents/${config.provider}`
}

function cancel() {
  modelDialog.value = undefined
  consentDialog.value = undefined
  consentError.value = ''
  pending.value = undefined
}

async function send(input: ChatInput, config: ModelConfig) {
  const { clientMessageId, attemptId, content } = input
  submitted.value = input
  void scrollLatest()
  let response
  try {
    response = await api<{ turn: ChatTurn }>(path, {
      write: true, modelApiKey: config.apiKey,
      body: { clientMessageId, attemptId, content, provider: config.provider, model: config.model },
    })
  } finally {
    submitted.value = undefined
  }
  if (!active()) return
  stopReading()
  const version = ++readVersion
  merge(response.turn)
  clearCompletedDraft([response.turn])
  pending.value = undefined
  void scrollLatest()
  if (processing.value?.jobId === response.turn.jobId) void subscribe(response.turn, version)
  else void load()
}

async function prepare(input: ChatInput, config = readModelConfig(accountId)) {
  if (!active() || busy.value) return
  pending.value = input
  error.value = ''
  if (!config) {
    modelDialog.value = 'missing'
    return
  }
  busy.value = true
  try {
    const consent = await api<ProviderConsent>(consentPath(config))
    if (!active()) return
    if (consent.accepted) await send(input, config)
    else consentDialog.value = { config, consent }
  } catch (failure) {
    if (!active()) return
    error.value = message(failure)
    if (failure instanceof RequestError && failure.problem.code === 'FOLLOW_UP_IN_PROGRESS') void load()
  } finally {
    busy.value = false
  }
}

function submit() {
  if (currentDraft && canSubmit.value) void prepare(currentDraft)
}

function handleKey(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || composing.value || event.keyCode === 229) return
  event.preventDefault()
  if (!event.repeat) submit()
}

function saved(config: ModelConfig) {
  modelDialog.value = undefined
  if (pending.value) void prepare(pending.value, config)
}

async function accept() {
  const setup = consentDialog.value
  const request = pending.value
  if (!setup || !request || busy.value) return
  busy.value = true
  consentError.value = ''
  try {
    await api(consentPath(setup.config), {
      method: 'PUT', body: { consentVersion: setup.consent.consentVersion, accepted: true },
    })
    if (!active()) return
    consentDialog.value = undefined
    await send(request, setup.config)
  } catch (failure) {
    if (!active()) return
    if (consentDialog.value) consentError.value = message(failure)
    else error.value = message(failure)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="follow-up" aria-label="题内追问">
    <h3>题内追问</h3>
    <p v-if="reading" role="status">正在读取对话…</p>
    <div v-if="readError" role="alert">
      <p class="error">{{ readError }}</p>
      <button type="button" class="secondary" @click="load()">重新读取对话</button>
    </div>
    <p v-if="!reading && !readError && !turns.length && !submitted" class="muted">还没有追问。</p>
    <div v-if="turns.length || submitted" ref="viewport" class="chat-history" aria-label="对话历史" tabindex="0">
      <div v-for="turn in turns" :key="turn.id" class="chat-turn">
        <p class="chat-user">{{ turn.content }}</p>
        <div class="chat-reply">
          <RichStudyText v-if="turn.status === 'SUCCEEDED' && turn.reply" :text="turn.reply" />
          <template v-else-if="turn.status === 'WAITING' || turn.status === 'RUNNING'">
            <RichStudyText v-if="partial?.jobId === turn.jobId && partial.text" :text="partial.text" />
            <p v-else class="muted" role="status">正在等待回复…</p>
          </template>
          <template v-else-if="turn.failure">
            <p class="error" role="alert"><strong>回复未完成</strong> · {{ turn.failure.message }}</p>
            <button v-if="turn.failure.retryable" type="button" class="secondary" :disabled="busy || !!processing"
              @click="prepare(turn)">重试发送</button>
          </template>
        </div>
      </div>
      <div v-if="submitted && !turns.some(turn => turn.clientMessageId === submitted?.clientMessageId)" class="chat-turn">
        <p class="chat-user">{{ submitted.content }}</p>
        <p class="chat-reply muted" role="status">正在提交追问…</p>
      </div>
    </div>
    <form v-if="attemptId" class="chat-form" @submit.prevent="submit">
      <label class="field">
        <span>追问内容</span>
        <textarea :value="draft" rows="3" :disabled="busy" :aria-invalid="tooLong || undefined"
          @input="onInput" @keydown="handleKey" @compositionstart="composing = true" @compositionend="composing = false"></textarea>
      </label>
      <p v-if="tooLong" role="alert" class="error">追问内容不能超过 2000 字符。</p>
      <button type="submit" :disabled="!canSubmit">发送追问</button>
    </form>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
  </section>
  <ActionDialog v-if="modelDialog === 'missing'" title="请先配置模型" @close="cancel">
    <p>发送追问需要模型配置，当前答案与追问内容已保留。</p>
    <div class="actions">
      <button type="button" @click="modelDialog = 'edit'">去配置</button>
      <button type="button" class="secondary" @click="cancel">暂不配置</button>
    </div>
  </ActionDialog>
  <ModelConfigDialog v-if="modelDialog === 'edit'" :account-id="accountId" @close="cancel" @saved="saved" />
  <ModelConsentDialog v-if="consentDialog" :provider="consentDialog.config.provider" operation="follow-up"
    :busy="busy" :error="consentError" @close="cancel" @accept="accept" />
</template>
