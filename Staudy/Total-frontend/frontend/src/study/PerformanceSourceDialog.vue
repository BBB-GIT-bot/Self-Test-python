<script setup lang="ts">
import { computed } from 'vue'
import ActionDialog from '../accounts/ActionDialog.vue'
import SourceExcerptContent from './SourceExcerptContent.vue'
import type { SourcePage } from './questionSources'
import { useHistoryRead, type SourceLocator } from './roundHistory'

const props = defineProps<{ testId: string; locator: SourceLocator }>()
const emit = defineEmits<{ close: []; refresh: [] }>()
const read = useHistoryRead<SourcePage>(() => '/tests/' + encodeURIComponent(props.testId)
  + '/questions/' + encodeURIComponent(props.locator.questionId) + '/sources?pageSize=1&page=' + props.locator.page)
const { data, loading, error, missing, reload } = read
const source = computed(() => data.value?.items.find(item => item.chunkId === props.locator.chunkId))
const stale = computed(() => missing.value || (!!data.value && !source.value))
</script>

<template>
  <ActionDialog title="原文片段" @close="emit('close')">
    <p v-if="loading" role="status">正在读取原文片段…</p>
    <p v-else-if="stale" class="error" role="alert">此片段的位置已更新。请刷新薄弱点。</p>
    <p v-else-if="error" class="error" role="alert">{{ error }}</p>
    <SourceExcerptContent v-else-if="source" :source="source" />
    <div class="actions">
      <button v-if="!loading && stale" type="button" @click="emit('refresh')">刷新薄弱点</button>
      <button v-else-if="!loading && error" type="button" @click="reload">重试加载</button>
      <button type="button" class="secondary" @click="emit('close')">关闭</button>
    </div>
  </ActionDialog>
</template>
