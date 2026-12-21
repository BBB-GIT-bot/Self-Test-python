<script setup lang="ts">
import { sourceLabel, type SourceExcerpt } from './questionSources'

defineProps<{ source: SourceExcerpt }>()
</script>

<template>
  <div>
    <p class="muted source-coordinate">{{ sourceLabel(source) }}</p>
    <pre class="source-excerpt" tabindex="0" aria-label="资料原文" v-text="source.excerpt"></pre>
    <p v-if="source.truncated" class="muted">仅显示前 2000 字符</p>
  </div>
</template>

<style scoped>
.source-coordinate { overflow-wrap: anywhere; }
.source-excerpt {
  box-sizing: border-box;
  max-width: 100%;
  overflow-x: auto;
  white-space: pre;
  padding: .75rem;
  border: 1px solid var(--rule);
  border-radius: var(--r-sheet);
  background: var(--sheet);
}
</style>
