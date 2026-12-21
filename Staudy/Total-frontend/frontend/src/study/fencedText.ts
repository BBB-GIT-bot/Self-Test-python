interface TextBlock {
  kind: 'text' | 'code'
  text: string
}

export function fencedText(value: string): TextBlock[] {
  const lines = value.replace(/\r\n?/g, '\n').split('\n')
  const blocks: TextBlock[] = []
  let textStart = 0

  for (let index = 0; index < lines.length; index++) {
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[index] ?? '')
    if (!opening?.[1]) continue
    const fence = opening[1]
    if (fence[0] === '`' && opening[2]?.includes('`')) continue
    const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`)
    const end = lines.findIndex((line, position) => position > index && closing.test(line))
    if (end < 0) break

    if (index > textStart) blocks.push({ kind: 'text', text: lines.slice(textStart, index).join('\n') })
    blocks.push({ kind: 'code', text: lines.slice(index + 1, end).join('\n') })
    index = end
    textStart = end + 1
  }
  if (textStart < lines.length) blocks.push({ kind: 'text', text: lines.slice(textStart).join('\n') })
  return blocks
}
