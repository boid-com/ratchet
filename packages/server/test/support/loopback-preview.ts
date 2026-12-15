/**
 * A test double of DSH's remote loopback preview (`ds-harness-remote` 0.6.5: `loopback-preview.ts` on the remote
 * client's computer, `loopback-host.ts` on the host; lane D, `ops/night/reports/lane-d-VIEW1.md` 1a (vi)), for HTTP
 * only, with the encrypted channel left out. What reaches the server is what the real one sends:
 *
 * - The browser talks to `http://dsh-<48 hex>.localhost:<port>`; any other `Host`, or an `Origin` from elsewhere, is
 *   refused (403).
 * - The hop-by-hop headers go, and with them `Host`, `Content-Length`, `Forwarded` and `X-Forwarded-*`; so do `Origin`
 *   and `Referer`, and `Origin: http://127.0.0.1:<upstream port>` takes the browser's `Origin`'s place. Node's own
 *   client then writes `Host: 127.0.0.1:<upstream port>`, from 127.0.0.1, one connection per request.
 * - Back, `Set-Cookie` loses its `Domain`, and a `Location` on the same loopback port is rewritten to the preview's
 *   address.
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type IncomingMessage, request } from 'node:http'

const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
])

type Pairs = Array<[string, string]>

/** `loopback-host.ts` `cleanHeaders`: hop headers, those `Connection` names, and `Sec-WebSocket-*` go. */
function cleanHeaders(headers: Pairs): Pairs {
  const removed = new Set(HOP_HEADERS)
  for (const [name, value] of headers) {
    if (name.toLowerCase() === 'connection')
      for (const token of value.split(',')) removed.add(token.trim().toLowerCase())
  }
  return headers.filter(
    ([name]) => !removed.has(name.toLowerCase()) && !name.toLowerCase().startsWith('sec-websocket-'),
  )
}

function headerPairs(headers: IncomingHttpHeaders): Pairs {
  return Object.entries(headers).flatMap(([name, value]) =>
    value === undefined ? [] : (Array.isArray(value) ? value : [value]).map((item) => [name, item] as [string, string]),
  )
}

export interface LoopbackPreview {
  /** `dsh-<hex>.localhost:<port>`: the `Host` the remote browser sends. */
  authority: string
  /** The listener's port on 127.0.0.1. */
  port: number
  close(): Promise<void>
}

export async function startLoopbackPreview(upstreamPort: number): Promise<LoopbackPreview> {
  const hostname = `dsh-${randomBytes(24).toString('hex')}.localhost`
  let authority = ''
  const accepted = (req: IncomingMessage) =>
    req.headers.host === authority && (req.headers.origin === undefined || req.headers.origin === `http://${authority}`)
  const server = createServer(async (req, res) => {
    if (!accepted(req)) {
      res.writeHead(403)
      res.end('Preview origin denied.')
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const headers = cleanHeaders(headerPairs(req.headers))
      .filter(([name]) => !['origin', 'referer'].includes(name.toLowerCase()))
      .concat(req.headers.origin === undefined ? [] : [['origin', `http://127.0.0.1:${upstreamPort}`]])
    const upstream = request(
      {
        hostname: '127.0.0.1',
        port: upstreamPort,
        method: req.method,
        path: req.url,
        headers: Object.fromEntries(headers),
        agent: false,
      },
      (response) => {
        const back: Record<string, string | string[]> = {}
        for (let [name, value] of cleanHeaders(headerPairs(response.headers))) {
          name = name.toLowerCase()
          if (name === 'location') {
            const url = new URL(value, `http://127.0.0.1:${upstreamPort}/`)
            if (url.hostname === '127.0.0.1' && Number(url.port || 80) === upstreamPort)
              value = `http://${authority}${url.pathname}${url.search}`
          }
          if (name === 'set-cookie') {
            const existing = back[name]
            back[name] = [...(Array.isArray(existing) ? existing : []), value.replace(/;\s*domain=[^;]*/gi, '')]
          } else back[name] = value
        }
        res.writeHead(response.statusCode ?? 502, back)
        response.pipe(res)
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    upstream.end(chunks.length === 0 ? undefined : Buffer.concat(chunks))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  authority = `${hostname}:${port}`
  return {
    authority,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
