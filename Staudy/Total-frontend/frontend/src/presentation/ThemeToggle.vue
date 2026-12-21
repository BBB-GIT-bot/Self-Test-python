<script setup lang="ts">
import StudyIcon from './StudyIcon.vue'
import { theme, toggleTheme } from './theme'
</script>

<template>
  <button class="theme-toggle" type="button" :aria-pressed="theme === 'board'"
    :aria-label="theme === 'board' ? '切换到笔记本主题' : '切换到黑板主题'" @click="toggleTheme">
    <StudyIcon :name="theme" :size="18" />
    <span><b>{{ theme === 'board' ? '黑板' : '笔记本' }}</b><small>{{ theme === 'board' ? '笔记本' : '黑板' }}</small></span>
  </button>
</template>
