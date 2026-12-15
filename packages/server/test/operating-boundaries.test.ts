import { once } from 'node:events'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createApp, startServer } from '../src/app.ts'
import { loadOrCreateToken, READ_TOKEN_FILE, TOKEN_FILE } from '../src/auth/token.ts'
import { childEnvironment } from '../src/child-environment.ts'

describe('operator credentials', () => {
  const dirs: string[] = []
  const fresh = () => {
    const dir = mkdtempSync(join(tmpdir(), 'ratchet-boundary-'))
    dirs.push(dir)
    return dir
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true })
  })
  for (const name of [TOKEN_FILE, READ_TOKEN_FILE]) {
    it(`restores private permissions when reusing ${name}`, () => {
      const dir = fresh()
      const token = loadOrCreateToken(dir, name)
      const path = join(dir, name)
      chmodSync(path, 0o644)
      expect(loadOrCreateToken(dir, name)).toBe(token)
      expect(statSync(path).mode & 0o777).toBe(0o600)
    })
  }
  it('rejects malformed, indirect, shared or non-file entries without overwriting them', () => {
    const dir = fresh()
    const token = join(dir, 'token')
    const original = join(dir, 'original')
    writeFileSync(token, 'unrelated')
    expect(() => loadOrCreateToken(dir)).toThrow()
    expect(readFileSync(token, 'utf8')).toBe('unrelated')
    unlinkSync(token)
    writeFileSync(original, 'a'.repeat(64))
    symlinkSync(original, token)
    expect(() => loadOrCreateToken(dir)).toThrow()
    unlinkSync(token)
    linkSync(original, token)
    expect(() => loadOrCreateToken(dir)).toThrow()
    unlinkSync(token)
    mkdirSync(token)
    expect(() => loadOrCreateToken(dir)).toThrow()
    expect(readFileSync(original, 'utf8')).toBe('a'.repeat(64))
  })
})
it('does not inherit unrelated credentials or interpreter hooks unless explicitly requested', () => {
  const input = {
    PATH: '/usr/bin',
    LANG: 'C',
    HOME: '/home/example',
    LC_TIME: 'C',
    DUMMY_SECRET: 'private',
    NODE_OPTIONS: 'unused',
    DEMO_CREDENTIAL: 'example',
  }
  expect(childEnvironment(input)).toEqual({ PATH: input.PATH, HOME: input.HOME, LANG: 'C', LC_TIME: 'C' })
  expect(childEnvironment({ ...input, RATCHET_UI_PASS_ENV: 'DEMO_CREDENTIAL, invalid name,UNKNOWN' })).toEqual({
    PATH: input.PATH,
    HOME: input.HOME,
    LANG: 'C',
    LC_TIME: 'C',
    DEMO_CREDENTIAL: 'example',
  })
})
it('protects the operator page and disallows caching API responses including errors', async () => {
  const app = createApp()
  for (const url of ['/api/health', '/api/unknown', '/']) {
    const response = await app.request(url)
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    if (url.startsWith('/api')) expect(response.headers.get('cache-control')).toBe('no-store')
  }
})

it('refuses oversized JSON before a route handles it and retains no-store headers', async () => {
  const app = createApp()
  const response = await app.request('/api/size-check', {
    method: 'POST',
    body: JSON.stringify({ note: 'x'.repeat(2 * 1024 * 1024) }),
    headers: { 'content-type': 'application/json' },
  })
  expect(response.status).toBe(413)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toMatchObject({ error: { code: 'invalid' } })
})

it('bounds subscription frames without disrupting the server', async () => {
  const server = await startServer({ host: '127.0.0.1', port: 0 })
  const socket = new WebSocket(`${server.url.replace('http:', 'ws:')}/ws`)
  try {
    await once(socket, 'open')
    const closed = once(socket, 'close')
    socket.send('x'.repeat(65537))
    await closed
    expect((await fetch(`${server.url}/api/health`)).ok).toBe(true)
  } finally {
    socket.terminate()
    await server.close()
  }
})
