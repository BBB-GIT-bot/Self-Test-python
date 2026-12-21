<script setup lang="ts">
withDefaults(defineProps<{ kind?: 'circle' | 'check'; size?: number }>(), { kind: 'circle', size: 26 })
</script>

<template>
  <svg class="pen-mark" :width="size" :height="size" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
    <path :d="kind === 'circle' ? 'M48 18C35 9 14 17 12 32c-2 15 16 21 30 15 13-6 15-22 4-29' : 'M9 32q7 1 16 15 10-18 30-34'"
      fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"
      pathLength="1" />
  </svg>
</template>
