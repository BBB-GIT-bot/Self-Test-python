<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import RoundScore from '../study/RoundScore.vue'
import StudyPerformance from '../study/StudyPerformance.vue'
import { displayAccuracy, displayFinishedAt, historyKinds, historyModes, useHistoryRead,
  type HistoryItem, type HistoryKind, type RoundHistoryPage } from '../study/roundHistory'
import { questionKinds, type RoundResult } from '../study/roundView'
import { difficulties, type TestDetail } from '../study/types'

const route = useRoute()
const router = useRouter()
const testId = String(route.params.id)
const path = '/tests/' + encodeURIComponent(testId)
const { data: study } = useHistoryRead<TestDetail>(() => path)
const showPerformance = ref(false)
const performanceOpened = ref(false)
const kind = computed<HistoryKind | ''>(() => {
  const value = route.query.kind
  return typeof value === 'string' && Object.keys(historyKinds).includes(value) ? value as HistoryKind : ''
})
const page = computed(() => {
  const value = Number(route.query.page)
  return Number.isInteger(value) && value > 0 && value <= 2147483647 ? value : 1
})
const roundId = computed(() => typeof route.query.round === 'string' ? route.query.round : '')
const { data: history, loading, missing, error, reload } = useHistoryRead<RoundHistoryPage>(() => {
  const query = new URLSearchParams({ page: String(page.value) })
  if (kind.value) query.set('kind', kind.value)
  return path + '/round-history?' + query
})
const pages = computed(() => history.value ? Math.max(1, Math.ceil(history.value.total / history.value.pageSize)) : 1)
const selected = computed(() => history.value?.items.find(item => item.roundId === roundId.value))
const score = useHistoryRead<RoundResult>(() => selected.value ? '/rounds/' + selected.value.roundId + '/result' : null)
const { data: result, loading: scoreLoading, error: scoreError, missing: scoreMissing, reload: reloadScore } = score
let returnScroll = 0

function setPerformance(active: boolean) {
  showPerformance.value = active
  if (active) performanceOpened.value = true
}

function changePage(next: number, selectedKind = kind.value) {
  void router.replace({ query: { ...route.query, page: next === 1 ? undefined : String(next), kind: selectedKind || undefined } })
}

function filter(event: Event) {
  changePage(1, (event.target as HTMLSelectElement).value as HistoryKind | '')
}

function openRound(item: HistoryItem) {
  void router.push({ query: { ...route.query, round: item.roundId }, state: { roundHistoryScroll: window.scrollY } })
}

function closeRound() {
  if (typeof window.history.state?.roundHistoryScroll === 'number') router.back()
  else void router.replace({ query: { ...route.query, round: undefined } })
}

watch(roundId, async (id, previous) => {
  if (id) {
    const saved = window.history.state?.roundHistoryScroll
    returnScroll = typeof saved === 'number' ? saved : 0
    await nextTick()
    window.scrollTo(0, 0)
  } else if (previous) {
    await nextTick()
    document.getElementById('history-' + previous)?.focus({ preventScroll: true })
    window.scrollTo(0, returnScroll)
  }
}, { immediate: true })

onMounted(() => window.scrollTo(0, 0))
</script>

<template>
  <section class="panel study-history">
    <header class="history-heading">
      <RouterLink to="/learning">返回继续学习</RouterLink>
      <h1>{{ study?.name ?? '学习测试' }}</h1>
    </header>
    <div v-if="roundId">
      <button class="secondary" type="button" @click="closeRound">返回轮次历史</button>
      <p v-if="loading || scoreLoading" role="status">正在读取本轮成绩…</p>
      <div v-else-if="error || scoreError || !selected" role="alert">
        <p class="error">{{ missing || scoreMissing ? '该轮次或测试不可用。'
          : error || scoreError || '当前历史页没有该轮次。' }}</p>
        <button v-if="error || scoreError" type="button" class="secondary" @click="error ? reload() : reloadScore()">
          重新加载
        </button>
      </div>
      <div v-else-if="result" class="history-score"><RoundScore :key="roundId" :result="result" :test-id="testId" /></div>
    </div>
    <div v-show="!roundId">
      <div class="actions history-tabs" role="group" aria-label="学习记录视图">
        <button type="button" :class="{ secondary: showPerformance }" :aria-pressed="!showPerformance"
          @click="setPerformance(false)">轮次历史</button>
        <button type="button" :class="{ secondary: !showPerformance }" :aria-pressed="showPerformance"
          @click="setPerformance(true)">薄弱点</button>
      </div>
      <section v-show="!showPerformance" aria-label="轮次历史">
        <label class="field history-filter">轮次类型
          <select :value="kind" @change="filter">
            <option value="">全部类型</option>
            <option v-for="(label, value) in historyKinds" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
        <p v-if="loading" role="status">正在读取轮次历史…</p>
        <div v-else-if="error" role="alert">
          <p class="error">{{ missing ? '该测试不可用。' : error }}</p>
          <RouterLink v-if="missing" to="/learning">返回继续学习</RouterLink>
          <button v-else type="button" class="secondary" @click="reload">重新加载</button>
        </div>
        <template v-else-if="history">
          <p v-if="!history.items.length">暂无完成轮次</p>
          <template v-else>
            <p class="muted">共 {{ history.total }} 个已完成轮次</p>
            <ul class="records" aria-label="已完成轮次">
              <li v-for="item in history.items" :key="item.roundId">
                <div class="history-record">
                  <strong>{{ item.roundNo === null ? '轮号未记录' : '第 ' + item.roundNo + ' 轮' }} · {{ historyKinds[item.kind] }}</strong>
                  <div class="muted">{{ displayFinishedAt(item.finishedAt) }} ·
                    {{ item.difficulties.length > 1 ? '多种难度' : item.difficulty ? difficulties[item.difficulty] : '难度未记录' }}
                    · {{ item.mode ? historyModes[item.mode] : '题型模式未记录' }}
                  </div>
                  <div>答对 {{ item.correctCount }} / {{ item.questionCount }} · 超时 {{ item.timedOutCount }}
                    · <strong>{{ displayAccuracy(item.accuracy) }}</strong>
                  </div>
                  <div class="history-kinds muted">
                    <span v-for="group in item.byKind.filter(entry => entry.sampleCount)" :key="group.kind">
                      {{ questionKinds[group.kind] }} {{ group.correctCount }}/{{ group.sampleCount }}
                    </span>
                  </div>
                </div>
                <button :id="'history-' + item.roundId" class="secondary" type="button" @click="openRound(item)">查看明细</button>
              </li>
            </ul>
          </template>
          <nav v-if="pages > 1 || page > 1" class="actions" aria-label="轮次历史分页">
            <button type="button" class="secondary" :disabled="page <= 1" @click="changePage(page - 1)">上一页</button>
            <span>第 {{ page }} / {{ pages }} 页</span>
            <button type="button" class="secondary" :disabled="page >= pages" @click="changePage(page + 1)">下一页</button>
          </nav>
        </template>
      </section>
      <StudyPerformance v-if="performanceOpened" v-show="showPerformance" :test-id="testId" />
    </div>
  </section>
</template>

<style scoped>
.history-heading h1 { margin: .5rem 0; overflow-wrap: anywhere; }
.history-tabs { margin-top: .75rem; }
.history-filter { display: grid; justify-items: start; gap: .25rem; }
.history-filter select { color: var(--ink); }
.history-record { flex: 1 1 18rem; overflow-wrap: anywhere; }
.history-kinds { display: flex; flex-wrap: wrap; column-gap: .75rem; }
.history-score { margin-top: 1rem; }
@media (max-width: 600px) {
  button, select { min-height: 44px; }
}
</style>
