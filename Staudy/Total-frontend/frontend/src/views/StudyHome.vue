<script setup lang="ts">
import { computed } from 'vue'
import { session } from '../accounts/api'
import { useList } from '../accounts/useList'
import StudyIcon from '../presentation/StudyIcon.vue'
import { reviewPath } from '../study/reviewTypes'
import type { TestSummary } from '../study/types'

const { items, loading, error, reload } = useList<TestSummary>('/tests')
const active = computed(() => items.value.find(item => item.normalRound && item.normalRound.state !== 'FINISHED'))
const reviewTests = computed(() => items.value.filter(item => item.lastFinishedRoundId || item.normalRound?.answeredCount).slice(0, 3))
const date = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' }).format()
</script>

<template>
  <section class="home">
    <header class="page-head">
      <div>
        <p class="eyebrow-date">{{ date }}</p>
        <h1 class="page-title">你好，{{ session?.user?.account }}</h1>
        <p class="muted">把学习资料变成可反复练习的自测题。</p>
      </div>
    </header>
    <section class="home-card sheet">
      <h2 class="home-card__title"><StudyIcon name="target" />今日复习</h2>
      <RouterLink to="/today-review" class="button-link secondary-link">查看今日复习</RouterLink>
    </section>
    <div class="home__grid">
      <RouterLink to="/new-test" class="home-new sheet sheet--grid" aria-label="新建学习测试">
        <span class="home-new__plus"><StudyIcon name="plus" :size="28" /></span>
        <span class="home-new__title">新建学习测试</span>
        <span class="home-new__body">用自己的学习资料创建一轮自测。</span>
        <ol class="home-new__steps">
          <li>上传文件或文件夹</li>
          <li>设置题型、数量和难度</li>
          <li>作答并查看解析</li>
        </ol>
        <span class="home-new__files" aria-hidden="true"><i>PDF</i><i>DOCX</i><i>TXT</i><i>MD</i></span>
      </RouterLink>
      <section class="home-card sheet">
        <h2 class="home-card__title"><StudyIcon name="book" />继续学习</h2>
        <p v-if="loading" class="muted" role="status">正在读取学习记录…</p>
        <template v-else-if="error">
          <p class="error" role="alert">{{ error }}</p>
          <button class="secondary" type="button" @click="reload">重新加载</button>
        </template>
        <p v-else class="muted">{{ items.length ? `已有 ${items.length} 个学习测试` : '创建测试后，可以从这里继续作答或查看成绩。' }}</p>
        <RouterLink v-if="active?.normalRound" :to="`/learning/${active.id}`" class="home-resume">
          <strong>{{ active.name }}</strong>
          <span class="muted">已答 {{ active.normalRound.answeredCount }} / {{ active.normalRound.questionCount }} 题</span>
        </RouterLink>
        <RouterLink class="button-link secondary-link" to="/learning">
          继续学习 <StudyIcon name="right" :size="16" />
        </RouterLink>
      </section>
      <section class="home-card sheet">
        <h2 class="home-card__title"><StudyIcon name="target" />错题复习</h2>
        <p v-if="!reviewTests.length && !loading && !error" class="muted">作答后可从相应测试查看错题和复习记录。</p>
        <ul v-if="reviewTests.length" class="home-review">
          <li v-for="item in reviewTests" :key="item.id">
            <RouterLink :to="reviewPath(item.id)">{{ item.name }} <StudyIcon name="right" :size="16" /></RouterLink>
          </li>
        </ul>
      </section>
    </div>
  </section>
</template>
