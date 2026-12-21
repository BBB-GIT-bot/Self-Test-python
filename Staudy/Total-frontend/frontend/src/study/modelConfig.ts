import { shallowReactive, watch } from 'vue'
import { session } from '../accounts/api'

export type ModelProvider = 'OPENAI' | 'DEEPSEEK'

export interface ModelSelection {
  provider: ModelProvider
  model: string
}

export interface ModelConfig extends ModelSelection {
  apiKey: string
}

export interface ProviderConsent {
  provider: ModelProvider
  consentVersion: string
  accepted: boolean
  acceptedAt: string | null
}

export const modelProviders = {
  OPENAI: { name: 'OpenAI', endpoint: 'https://api.openai.com/v1/chat/completions', recommended: ['gpt-5-mini'] },
  DEEPSEEK: { name: 'DeepSeek', endpoint: 'https://api.deepseek.com/chat/completions', recommended: ['deepseek-flash', 'deepseek-v4-pro'] },
} as const

interface ModelProbe {
  config: ModelConfig
  status: 'pending' | 'passed' | 'invalid'
  previouslyInvalid?: boolean
}

const probes = shallowReactive(new Map<string, ModelProbe>())
const generationOrigins = new Map<string, { jobId: string; version: number; probe: ModelProbe }>()

watch(() => session.value?.user?.id, (_, previous) => {
  if (!previous) return
  probes.delete(previous)
  generationOrigins.clear()
}, { flush: 'sync' })

function sameConfig(left: ModelConfig, right: ModelConfig) {
  return left.provider === right.provider && left.model === right.model && left.apiKey === right.apiKey
}

export function modelProbe(accountId: string, config: ModelConfig) {
  const probe = probes.get(accountId)
  return probe && sameConfig(probe.config, config) ? probe : undefined
}

export function beginModelProbe(accountId: string, config: ModelConfig) {
  const probe: ModelProbe = {
    config, status: 'pending', previouslyInvalid: modelProbe(accountId, config)?.status === 'invalid',
  }
  probes.set(accountId, probe)
  return probe
}

export function clearModelProbe(accountId: string) {
  probes.delete(accountId)
}

export function finishModelProbe(accountId: string, expected: ModelProbe) {
  if (probes.get(accountId) !== expected) return
  if (expected.previouslyInvalid) probes.set(accountId, { config: expected.config, status: 'invalid' })
  else probes.delete(accountId)
}

export function passModelProbe(accountId: string, expected: ModelProbe) {
  if (probes.get(accountId) === expected) probes.set(accountId, { config: expected.config, status: 'passed' })
}

export function recordGenerationOrigin(testId: string, jobId: string, version: number, probe: ModelProbe) {
  generationOrigins.set(testId, { jobId, version, probe })
}

const modelCapabilityErrors = new Set([
  'MODEL_GENERATION_UNSUPPORTED', 'MODEL_AUTH_FAILED', 'MODEL_PERMISSION_DENIED',
  'MODEL_NOT_AVAILABLE', 'MODEL_FORMAT_UNSUPPORTED',
])

export function settleGenerationProbe(accountId: string, testId: string, jobId: string, version: number, error?: string) {
  const origin = generationOrigins.get(testId)
  if (!origin || origin.jobId !== jobId || version <= origin.version) return false
  generationOrigins.delete(testId)
  if (version !== origin.version + 1 || !error || !modelCapabilityErrors.has(error)
      || probes.get(accountId) !== origin.probe) return false
  const saved = readModelConfig(accountId)
  if (!saved || !sameConfig(saved, origin.probe.config)) return false
  probes.set(accountId, { ...origin.probe, status: 'invalid' })
  return true
}

function storageKey(accountId: string) {
  return `staudy:model-config:${accountId}`
}

export function readModelConfig(accountId: string): ModelConfig | undefined {
  try {
    const raw = localStorage.getItem(storageKey(accountId))
    if (!raw) return
    const value: Partial<ModelConfig> | null = JSON.parse(raw)
    if (value && (value.provider === 'OPENAI' || value.provider === 'DEEPSEEK')
        && typeof value.model === 'string' && value.model.trim()
        && typeof value.apiKey === 'string' && value.apiKey.trim()) {
      return { provider: value.provider, model: value.model.trim(), apiKey: value.apiKey.trim() }
    }
  } catch {
    // A blocked or invalid browser entry can be replaced from model settings.
  }
}

export function saveModelConfig(accountId: string, config: ModelConfig) {
  localStorage.setItem(storageKey(accountId), JSON.stringify(config))
  if (!modelProbe(accountId, config)) clearModelProbe(accountId)
}
