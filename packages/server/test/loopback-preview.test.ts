/**
 * DSH's remote loopback preview and the Ratchet UI (lane D, VIEW1 1c), against the test double
 * `support/loopback-preview.ts`, which sends what `ds-harness-remote` 0.6.5 sends.
 *
 * A loopback-bound UI server without `--require-login` asks no login, and through the preview every request comes from
 * 127.0.0.1 with `Host` and `Origin` naming the server's own loopback address: exactly what a browser on the host
 * sends. Nothing in the request tells the two apart (no forwarding header survives the proxy), so the server cannot
 * refuse the preview without refusing the owner's own browser. The protection is therefore the deployment notes: only
 * a `--require-login` server's port may be listed in `loopback.ports`. These tests show the case, that the notes say
 * it, and that a `--require-login` server asks for its login through the preview with its `Host` check unchanged.
 */
import { readFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, request } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadOrCreateToken } from '../src/auth/token.ts'
import { type LoopbackPreview, startLoopbackPreview } from './support/loopback-preview.ts'
import { REPO_ROOT, startTestUi, type TestUi } from './support/ui.ts'

let test: TestUi | null = null
let preview: LoopbackPreview | null = null
const closers: (() => void)[] = []
afterEach(async () => {
  for (const close of closers.splice(0)) close()
  await preview?.close()
  preview = null
  await test?.close()
  test = null
})

interface Answer {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

/** A request to `port`, naming `host` as its `Host`, as a browser sends it. */
function get(
  port: number,
  host: string,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: '127.0.0.1', port, path, method: init.method ?? 'GET', headers: { host, ...init.headers } },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        )
      },
    )
    req.on('error', reject)
    req.end(init.body)
  })
}

describe('a loopback-bound UI server without --require-login, through the preview', () => {
  it('is reached with no login', async () => {
    test = await startTestUi()
    const port = Number(new URL(test.url).port)
    preview = await startLoopbackPreview(port)
    const answer = await get(preview.port, preview.authority, '/api/projects')
    expect(answer.status).toBe(200)
    expect(JSON.parse(answer.body)).toHaveProperty('projects')
  })

  it('cannot be told apart from a browser on the host: the same address, Host and Origin, and no forwarding header', async () => {
    const seen: { remote: string | undefined; headers: IncomingHttpHeaders }[] = []
    const upstream = createServer((req, res) => {
      seen.push({ remote: req.socket.remoteAddress, headers: req.headers })
      res.end('ok')
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    closers.push(() => upstream.close())
    const port = (upstream.address() as { port: number }).port
    preview = await startLoopbackPreview(port)
    const browserHeaders = { 'user-agent': 'Mozilla/5.0', accept: 'application/json' }
    await get(port, `127.0.0.1:${port}`, '/api/projects', {
      headers: { ...browserHeaders, origin: `http://127.0.0.1:${port}` },
    })
    await get(preview.port, preview.authority, '/api/projects', {
      headers: {
        ...browserHeaders,
        origin: `http://${preview.authority}`,
        referer: `http://${preview.authority}/p/x/now`,
      },
    })
    const [local, proxied] = seen
    expect(proxied?.remote).toBe(local?.remote)
    for (const name of ['host', 'origin', 'user-agent', 'accept'])
      expect(proxied?.headers[name], name).toBe(local?.headers[name])
    expect(Object.keys(proxied?.headers ?? {}).filter((name) => /^(x-forwarded-|forwarded$|via$)/.test(name))).toEqual(
      [],
    )
  })

  it('so the deployment notes say that only a --require-login server’s port may be listed', () => {
    const notes = readFileSync(join(REPO_ROOT, 'vendor/dsh-plugins/ratchet', 'README.md'), 'utf8')
    expect(notes).toMatch(/Never list the port of a Ratchet UI started without `--require-login`/)
    expect(notes).toMatch(/loopback\.ports/)
  })
})

describe('a --require-login UI server through the preview', () => {
  it('asks for its login, takes it, and then answers, its Host check unchanged', async () => {
    test = await startTestUi({ settings: { requireLogin: true } })
    preview = await startLoopbackPreview(Number(new URL(test.url).port))
    const through = (path: string, init?: Parameters<typeof get>[3]) =>
      get(preview?.port ?? 0, preview?.authority ?? '', path, init)
    expect((await through('/api/projects')).status).toBe(401)
    const page = await through('/')
    expect([page.status, page.headers.location]).toEqual([302, `http://${preview.authority}/login`])
    const login = await through('/api/login', {
      method: 'POST',
      headers: { origin: `http://${preview.authority}`, 'x-ratchet-ui': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ token: loadOrCreateToken(test.dataDir) }),
    })
    expect(login.status).toBe(200)
    const cookie = [login.headers['set-cookie'] ?? []].flat()[0] ?? ''
    expect(cookie).not.toMatch(/domain=/i)
    expect((await through('/api/projects', { headers: { cookie: cookie.split(';')[0] ?? '' } })).status).toBe(200)
    // The same server still refuses a Host it does not answer to.
    expect((await get(Number(new URL(test.url).port), 'evil.example', '/api/health')).status).toBe(403)
  })
})
