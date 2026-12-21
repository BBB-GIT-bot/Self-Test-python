<script setup lang="ts">
import { onMounted, onScopeDispose, ref, shallowRef } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api, message, RequestError, session } from '../accounts/api'
import AttemptReview from '../study/AttemptReview.vue'
import FollowUpConversation from '../study/FollowUpConversation.vue'
import QuestionContent from '../study/QuestionContent.vue'
import RichStudyText from '../study/RichStudyText.vue'
import { reviewPath, wrongPath, type PracticeStart, type WrongDetail, type WrongList } from '../study/reviewTypes'
import { questionKinds, type ResumeView, type RoundView } from '../study/roundView'

const route = useRoute()
const router = useRouter()
const test = String(route.params.id)
const wrong = typeof route.params.wrongId === 'string' ? route.params.wrongId : undefined
const page = route.path
const owner = session.value?.user?.id
const home = reviewPath(test)
const testPath = `/tests/${encodeURIComponent(test)}`
const list = shallowRef<WrongList>()
const detail = shallowRef<WrongDetail>()
const practice = shallowRef<RoundView | null>(null)
const loading = ref(true)
const error = ref('')
const missing = ref(false)
const busy = ref(false)
const actionError = ref('')
const notice = ref('')
const browseNotice = ref('')
let disposed = false
let pendingKey: string | undefined

const active = () => !disposed && route.path === page && session.value?.user?.id === owner
onScopeDispose(() => { disposed = true })
const mastery = (state: string) => state === 'MASTERED' ? '已掌握' : '待掌握'
const roundLink = (round: RoundView) => `${home}/round/${round.id}`

async function load() {
  loading.value = true
  error.value = ''
  missing.value = false
  try {
    const resumed = api<ResumeView>(`${testPath}/resume?mode=practice`)
    if (wrong) {
      const [item, progress] = await Promise.all([api<WrongDetail>(wrongPath(test, wrong)), resumed])
      if (!active()) return
      detail.value = item
      practice.value = progress.round
    } else {
      const [items, progress] = await Promise.all([api<WrongList>(wrongPath(test)), resumed])
      if (!active()) return
      list.value = items
      practice.value = progress.round
    }
  } catch (failure) {
    if (!active()) return
    missing.value = failure instanceof RequestError && failure.status === 404
    error.value = message(failure)
  } finally {
    if (active()) loading.value = false
  }
}
onMounted(load)

function nextWrong() {
  if (!active() || !detail.value) return
  const next = detail.value.nextWrongQuestionId
  if (next) void router.push(`${home}/item/${encodeURIComponent(next)}`)
  else browseNotice.value = '后面没有错题了'
}

async function start() {
  if (busy.value) return
  busy.value = true
  actionError.value = ''
  notice.value = ''
  pendingKey ??= crypto.randomUUID()
  try {
    const started = await api<PracticeStart>(`${testPath}/practice-rounds`, {
      write: true, key: pendingKey, body: wrong ? { wrongQuestionId: wrong } : {},
    })
    if (!active()) return
    pendingKey = undefined
    if (started.round) await router.push(roundLink(started.round))
    else {
      notice.value = '暂无待掌握错题。'
      await load()
    }
  } catch (failure) {
    if (!active()) return
    actionError.value = message(failure)
    if (failure instanceof RequestError && failure.status < 500) {
      pendingKey = undefined
      if (failure.problem.code === 'WRONG_QUESTION_STATE_CHANGED') await load()
    }
  } finally {
    if (active()) busy.value = false
  }
}
</script>

<template>
  <section class="panel review-panel">
    <h1>{{ wrong ? '错题详情' : '错题复习' }}</h1>
    <p v-if="loading" role="status">正在读取{{ wrong ? '错题详情' : '错题' }}…</p>
    <div v-else-if="error" role="alert">
      <p class="error">{{ missing ? '该错题或测试不可用。' : error }}</p>
      <button v-if="!missing" type="button" @click="load">重新加载</button>
    </div>
    <template v-else>
      <div class="actions">
        <RouterLink v-if="practice" class="button-link" :to="roundLink(practice)">继续加练</RouterLink>
        <button v-else-if="!wrong || detail?.masteryState === 'MASTERED'" type="button" :disabled="busy" @click="start">
          {{ busy ? '准备中…' : wrong ? '再做此题' : '复习加练' }}
        </button>
        <span v-if="practice" class="muted">已答 {{ practice.answeredCount }} / {{ practice.questionCount }} 题</span>
      </div>
      <p v-if="actionError" class="error" role="alert">{{ actionError }}</p>
      <p v-if="notice" class="notice" role="status">{{ notice }}</p>
      <template v-if="list">
        <p v-if="!list.items.length">还没有错题。</p>
        <template v-else>
          <p>待掌握 {{ list.pendingCount }} 道 · 共 {{ list.items.length }} 道错题</p>
          <ul class="records wrong-records" aria-label="原错题">
            <li v-for="item in list.items" :key="item.id">
              <div>
                <p class="muted">第 {{ item.originRoundNo }} 轮 · 第 {{ item.originPosition }} 题 · {{ questionKinds[item.kind] }}</p>
                <RichStudyText :text="item.stem" />
                <p><strong>{{ mastery(item.masteryState) }}</strong></p>
              </div>
              <RouterLink :to="`${home}/item/${item.id}`">查看详情</RouterLink>
            </li>
          </ul>
        </template>
      </template>
      <template v-if="detail">
        <p><strong>{{ mastery(detail.masteryState) }}</strong> · 原第 {{ detail.originRoundNo }} 轮第 {{ detail.originPosition }} 题</p>
        <QuestionContent :question="detail.originalQuestion" read-only />
        <AttemptReview :attempt="detail.originalAttempt" :test-id="test" :question-id="detail.originalQuestion.questionId" />
        <section class="practice-history" aria-label="练习历史">
          <h2>练习历史</h2>
          <p v-if="!detail.practiceHistory.length" class="muted">还没有练习记录。</p>
          <ul v-else class="records">
            <li v-for="entry in detail.practiceHistory" :key="entry.attempt.id">
              <span>{{ entry.kind === 'REDO' ? '单题重做' : '复习加练' }} · {{ entry.attempt.correct ? '答对' : '答错' }}</span>
              <span class="muted">{{ new Date(entry.attempt.submittedAt ?? entry.attempt.settledAt).toLocaleString() }}</span>
              <details>
                <summary>查看练习解析</summary>
                <AttemptReview :attempt="entry.attempt" :test-id="test" :question-id="detail.originalQuestion.questionId" />
              </details>
            </li>
          </ul>
        </section>
        <FollowUpConversation :test-id="test" :wrong-id="detail.id" />
        <div class="actions">
          <button class="secondary" type="button" @click="nextWrong">下一题</button>
          <p v-if="browseNotice" class="notice" role="status">{{ browseNotice }}</p>
        </div>
      </template>
    </template>
    <div class="actions">
      <RouterLink :to="wrong ? home : '/learning'">{{ wrong ? '返回错题复习' : '退出' }}</RouterLink>
    </div>
  </section>
</template>
