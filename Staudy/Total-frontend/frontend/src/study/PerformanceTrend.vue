<script setup lang="ts">
import { computed } from 'vue'
import { displayAccuracy, displayFinishedAt, type RoundTrendPoint } from './roundHistory'

const props = defineProps<{ trend: RoundTrendPoint[] }>()
const points = computed(() => props.trend.map((point, index) => ({
  ...point,
  x: props.trend.length === 1 ? 211 : 40 + 342 * index / (props.trend.length - 1),
  y: 110 - 92 * point.accuracy,
})))
</script>

<template>
  <div>
    <h2>正确率走势</h2>
    <svg class="accuracy-chart" viewBox="0 0 400 124" aria-hidden="true">
      <g v-for="(label, index) in ['100%', '50%', '0%']" :key="label">
        <line x1="40" :y1="18 + index * 46" x2="386" :y2="18 + index * 46" />
        <text x="1" :y="22 + index * 46">{{ label }}</text>
      </g>
      <polyline :points="points.map(point => point.x + ',' + point.y).join(' ')" />
      <circle v-for="point in points" :key="point.roundId" :cx="point.x" :cy="point.y" r="3.5" />
    </svg>
    <details>
      <summary>查看走势数据</summary>
      <ol class="records" aria-label="普通轮正确率趋势">
        <li v-for="point in points" :key="point.roundId">
          <span>{{ point.roundNo === null ? '轮号未记录' : '第 ' + point.roundNo + ' 轮' }} · {{ displayFinishedAt(point.finishedAt) }}</span>
          <strong>{{ displayAccuracy(point.accuracy) }}</strong>
        </li>
      </ol>
    </details>
  </div>
</template>

<style scoped>
.accuracy-chart { display: block; width: 100%; color: var(--blue); }
.accuracy-chart line { stroke: var(--rule); }
.accuracy-chart text { fill: var(--ink-2); font-size: 11px; }
.accuracy-chart polyline { fill: none; stroke: currentColor; stroke-width: 2; }
.accuracy-chart circle { fill: currentColor; }
summary { cursor: pointer; }
</style>
