import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from 'typescript'

async function loadModule(path) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  })
  return import(`data:text/javascript,${encodeURIComponent(outputText)}`)
}

const { acceptsRoundView, matchesGenerationJob } = await loadModule('../src/study/roundView.ts')
const { fencedText } = await loadModule('../src/study/fencedText.ts')

const round = (id, state, progressVersion) => ({ id, state, progressVersion })

test('a late generation or failure snapshot cannot replace published questions', () => {
  const current = round('ordinary-1', 'ANSWERING', 3)
  assert.equal(acceptsRoundView(current, round('ordinary-1', 'GENERATING', 1)), false)
  assert.equal(acceptsRoundView(current, round('ordinary-1', 'FAILED', 2)), false)
  assert.equal(acceptsRoundView(current, round('ordinary-1', 'REVIEWING', 4)), true)
})

test('retries can progress the same round while late responses from an earlier round are ignored', () => {
  const failed = round('ordinary-2', 'FAILED', 2)
  assert.equal(acceptsRoundView(failed, round('ordinary-2', 'GENERATING', 3)), true)
  assert.equal(acceptsRoundView(failed, round('ordinary-1', 'FINISHED', 42)), false)
  assert.equal(acceptsRoundView(failed, round('ordinary-3', 'GENERATING', 0), true), true)
  assert.equal(acceptsRoundView(failed, round('ordinary-2', 'GENERATING', 1), true), false)
})

test('a late job from a failed generation cannot attach its failure to a retry of the same round', () => {
  const generating = (version) => ({ ...round('ordinary-1', 'GENERATING', version), jobId: 'shared-job' })
  const failed = (version) => ({ ...round('ordinary-1', 'FAILED', version), jobId: 'shared-job' })
  assert.equal(matchesGenerationJob(failed(2), generating(1), 'FAILED'), true)
  assert.equal(matchesGenerationJob(failed(2), generating(1), 'WAITING'), false)
  assert.equal(matchesGenerationJob(generating(3), generating(1), 'FAILED'), false)
  assert.equal(matchesGenerationJob(failed(4), generating(1), 'FAILED'), false)
  assert.equal(matchesGenerationJob(failed(4), generating(3), 'FAILED'), true)
})

test('fenced code preserves HTML and indentation as plain text', () => {
  const input = '题干 <b>原文</b>\r\n````html\r\n  <script>demo()</script>\r\n```\r\n````\r\n结尾'
  assert.deepEqual(fencedText(input), [
    { kind: 'text', text: '题干 <b>原文</b>' },
    { kind: 'code', text: '  <script>demo()</script>\n```' },
    { kind: 'text', text: '结尾' },
  ])
})

test('tilde fences display code while an incomplete fence preserves the original text', () => {
  assert.deepEqual(fencedText('~~~\ncode\n~~~\n````js\nunclosed'), [
    { kind: 'code', text: 'code' },
    { kind: 'text', text: '````js\nunclosed' },
  ])
})
