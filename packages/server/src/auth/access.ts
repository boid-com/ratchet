/**
 * Who may reach the server (ARCHITECTURE §9.1, PRODUCT SEC-1):
 *
 * - The `Host` header must name this server (loopback names, the bound address, configured names), so a page
 *   elsewhere cannot read state through DNS rebinding. A browser's `Origin`, when sent, must be this server's
 *   own address, port included (another port of this machine is another site).
 * - State-changing requests need `X-Ratchet-UI: 1` and, with a body, a JSON content type, so a cross-site
 *   form cannot issue them.
 * - A login is required on any address other than loopback, and on loopback with `--require-login`. Then
 *   every route but health, the login page and the login calls answers 401 (pages redirect to `/login`,
 *   which returns to the page asked for),
 *   and a socket upgrade without a session is refused.
 * - With the `readToken` setting, `Authorization: Bearer <read-only token>` lets a program read the routes in
 *   `READ_ROUTES` and nothing else (ratchet-view's bridge, stage 1b): any other method or route answers 403, a
 *   wrong token 401, and it is no session for a socket. Without the setting the header is not looked at.
 */
import type { IncomingMessage } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { errorBody, LoginRequestSchema, type Me } from '@ratchet-ui/shared'
import type { MiddlewareHandler } from 'hono'
import * as v from 'valibot'
import { isLoopback } from '../config.ts'
import { type Migration, migrate } from '../db.ts'
import type { ServerModule } from '../module.ts'
import { LOGIN_PAGE } from './login-page.ts'
import { createSessions, type EndedSessions, endedInMemory, sessionFrom } from './session.ts'
import { tokenMatches } from './token.ts'

export interface AccessOptions {
  host: string
  port: number
  requireLogin: boolean
  token: string
  /** The read-only token, or null when the `readToken` setting is off. */
  readToken?: string | null
  user: string
  /** The server's `--observe-only`, told to the interface (`GET /api/me`) so it offers no way to operate. */
  observeOnly?: boolean
  allowedHosts?: readonly string[]
  /** Where signed-out sessions are remembered across restarts; none in a bare test server. */
  db?: DatabaseSync
}

export interface Access {
  /** Whether this server asks for a login. */
  loginRequired: boolean
  middleware: MiddlewareHandler
  /** Whether a socket upgrade may proceed, and under which session; a refusal names its HTTP status. */
  upgrade(request: IncomingMessage): { ok: true; session: string | null } | { ok: false; status: 401 | 403 }
  /** Follow sessions that end (a sign-out), by cookie value, so the sockets opened under one close. */
  onSessionEnded(listener: (session: string) => void): () => void
  /** `POST /api/login`, `POST /api/logout`, `GET /api/me`. */
  module: ServerModule
  loginPage: string
}

const WILDCARDS = new Set(['0.0.0.0', '::', '[::]', ''])

const ACCESS_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'ended sessions',
    sql: 'CREATE TABLE ended_sessions (value TEXT PRIMARY KEY, until_ms INTEGER NOT NULL)',
  },
]

/** Signed-out sessions in the server's database, so a restart does not bring one back to life. */
function endedInDatabase(db: DatabaseSync): EndedSessions {
  migrate(db, 'access', ACCESS_MIGRATIONS)
  db.prepare('DELETE FROM ended_sessions WHERE until_ms < ?').run(Date.now())
  const rows = db.prepare('SELECT value FROM ended_sessions').all() as { value: string }[]
  const ended = new Set(rows.map((row) => row.value))
  const insert = db.prepare('INSERT OR REPLACE INTO ended_sessions (value, until_ms) VALUES (?, ?)')
  return {
    has: (value) => ended.has(value),
    add(value, until) {
      ended.add(value)
      insert.run(value, until)
    },
  }
}

/** A login is required everywhere but loopback (ARCHITECTURE §9.1). */
export function loginRequiredFor(host: string, requireLogin: boolean): boolean {
  return requireLogin || !isLoopback(host)
}

/** The host name of a `Host` header, without port or IPv6 brackets. */
function hostName(header: string | undefined): string | null {
  if (typeof header !== 'string' || header === '') return null
  const name = header.startsWith('[') ? header.slice(1, header.indexOf(']')) : header.replace(/:\d+$/, '')
  return name.toLowerCase()
}

/** The login page, told which page to return to (a page asked for without a session: a bookmark, a link). */
function loginAddress(url: URL, method: string): string {
  const page = `${url.pathname}${url.search}`
  if ((method !== 'GET' && method !== 'HEAD') || page === '/') return '/login'
  return `/login?next=${encodeURIComponent(page)}`
}

/**
 * What the read-only token may read (GET and HEAD only): the project list, a project, its status, its journal.
 * `/api/projects/candidates` (what the machine holds) has the shape of a project's address and is not one.
 */
const READ_ROUTES: readonly RegExp[] = [
  /^\/api\/projects$/,
  /^\/api\/projects\/(?!candidates$)[^/]+$/,
  /^\/api\/projects\/[^/]+\/status$/,
  /^\/api\/projects\/[^/]+\/journal$/,
]

/** The token of an `Authorization: Bearer` header, or null. */
function bearerOf(header: string | undefined): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '')
  return match === null ? null : (match[1] ?? null)
}

const OPEN: readonly [string, string][] = [
  ['GET', '/api/health'],
  ['GET', '/api/me'],
  ['POST', '/api/login'],
  ['POST', '/api/logout'],
  ['GET', '/login'],
]

export function createAccess(options: AccessOptions): Access {
  const loginRequired = loginRequiredFor(options.host, options.requireLogin)
  const observeOnly = options.observeOnly ?? false
  const sessions = createSessions(options.token, options.db ? endedInDatabase(options.db) : endedInMemory())
  const wildcard = WILDCARDS.has(options.host)
  const names = new Set(
    ['localhost', '127.0.0.1', '::1', options.host.replace(/^\[|\]$/g, ''), ...(options.allowedHosts ?? [])].map(
      (name) => name.toLowerCase(),
    ),
  )
  const hostAllowed = (header: string | undefined) => {
    const name = hostName(header)
    return name !== null && (wildcard || names.has(name))
  }
  const extraNames = new Set((options.allowedHosts ?? []).map((name) => name.toLowerCase()))
  /**
   * A browser's `Origin` must be this server's own address, port included: the page that asks was served
   * from the address it asks. Another port of the same machine is another site (a website an agent built
   * and the user opened, any other local server): a socket upgrade has no preflight, so this check is all
   * that keeps such a page from reading the project. A name configured in `allowedHosts` (a proxy that
   * rewrites `Host`) is accepted on any port. An opaque origin (`null`, a sandboxed preview) never matches.
   */
  const originAllowed = (origin: string | undefined, host: string | undefined) => {
    if (origin === undefined) return true
    try {
      const url = new URL(origin)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
      if (extraNames.has(url.hostname.replace(/^\[|\]$/g, '').toLowerCase())) return true
      // Parsed with the origin's scheme, so a default port written out on one side still compares equal.
      return hostAllowed(url.host) && url.host === new URL(`${url.protocol}//${host ?? ''}`).host
    } catch {
      return false
    }
  }
  const signedIn = (cookie: string | undefined) => !loginRequired || sessions.valid(sessionFrom(cookie))
  const endedListeners = new Set<(session: string) => void>()

  const readToken = options.readToken ?? null
  const middleware: MiddlewareHandler = async (c, next) => {
    if (!hostAllowed(c.req.header('host')))
      return c.text('This server answers only on the address it was started with.\n', 403)
    const method = c.req.method
    const path = new URL(c.req.url).pathname
    const bearer = readToken === null ? null : bearerOf(c.req.header('authorization'))
    if (bearer !== null && readToken !== null) {
      if (!tokenMatches(bearer, readToken))
        return c.json(errorBody('unauthorized', 'that is not the read-only token of this server'), 401)
      // The router decodes the path before it matches (`%63andidates` is `candidates`), so an encoded path is refused
      // rather than judged: project ids and these routes never need one.
      const readable = !path.includes('%') && READ_ROUTES.some((route) => route.test(path))
      if ((method !== 'GET' && method !== 'HEAD') || !readable)
        return c.json(errorBody('forbidden', 'the read-only token reads a few routes and changes nothing'), 403)
      await next()
      return
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      if (!originAllowed(c.req.header('origin'), c.req.header('host')))
        return c.json(errorBody('forbidden', 'a request from another site'), 403)
      if (c.req.header('x-ratchet-ui') !== '1')
        return c.json(errorBody('forbidden', 'X-Ratchet-UI: 1 is required'), 403)
      const length = Number(c.req.header('content-length') ?? '0')
      const hasBody = length > 0 || c.req.header('transfer-encoding') !== undefined
      if (hasBody && !(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
        return c.json(errorBody('forbidden', 'a request body must be JSON'), 403)
      }
    }
    const open = OPEN.some(([m, p]) => (m === method || (m === 'GET' && method === 'HEAD')) && p === path)
    if (!open && !signedIn(c.req.header('cookie'))) {
      if (path.startsWith('/api/')) return c.json(errorBody('unauthorized', 'log in first'), 401)
      return c.redirect(loginAddress(new URL(c.req.url), method), 302)
    }
    await next()
  }

  const module: ServerModule = {
    name: 'access',
    routes(api) {
      api.post('/login', async (c) => {
        const body = v.safeParse(LoginRequestSchema, await c.req.json().catch(() => null))
        if (!body.success || !tokenMatches(body.output.token, options.token)) {
          return c.json(errorBody('unauthorized', 'that is not the token of this server'), 401)
        }
        c.header('set-cookie', sessions.header(sessions.issue()))
        const me: Me = { user: options.user, loginRequired, authenticated: true, observeOnly }
        return c.json(me)
      })
      api.post('/logout', (c) => {
        const session = sessionFrom(c.req.header('cookie'))
        if (session !== undefined && sessions.valid(session)) {
          sessions.end(session)
          for (const listener of endedListeners) listener(session)
        }
        c.header('set-cookie', sessions.header(null))
        return c.json({ ok: true })
      })
      api.get('/me', (c) => {
        const authenticated = signedIn(c.req.header('cookie'))
        const me: Me = { user: authenticated ? options.user : '', loginRequired, authenticated, observeOnly }
        return c.json(me)
      })
    },
  }

  return {
    loginRequired,
    middleware,
    upgrade(request) {
      if (!hostAllowed(request.headers.host)) return { ok: false, status: 403 }
      if (!originAllowed(request.headers.origin, request.headers.host)) return { ok: false, status: 403 }
      if (!signedIn(request.headers.cookie)) return { ok: false, status: 401 }
      return { ok: true, session: loginRequired ? (sessionFrom(request.headers.cookie) ?? null) : null }
    },
    onSessionEnded(listener) {
      endedListeners.add(listener)
      return () => endedListeners.delete(listener)
    },
    module,
    loginPage: LOGIN_PAGE,
  }
}
