/**
 * The Ratchet UI server: one HTTP server that serves the JSON API, the WebSocket endpoint and the built web
 * client. This file only wires: features arrive as `ServerModule`s (module.ts), each adding routes under
 * `/api`, socket topics and a lifecycle.
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join, normalize, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import type { Health } from '@ratchet-ui/shared'
import { CLOSE_CODES, errorBody, PROTOCOL_VERSION } from '@ratchet-ui/shared'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { type WebSocket, WebSocketServer } from 'ws'
import type { Access } from './auth/access.ts'
import { createSocketHub, type SocketHub } from './hub/socket.ts'
import type { Hub, ProjectContext, ServerContext, ServerModule } from './module.ts'

export const SERVER_VERSION = '0.1.0'

/** Where the built web client lives unless `webRoot` says otherwise. */
export const DEFAULT_WEB_ROOT = resolve(fileURLToPath(new URL('../../web/dist', import.meta.url)))

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
}

/** The registered projects, as the registry (WP A4) provides them. */
export interface ProjectDirectory {
  get(id: string): ProjectContext | null
  list(): ProjectContext[]
  /** Called when a project is added, removed or changed. Returns the unsubscribe function. */
  subscribe?(listener: () => void): () => void
}

const NO_PROJECTS: ProjectDirectory = { get: () => null, list: () => [] }

export interface ServerOptions {
  /** Interface to bind. Default 127.0.0.1. */
  host?: string
  /** Port to bind; 0 picks a free one. Default 8780. */
  port?: number
  /** Directory of the built web client. */
  webRoot?: string
  /** The features of this server, in start order. */
  modules?: readonly ServerModule[]
  /** The registered projects. Default: none. */
  projects?: ProjectDirectory
  /** The signed-in user's name (RULINGS 24). Default `owner`. */
  user?: string
  /** The server's database (ARCHITECTURE §8); none in a bare test server. */
  db?: DatabaseSync
  /** Access control (ARCHITECTURE §9.1); none in a bare test server. */
  access?: Access
  /** The clock; tests inject one. */
  now?: () => Date
}

export interface RunningServer {
  /** Base URL, e.g. http://127.0.0.1:8780 */
  url: string
  port: number
  /**
   * Every route the application answers, as its router holds them (`GET /api/projects/:p`, the login
   * check's `ALL /*`, the fallbacks), so a test can prove each one refuses a visitor without a session
   * (SEC-1) and a route added later is covered without anyone listing it.
   */
  routes: readonly { method: string; path: string }[]
  close(): Promise<void>
}

function log(level: 'info' | 'warn' | 'error', message: string): void {
  const line = `ratchet-ui: ${level === 'info' ? '' : `${level}: `}${message}`
  if (level === 'info') console.log(line)
  else console.error(line)
}

/** Refuse two modules with one name; the socket hub refuses two modules serving one topic kind. */
function checkModules(modules: readonly ServerModule[]): void {
  const names = new Set<string>()
  for (const module of modules) {
    if (names.has(module.name)) throw new Error(`two server modules are named "${module.name}"`)
    names.add(module.name)
  }
}

function createContext(options: ServerOptions, hub: Hub): ServerContext {
  const projects = options.projects ?? NO_PROJECTS
  return {
    project: (id) => projects.get(id),
    projects: () => projects.list(),
    onProjectsChanged: (listener) => projects.subscribe?.(listener) ?? (() => {}),
    hub,
    db: options.db ?? null,
    user: options.user ?? 'owner',
    now: options.now ?? (() => new Date()),
    log,
  }
}

/** Build the HTTP application (no listening socket), so tests can call `app.request(...)`. */
export function createApp(options: ServerOptions = {}, context?: ServerContext): Hono {
  const startedAt = new Date().toISOString()
  const webRoot = options.webRoot ?? DEFAULT_WEB_ROOT
  const modules = [...(options.access ? [options.access.module] : []), ...(options.modules ?? [])]
  checkModules(modules)
  const server = context ?? createContext(options, { subscribers: () => 0 })
  const app = new Hono()

  // Operator pages must not be framed. Signed project previews are served
  // by a separate origin with their own, deliberately different policy.
  app.use('*', async (c, next) => {
    await next()
    c.header('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
    c.header('X-Frame-Options', 'DENY')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    if (c.req.path.startsWith('/api/') || c.req.path === '/login') c.header('Cache-Control', 'no-store')
  })

  if (options.access) {
    const access = options.access
    app.use('*', access.middleware)
    app.get('/login', (c) => c.html(access.loginPage, 200, { 'cache-control': 'no-store' }))
  }

  // The API accepts JSON. Large evidence files are served separately.
  app.use(
    '/api/*',
    bodyLimit({
      maxSize: 2 * 1024 * 1024,
      onError: (c) => c.json(errorBody('invalid', 'Request exceeds the 2 MiB limit'), 413),
    }),
  )

  app.get('/api/health', (c) => {
    const body: Health = {
      ok: true,
      name: 'ratchet-ui',
      version: SERVER_VERSION,
      protocol: PROTOCOL_VERSION,
      startedAt,
    }
    return c.json(body)
  })

  // The same routes without the login check, for requests the server makes to itself (`request`).
  const internal = new Hono()
  for (const module of modules) {
    if (module.routes === undefined) continue
    const api = new Hono()
    module.routes(api, server)
    app.route('/api', api)
    internal.route('/api', api)
  }

  app.all('/api/*', (c) => c.json(errorBody('not_found', 'no such route'), 404))
  internal.all('*', (c) => c.json(errorBody('not_found', 'no such route'), 404))
  server.request = async (path) => internal.request(path, { method: 'GET' })

  // Static files of the built client, with single-page-app fallback to index.html.
  app.get('*', async (c) => {
    const requested = normalize(decodeURIComponent(new URL(c.req.url).pathname))
    const candidate = resolve(join(webRoot, requested))
    const inside = candidate === webRoot || candidate.startsWith(webRoot + sep)
    const file = inside && extname(candidate) !== '' && existsSync(candidate) ? candidate : join(webRoot, 'index.html')
    if (!existsSync(file)) {
      return c.text('The web client is not built yet. Run `npm run build`.', 503)
    }
    const type = CONTENT_TYPES[extname(file)] ?? 'application/octet-stream'
    const immutable = file.includes(`${sep}assets${sep}`)
    return c.body(await readFile(file), 200, {
      'content-type': type,
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    })
  })

  return app
}

/** Start the modules, then listen. Resolves once the socket is bound. */
export async function startServer(options: ServerOptions = {}): Promise<RunningServer> {
  const host = options.host ?? '127.0.0.1'
  const modules = options.modules ?? []
  checkModules(modules)
  let sockets: SocketHub | null = null
  const hub: Hub = { subscribers: (key) => sockets?.hub.subscribers(key) ?? 0 }
  const context = createContext(options, hub)
  sockets = createSocketHub({
    providers: modules.flatMap((module) => module.topics ?? []),
    projects: {
      get: (id) => context.project(id),
      subscribe: (listener) => context.onProjectsChanged?.(listener) ?? (() => {}),
    },
    user: context.user,
    now: context.now,
    log,
  })
  const started: ServerModule[] = []
  const stopModules = async () => {
    const stopping = started.splice(0).reverse()
    for (const module of stopping) await module.stop?.()
  }
  try {
    for (const module of modules) {
      await module.start?.(context)
      started.push(module)
    }
  } catch (error) {
    await stopModules()
    throw error
  }
  const app = createApp(options, context)
  const socketHub = sockets

  return new Promise((resolveStart, rejectStart) => {
    const server = serve({ fetch: app.fetch, hostname: host, port: options.port ?? 8780 }) as Server
    // Keep an idle connection longer than any client pauses between requests. With Node's 5 s, a client
    // that reuses the connection as the server closes it gets "socket hang up"; browsers retry, other
    // clients (scripts, tests) do not. The usual setting behind a proxy; headers must outlast it.
    server.keepAliveTimeout = 65_000
    server.headersTimeout = 66_000
    // Clients send subscriptions and pings. Large snapshots travel only in the opposite direction.
    const upgrades = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
    // Sockets by the session they were opened under: when it ends (a sign-out), they close as unauthorized.
    const bySession = new Map<string, Set<WebSocket>>()
    const stopFollowingSessions = options.access?.onSessionEnded((session) => {
      for (const ws of bySession.get(session) ?? []) ws.close(CLOSE_CODES.unauthorized, 'signed out')
      bySession.delete(session)
    })

    server.on('upgrade', (request, socket, head) => {
      const { pathname } = new URL(request.url ?? '/', 'http://localhost')
      if (pathname !== '/ws') {
        socket.destroy()
        return
      }
      const allowed = options.access?.upgrade(request) ?? { ok: true as const, session: null }
      if (!allowed.ok) {
        socket.end(
          `HTTP/1.1 ${allowed.status} ${allowed.status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        )
        return
      }
      const session = allowed.session
      upgrades.handleUpgrade(request, socket, head, (ws) => {
        if (session !== null) {
          const open = bySession.get(session) ?? new Set()
          bySession.set(session, open.add(ws))
          ws.once('close', () => {
            open.delete(ws)
            if (open.size === 0 && bySession.get(session) === open) bySession.delete(session)
          })
        }
        // A malformed or oversized frame belongs to one client. Never include
        // the frame or its auth context in a diagnostic.
        ws.on('error', () => ws.terminate())
        socketHub.accept(ws, request)
      })
    })

    server.once('error', (error) => {
      void stopModules().finally(() => rejectStart(error))
    })
    server.once('listening', () => {
      const { port } = server.address() as AddressInfo
      resolveStart({
        url: `http://${host}:${port}`,
        port,
        routes: app.routes.map(({ method, path }) => ({ method, path })),
        close: async () => {
          stopFollowingSessions?.()
          for (const client of upgrades.clients) client.terminate()
          upgrades.close()
          await new Promise<void>((done) => {
            server.close(() => done())
            server.closeAllConnections()
          })
          await stopModules()
        },
      })
    })
  })
}
