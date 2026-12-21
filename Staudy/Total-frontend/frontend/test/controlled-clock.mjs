import { rename, writeFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'

export async function writeControlledClock(file, timestamp) {
  const pending = `${file}.${crypto.randomUUID()}.next`
  await writeFile(pending, `${timestamp}\n`)
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(pending, file)
      return
    } catch (error) {
      // The test server can briefly hold a Windows read handle on the old clock file.
      if (attempt >= 24 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
      await wait(20)
    }
  }
}
