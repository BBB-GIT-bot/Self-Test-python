import { ref } from 'vue'

const storageKey = 'staudy.presentation.theme'

function initialTheme(): 'notebook' | 'board' {
  try {
    return localStorage.getItem(storageKey) === 'board' ? 'board' : 'notebook'
  } catch {
    return 'notebook'
  }
}

export const theme = ref(initialTheme())
document.documentElement.dataset.theme = theme.value

export function toggleTheme() {
  const value = theme.value === 'board' ? 'notebook' : 'board'
  theme.value = value
  document.documentElement.dataset.theme = value
  try {
    localStorage.setItem(storageKey, value)
  } catch {
    // The preference still applies for the current page.
  }
}
