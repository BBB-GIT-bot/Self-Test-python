<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { api, message, RequestError } from '../accounts/api'
import { useHistoryRead } from '../study/roundHistory'
import { reviewPath } from '../study/reviewTypes'
import type { RoundView } from '../study/roundView'
import type { ReviewGroup, ScheduledReviewStart, TodayReviewPage } from '../study/scheduledReview'

const router = useRouter()
const page = ref(1)
const { data, error, loading, reload } = useHistoryRead<TodayReviewPage>(() => '/today-review?page=' + page.value)
const pages = computed(() => data.value ? Math.max(1, Math.ceil(data.value.total / data.value.pageSize)) : 1)
const pending = ref<string>()
const failures = reactive<Record<string, string>>({})
const occupied = reactive<Record<string, string>>({})
const requestKeys = new Map<string, string>()
const notice = ref('')

async function refresh() {
  await reload()
  if (data.value && page.value > pages.value) page.value = pages.value
}

async function resume(test: string, roundId: string, scheduled: boolean) {
  const round = await api<RoundView>('/rounds/' + encodeURIComponent(roundId))
  if (round.testId !== test || (!scheduled && round.state === 'FINISHED')) {
    delete occupied[test]
    notice.value = '当前加练已结束，请查看最新到期列表。'
    await refresh()
    return
  }
  await router.push({ path: reviewPath(test) + '/round/' + round.id, query: { from: 'today' } })
}

async function begin(group: ReviewGroup) {
  if (pending.value) return
  const test = group.testId
  pending.value = test
  delete failures[test]
  notice.value = ''
  try {
    const existing = occupied[test] || group.activeRoundId
    if (existing && !requestKeys.has(test)) {
      await resume(test, existing, group.activePracticePurpose === 'SCHEDULED')
      return
    }
    let key = requestKeys.get(test)
    if (!key) {
      key = crypto.randomUUID()
      requestKeys.set(test, key)
    }
    const start = await api<ScheduledReviewStart>('/tests/' + encodeURIComponent(test) + '/scheduled-review-rounds',
      { write: true, body: {}, key })
    if (start.outcome === 'NO_DUE') {
      notice.value = '此测试当前没有到期错题。'
      await refresh()
    } else if (start.outcome === 'EXISTING_PRACTICE') {
      occupied[test] = start.round.id
    } else {
      await resume(test, start.round.id, true)
    }
    requestKeys.delete(test)
  } catch (failure) {
    if (failure instanceof RequestError && failure.status === 404) {
      delete occupied[test]
      requestKeys.delete(test)
      notice.value = '当前复习已不可用，请查看最新到期列表。'
      await refresh()
    } else {
      failures[test] = message(failure)
      if (failure instanceof RequestError && failure.status === 409) requestKeys.delete(test)
    }
  } finally {
    pending.value = undefined
  }
}

function action(group: ReviewGroup) {
  if (pending.value === group.testId) return '正在读取…'
  if (failures[group.testId]) return requestKeys.has(group.testId) ? '重试开始' : '重试复习'
  if (group.activePracticePurpose === 'SCHEDULED') return '继续复习'
  return occupied[group.testId] || group.activeRoundId ? '继续加练' : '开始复习'
}
</script>

<template>
  <section class="panel today-review">
    <RouterLink to="/home">返回首页</RouterLink>
    <h1>今日复习</h1>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="loading" role="status">正在读取到期错题…</p>
    <div v-else-if="error" role="alert">
      <p class="error">{{ error }}</p>
      <button class="secondary" type="button" @click="refresh">重新加载</button>
    </div>
    <template v-else-if="data">
      <p>{{ data.today }} · {{ data.timeZone }}</p>
      <h2>{{ data.totalDue }} 道到期题</h2>
      <p v-if="!data.total">今天暂无到期错题</p>
      <ul v-else-if="data.items.length" class="records" aria-label="按测试分组的到期错题">
        <li v-for="group in data.items" :key="group.testId">
          <div class="review-group">
            <strong>{{ group.testName }}</strong>
            <div class="muted">{{ group.dueCount }} 道到期<span v-if="group.oldestDueOn"> · 最早 {{ group.oldestDueOn }}</span></div>
            <div v-if="group.activePracticePurpose === 'SCHEDULED'" class="muted">今日复习未完成</div>
            <div v-else-if="occupied[group.testId] || group.activeRoundId">先完成当前加练</div>
            <p v-if="failures[group.testId]" class="error" role="alert">{{ failures[group.testId] }}</p>
          </div>
          <button type="button" :disabled="!!pending" @click="begin(group)">{{ action(group) }}</button>
        </li>
      </ul>
      <nav v-if="pages > 1 || page > 1" class="actions" aria-label="到期列表分页">
        <button type="button" class="secondary" :disabled="page <= 1" @click="page--">上一页</button>
        <span>第 {{ page }} / {{ pages }} 页</span>
        <button type="button" class="secondary" :disabled="page >= pages" @click="page++">下一页</button>
      </nav>
    </template>
    <div class="actions"><RouterLink to="/learning">继续学习</RouterLink></div>
  </section>
</template>

<style scoped>
h1 { margin-top: .5rem; }
.review-group { flex: 1 1 15rem; overflow-wrap: anywhere; }
@media (max-width: 600px) {
  button { min-height: 44px; }
}
</style>
