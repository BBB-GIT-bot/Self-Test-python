<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useId } from 'vue'
import PerformanceSourceDialog from './PerformanceSourceDialog.vue'
import PerformanceTrend from './PerformanceTrend.vue'
import { questionKinds, type QuestionMode } from './roundView'
import { displayAccuracy, historyModes, useHistoryRead, type SourceLocator, type TestPerformance } from './roundHistory'
import { difficulties, type Difficulty } from './types'

const props = defineProps<{ testId: string }>()
const filterId = useId()
const recent = ref(5)
const mode = ref<QuestionMode | ''>('')
const difficulty = ref<Difficulty | ''>('')
const bySection = ref(false)
const locator = shallowRef<SourceLocator>()
let sourceTrigger: HTMLButtonElement | undefined
const { data, loading, error, missing, reload } = useHistoryRead<TestPerformance>(() => {
  const query = new URLSearchParams({ recentRounds: String(recent.value) })
  if (mode.value) query.set('mode', mode.value)
  if (difficulty.value) query.set('difficulty', difficulty.value)
  return '/tests/' + encodeURIComponent(props.testId) + '/performance?' + query
})
const groups = computed(() => (bySection.value ? data.value?.bySection : data.value?.byFile) ?? [])
const priority = computed(() => groups.value.filter(item => item.sampleCount >= 5 && item.correctCount < item.sampleCount))
const others = computed(() => groups.value.filter(item => item.sampleCount < 5 || item.correctCount === item.sampleCount))

function openSource(selected: SourceLocator, event: MouseEvent) {
  sourceTrigger = event.currentTarget as HTMLButtonElement
  locator.value = selected
}

function closeSource(refresh = false) {
  locator.value = undefined
  void nextTick(() => sourceTrigger?.focus({ preventScroll: true }))
  if (refresh) void reload()
}
</script>

<template>
  <section class="performance">
    <div class="study-filters">
      <div class="field">
        <label :for="filterId + '-recent'">最近普通轮</label>
        <select :id="filterId + '-recent'" v-model.number="recent">
          <option v-for="limit in [5, 10, 20]" :key="limit" :value="limit">最近 {{ limit }} 轮</option>
        </select>
      </div>
      <div class="field">
        <label :for="filterId + '-difficulty'">难度</label>
        <select :id="filterId + '-difficulty'" v-model="difficulty"><option value="">全部难度</option>
          <option v-for="(label, value) in difficulties" :key="value" :value="value">{{ label }}</option>
        </select>
      </div>
      <div class="field">
        <label :for="filterId + '-mode'">题型模式</label>
        <select :id="filterId + '-mode'" v-model="mode"><option value="">全部题型模式</option>
          <option v-for="(label, value) in historyModes" :key="value" :value="value">{{ label }}</option>
        </select>
      </div>
    </div>
    <p v-if="loading" role="status">正在统计薄弱点…</p>
    <div v-if="error" role="alert">
      <p class="error">{{ missing ? '该测试不可用。' : error }}</p>
      <RouterLink v-if="missing" to="/learning">返回继续学习</RouterLink>
      <button v-else type="button" class="secondary" @click="reload">重新加载</button>
    </div>
    <template v-if="data && !missing">
      <p v-if="!data.roundCount">暂无符合筛选的已完成普通轮。</p>
      <template v-else>
        <p class="muted">已统计 {{ data.roundCount }} 个已完成普通轮</p>
        <div class="performance-overview">
          <PerformanceTrend :trend="data.trend" />
          <div>
            <h2>题型分项</h2>
            <ul class="records" aria-label="题型分项">
              <li v-for="item in data.byKind" :key="item.kind">
                <div><strong>{{ questionKinds[item.kind] }}</strong>
                  <div class="muted">{{ item.sampleCount }} 个样本 · 答对 {{ item.correctCount }} · 超时 {{ item.timedOutCount }}</div>
                </div>
                <strong>{{ displayAccuracy(item.accuracy) }}</strong>
              </li>
            </ul>
          </div>
        </div>
        <div class="actions" role="group" aria-label="统计分组维度">
          <button type="button" :class="{ secondary: bySection }" :aria-pressed="!bySection" @click="bySection = false">按资料</button>
          <button type="button" :class="{ secondary: !bySection }" :aria-pressed="bySection" @click="bySection = true">按章节</button>
        </div>
        <p class="muted">同一题可关联多个资料或章节，各组样本数可重叠。</p>
        <section v-for="bucket in [{ title: '优先复习', items: priority }, { title: '其他统计', items: others }]" :key="bucket.title">
          <h2 v-if="bucket.title === '优先复习' || bucket.items.length">{{ bucket.title }}</h2>
          <p v-if="bucket.title === '优先复习' && !priority.length">
            {{ groups.some(item => item.sampleCount >= 5) ? '暂无需优先复习的资料' : '暂无足够记录' }}
          </p>
          <ul v-if="bucket.items.length" class="records" :aria-label="bucket.title">
            <li v-for="item in bucket.items" :key="JSON.stringify([item.fileId, item.sectionTitle])">
              <div class="group-record">
                <strong>{{ bySection ? item.sectionTitle ?? '未标章节' : item.displayPath }}</strong>
                <div v-if="bySection" class="muted">{{ item.displayPath }}</div>
                <div class="muted">{{ item.sampleCount }} 个样本 · 答对 {{ item.correctCount }} · 超时 {{ item.timedOutCount }}
                  · {{ displayAccuracy(item.accuracy) }}<span v-if="item.sampleCount < 5"> · 样本不足</span>
                </div>
              </div>
              <button v-if="item.sourceLocator" class="secondary" type="button" @click="openSource(item.sourceLocator, $event)">定位原文</button>
            </li>
          </ul>
        </section>
      </template>
    </template>
    <PerformanceSourceDialog v-if="locator" :test-id="testId" :locator="locator"
      @close="closeSource()" @refresh="closeSource(true)" />
  </section>
</template>

<style scoped>
.study-filters { display: flex; flex-wrap: wrap; gap: .75rem 1rem; }
.study-filters .field { display: grid; gap: .25rem; }
.study-filters select { color: var(--ink); }
.performance-overview { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1.25rem; }
.group-record { flex: 1 1 15rem; overflow-wrap: anywhere; }
@media (max-width: 600px) {
  .performance-overview { grid-template-columns: minmax(0, 1fr); }
  button, select { min-height: 44px; }
}
</style>
