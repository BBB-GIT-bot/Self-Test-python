<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import RichStudyText from './RichStudyText.vue'
import { questionKinds, type AnswerBody, type OptionId, type QuestionView } from './roundView'

defineProps<{ question: QuestionView; readOnly?: boolean; pending?: boolean; retry?: boolean }>()
const emit = defineEmits<{ submit: [answer: AnswerBody] }>()
const selected = ref<OptionId[]>([])
const written = ref('')
const writtenLength = computed(() => Array.from(written.value).length)
const validWritten = computed(() => written.value.trim().length > 0 && writtenLength.value <= 8000)
const single = computed<OptionId | undefined>({
  get: () => selected.value[0],
  set: option => { selected.value = option ? [option] : [] },
})
const group = useId()
const countId = useId()
</script>

<template>
  <div class="question-content">
    <p class="question-kind">{{ questionKinds[question.kind] }}</p>
    <RichStudyText :text="question.stem" class="question-stem" data-testid="question-stem" />
    <template v-if="question.kind === 'SUBJECTIVE'">
      <form v-if="!readOnly" @submit.prevent="validWritten && emit('submit', { kind: 'SUBJECTIVE', answerText: written })">
        <label class="field">主观答案
          <textarea v-model="written" rows="6" :disabled="pending || retry" :aria-describedby="countId" />
        </label>
        <p :id="countId" :class="writtenLength > 8000 ? 'error' : 'muted'">{{ writtenLength }} / 8000 字符</p>
        <button type="submit" :disabled="pending || !validWritten">
          {{ pending ? '提交中…' : retry ? '重试提交' : '提交答案' }}
        </button>
      </form>
    </template>
    <ol v-else-if="readOnly" class="question-options read-only-options" aria-label="题目选项">
      <li v-for="option in question.options" :key="option.id" class="question-option">
        <strong class="option-letter">{{ option.id }}</strong>
        <RichStudyText :text="option.text" />
      </li>
    </ol>
    <form v-else @submit.prevent="selected.length && emit('submit', { selectedOptionIds: selected })">
      <fieldset class="question-options" :disabled="pending || retry">
        <legend>{{ question.kind === 'SINGLE' ? '选择一个选项' : '选择所有正确选项' }}</legend>
        <label v-for="option in question.options" :key="option.id" class="question-option"
          :class="{ 'option-selected': selected.includes(option.id) }">
          <input v-if="question.kind === 'SINGLE'" v-model="single" type="radio" :name="group" :value="option.id">
          <input v-else v-model="selected" type="checkbox" :name="group" :value="option.id">
          <strong class="option-letter">{{ option.id }}</strong>
          <RichStudyText :text="option.text" inline />
        </label>
      </fieldset>
      <button type="submit" :disabled="pending || !selected.length">
        {{ pending ? '提交中…' : retry ? '重试提交' : '提交答案' }}
      </button>
    </form>
  </div>
</template>
