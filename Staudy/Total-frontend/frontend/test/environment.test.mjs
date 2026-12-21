import assert from 'node:assert/strict'
import { test } from 'node:test'

const backend = `http://127.0.0.1:${process.env.STAUDY_API_PORT ?? '8080'}`
const frontend = `http://127.0.0.1:${process.env.STAUDY_WEB_PORT ?? '5173'}`

function request(url, options = {}) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(8000) })
}

test('Vite serves the Vue entry page', async () => {
  const response = await request(frontend)

  assert.equal(response.status, 200)
  assert.match(await response.text(), /<div id="app"><\/div>/)
})

for (const [name, origin] of [['FastAPI', backend], ['Vite proxy', frontend]]) {
  test(`${name} reports the migrated MySQL database is ready`, async () => {
    const response = await request(`${origin}/api/health`)

    assert.equal(response.status, 200)
    assert.match(response.headers.get('cache-control') ?? '', /\bno-store\b/)
    assert.deepEqual(await response.json(), { status: 'UP' })
  })
}

test('The API rejects unauthenticated writes to the health endpoint', async () => {
  const response = await request(`${backend}/api/health`, { method: 'POST' })

  assert.equal(response.status, 403)
})
