<script setup lang="ts">
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { session } from '../accounts/api'
import ModelConfigDialog from '../study/ModelConfigDialog.vue'

const router = useRouter()
const open = ref(false)
const accountId = session.value?.user?.id

function saved() {
  open.value = false
  void router.push('/home')
}
</script>

<template>
  <section class="panel">
    <h1>模型配置引导</h1>
    <p>生成题目和发送错题追问需要模型。当前支持 OpenAI 和 DeepSeek，配置保存在当前浏览器的当前账号下。</p>
    <p>你也可以稍后配置，先上传资料、创建测试或继续已有答题。</p>
    <div class="actions">
      <button type="button" @click="open = true">下一步</button>
      <RouterLink class="button-link secondary-link" to="/home">暂不配置</RouterLink>
    </div>
  </section>
  <ModelConfigDialog v-if="open && accountId" :account-id="accountId" @close="open = false" @saved="saved" />
</template>
