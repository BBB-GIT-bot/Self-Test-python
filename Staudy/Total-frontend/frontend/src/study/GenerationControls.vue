<script setup lang="ts">
import { computed } from 'vue'
import type { Failure } from './types'

const props = defineProps<{
  generating: boolean
  failure: Failure | null
  busy: boolean
  hasResult: boolean
  error: string
  pollError: string
  cooldown: boolean
  retestAvailable: boolean
}>()
const emit = defineEmits<{ begin: []; retest: [] }>()
const label = computed(() => {
  if (props.generating) return '生成中…'
  if (props.busy) return '正在准备…'
  if (props.failure) return props.hasResult ? '重试生成' : '重新生成'
  return props.hasResult ? '继续答题' : '开始答题'
})
</script>

<template>
  <div class="generation-controls">
    <p v-if="generating" class="notice" role="status">正在生成题目，请稍候。</p>
    <p v-else-if="failure" class="generation-failure error" role="alert">{{ failure.message }}</p>
    <p v-if="pollError" class="error" role="alert">{{ pollError }} 正在重新读取生成状态。</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div class="actions">
      <button v-if="retestAvailable" type="button" class="secondary" @click="emit('retest')">重新测试连接</button>
      <button type="button" :disabled="generating || busy || cooldown" @click="emit('begin')">{{ label }}</button>
      <RouterLink to="/learning">{{ hasResult ? '取消' : failure ? '返回测试列表' : '返回继续学习' }}</RouterLink>
    </div>
  </div>
</template>
