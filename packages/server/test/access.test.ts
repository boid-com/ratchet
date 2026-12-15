import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createSessions, SESSION_COOKIE, sessionFrom } from '../src/auth/session.ts'
import { loadOrCreateToken, tokenMatches } from '../src/auth/token.ts'
import { installService, unitText } from '../src/service.ts'
import { startTestUi, type TestUi, WRITE } from './support/ui.ts'

const MAIN = resolve(import.meta.dirname, '..', 'src', 'main.ts')

describe('WP A4.4: the token and the session', () => {
  let test: TestUi
  let dir: string | null = null
  afterEach(async () => {
    await test?.close()
    if (dir !== null) rmSync(dir, { recursive: true, force: true })
  })

  it('`ratchet-ui token` prints the token it keeps in the data directory (0600), the same every time', () => {
    dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-token-'))
    const env = { ...process.env, RATCHET_UI_DATA: join(dir, 'data') }
    const first = execFileSync(process.execPath, [MAIN, 'token'], { env, encoding: 'utf8' }).trim()
    const second = execFileSync(process.execPath, [MAIN, 'token'], { env, encoding: 'utf8' }).trim()
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(second).toBe(first)
    expect(readFileSync(join(dir, 'data', 'token'), 'utf8').trim()).toBe(first)
    expect(statSync(join(dir, 'data', 'token')).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, 'data')).mode & 0o777).toBe(0o700)
  })

  it('compares tokens in constant time and refuses a wrong one', async () => {
    const source = readFileSync(resolve(import.meta.dirname, '..', 'src', 'auth', 'token.ts'), 'utf8')
    expect(source).toMatch(/timingSafeEqual\(a, b\)/)
    expect(source).not.toMatch(/given === token|token === given/)
    expect(tokenMatches('a'.repeat(64), 'a'.repeat(64))).toBe(true)
    expect(tokenMatches('a'.repeat(63), 'a'.repeat(64))).toBe(false)
    expect(tokenMatches('', 'a'.repeat(64))).toBe(false)

    test = await startTestUi({ settings: { requireLogin: true } })
    const token = loadOrCreateToken(test.dataDir)
    const wrong = await fetch(`${test.url}/api/login`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ token: token.replace(/.$/, (c) => (c === '0' ? '1' : '0')) }),
    })
    expect(wrong.status).toBe(401)
    expect(wrong.headers.get('set-cookie')).toBeNull()
  })

  it('sets a session cookie with the attributes the spec names, signed and expiring', async () => {
    test = await startTestUi({ settings: { requireLogin: true } })
    const token = loadOrCreateToken(test.dataDir)
    const ok = await fetch(`${test.url}/api/login`, { method: 'POST', headers: WRITE, body: JSON.stringify({ token }) })
    const cookie = ok.headers.get('set-cookie') ?? ''
    expect(cookie).toMatch(new RegExp(`^${SESSION_COOKIE}=\\d+\\.[A-Za-z0-9_-]+;`))
    for (const attribute of ['HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=2592000'])
      expect(cookie).toContain(attribute)
    expect(cookie).not.toContain(token)

    const sessions = createSessions(token)
    const value = sessionFrom(cookie.split(';')[0])
    expect(sessions.valid(value)).toBe(true)
    expect(sessions.valid(`${value}x`)).toBe(false)
    expect(sessions.valid(value, Date.now() + 31 * 24 * 3600 * 1000)).toBe(false)
    expect(createSessions('another token').valid(value)).toBe(false)
    const logout = await fetch(`${test.url}/api/logout`, { method: 'POST', headers: { 'x-ratchet-ui': '1' } })
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('signing out ends the session wherever its cookie was copied, also after a restart; other sessions go on', async () => {
    test = await startTestUi({ settings: { requireLogin: true } })
    const token = loadOrCreateToken(test.dataDir)
    const logIn = async (at: string) => {
      const ok = await fetch(`${at}/api/login`, { method: 'POST', headers: WRITE, body: JSON.stringify({ token }) })
      return (ok.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    }
    const phone = await logIn(test.url)
    await new Promise((settle) => setTimeout(settle, 5)) // another moment, another session
    const mac = await logIn(test.url)
    expect(phone).not.toBe(mac)
    const reads = (url: string, cookie: string) => fetch(`${url}/api/projects`, { headers: { cookie } })
    const upgrade = (url: string, cookie: string) =>
      new Promise<number>((settle) => {
        const socket = new WebSocket(`${url.replace('http', 'ws')}/ws`, { headers: { cookie } })
        socket.on('open', () => {
          socket.close()
          settle(101)
        })
        socket.on('unexpected-response', (_request, response) => settle(response.statusCode ?? 0))
      })
    expect((await reads(test.url, phone)).status).toBe(200)
    // A tab open on each device, live.
    const openTab = (cookie: string) =>
      new Promise<{ closed: Promise<number>; socket: WebSocket }>((settle) => {
        const socket = new WebSocket(`${test.url.replace('http', 'ws')}/ws`, { headers: { cookie } })
        const closed = new Promise<number>((done) => socket.once('close', (code) => done(code)))
        socket.once('message', () => settle({ closed, socket }))
      })
    const phoneTab = await openTab(phone)
    const macTab = await openTab(mac)

    const out = await fetch(`${test.url}/api/logout`, { method: 'POST', headers: { ...WRITE, cookie: phone } })
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0')
    // A copy of the phone's cookie taken before it signed out opens nothing now.
    expect((await reads(test.url, phone)).status).toBe(401)
    expect(await upgrade(test.url, phone)).toBe(401)
    expect(await (await fetch(`${test.url}/api/me`, { headers: { cookie: phone } })).json()).toMatchObject({
      authenticated: false,
    })
    // The phone's open tab is closed as unauthorized (its page then says the session ended).
    expect(await phoneTab.closed).toBe(4003)
    // The Mac's session goes on, its tab too.
    expect((await reads(test.url, mac)).status).toBe(200)
    expect(macTab.socket.readyState).toBe(WebSocket.OPEN)
    macTab.socket.close()

    // After a restart on the same data directory: still ended (the server's database keeps it).
    const dataDir = test.dataDir
    await test.stop()
    const again = await startTestUi({ settings: { requireLogin: true, dataDir } })
    try {
      expect((await reads(again.url, phone)).status).toBe(401)
      expect((await reads(again.url, mac)).status).toBe(200)
    } finally {
      await again.close()
    }
  })
})

describe('ARCHITECTURE §9.1: the Origin must be this server, port included', () => {
  let test: TestUi
  afterEach(async () => test?.close())

  /** The HTTP status of a socket upgrade sent with an `Origin` header (101 when it is accepted). */
  const upgrade = (url: string, origin: string) =>
    new Promise<number>((resolve) => {
      const socket = new WebSocket(`${url.replace('http', 'ws')}/ws`, { origin })
      socket.on('open', () => {
        socket.close()
        resolve(101)
      })
      socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
      socket.on('error', () => resolve(-1))
    })

  it('refuses a socket and a request from another port of the same machine, and accepts its own pages', async () => {
    // No login on loopback: the Origin check is all that stands between a local page and the project.
    test = await startTestUi()
    const { hostname, port } = new URL(test.url)
    const elsewhere = Number(port) === 65535 ? 1024 : Number(port) + 1

    expect(await upgrade(test.url, test.url)).toBe(101)
    // A website an agent built, opened by the user on another port; the same under the other loopback name.
    expect(await upgrade(test.url, `http://${hostname}:${elsewhere}`)).toBe(403)
    expect(await upgrade(test.url, `http://localhost:${elsewhere}`)).toBe(403)
    // A sandboxed preview has an opaque origin; another site has another name.
    expect(await upgrade(test.url, 'null')).toBe(403)
    expect(await upgrade(test.url, 'http://evil.example')).toBe(403)

    const post = (origin: string) =>
      fetch(`${test.url}/api/logout`, { method: 'POST', headers: { ...WRITE, origin }, body: '{}' })
    expect((await post(test.url)).status).toBe(200)
    expect((await post(`http://${hostname}:${elsewhere}`)).status).toBe(403)
  })
})

describe('WP A4.5: the systemd user unit', () => {
  it('binds loopback by default and never contains the token', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-unit-'))
    try {
      const token = loadOrCreateToken(join(dir, 'data'))
      const env = { ...process.env, RATCHET_UI_DATA: join(dir, 'data'), XDG_CONFIG_HOME: join(dir, 'config') }
      const printed = execFileSync(process.execPath, [MAIN, 'service', 'print'], { env, encoding: 'utf8' })
      expect(printed).toContain('"--host" "127.0.0.1"')
      expect(printed).toContain('"serve"')
      expect(printed).toContain(`RATCHET_UI_DATA=${join(dir, 'data')}`)
      expect(printed).not.toContain(token)
      expect(printed).toMatch(/^\[Unit\][\s\S]*\[Service\][\s\S]*\[Install\]\nWantedBy=default.target\n$/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('installs into the user unit directory through systemctl --user only (a fake here)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-unit-'))
    try {
      const calls: string[][] = []
      const lines = installService(
        {
          host: '127.0.0.1',
          port: 8780,
          dataDir: join(dir, 'data'),
          requireLogin: false,
          observeOnly: false,
          readToken: false,
          previewPort: null,
        },
        {
          unitDir: join(dir, 'units'),
          systemctl: (args) => {
            calls.push(args)
            return { status: 0, output: '' }
          },
        },
      )
      expect(readFileSync(join(dir, 'units', 'ratchet-ui.service'), 'utf8')).toBe(
        unitText({
          host: '127.0.0.1',
          port: 8780,
          dataDir: join(dir, 'data'),
          requireLogin: false,
          observeOnly: false,
          readToken: false,
          previewPort: null,
        }),
      )
      // Restarted, not only enabled: installing again with another address must replace a running server.
      expect(calls).toEqual([['daemon-reload'], ['enable', 'ratchet-ui.service'], ['restart', 'ratchet-ui.service']])
      expect(lines.at(-1)).toContain('ok')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('carries --read-token for ratchet-view’s bridge, from a flag, a variable or the settings file, and never the token itself', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-unit-'))
    try {
      const env = { ...process.env, RATCHET_UI_DATA: join(dir, 'data'), XDG_CONFIG_HOME: join(dir, 'config') }
      const run = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
        execFileSync(process.execPath, [MAIN, ...args], { env: { ...env, ...extra }, encoding: 'utf8' })
      const exec = (unit: string) => unit.split('\n').find((line) => line.startsWith('ExecStart=')) ?? ''
      // Without it, a server the unit keeps running never accepts the token that `token --read` prints.
      expect(exec(run(['service', 'print']))).not.toContain('--read-token')
      expect(exec(run(['service', 'print', '--read-token', '--observe-only']))).toMatch(
        /"--observe-only" "--read-token"$/,
      )
      expect(exec(run(['service', 'print'], { RATCHET_UI_READ_TOKEN: '1' }))).toContain('"--read-token"')
      const token = run(['token', '--read']).trim()
      expect(token.length).toBeGreaterThan(20)
      mkdirSync(join(dir, 'config', 'ratchet-ui'), { recursive: true })
      writeFileSync(join(dir, 'config', 'ratchet-ui', 'config.json'), JSON.stringify({ readToken: true }))
      const unit = run(['service', 'print'])
      expect(exec(unit)).toContain('"--read-token"')
      expect(unit).not.toContain(token)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('carries --observe-only, the address and a fixed previews port, from flags, a variable or the settings file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-unit-'))
    try {
      const env = { ...process.env, RATCHET_UI_DATA: join(dir, 'data'), XDG_CONFIG_HOME: join(dir, 'config') }
      const print = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
        execFileSync(process.execPath, [MAIN, 'service', 'print', ...args], {
          env: { ...env, ...extra },
          encoding: 'utf8',
        })
      const exec = (unit: string) => unit.split('\n').find((line) => line.startsWith('ExecStart=')) ?? ''
      const flagged = exec(
        print(['--host', '192.0.2.7', '--port', '8780', '--require-login', '--observe-only', '--preview-port', '8781']),
      )
      expect(flagged).toMatch(
        /"serve" "--host" "192\.0\.2\.7" "--port" "8780" "--require-login" "--observe-only" "--preview-port" "8781"$/,
      )
      // Without one the previews take any free port at each start, which no firewall rule could let through.
      expect(exec(print([]))).not.toContain('--observe-only')
      expect(exec(print([]))).not.toContain('--preview-port')
      expect(exec(print([], { RATCHET_UI_OBSERVE_ONLY: '1' }))).toContain('"--observe-only"')
      mkdirSync(join(dir, 'config', 'ratchet-ui'), { recursive: true })
      writeFileSync(join(dir, 'config', 'ratchet-ui', 'config.json'), JSON.stringify({ observeOnly: true }))
      expect(exec(print([]))).toContain('"--observe-only"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
