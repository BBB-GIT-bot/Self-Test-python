<script setup lang="ts">
import { ref, watch } from 'vue'
import ActionDialog from '../accounts/ActionDialog.vue'
import { difficulties, type Difficulty } from './types'
import type { NewRoundInput, QuestionMode } from './roundView'

const props = defineProps<{ defaultDifficulty: Difficulty }>()
const emit = defineEmits<{ close: []; confirm: [input: NewRoundInput] }>()
const mode = ref<QuestionMode>('CHOICE_ONLY')
const difficulty = ref<Difficulty>(props.defaultDifficulty)
const subjectiveCount = ref(3)
watch(mode, value => { subjectiveCount.value = value === 'MIXED' ? 2 : 3 })

function confirm() {
  emit('confirm', { mode: mode.value, difficulty: difficulty.value,
    ...(mode.value === 'CHOICE_ONLY' ? {} : { subjectiveCount: subjectiveCount.value }) })
}
</script>

<template>
  <ActionDialog title="新轮设置" @close="emit('close')">
    <form class="round-settings" @submit.prevent="confirm">
      <label class="field">题型
        <select v-model="mode">
          <option value="CHOICE_ONLY">选择题</option>
          <option value="SUBJECTIVE_ONLY">主观题</option>
          <option value="MIXED">混合出题</option>
        </select>
      </label>
      <label v-if="mode !== 'CHOICE_ONLY'" class="field">主观题数量
        <select v-model="subjectiveCount">
          <option v-for="count in [2, 3, 4, 5]" :key="count" :value="count">{{ count }} 道</option>
        </select>
      </label>
      <label class="field">难度
        <select v-model="difficulty">
          <option v-for="(label, value) in difficulties" :key="value" :value="value">{{ label }}</option>
        </select>
      </label>
      <p v-if="mode === 'CHOICE_ONLY'">共 20 题。单选和不定项各 10 道，随机交错。</p>
      <p v-else-if="mode === 'MIXED'">共 20 题。选择题尽量均分，奇数时随机分配多出的一道，主观题排在最后。</p>
      <div class="actions">
        <button type="button" class="secondary" @click="emit('close')">取消</button>
        <button type="submit">确认设置</button>
      </div>
    </form>
  </ActionDialog>
</template>

<style scoped>
.round-settings > .field {
  display: grid;
  gap: .35rem;
  font-weight: 600;
}
.round-settings select { width: 100%; font-weight: normal; }
</style>
