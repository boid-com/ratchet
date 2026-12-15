/** Local preview for the generated handbook. Serve no path outside the output. */
import { createReadStream, lstatSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../dist/docs/', import.meta.url))
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.webp': 'image/webp',
  '.glb': 'model/gltf-binary',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.svg': 'image/svg+xml',
  '.vtt': 'text/vtt',
}
const server = createServer((req, res) => {
  const end = (code) => {
    res.writeHead(code)
    res.end()
  }
  if (!['GET', 'HEAD'].includes(req.method)) return end(405)
  const pathname = req.url.split('?')[0]
  const name = pathname === '/' ? 'index.html' : pathname.slice(1)
  const mime = types[extname(name)]
  if (!mime || !/^(?:assets\/)?[\w-]+\.[a-z0-9]+$/.test(name)) return end(404)
  const file = join(root, name)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile()) return end(404)
  const headers = { 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes' }
  const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/)
  const start = range ? Number(range[1]) : 0
  const last = stat.size - 1
  const finish = range?.[2] ? Math.min(Number(range[2]), last) : last
  if (start > finish) {
    res.setHeader('Content-Range', `bytes */${stat.size}`)
    return end(416)
  }
  if (range) headers['Content-Range'] = `bytes ${start}-${finish}/${stat.size}`
  res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': finish - start + 1 })
  if (req.method === 'HEAD') return res.end()
  const stream = createReadStream(file, { start, end: finish })
  res.once('close', () => stream.destroy())
  stream.once('error', () => res.destroy()).pipe(res)
})
server.listen(0, '127.0.0.1', () => console.log(`Handbook at http://127.0.0.1:${server.address().port}/`))
