<script setup lang="ts">
import { onMounted, ref } from 'vue'

const status = ref<'loading' | 'ready' | 'unavailable'>('loading')

async function checkEnvironment() {
  status.value = 'loading'

  try {
    const response = await fetch('/api/health', { signal: AbortSignal.timeout(5000) })
    if (!response.ok) {
      status.value = 'unavailable'
      return
    }

    const result: unknown = await response.json()
    status.value = typeof result === 'object' && result !== null &&
      'status' in result && result.status === 'UP' ? 'ready' : 'unavailable'
  } catch {
    status.value = 'unavailable'
  }
}

onMounted(checkEnvironment)
</script>

<template>
  <main>
    <h1>学习自测</h1>
    <h2>本机环境检查</h2>
    <div role="status">
      <p v-if="status === 'loading'">正在检查后端和数据库…</p>
      <p v-else-if="status === 'ready'">后端和数据库连接正常。</p>
      <p v-else>暂时无法连接后端或数据库。请检查服务后重试。</p>
    </div>
    <button type="button" :disabled="status === 'loading'" @click="checkEnvironment">重新检查</button>
  </main>
</template>

<style scoped>
:root {
  color: #172820;
  background: #f2f6f4;
  font-family: system-ui, "Microsoft YaHei", sans-serif;
  line-height: 1.6;
}

body {
  margin: 0;
}

main {
  max-width: 32rem;
  margin: 12vh auto 0;
  padding: 2rem;
}

h1,
h2 {
  line-height: 1.2;
}

h2 {
  font-size: 1.25rem;
}

button {
  font: inherit;
  padding: 0.45rem 0.9rem;
  color: white;
  background: #245e47;
  border: 0;
  border-radius: 0.4rem;
  cursor: pointer;
}

button:disabled {
  opacity: 0.65;
  cursor: wait;
}
</style>
