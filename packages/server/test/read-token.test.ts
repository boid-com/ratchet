/**
 * The read-only token (ratchet-view, stage 1b): a credential for a program on this machine that reads and changes
 * nothing. With the `readToken` setting, `Authorization: Bearer <read-only token>` reads the project list, a project,
 * its status and its journal; every other route of the server's own table, every write and the socket refuse it.
 * Without the setting the header is not looked at. And `GET /api/projects/:p/status`, the small route it reads.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { StatusResponse } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { loadOrCreateToken, READ_TOKEN_FILE } from '../src/auth/token.ts'
import { copyFixture, startTestUi, type TestUi, WRITE } from './support/ui.ts'

const MAIN = resolve(import.meta.dirname, '..', 'src', 'main.ts')
const READABLE = ['/api/projects', '/api/projects/:p', '/api/projects/:p/status', '/api/projects/:p/journal']

let test: TestUi | null = null
let fixture: ReturnType<typeof copyFixture> | null = null
let dir: string | null = null
afterEach(async () => {
  await test?.close()
  test = null
  fixture?.dispose()
  fixture = null
  if (dir !== null) rmSync(dir, { recursive: true, force: true })
  dir = null
})

async function logIn(ui: TestUi): Promise<string> {
  const token = loadOrCreateToken(ui.dataDir)
  const ok = await fetch(`${ui.url}/api/login`, { method: 'POST', headers: WRITE, body: JSON.stringify({ token }) })
  expect(ok.status).toBe(200)
  return (ok.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

/** A server that asks for a login, watching a copy of the sample-project fixture. */
async function startWithProject(settings: { readToken?: boolean }): Promise<{ ui: TestUi; id: string }> {
  fixture = copyFixture()
  test = await startTestUi({ settings: { requireLogin: true, ...settings } })
  const cookie = await logIn(test)
  const added = await fetch(`${test.url}/api/projects`, {
    method: 'POST',
    headers: { ...WRITE, cookie },
    body: JSON.stringify({ repo: fixture.repo, stateDir: fixture.stateDir }),
  })
  expect(added.status).toBe(201)
  const { project } = (await added.json()) as { project: { id: string } }
  return { ui: test, id: project.id }
}

function upgrade(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`${url.replace('http', 'ws')}/ws`, { headers })
    socket.on('open', () => {
      socket.close()
      resolve(101)
    })
    socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
    socket.on('error', () => resolve(-1))
  })
}

describe('the read-only token', () => {
  it('`ratchet-ui token --read` prints its own token, kept 0600 beside the login token and never equal to it', () => {
    dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-read-token-'))
    const env = { ...process.env, RATCHET_UI_DATA: join(dir, 'data') }
    const read = execFileSync(process.execPath, [MAIN, 'token', '--read'], { env, encoding: 'utf8' }).trim()
    const login = execFileSync(process.execPath, [MAIN, 'token'], { env, encoding: 'utf8' }).trim()
    expect(read).toMatch(/^[0-9a-f]{64}$/)
    expect(read).not.toBe(login)
    expect(execFileSync(process.execPath, [MAIN, 'token', '--read'], { env, encoding: 'utf8' }).trim()).toBe(read)
    expect(readFileSync(join(dir, 'data', READ_TOKEN_FILE), 'utf8').trim()).toBe(read)
    expect(statSync(join(dir, 'data', READ_TOKEN_FILE)).mode & 0o777).toBe(0o600)
  })

  it('reads the four routes and nothing else of the server’s own table; it writes nothing and opens no socket', async () => {
    const { ui, id } = await startWithProject({ readToken: true })
    const read = { authorization: `Bearer ${loadOrCreateToken(ui.dataDir, READ_TOKEN_FILE)}` }
    for (const path of READABLE) {
      const response = await fetch(`${ui.url}${path.replace(':p', id)}`, { headers: read })
      expect(response.status, path).toBe(200)
    }
    const routes = ui.ui.server.routes.slice(1)
    // The whole server's table (77 registrations when this was written), so a route added later is covered too.
    expect(routes.length).toBeGreaterThan(70)
    expect(routes).toContainEqual({ method: 'GET', path: '/api/projects/:p/status' })
    expect(routes).toContainEqual({ method: 'POST', path: '/api/projects/:p/commands' })
    const answered: string[] = []
    for (const { method, path } of routes) {
      const methods = method === 'ALL' ? ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] : [method]
      for (const m of methods) {
        if (m === 'GET' && READABLE.includes(path)) continue
        const write = m !== 'GET' && m !== 'HEAD'
        const response = await fetch(
          `${ui.url}${path
            .replace(':p', id)
            .replace(/:[A-Za-z_]+/g, 'x')
            .replace(/\*/g, 'x')}`,
          {
            method: m,
            redirect: 'manual',
            headers: { ...read, ...(write ? WRITE : {}) },
            ...(write ? { body: '{}' } : {}),
          },
        )
        if (response.status !== 403) answered.push(`${m} ${path}: ${response.status}`)
      }
    }
    expect(answered).toEqual([])
    expect(await upgrade(ui.url, read)).toBe(401)
  })

  it('an encoded path is refused, not decoded into a route the token may not read (lane R, 1b-M1)', async () => {
    const { ui, id } = await startWithProject({ readToken: true })
    const read = `Bearer ${loadOrCreateToken(ui.dataDir, READ_TOKEN_FILE)}`
    const { port } = new URL(ui.url)
    // Sent exactly as written: fetch would normalize nothing here, but a raw request says so plainly.
    const raw = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request({ hostname: '127.0.0.1', port, path, headers: { authorization: read } }, (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        req.on('error', reject)
        req.end()
      })
    for (const path of ['/api/projects/%63andidates', '/api/projects/candidate%73', `/api/projects/${id}/%73tatus`]) {
      expect(await raw(path), path).toBe(403)
    }
    expect(await raw(`/api/projects/${id}/status`)).toBe(200)
  })

  it('a wrong bearer token answers 401; without the setting the header is not looked at and a login is asked for', async () => {
    const { ui, id } = await startWithProject({ readToken: true })
    const wrong = await fetch(`${ui.url}/api/projects/${id}/status`, {
      headers: { authorization: `Bearer ${'0'.repeat(64)}` },
    })
    expect(wrong.status).toBe(401)
    expect(((await wrong.json()) as { error: { message: string } }).error.message).toBe(
      'that is not the read-only token of this server',
    )
    await test?.close()
    fixture?.dispose()

    const off = await startWithProject({})
    const token = loadOrCreateToken(off.ui.dataDir, READ_TOKEN_FILE)
    const response = await fetch(`${off.ui.url}/api/projects/${off.id}/status`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(response.status).toBe(401)
    expect(((await response.json()) as { error: { message: string } }).error.message).toBe('log in first')
  })
})

describe('GET /api/projects/:p/status', () => {
  it('answers the counts, the journal’s last sequence number and the two texts, from the fixture', async () => {
    const { ui, id } = await startWithProject({ readToken: true })
    if (!fixture) throw new Error('Expected the generated server sample.')
    const dir = join(fixture.stateDir, 'tasks')
    const files = readdirSync(dir)
    const byStatus: Record<string, number> = {}
    for (const file of files) {
      const { status } = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { status: string }
      byStatus[status] = (byStatus[status] ?? 0) + 1
    }
    const freeze = { counts: { tasks: { total: files.length, byStatus }, journal: { lastSeq: 3122 } } }
    const response = await fetch(`${ui.url}/api/projects/${id}/status`, {
      headers: { authorization: `Bearer ${loadOrCreateToken(ui.dataDir, READ_TOKEN_FILE)}` },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as StatusResponse
    const by = freeze.counts.tasks.byStatus
    expect(body.counts).toEqual({
      tasks: freeze.counts.tasks.total - (by.superseded ?? 0) - (by.rejected ?? 0),
      done: (by.merged ?? 0) + (by.accepted ?? 0) + (by.satisfied ?? 0),
      running: by.running ?? 0,
      questionsForYou: 0,
    })
    expect(body.seq).toBe(freeze.counts.journal.lastSeq)
    expect(body.project.id).toBe(id)
    // What the guard fits its remedies to; this project has no schedule or command release, so capabilities are unknown.
    expect(body.run.repo).toBe(fixture?.repo)
    expect(body.run.capabilities).toBeNull()
    // RS-CMD: and no Ratchet line to print; the guard then says so rather than guess one.
    expect(body.run.ratchet).toBeNull()
    expect(body.text.split('\n')[0]).toMatch(new RegExp(`^${body.project.name}: `))
    expect(body.progress).toContain(`${body.counts.done} of ${body.counts.tasks} tasks done`)
    // Small at any project size: the texts are capped lists, not the view.
    expect(JSON.stringify(body).length).toBeLessThan(4096)
    // This fixture's state.json names a tip but, as on a release before FLOW.md F15.2 (da327fb), it keeps no
    // sealed copy of it: the sealed tip is unknown, not a guess.
    expect(body.run.integration).toBe('5'.repeat(40))
    expect(body.run.sealedIntegration).toBeNull()
  })

  it('names the sealed integration tip, which differs from state.json’s exactly when state.json was edited by hand', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'ratchet-ui-status-sealed-'))
    dir = scratch
    test = await startTestUi()
    const ui = test
    const runOf = async (name: string, repo: string): Promise<StatusResponse['run']> => {
      const added = await fetch(`${ui.url}/api/projects`, {
        method: 'POST',
        headers: WRITE,
        body: JSON.stringify({ repo, stateDir: join(repo, 'state') }),
      })
      expect(added.status, name).toBe(201)
      const { project } = (await added.json()) as { project: { id: string } }
      const response = await fetch(`${ui.url}/api/projects/${project.id}/status`)
      expect(response.status, name).toBe(200)
      return ((await response.json()) as StatusResponse).run
    }
    const cloned = (name: string) => {
      const repo = join(scratch, name)
      const state = join(repo, 'state')
      mkdirSync(join(state, 'sealed'), { recursive: true })
      mkdirSync(join(state, 'tasks'))
      const current = name.endsWith('-edited') ? 'a' : 'b'
      const content = (digit: string) => JSON.stringify({ version: 1, integration: digit.repeat(40) })
      writeFileSync(join(state, 'state.json'), content(current))
      writeFileSync(join(state, 'sealed', 'state.json'), content('b'))
      writeFileSync(join(state, 'config.json'), JSON.stringify({ version: 1 }))
      return repo
    }

    expect(await runOf('s1-halt-state-edited', cloned('s1-halt-state-edited'))).toMatchObject({
      integration: 'a'.repeat(40),
      sealedIntegration: 'b'.repeat(40),
    })
    // The branch moved by hand with state.json untouched: the two agree.
    const moved = await runOf('s1-halt', cloned('s1-halt'))
    expect(moved.sealedIntegration).toMatch(/^[0-9a-f]{40}$/)
    expect(moved.sealedIntegration).toBe(moved.integration)
  })
})
