import { onMounted, ref, shallowRef } from 'vue'
import { api, message } from './api'

export function useList<T>(path: string) {
  const items = shallowRef<T[]>([])
  const loading = ref(true)
  const error = ref('')
  async function reload() {
    loading.value = true
    error.value = ''
    try {
      items.value = (await api<{ items: T[] }>(path)).items
    } catch (failure) {
      error.value = message(failure)
    } finally {
      loading.value = false
    }
  }
  onMounted(reload)
  return { items, loading, error, reload }
}
