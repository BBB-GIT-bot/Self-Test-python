<script setup lang="ts">
import { ref } from 'vue'
import { api } from '../accounts/api'
import { useList } from '../accounts/useList'
import TestDeletionControls from '../study/TestDeletionControls.vue'
import type { RoundSummary } from '../study/roundView'
import { reviewPath } from '../study/reviewTypes'
import { difficulties, type TestSummary } from '../study/types'

const { items, loading, error, reload } = useList<TestSummary>('/tests')
const deletion = ref<InstanceType<typeof TestDeletionControls>>()
const refreshQuota = () => api('/storage/quota')
function roundStatus(round: RoundSummary) {
  if (round.state === 'GENERATING') return '正在生成题目'
  if (round.state === 'FINISHED') return `第 ${round.roundNo} 轮已完成`
  return `第 ${round.roundNo} 轮 · 已答 ${round.answeredCount} / ${round.questionCount} 题`
}
</script>

<template>
  <section class="panel">
    <h1>继续学习</h1>
    <p v-if="loading" role="status">正在读取测试…</p>
    <div v-else-if="error" role="alert">
      <p class="error">{{ error }}</p>
      <button type="button" @click="reload">重新加载</button>
    </div>
    <div v-else-if="items.length === 0">
      <p>还没有测试。</p>
      <RouterLink class="button-link" to="/new-test">新建学习测试</RouterLink>
    </div>
    <ul v-else class="records" aria-label="我的测试">
      <li v-for="item in items" :key="item.id">
        <div>
          <strong>{{ item.name }}</strong>
          <div class="muted">{{ difficulties[item.difficulty] }} · {{ item.fileCount }} 份资料</div>
          <div v-if="item.normalRound && item.normalRound.state !== 'FAILED'" class="muted">
            {{ roundStatus(item.normalRound) }}
          </div>
        </div>
        <div class="actions">
          <RouterLink class="button-link" :to="{ path: `/learning/${item.id}`, query: { start: '1' } }"
            :aria-label="`开始学习 ${item.name}`">开始学习</RouterLink>
          <RouterLink v-if="item.lastFinishedRoundId" class="button-link secondary-link"
            :to="`/learning/${item.id}/score/${item.lastFinishedRoundId}`" :aria-label="`查看成绩 ${item.name}`">查看成绩</RouterLink>
          <RouterLink class="button-link secondary-link" :to="reviewPath(item.id)" :aria-label="`复习 ${item.name}`">复习</RouterLink>
          <RouterLink class="button-link secondary-link" :to="'/learning/' + item.id + '/history'"
            :aria-label="'轮次历史 ' + item.name">轮次历史</RouterLink>
          <button type="button" :aria-label="`删除 ${item.name}`" @click="deletion?.select(item)">删除</button>
        </div>
      </li>
    </ul>
    <TestDeletionControls ref="deletion" v-model="items" :reload="reload" :refresh-quota="refreshQuota" />
    <div class="actions"><RouterLink to="/home">退出</RouterLink></div>
  </section>
</template>
