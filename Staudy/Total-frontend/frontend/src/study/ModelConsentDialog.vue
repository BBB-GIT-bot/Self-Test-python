<script setup lang="ts">
import ActionDialog from '../accounts/ActionDialog.vue'
import { modelProviders, type ModelProvider } from './modelConfig'

defineProps<{ provider: ModelProvider; operation: 'generate' | 'grade' | 'follow-up'; busy: boolean; error: string }>()
const emit = defineEmits<{ close: []; accept: [] }>()
</script>

<template>
  <ActionDialog title="学习内容发送确认" :busy="busy" @close="emit('close')">
    <p v-if="operation === 'generate'">
      同意后，本次将向 {{ modelProviders[provider].name }} 发送当前测试的相关学习资料片段以生成题目。
    </p>
    <p v-else-if="operation === 'grade'">
      同意后，本次将向 {{ modelProviders[provider].name }} 发送这道题和已保存的答文以完成主观判分。
    </p>
    <p v-else>
      同意后，本次将向 {{ modelProviders[provider].name }} 发送这道题的作答、相关资料和本题对话以回答追问。
    </p>
    <ul class="consent-scope">
      <li><strong>生成题目</strong>使用相关的资料文本片段和出处。</li>
      <li><strong>主观判分</strong>使用当前题干、参考答案、必答要点、相关资料片段和你的答文。</li>
      <li><strong>错题追问</strong>使用题干、解析、相关资料和本题对话。按题型使用选项或参考答案、已保存的作答及判分理由。超时题发送超时标记。</li>
    </ul>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div class="actions">
      <button type="button" class="secondary" :disabled="busy" @click="emit('close')">取消</button>
      <button type="button" :disabled="busy" @click="emit('accept')">{{ busy ? '正在确认…' : '同意并继续' }}</button>
    </div>
  </ActionDialog>
</template>
