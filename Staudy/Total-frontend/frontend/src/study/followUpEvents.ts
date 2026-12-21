export async function* followUpEvents(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  let event = ''
  let id = ''
  let data: string[] = []
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) {
        decoder.decode()
        return
      }
      pending += decoder.decode(next.value, { stream: true })
      let newline = pending.indexOf('\n')
      while (newline >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/, '')
        pending = pending.slice(newline + 1)
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('id:')) id = line.slice(3).trim()
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
        else if (!line) {
          if (data.length) {
            const body = JSON.parse(data.join('\n'))
            if (!body || typeof body !== 'object' || !Number.isSafeInteger(body.seq)
                || body.seq < 0 || id !== String(body.seq)) throw new Error('Invalid event sequence')
            yield { event, body }
          }
          event = id = ''
          data = []
        }
        newline = pending.indexOf('\n')
      }
      if (pending.length > 65536) throw new Error('Invalid event size')
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
