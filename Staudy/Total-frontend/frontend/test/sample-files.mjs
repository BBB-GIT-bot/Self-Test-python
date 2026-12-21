import { fileURLToPath } from 'node:url'

export function sampleFile(name) {
  return fileURLToPath(new URL('../../../../Test/样例/' + encodeURIComponent(name), import.meta.url))
}
