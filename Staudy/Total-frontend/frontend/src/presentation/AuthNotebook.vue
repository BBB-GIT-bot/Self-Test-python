<script setup lang="ts">
import BrandMark from './BrandMark.vue'
import PenMark from './PenMark.vue'
</script>

<template>
  <aside class="auth__hero" aria-hidden="true">
    <div class="auth__brand">
      <BrandMark :size="40" /><span><b>Staudy</b><small>学习自测</small></span>
    </div>
    <p class="auth__title">把笔记，变成习题集。</p>
    <p class="auth__lead">上传课堂资料，生成题目、解析和出处。答错的题会留在错题本里，可以继续复习。</p>
    <div class="demo-sheet sheet sheet--grid">
      <div class="demo-sheet__no">第 1 题<PenMark :size="64" class="demo-sheet__no-mark" /></div>
      <p class="demo-sheet__q">TCP 三次握手中，客户端首先发送的是？</p>
      <ul class="demo-sheet__opts">
        <li><b>A</b><span class="hl">SYN</span><PenMark :size="92" class="demo-sheet__mark" /></li>
        <li><b>B</b><span>SYN-ACK</span></li>
        <li><b>C</b><span>ACK</span></li>
        <li><b>D</b><span>FIN</span></li>
      </ul>
      <p class="demo-sheet__src">示例题 · 出处：网络课程第 4 讲</p>
    </div>
  </aside>
</template>
