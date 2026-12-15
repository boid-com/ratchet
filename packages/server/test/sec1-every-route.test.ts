/**
 * PRODUCT SEC-1, ARCHITECTURE §9.1 (lane A, FU2 item 2): with a login required, every route the server has
 * refuses a visitor without a session, and so do its socket and its preview origin. The routes are not
 * listed here: they come from the server's own router (`RunningServer.routes`), so a route added later is
 * covered without anyone remembering to add it (the last test adds one to prove it).
 *
 * Login is forced on loopback (`requireLogin`); a server on a network address is lane Q's live test
 * (RULINGS 34), which walks the same table.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { ServerModule } from '../src/module.ts'
import { REACHABLE_PATH } from '../src/review/previews/server.ts'
import { copyFixture, startTestUi, type TestUi, WRITE } from './support/ui.ts'

/** What may answer without a session: health, who-am-I, the login calls and the login page. */
const OPEN = ['GET /api/health', 'GET /api/me', 'POST /api/login', 'POST /api/logout', 'GET /login']
const METHODS_OF_ALL = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

let test: TestUi | null = null
let fixture: ReturnType<typeof copyFixture> | null = null
afterEach(async () => {
  await test?.close()
  test = null
  fixture?.dispose()
  fixture = null
})

/** A concrete address for a route's pattern: every `:param` and `*` becomes a plain segment. */
const concrete = (path: string) => path.replace(/:[A-Za-z_]+/g, 'x').replace(/\*/g, 'x')

interface Answer {
  status: number
  body: string
  location: string | null
  setCookie: string | null
}

/** A request as a script on another machine would send it: no browser, the headers a write needs. */
async function send(url: string, method: string, path: string, cookie?: string): Promise<Answer> {
  const write = !['GET', 'HEAD'].includes(method)
  const response = await fetch(`${url}${path}`, {
    method,
    redirect: 'manual',
    headers: { ...(write ? WRITE : {}), ...(cookie ? { cookie } : {}) },
    ...(write ? { body: '{}' } : {}),
  })
  return {
    status: response.status,
    body: method === 'HEAD' ? '' : await response.text(),
    location: response.headers.get('location'),
    setCookie: response.headers.get('set-cookie'),
  }
}

/** Every route of the server's table with the methods it answers; the login check itself is not a route. */
function table(ui: TestUi): { method: string; path: string }[] {
  const routes = ui.ui.server.routes
  // The login check is the table's first entry, for every path, so it runs before every handler.
  expect(routes[0]).toEqual({ method: 'ALL', path: '/*' })
  return routes.slice(1).flatMap(({ method, path }) => {
    const methods = method === 'ALL' ? METHODS_OF_ALL : method === 'GET' ? ['GET', 'HEAD'] : [method]
    return methods.map((m) => ({ method: m, path }))
  })
}

/** The routes that answered a visitor without a session with anything but the login check's refusal. */
async function answeredWithoutSession(ui: TestUi, cookie?: string): Promise<string[]> {
  const answered: string[] = []
  for (const { method, path } of table(ui)) {
    const answer = await send(ui.url, method, concrete(path), cookie)
    const refused = path.startsWith('/api')
      ? answer.status === 401 && (method === 'HEAD' || JSON.parse(answer.body).error?.message === 'log in first')
      : answer.status === 302 && /^\/login(\?next=[^&]+)?$/.test(answer.location ?? '')
    if (!refused) answered.push(`${method} ${path}`)
  }
  return answered
}

async function logIn(ui: TestUi): Promise<string> {
  const token = readFileSync(join(ui.dataDir, 'token'), 'utf8').trim()
  const ok = await fetch(`${ui.url}/api/login`, { method: 'POST', headers: WRITE, body: JSON.stringify({ token }) })
  expect(ok.status).toBe(200)
  return (ok.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

/** Open `/ws` (or another path); resolves with the upgrade's status, 101 when it opened. */
function upgrade(url: string, headers: Record<string, string>, path = '/ws'): Promise<number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`${url.replace('http', 'ws')}${path}`, { headers })
    socket.on('open', () => {
      socket.close()
      resolve(101)
    })
    socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
    socket.on('error', () => resolve(-1))
  })
}

/** A raw GET on the preview origin, so a path is sent exactly as written. */
function rawGet(origin: string, path: string, method = 'GET'): Promise<Answer> {
  const { hostname, port } = new URL(origin)
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, method }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          location: null,
          setCookie: (res.headers['set-cookie'] ?? []).join('; ') || null,
        }),
      )
    })
    req.on('error', reject)
    req.end()
  })
}

describe('SEC-1: with a login required, nothing answers a visitor without a session', () => {
  it('every route of the server’s own table refuses, but for health, who-am-I and the login itself', async () => {
    test = await startTestUi({ settings: { requireLogin: true } })
    const routes = table(test)
    // The table is the whole server: every module's routes are in it (91 registrations when this was written).
    expect(routes.length).toBeGreaterThan(90)
    expect(routes).toContainEqual({ method: 'GET', path: '/api/projects/:p/discovery' })
    expect(routes).toContainEqual({ method: 'POST', path: '/api/projects/:p/commands' })

    expect((await answeredWithoutSession(test)).sort()).toEqual(
      [...OPEN, 'HEAD /api/health', 'HEAD /api/me', 'HEAD /login'].sort(),
    )
    // A cookie this server did not issue is no session either.
    expect((await answeredWithoutSession(test, 'ratchet_ui_session=forged.value')).sort()).toEqual(
      [...OPEN, 'HEAD /api/health', 'HEAD /api/me', 'HEAD /login'].sort(),
    )

    // What the open routes give away: nothing of any project.
    expect(JSON.parse((await send(test.url, 'GET', '/api/me')).body)).toEqual({
      user: '',
      loginRequired: true,
      authenticated: false,
      observeOnly: false,
    })
    expect((await send(test.url, 'POST', '/api/login')).status).toBe(401)
    expect((await send(test.url, 'GET', '/login')).body).toContain('Log in to Ratchet UI')
    // A page asked for without a session leads to the login, which returns to it (lane Q's issue).
    expect((await send(test.url, 'GET', '/p/demo/settings?tab=access')).location).toBe(
      `/login?next=${encodeURIComponent('/p/demo/settings?tab=access')}`,
    )
    expect((await send(test.url, 'GET', '/')).location).toBe('/login')

    // With a session the same reads pass the check (they answer as routes do: data, or not found).
    const cookie = await logIn(test)
    for (const { method, path } of routes.filter((route) => route.method === 'GET')) {
      const answer = await send(test.url, method, concrete(path), cookie)
      expect(answer.status, `${method} ${path}`).not.toBe(401)
    }
  }, 60_000)

  it('the socket refuses an upgrade without a session, and from another site with one', async () => {
    test = await startTestUi({ settings: { requireLogin: true } })
    expect(await upgrade(test.url, {})).toBe(401)
    expect(await upgrade(test.url, { cookie: 'ratchet_ui_session=forged.value' })).toBe(401)
    const cookie = await logIn(test)
    expect(await upgrade(test.url, { cookie })).toBe(101)
    const port = Number(new URL(test.url).port)
    expect(await upgrade(test.url, { cookie, origin: `http://127.0.0.1:${port + 1}` })).toBe(403)
    // No other path upgrades, with or without a session.
    expect(await upgrade(test.url, { cookie }, '/api/projects')).toBe(-1)
  }, 30_000)

  it('the preview origin serves nothing without an address that only a signed-in owner can get', async () => {
    test = await startTestUi({ settings: { requireLogin: true } })
    fixture = copyFixture()
    const cookie = await logIn(test)
    const added = await fetch(`${test.url}/api/projects`, {
      method: 'POST',
      headers: { ...WRITE, cookie },
      body: JSON.stringify({ repo: fixture.repo, stateDir: fixture.stateDir, mode: 'observe' }),
    })
    expect(added.status).toBe(201)
    const p = ((await added.json()) as { project: { id: string } }).project.id
    const folder = join(test.root, 'previews')
    mkdirSync(folder)
    writeFileSync(join(folder, 'shot.png'), 'not really a picture, but private')
    const registered = await fetch(`${test.url}/api/projects/${p}/previews/folders`, {
      method: 'POST',
      headers: { ...WRITE, cookie },
      body: JSON.stringify({
        path: folder,
        pattern: '*.png',
        label: 'Shots',
        evidence: 'rendered',
        task: 'T0074',
        attempt: 1,
      }),
    })
    expect(registered.status).toBe(201)
    const { previews } = (await (
      await fetch(`${test.url}/api/projects/${p}/previews`, { headers: { cookie } })
    ).json()) as {
      previews: { id: string; source: string }[]
    }
    const shot = previews.find((preview) => preview.source === 'folder')
    expect(shot).toBeDefined()

    // The address is given only to a session.
    const accessPath = `/api/projects/${p}/previews/${shot?.id}/access`
    expect((await send(test.url, 'GET', accessPath)).status).toBe(401)
    const access = JSON.parse((await send(test.url, 'GET', accessPath, cookie)).body) as { url: string }
    const origin = new URL(access.url).origin
    expect(origin).not.toBe(test.url)

    // With it, the file; it needs no cookie (none is read or set on that port).
    const served = await rawGet(origin, new URL(access.url).pathname)
    expect(served.status).toBe(200)
    expect(served.body).toBe('not really a picture, but private')

    // Without it, nothing: any other path, a forged or altered grant, any write.
    const grant = new URL(access.url).pathname.split('/')[2] ?? ''
    const altered = `${grant.slice(0, -1)}${grant.endsWith('A') ? 'B' : 'A'}`
    const refusals: [string, string, number][] = [
      ['GET', '/', 404],
      ['GET', '/v/', 404],
      ['GET', '/api/projects', 404],
      ['GET', `/api/projects/${p}`, 404],
      ['GET', '/ws', 404],
      ['GET', '/v/forged.token/shot.png', 403],
      ['GET', `/v/${altered}/shot.png`, 403],
      ['HEAD', `/v/${altered}/shot.png`, 403],
      ['POST', new URL(access.url).pathname, 405],
      ['PUT', new URL(access.url).pathname, 405],
      ['DELETE', new URL(access.url).pathname, 405],
    ]
    for (const [method, path, status] of refusals) {
      const answer = await rawGet(origin, path, method)
      expect(answer.status, `${method} ${path}`).toBe(status)
      expect(answer.body, `${method} ${path}`).not.toContain('private')
      expect(answer.setCookie, `${method} ${path}`).toBeNull()
    }
    // Its one open address is a fixed picture that says the port is reachable.
    const reachable = await rawGet(origin, REACHABLE_PATH)
    expect(reachable.status).toBe(200)
    expect(reachable.body).not.toContain('private')
    expect(served.setCookie).toBeNull()
    rmSync(folder, { recursive: true, force: true })
  }, 60_000)

  it('a route added later is in the table and refused like the rest, with nobody listing it', async () => {
    const later: ServerModule = {
      name: 'added-later',
      routes(api) {
        api.get('/projects/:p/added-later', (c) => c.json({ secret: 'what a later route returns' }))
        api.post('/added-later/:id', (c) => c.json({ done: true }))
      },
    }
    test = await startTestUi({ settings: { requireLogin: true }, extraModules: [later] })
    const routes = table(test)
    expect(routes).toContainEqual({ method: 'GET', path: '/api/projects/:p/added-later' })
    expect(routes).toContainEqual({ method: 'POST', path: '/api/added-later/:id' })
    expect(await answeredWithoutSession(test)).not.toEqual(
      expect.arrayContaining([expect.stringContaining('added-later')]),
    )
    const cookie = await logIn(test)
    expect((await send(test.url, 'GET', '/api/projects/x/added-later', cookie)).status).toBe(200)
  }, 60_000)
})
