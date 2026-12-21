<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue'
import ActionDialog from '../accounts/ActionDialog.vue'
import { api, message, RequestError } from '../accounts/api'
import { normalizeFeedbackText, reportCategories, type ReportCategory } from '../accounts/feedback'

const props = defineProps<{ path: string }>()
const emit = defineEmits<{ close: []; submitted: [] }>()
const category = ref<ReportCategory | ''>('')
const description = ref('')
const content = computed(() => normalizeFeedbackText(description.value))
const count = computed(() => [...content.value].length)
const limit = 500
const pending = ref(false)
const error = ref('')
const field = ref('')
const id = useId()
const categoryInput = ref<HTMLSelectElement>()
const descriptionInput = ref<HTMLTextAreaElement>()
let submission: { category: ReportCategory; description: string; key: string } | undefined

function clearError() {
  error.value = ''
  field.value = ''
}

function showError(name: string, description: string) {
  field.value = name
  error.value = description
  if (name === 'category') void nextTick(() => categoryInput.value?.focus())
  if (name === 'description') void nextTick(() => descriptionInput.value?.focus())
}

async function submit() {
  if (pending.value) return
  clearError()
  if (!category.value) return showError('category', '请选择问题类型。')
  if (category.value === 'OTHER' && !content.value) return showError('description', '请选择其他时填写说明。')
  if (count.value > limit) return showError('description', '说明最多 500 个 Unicode 字符。')
  if (submission?.category !== category.value || submission.description !== content.value) {
    submission = { category: category.value, description: content.value, key: crypto.randomUUID() }
  }
  pending.value = true
  try {
    await api(props.path + '/reports', {
      write: true, key: submission.key,
      body: { category: submission.category, ...(submission.description && { description: submission.description }) },
    })
    emit('submitted')
  } catch (failure) {
    if (failure instanceof RequestError && failure.problem.code === 'IDEMPOTENCY_CONFLICT') submission = undefined
    pending.value = false
    showError(failure instanceof RequestError ? failure.problem.field ?? '' : '', message(failure))
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <ActionDialog title="报告此题" :busy="pending" @close="emit('close')">
    <form class="chat-form question-report-form" @submit.prevent="submit">
      <label :for="id + '-category'">问题类型（必选）</label>
      <select :id="id + '-category'" ref="categoryInput" v-model="category" :disabled="pending"
        :aria-invalid="field === 'category'" :aria-describedby="field === 'category' ? id + '-error' : undefined"
        @change="clearError">
        <option disabled value="">请选择问题类型</option>
        <option v-for="(label, value) in reportCategories" :key="value" :value="value">{{ label }}</option>
      </select>
      <label :for="id + '-description'">说明（{{ category === 'OTHER' ? '必填' : '选填' }}）</label>
      <textarea :id="id + '-description'" ref="descriptionInput" v-model="description" rows="4" :readonly="pending"
        :aria-invalid="field === 'description' || count > limit"
        :aria-describedby="id + '-count' + (field === 'description' ? ' ' + id + '-error' : '')"
        @input="clearError"></textarea>
      <small :id="id + '-count'" :class="{ error: count > limit }">
        {{ count }} / {{ limit }}<template v-if="count > limit">，请缩短说明。</template>
      </small>
      <p v-if="error" :id="id + '-error'" class="error" role="alert">{{ error }}</p>
      <div class="actions">
        <button type="button" class="secondary" :disabled="pending" @click="emit('close')">取消</button>
        <button type="submit" :disabled="pending">{{ pending ? '正在提交…' : error && !field ? '重试提交' : '提交报告' }}</button>
      </div>
    </form>
  </ActionDialog>
</template>

<style scoped>
.question-report-form { display: grid; gap: .5rem; }
.question-report-form label { font-weight: 600; }
.question-report-form select { width: 100%; color: var(--ink); }
.question-report-form textarea, .question-report-form p { margin: 0; }
.question-report-form .actions { justify-content: flex-end; margin-top: .5rem; }
@media (max-width: 560px) {
  button, select { min-height: 44px; }
}
</style>
