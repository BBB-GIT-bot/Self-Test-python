<script setup lang="ts">
import { availableBytes, bytes, type Quota } from './types'

defineProps<{ quota: Quota }>()
</script>

<template>
  <div class="quota" aria-label="上传容量">
    <p><strong>上传容量</strong></p>
    <p>已使用 {{ bytes(quota.usedBytes) }} / {{ bytes(quota.maxTotalBytes) }}</p>
    <p>处理中预留 {{ bytes(quota.reservedBytes) }}</p>
    <p>可用容量 <strong>{{ bytes(availableBytes(quota)) }}</strong></p>
    <p>单文件上限 {{ bytes(quota.maxFileBytes) }}</p>
    <p v-if="availableBytes(quota) === 0" class="notice">存储已满。可以等待正在处理的任务或清理资料。</p>
    <p v-else-if="(quota.usedBytes + quota.reservedBytes) * 5 >= quota.maxTotalBytes * 4" class="notice">
      您的上传存储用量即将饱和，请删除不再使用的测试
    </p>
  </div>
</template>
