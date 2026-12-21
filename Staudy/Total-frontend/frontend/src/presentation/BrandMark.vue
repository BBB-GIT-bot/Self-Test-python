<script setup lang="ts">
withDefaults(defineProps<{ size?: number }>(), { size: 36 })
</script>

<template>
  <svg class="brand-mark" :width="size" :height="size" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
    <rect x="3" y="3" width="58" height="58" rx="6" class="brand-mark__bg" />
    <path d="M14 22h36M14 32h36M14 42h36" class="brand-mark__rule" />
    <path d="M18 34c3-12 25-16 28-3 2.4 10-9.5 17.5-19.5 13.5" class="brand-mark__pen" />
  </svg>
</template>
