<script setup lang="ts">
import { ref, useId } from 'vue'

defineProps<{ label: string; autocomplete?: 'current-password' | 'new-password'; readonly?: boolean; nativeOnly?: boolean }>()
const value = defineModel<string>({ required: true })
const name = useId()
const visible = ref(false)
</script>

<template>
  <div class="field">
    <label :for="name">{{ label }}</label>
    <input v-if="nativeOnly" :id="name" v-model="value" type="password"
      :autocomplete="autocomplete ?? 'new-password'" :readonly="readonly" required>
    <div v-else class="password-field">
      <input :id="name" v-model="value" :type="visible ? 'text' : 'password'"
        :autocomplete="autocomplete ?? 'new-password'" :readonly="readonly" required>
      <button type="button" class="secondary" :aria-label="(visible ? '隐藏' : '显示') + label"
        :aria-pressed="visible" @click="visible = !visible">{{ visible ? '隐藏' : '显示' }}</button>
    </div>
  </div>
</template>
