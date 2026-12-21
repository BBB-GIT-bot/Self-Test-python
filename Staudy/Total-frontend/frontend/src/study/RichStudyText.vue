<script setup lang="ts">
import { computed } from 'vue'
import { fencedText } from './fencedText'

const props = defineProps<{ text: string; inline?: boolean }>()
const blocks = computed(() => fencedText(props.text))
</script>

<template>
  <component :is="inline ? 'span' : 'div'" class="study-text">
    <template v-for="(block, index) in blocks" :key="index">
      <pre v-if="block.kind === 'code' && !inline"><code>{{ block.text }}</code></pre>
      <code v-else-if="block.kind === 'code'" class="study-inline-fence">{{ block.text }}</code>
      <span v-else class="study-paragraph">{{ block.text }}</span>
    </template>
  </component>
</template>
