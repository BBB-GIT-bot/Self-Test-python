<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import ActionDialog from '../accounts/ActionDialog.vue'
import { message, session } from '../accounts/api'
import StorageQuota from '../study/StorageQuota.vue'
import { availableBytes, bytes, displayFileName, type UploadFile } from '../study/types'
import { useDraft, type PendingUpload } from '../study/useDraft'
import { excessBytes, getUploadPreview, previewFiles, saveUploadPreview, shouldReselect,
  type PreviewFile } from '../study/uploadSelection'

const router = useRouter()
const {
  draft, batch, quota, success, loading, busy, error, notice, cleanupStatus, transferErrors, selected, readyIds, working,
  load, loadQuota, start, append, retry, toggle, toggleAll, submit, discard, closeDraft, save,
} = useDraft()
const nameDialog = ref(false)
const discardDialog = ref(false)
const nameBusy = ref(false)
const formName = ref('')
const formError = ref('')
const picker = ref<HTMLInputElement>()
const directoryPicker = ref<HTMLInputElement>()
const canChooseDirectory = 'webkitdirectory' in document.createElement('input')
const selectionMode = ref<'files' | 'directory'>('files')
const accountId = session.value!.user!.id
const savedPreview = getUploadPreview(accountId)
const preview = shallowRef<PreviewFile[]>(savedPreview?.files ?? [])
const previousName = ref(savedPreview?.name ?? '')
const reselect = ref(shouldReselect(accountId))
const selectionError = ref('')
const checking = ref(false)
const selectedPreview = computed(() => preview.value.filter(file => file.checked))
const missingBytes = computed(() => quota.value ? excessBytes(selectedPreview.value, quota.value) : 0)
const exceedsCount = computed(() => (batch.value?.files.length ?? 0) + selectedPreview.value.length > 100)
const fullySelected = computed(() => readyIds.value.size > 0 && selected.value.length === readyIds.value.size)
let pendingPick: PendingUpload | undefined
let retryPick: UploadFile | undefined

function choose(pending?: PendingUpload, failed?: UploadFile) {
  pendingPick = pending
  retryPick = failed
  if (picker.value) {
    picker.value.value = ''
    picker.value.multiple = !pending && !failed
    picker.value.click()
  }
}

function chooseDirectory() {
  if (!directoryPicker.value) return
  directoryPicker.value.value = ''
  directoryPicker.value.click()
}

function openName(mode: 'files' | 'directory') {
  selectionMode.value = mode
  formName.value = previousName.value
  formError.value = ''
  nameDialog.value = true
}

async function validateAndChoose() {
  if (nameBusy.value) return
  nameBusy.value = true
  formError.value = ''
  try {
    await start(formName.value)
    nameDialog.value = false
    if (selectionMode.value === 'directory') chooseDirectory()
    else choose()
  } catch (failure) {
    formError.value = message(failure)
  } finally {
    nameBusy.value = false
  }
}

async function picked(event: Event) {
  const files = Array.from((event.target as HTMLInputElement).files ?? [])
  const pending = pendingPick
  const single = retryPick
  pendingPick = undefined
  retryPick = undefined
  if (!files.length) return
  if (single) await retry(single, files[0])
  else if (pending) await append([{ file: files[0]! }], pending)
  else await selectFiles(files, false)
}

function updatePreview(files: PreviewFile[]) {
  preview.value = files
  saveUploadPreview(accountId, { files, name: previousName.value })
}

function togglePreview(id: number) {
  updatePreview(preview.value.map(item => item.id === id ? { ...item, checked: !item.checked } : item))
}

async function selectFiles(files: File[], directory: boolean) {
  if (!quota.value || checking.value || busy.value) return
  selectionError.value = ''
  reselect.value = false
  previousName.value = draft.value?.name ?? previousName.value
  updatePreview(previewFiles(files, quota.value, directory))
  if (!files.length) selectionError.value = '目录为空或未选择文件夹，请重选或使用「选择文件」。'
  else if (!selectedPreview.value.length) selectionError.value = '没有可上传的文件。'
  if (!directory && selectedPreview.value.length) await uploadSelected()
}

async function pickedDirectory(event: Event) {
  await selectFiles(Array.from((event.target as HTMLInputElement).files ?? []), true)
}

async function uploadSelected() {
  if (!selectedPreview.value.length || checking.value || busy.value) return
  checking.value = true
  selectionError.value = ''
  try {
    const fresh = await loadQuota()
    if (!availableBytes(fresh)) {
      await router.push('/storage')
      return
    }
    if (exceedsCount.value || missingBytes.value) return
    if (!draft.value) await start(previousName.value)
    const outcome = await append(selectedPreview.value, undefined, selection => {
      updatePreview(preview.value.filter(item => item !== selection))
    })
    if (outcome === 'quota' && quota.value && !availableBytes(quota.value)) await router.push('/storage')
    // Unchecked valid files were intentionally omitted from this upload.
    if (outcome !== 'quota' && !selectedPreview.value.length) updatePreview(preview.value.filter(item => item.reason))
  } catch (failure) {
    selectionError.value = message(failure)
  } finally {
    checking.value = false
  }
}

async function confirmDiscard() {
  await discard()
  if (!draft.value) {
    updatePreview([])
    discardDialog.value = false
  }
}

watch(success, async created => {
  if (!created) return
  updatePreview([])
  await closeDraft()
  await router.replace({ path: `/learning/${created.id}`, query: { start: '1', created: '1' } })
})

const fileStates = { WAITING: '等待处理', PROCESSING: '处理中', READY: '已就绪', FAILED: '失败' } as const
</script>

<template>
  <section class="panel">
    <h1>新建学习测试</h1>
    <p>上传一份或多份可提取文本的资料，选出本次测试使用的文件。</p>
    <StorageQuota v-if="quota" :quota="quota" />
    <RouterLink v-if="quota && !busy && !checking" to="/storage">存储管理</RouterLink>
    <p v-if="notice" class="notice" role="status">{{ notice }}</p>
    <p v-if="cleanupStatus" class="notice" role="status">{{ cleanupStatus }}</p>
    <p v-if="loading" role="status">正在读取上传容量和草稿…</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div v-if="!loading && !quota && error" class="actions">
      <button type="button" @click="load">重新加载</button>
    </div>
    <input ref="picker" type="file" :accept="quota?.supportedExtensions.join(',')" aria-label="上传资料" hidden @change="picked">
    <input v-if="canChooseDirectory" ref="directoryPicker" type="file" webkitdirectory
      aria-label="上传文件夹" hidden @change="pickedDirectory"
      @cancel="selectionError = '未选中文件夹或目录为空，请重选或使用「选择文件」。'">
    <p v-else-if="quota">当前浏览器无法选择文件夹，可以使用「选择文件」上传。</p>
    <p v-if="reselect" class="notice" role="status">请重新选择尚未上传的本地文件。</p>
    <p v-if="selectionError" class="error" role="alert">{{ selectionError }}</p>
    <section v-if="preview.length && quota" class="upload-preview" aria-label="上传预览">
      <h2>上传预览</h2>
      <ul class="records">
        <li v-for="item in preview" :key="item.id">
          <label class="file-choice file-path">
            <input type="checkbox" :disabled="!!item.reason || checking || busy" :checked="item.checked" @change="togglePreview(item.id)">
            <span>{{ item.name }}</span>
          </label>
          <small>{{ bytes(item.file.size) }}</small>
          <small v-if="item.reason" class="error" role="alert">{{ item.reason }}</small>
        </li>
      </ul>
      <p v-if="exceedsCount" class="error" role="alert">每份草稿最多可添加 100 个文件，请减少勾选。</p>
      <p v-if="missingBytes" class="error" role="alert">
        可用 {{ bytes(availableBytes(quota)) }}，还差 {{ bytes(missingBytes) }}。请减少勾选或前往存储管理。
      </p>
      <div v-if="!draft && selectedPreview.length" class="field">
        <label for="restored-preview-name">测试名称</label>
        <input id="restored-preview-name" v-model="previousName" :disabled="checking">
      </div>
      <div class="actions">
        <button type="button" :disabled="!selectedPreview.length || exceedsCount || checking || busy
          || (missingBytes > 0 && availableBytes(quota) > 0)" @click="uploadSelected">
          {{ availableBytes(quota) === 0 ? '前往存储管理' : '上传所选文件' }}
        </button>
        <button type="button" class="secondary" :disabled="checking || busy" @click="updatePreview([])">取消本次选择</button>
      </div>
    </section>

    <template v-if="!loading && quota">
      <template v-if="draft">
        <div class="field">
          <label for="draft-name">测试名称</label>
          <input id="draft-name" v-model="draft.name" :disabled="busy" @input="save()">
        </div>
        <p v-if="working || busy" role="status">正在上传或处理资料…</p>
        <p v-if="!batch?.files.length && !draft.pending.length">还没有选择资料。</p>
        <div class="draft-selection">
          <label class="file-choice">
            <input type="checkbox" :checked="fullySelected" :indeterminate.prop="selected.length > 0 && !fullySelected"
              :disabled="busy || readyIds.size === 0" @change="toggleAll">
            全选
          </label>
          <span role="status">已选 {{ selected.length }} / 可选 {{ readyIds.size }}</span>
        </div>
        <ul v-if="batch?.files.length" class="records" aria-label="草稿资料">
          <li v-for="file in batch.files" :key="file.id">
            <div>
              <label v-if="file.status === 'READY'" class="file-choice">
                <input type="checkbox" :checked="selected.includes(file.id)" :disabled="busy" @change="toggle(file.id)">
                <strong class="file-path">{{ displayFileName(file) }}</strong>
              </label>
              <strong v-else class="file-path">{{ displayFileName(file) }}</strong>
              <small class="file-status">{{ bytes(file.sizeBytes) }} · {{ fileStates[file.status] }}</small>
              <span v-if="file.failure" class="error">{{ file.failure.message }}</span>
            </div>
            <button v-if="file.retryMode === 'RETRY'" type="button" class="secondary" :disabled="busy" @click="retry(file)">重试</button>
            <button v-if="file.retryMode === 'REUPLOAD'" type="button" class="secondary" :disabled="busy" @click="choose(undefined, file)">重新传输</button>
          </li>
        </ul>
        <ul v-if="draft.pending.length" class="records" aria-label="等待重新传输的资料">
          <li v-for="item in draft.pending" :key="item.key">
            <div><strong class="file-path">{{ item.relativePath ?? item.name }}</strong><small class="file-status">{{ busy ? '等待上传结果' : '未收到文件，请重新选择原文件。' }}</small></div>
            <button type="button" class="secondary" :disabled="busy" @click="choose(item)">重新传输</button>
          </li>
        </ul>
        <ul v-if="transferErrors.length" class="records" aria-label="上传失败的资料">
          <li v-for="item in transferErrors" :key="item.key">
            <div><strong>{{ item.name }}</strong><div class="error" role="alert">{{ item.message }}</div></div>
          </li>
        </ul>
        <div class="actions">
          <button type="button" class="secondary" :disabled="busy || checking" @click="choose()">重新选择</button>
          <button v-if="canChooseDirectory" type="button" class="secondary" :disabled="busy || checking" @click="chooseDirectory">选择文件夹</button>
          <button type="button" :disabled="!selected.length || busy || batch?.status !== 'OPEN'" @click="submit">使用成功文件创建</button>
          <button type="button" class="secondary" :disabled="busy" @click="discardDialog = true">放弃草稿</button>
          <RouterLink to="/home">退出</RouterLink>
        </div>
      </template>
      <template v-else>
        <p>还没有选择资料。</p>
        <div class="actions">
          <button type="button" @click="openName('files')">选择上传文件</button>
          <button v-if="canChooseDirectory" type="button" class="secondary" @click="openName('directory')">选择文件夹</button>
          <RouterLink to="/home">退出</RouterLink>
        </div>
      </template>
    </template>

    <ActionDialog v-if="nameDialog" title="测试名称" :busy="nameBusy" @close="nameDialog = false">
      <form @submit.prevent="validateAndChoose">
        <div class="field"><label for="new-name">测试名称</label><input id="new-name" v-model="formName" required></div>
        <p v-if="formError" class="error" role="alert">{{ formError }}</p>
        <div class="actions">
          <button type="button" class="secondary" :disabled="nameBusy" @click="nameDialog = false">取消</button>
          <button type="submit" :disabled="nameBusy">{{ nameBusy ? '校验中…' : selectionMode === 'directory' ? '选择文件夹' : '选择文件' }}</button>
        </div>
      </form>
    </ActionDialog>

    <ActionDialog v-if="discardDialog" title="放弃这份草稿？" :busy="busy" @close="discardDialog = false">
      <p>确认后将清理这份草稿中未提交的资料。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="actions">
        <button type="button" class="secondary" :disabled="busy" @click="discardDialog = false">取消</button>
        <button type="button" :disabled="busy" @click="confirmDiscard">确认放弃</button>
      </div>
    </ActionDialog>

  </section>
</template>

<style scoped>
.draft-selection {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: .25rem 1rem;
  padding: 0 .75rem;
  border: 1px solid var(--rule);
  border-radius: var(--r-sheet);
  background: var(--sheet-2);
  margin-top: .75rem;
}
.draft-selection label { min-height: 2.75rem; cursor: pointer; }
.draft-selection label:has(input:disabled) { cursor: default; }
.draft-selection input { margin: 0; }
.draft-selection span { color: var(--ink-2); font-variant-numeric: tabular-nums; }
.draft-selection + .records { margin-top: .4rem; }
</style>
