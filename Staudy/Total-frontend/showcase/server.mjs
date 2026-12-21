// Staudy 展示用静态服务器（只用 Node.js 内置模块，无需 npm install）
// 用法:  node server.mjs            → http://localhost:5180
//        node server.mjs 8080       → 指定端口
//        set PORT=8080 && node server.mjs
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { extname, join, normalize, sep, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const port = Number(process.argv[2] || process.env.PORT || 5180)
const host = process.env.HOST || '0.0.0.0'
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.woff2': 'font/woff2',
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost')
    let path = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '')
    if (path === '' || path.endsWith(sep)) path = join(path, 'index.html')
    const file = join(root, path)
    if (!file.startsWith(root)) { res.writeHead(403).end('Forbidden'); return }
    const info = await stat(file).catch(() => null)
    const target = info?.isFile() ? file : join(root, 'index.html')
    const body = await readFile(target)
    res.writeHead(200, { 'Content-Type': types[extname(target)] || 'application/octet-stream', 'Cache-Control': 'no-cache' })
    res.end(body)
  } catch (error) {
    res.writeHead(500).end('Server error')
    console.error(error)
  }
})

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') console.error(`\n  端口 ${port} 已被占用，请换一个端口启动:  node server.mjs ${port + 1}\n`)
  else console.error(error)
  process.exit(1)
})

server.listen(port, host, () => {
  const lan = Object.values(networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address)
  console.log('\n  Staudy 学习自测（前端展示版）')
  console.log(`  本机访问:   http://localhost:${port}/`)
  for (const ip of lan) console.log(`  同一 Wi-Fi: http://${ip}:${port}/`)
  console.log('\n  演示账号  学习者 sakura / study123   管理员 admin / admin123')
  console.log('  按 Ctrl + C 停止服务\n')
})
