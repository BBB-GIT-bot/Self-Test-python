<script setup lang="ts">
import { onMounted, ref, useId } from 'vue'

defineProps<{ title: string; busy?: boolean }>()
const emit = defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement>()
const heading = useId()
onMounted(() => dialog.value?.showModal())
</script>

<template>
  <dialog ref="dialog" :aria-labelledby="heading" @cancel.prevent="busy || emit('close')">
    <h2 :id="heading">{{ title }}</h2>
    <slot />
  </dialog>
</template>
