const contextKey = 'staudy:tab-context'
const tabHeader = 'X-Tab-Context-Id'
const fixtures = new WeakMap()

// API setup can precede the first page. Give that page the fixture's tab ID;
// once the app runs, always use the actual ID, including after logout.
async function tabId(owner) {
  const context = typeof owner.context === 'function' ? owner.context() : owner
  const page = typeof owner.evaluate === 'function' ? owner : context.pages?.()[0]
  if (page?.url().startsWith('http')) {
    const current = await page.evaluate(key => sessionStorage.getItem(key), contextKey)
    if (current) return current
  }
  if (!fixtures.has(context)) {
    const id = crypto.randomUUID()
    const ready = Promise.resolve(context.addInitScript?.(({ key, id }) => {
      if (location.protocol.startsWith('http') && !sessionStorage.getItem(key)) {
        sessionStorage.setItem(key, id)
        sessionStorage.setItem('staudy:tab-handoff', id)
      }
    }, { key: contextKey, id })).then(() => id)
    fixtures.set(context, ready)
  }
  return fixtures.get(context)
}

export function tabApi(owner) {
  const request = owner.request ?? owner
  async function fetch(url, options = {}) {
    const headers = { [tabHeader]: await tabId(owner), ...options.headers }
    return request.fetch(url, { ...options, headers })
  }
  return {
    fetch,
    get: (url, options) => fetch(url, { ...options, method: 'GET' }),
    post: (url, options) => fetch(url, { ...options, method: 'POST' }),
    put: (url, options) => fetch(url, { ...options, method: 'PUT' }),
    delete: (url, options) => fetch(url, { ...options, method: 'DELETE' }),
  }
}
