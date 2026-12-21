<script setup lang="ts">
import { computed, onScopeDispose, reactive, ref, watch } from 'vue'
import ActionDialog from '../accounts/ActionDialog.vue'
import PasswordField from '../accounts/PasswordField.vue'
import { api, message } from '../accounts/api'
import {
  beginModelProbe, clearModelProbe, finishModelProbe, modelProbe, modelProviders, passModelProbe, readModelConfig, saveModelConfig,
  type ModelConfig, type ModelProvider,
} from './modelConfig'

const props = defineProps<{ accountId: string }>()
const emit = defineEmits<{ close: []; saved: [config: ModelConfig] }>()
const saved = readModelConfig(props.accountId)
const provider = ref<ModelProvider>(saved?.provider ?? 'OPENAI')
const drafts = reactive({
  OPENAI: { apiKey: '', model: '' },
  DEEPSEEK: { apiKey: '', model: '' },
})
if (saved) drafts[saved.provider] = { apiKey: saved.apiKey, model: saved.model }
const draft = computed(() => drafts[provider.value])
const busy = ref(false)
const error = ref('')
let probeVersion = 0
let pendingProbe: ReturnType<typeof beginModelProbe> | undefined
const probeStatus = computed(() => modelProbe(props.accountId, {
  provider: provider.value, model: draft.value.model.trim(), apiKey: draft.value.apiKey.trim(),
})?.status)
const probeSuccess = computed(() => probeStatus.value === 'passed'
  ? provider.value === 'DEEPSEEK' ? '连接成功，可出题' : '连接成功。'
  : '')
const selectedModel = computed({
  get: () => modelProviders[provider.value].recommended.some(model => model === draft.value.model) ? draft.value.model : '',
  set: (model: string) => { draft.value.model = model },
})
watch([provider, () => draft.value.apiKey, () => draft.value.model], () => {
  probeVersion++
  busy.value = false
  error.value = ''
  clearModelProbe(props.accountId)
}, { flush: 'sync' })
onScopeDispose(() => {
  probeVersion++
  if (pendingProbe) finishModelProbe(props.accountId, pendingProbe)
})

function config() {
  const apiKey = draft.value.apiKey.trim()
  const model = draft.value.model.trim()
  if (!apiKey || !model) {
    error.value = '请填写 API Key 和模型名称。'
    return
  }
  return { provider: provider.value, apiKey, model }
}

async function probe() {
  if (busy.value) return
  const current = config()
  if (!current) return
  const requestVersion = ++probeVersion
  const attempt = beginModelProbe(props.accountId, current)
  pendingProbe = attempt
  busy.value = true
  error.value = ''
  try {
    const result = await api<{ reachable: boolean; generationValidated?: boolean }>('/models/probe', {
      write: true,
      body: { provider: current.provider, model: current.model },
      modelApiKey: current.apiKey,
      timeoutMs: current.provider === 'DEEPSEEK' ? 50000 : 35000,
    })
    if (requestVersion !== probeVersion) return
    if (result.reachable && (current.provider !== 'DEEPSEEK' || result.generationValidated === true)) {
      passModelProbe(props.accountId, attempt)
    } else {
      error.value = current.provider === 'DEEPSEEK'
        ? '连接失败 · 出题验证未通过' : '连接失败，请检查模型配置后重试。'
    }
  } catch (failure) {
    if (requestVersion === probeVersion) error.value = message(failure)
  } finally {
    finishModelProbe(props.accountId, attempt)
    if (pendingProbe === attempt) pendingProbe = undefined
    if (requestVersion === probeVersion) busy.value = false
  }
}

function save() {
  if (busy.value) return
  const current = config()
  if (!current) return
  try {
    saveModelConfig(props.accountId, current)
    emit('saved', current)
  } catch {
    error.value = '当前浏览器无法保存模型配置，请检查站点存储设置。'
  }
}
</script>

<template>
  <ActionDialog title="模型配置" @close="emit('close')">
    <p>配置仅保存在当前浏览器的当前账号下。更换设备或浏览器后需重新配置。</p>
    <form @submit.prevent="save">
      <fieldset class="model-providers">
        <legend>模型服务商</legend>
        <label v-for="(entry, value) in modelProviders" :key="value" class="file-choice">
          <input v-model="provider" type="radio" name="provider" :value="value">
          {{ entry.name }}
        </label>
      </fieldset>
      <div class="model-fields">
        <p class="muted model-address">官方接口地址<br>{{ modelProviders[provider].endpoint }}</p>
        <PasswordField :key="provider" v-model="draft.apiKey" label="API Key" />
        <label class="field">
          <span>推荐模型候选（待真实服务验证）</span>
          <select v-model="selectedModel">
            <option v-for="model in modelProviders[provider].recommended" :key="model" :value="model">{{ model }}</option>
            <option value="">手动输入模型名称</option>
          </select>
        </label>
        <label v-if="!selectedModel" class="field model-name">
          <span>模型名称</span>
          <input v-model="draft.model" type="text" autocomplete="off" required>
        </label>
      </div>
      <p v-if="busy && provider === 'DEEPSEEK'" class="notice" role="status">正在用内置示例验证出题能力。</p>
      <p v-if="probeSuccess" class="notice" role="status">{{ probeSuccess }}</p>
      <p v-if="probeStatus === 'invalid' && !error" class="error" role="status">请重新测试连接。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="actions">
        <button type="button" class="secondary" :disabled="busy" @click="probe">
          {{ busy ? '测试中…' : '测试连接' }}
        </button>
        <button type="button" class="secondary" @click="emit('close')">取消</button>
        <button type="submit" :disabled="busy">确定</button>
      </div>
    </form>
  </ActionDialog>
</template>
