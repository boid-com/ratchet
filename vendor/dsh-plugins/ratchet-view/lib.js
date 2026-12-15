/**
 * The Host half's bridge and configuration, kept free of DSH so that they are tested with `node:test` alone (as
 * `ratchet-gate/lib.js`). The status tools, the wake-ups and the guard of stage 1b are in `status.js`,
 * `wakeups.js` and `guard.js`.
 *
 * `ratchet-view` is a thin bridge: the Host half asks a Ratchet UI server on loopback, which does all the reading of
 * Ratchet's files. The UI server's token stays here: the browser never sees it. With `readToken` the bridge sends
 * the server's read-only token (`ratchet-ui token --read`), which reads a few routes and changes nothing; the login
 * token (`token`) of stage 0 still works, and allows everything the owner can do. The stage 0 routes:
 *
 * - `GET /api/ratchet-view/summary`: one project's task counts, as JSON;
 * - `GET /api/ratchet-view/stream`: the same, pushed as NDJSON lines whenever the project's revision changes;
 * - `GET /api/ratchet-view/sessions`: the sessions the DSH host's own store holds.
 *
 * Every route answers; nothing here throws into the host (an unhandled rejection is fatal there).
 */

export const PLUGIN_NAME = 'ratchet-view'
export const SUMMARY_PATH = '/api/ratchet-view/summary'
export const STREAM_PATH = '/api/ratchet-view/stream'
export const SESSIONS_PATH = '/api/ratchet-view/sessions'

import { websiteOrigin } from './links.js'
import { UNKNOWN_RUN } from './remedies.js'

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])
const DEFAULT_POLL_MS = 1000
const DEFAULT_TIMEOUT_MS = 5000
/** Wake-ups read the journal this often, and wait at least this long between two notices (doubling, to 4 h). */
const DEFAULT_WAKE_POLL_MS = 30_000
const DEFAULT_QUIET_MS = 15 * 60_000

const text = (value) => (typeof value === 'string' && value !== '' ? value : null)
const atLeast = (value, min, fallback) => (Number.isInteger(value) && value >= min ? value : fallback)

/**
 * The row's configuration. `uiUrl` must be an `http:` address on loopback: the bridge never talks to another machine.
 * Every stage 1b feature is off unless its setting is `true` (or, for `wakeups`, an object).
 *
 * - `project`: the Ratchet UI's project id to report on; the first one when absent.
 * - `operatorSession`: the DSH session id of the owner's operator conversation, for wake-ups and the guard.
 * - `statusTools`: the `ratchet_status` and `ratchet_progress` tools; `statusCommand`: the `/ratchet` command;
 *   `statusSkill`: the user-invoked `ratchet-status` skill (needs `statusTools`).
 * - `wakeups`: `true` or `{ delivery: 'inject' | 'followup', pollMs, quietMs }`. `inject` (the default) adds a
 *   record without starting a turn; `followup` starts one.
 * - `guard`: refuse hand edits under `.ratchet/` and hand moves of `ratchet/*` refs in the operator session.
 * - `websiteUrl`: the Ratchet UI website's address as the owner opens it (a LAN or tailnet origin). With it, the
 *   status, each wake-up and each guard refusal end with one link into it (`links.js`); empty, no link.
 *
 * @param {unknown} raw the row's `config`
 */
export function readConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  const wake = config.wakeups === true ? {} : config.wakeups !== null && typeof config.wakeups === 'object' ? config.wakeups : null
  const settings = {
    token: text(config.token),
    readToken: text(config.readToken),
    pollMs: atLeast(config.pollMs, 200, DEFAULT_POLL_MS),
    project: text(config.project),
    operatorSession: text(config.operatorSession),
    statusTools: config.statusTools === true,
    statusCommand: config.statusCommand === true,
    statusSkill: config.statusSkill === true && config.statusTools === true,
    wakeups: {
      enabled: wake !== null,
      delivery: wake?.delivery === 'followup' ? 'followup' : 'inject',
      pollMs: atLeast(wake?.pollMs, 1000, DEFAULT_WAKE_POLL_MS),
      // At least a minute: with followup, every notice is a model turn (lane R, 1b-L3).
      quietMs: atLeast(wake?.quietMs, 60_000, DEFAULT_QUIET_MS),
    },
    guard: config.guard === true,
  }
  const website = websiteOrigin(config.websiteUrl)
  const notes = [
    ...(website.problem === null ? [] : [website.problem]),
    ...(config.statusSkill === true && !settings.statusTools ? ['statusSkill needs statusTools; the skill is off'] : []),
    ...(settings.wakeups.enabled && settings.operatorSession === null ? ['wakeups need operatorSession; they are off'] : []),
    ...(settings.guard && settings.operatorSession === null ? ['the guard needs operatorSession; it is off'] : []),
  ]
  if (settings.operatorSession === null) {
    settings.wakeups.enabled = false
    settings.guard = false
  }
  const uiUrl = loopbackOrigin(config.uiUrl)
  return { ...settings, website: website.origin, uiUrl: uiUrl.origin, problem: uiUrl.problem, notes }
}

/** @param {unknown} value */
function loopbackOrigin(value) {
  if (typeof value !== 'string' || value === '') return { origin: null, problem: 'no Ratchet UI server is configured (uiUrl)' }
  let url
  try {
    url = new URL(value)
  } catch {
    return { origin: null, problem: 'uiUrl is not a URL' }
  }
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)) {
    return { origin: null, problem: 'uiUrl must be an http address on loopback' }
  }
  return { origin: url.origin, problem: null }
}

/**
 * Reads from the Ratchet UI server. With `readToken` every request carries it (`Authorization: Bearer`) and nothing
 * else. Without it, and with a `token`, it logs in (`POST /api/login`) when the server asks (401) and keeps the
 * session cookie. A token is sent to the UI server only.
 * @param {{ uiUrl: string | null, token: string | null, readToken?: string | null, problem: string | null }} config
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export function createBridge(config, { fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  let cookie = null
  const readToken = config.readToken ?? null
  const credential = () =>
    readToken !== null ? { authorization: `Bearer ${readToken}` } : cookie === null ? {} : { cookie }
  const call = (path, init = {}) =>
    fetchImpl(`${config.uiUrl}${path}`, {
      ...init,
      headers: { accept: 'application/json', ...credential(), ...init.headers },
      signal: AbortSignal.timeout(timeoutMs),
    })
  async function login() {
    const response = await call('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ratchet-ui': '1' },
      body: JSON.stringify({ token: config.token }),
    })
    if (!response.ok) throw new BridgeError('the Ratchet UI server refused the token')
    const set = response.headers.get('set-cookie')
    cookie = set === null ? null : set.split(';', 1)[0]
  }
  return {
    /** The project the bridge read last, for a link where nothing else names it (the guard's). */
    knownProject: null,
    /**
     * GET a JSON document from the UI server's API.
     * @param {string} path below the server root, `/api/…`
     */
    async get(path) {
      if (config.uiUrl === null) throw new BridgeError(config.problem ?? 'not configured')
      let response
      try {
        response = await call(path)
        if (response.status === 401 && readToken === null && config.token !== null) {
          await login()
          response = await call(path)
        }
      } catch (error) {
        if (error instanceof BridgeError) throw error
        throw new BridgeError('the Ratchet UI server cannot be reached')
      }
      if (response.status === 401) {
        throw new BridgeError(
          readToken !== null
            ? 'the Ratchet UI server does not take the read-only token (is it started with --read-token?)'
            : 'the Ratchet UI server asks for a login and no token is configured',
        )
      }
      if (!response.ok) throw new BridgeError(`the Ratchet UI server answered ${response.status}`)
      return response.json()
    },
  }
}

/** A failure the view can show as it is: it names no path, address or token. */
export class BridgeError extends Error {}

/**
 * The id of the project to report on: `projectId` when the server watches it, else its first project.
 * @param {ReturnType<typeof createBridge>} bridge
 * @param {string | null} projectId
 */
async function projectIdOf(bridge, projectId) {
  const list = await bridge.get('/api/projects')
  const items = Array.isArray(list?.projects) ? list.projects : []
  const item = projectId === null ? items[0] : items.find((entry) => entry?.project?.id === projectId)
  if (typeof item?.project?.id !== 'string') {
    throw new BridgeError(projectId === null ? 'the Ratchet UI server watches no project' : 'no such project')
  }
  bridge.knownProject = item.project.id
  return item.project.id
}

/**
 * A project's status from the UI server's small route (`GET /api/projects/:p/status`): its counts, the journal's
 * last sequence number, and the status and progress texts in the shared words.
 * @param {ReturnType<typeof createBridge>} bridge
 * @param {string | null} projectId
 * @returns {Promise<{ rev: number, seq: number | null, project: { id: string, name: string }, counts: { tasks: number, done: number, running: number, questionsForYou: number }, forYou: { id: string, kind: string, summary: string }[], text: string, progress: string }>}
 */
export async function readStatus(bridge, projectId) {
  const id = await projectIdOf(bridge, projectId)
  const status = await bridge.get(`/api/projects/${encodeURIComponent(id)}/status`)
  if (typeof status?.text !== 'string' || typeof status?.progress !== 'string' || typeof status?.counts !== 'object') {
    throw new BridgeError('the Ratchet UI server answered a status this plugin does not know')
  }
  return { ...status, forYou: Array.isArray(status.forYou) ? status.forYou : [] }
}

/**
 * The run's facts from a status answer's `run`: its repository, its stop, its sealed tip, its release's capabilities,
 * and its own Ratchet command line (`{ argv, line }`, as the UI server composes it for the website too).
 */
function runOf(status) {
  const run = status?.run ?? {}
  const text = (value) => (typeof value === 'string' && value !== '' ? value : null)
  const reason = text(run.halted?.reason)
  const at = text(run.halted?.at)
  const line = text(run.ratchet?.line)
  const argv = Array.isArray(run.ratchet?.argv) && run.ratchet.argv.every((word) => typeof word === 'string') ? run.ratchet.argv : null
  return {
    repo: text(run.repo),
    halted: reason === null ? null : at === null ? { reason } : { reason, at },
    integration: text(run.integration),
    // The tip Ratchet sealed (`<state>/sealed/state.json`); it differs from `integration` exactly when state.json was
    // edited by hand to move it. Null: unknown (no copy, as on da327fb, or a server that does not send it).
    sealedIntegration: text(run.sealedIntegration),
    capabilities: Array.isArray(run.capabilities) ? run.capabilities.filter((name) => typeof name === 'string') : null,
    ratchet: line === null || argv === null ? null : { argv, line },
  }
}

/**
 * The run's facts for the guard's remedies, read through the bridge at most every `maxAgeMs`. A read that fails, or
 * takes longer than `timeoutMs`, gives what was known last, or nothing; the guard then names only what every release
 * has.
 * @param {ReturnType<typeof createBridge>} bridge
 * @param {{ project: string | null }} config
 */
export function createRunFacts(bridge, config, { maxAgeMs = 30_000, timeoutMs = 2000, now = Date.now } = {}) {
  let last = null
  let readAt = 0
  let pending = null
  return async () => {
    if (last !== null && now() - readAt < maxAgeMs) return last
    pending ??= readStatus(bridge, config.project)
      .then((status) => {
        last = runOf(status)
        readAt = now()
        return last
      })
      .catch(() => last ?? UNKNOWN_RUN)
      .finally(() => {
        pending = null
      })
    let timer
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve(last ?? UNKNOWN_RUN), timeoutMs)
    })
    try {
      return await Promise.race([pending, late])
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * One project's task counts: the project the request names (`?project=<id>`), else the first one.
 * @param {ReturnType<typeof createBridge>} bridge
 * @param {string | null} projectId
 */
export async function summarize(bridge, projectId) {
  const status = await readStatus(bridge, projectId)
  return {
    project: { id: status.project.id, name: status.project.name },
    rev: typeof status.rev === 'number' ? status.rev : null,
    tasks: status.counts.tasks,
    accepted: status.counts.done,
    running: status.counts.running,
  }
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

/** What the view is told when something fails: the bridge's own words, never an exception's details. */
function failure(error) {
  return { error: error instanceof BridgeError ? error.message : 'the bridge failed' }
}

/**
 * `GET /api/ratchet-view/summary`.
 * @param {ReturnType<typeof createBridge>} bridge
 * @returns {(request: Request) => Promise<Response>}
 */
export function summaryRoute(bridge) {
  return async (request) => {
    try {
      const summary = await summarize(bridge, new URL(request.url).searchParams.get('project'))
      return new Response(JSON.stringify({ summary }), { status: 200, headers: JSON_HEADERS })
    } catch (error) {
      return new Response(JSON.stringify(failure(error)), { status: 502, headers: JSON_HEADERS })
    }
  }
}

/**
 * `GET /api/ratchet-view/sessions`: the sessions this DSH host's session-query service knows (stage 0, question 3:
 * does a session log copied into the store become a session DSH can show?), each with its id, working directory
 * and whether the store lists it. `getQuery` returns the `sessionQuery` service, or undefined where there is none.
 * @param {() => { listSessions(signal?: AbortSignal): Promise<Array<{ header?: { id?: string, cwd?: string }, live?: boolean, persisted?: boolean }>> } | undefined} getQuery
 * @returns {(request: Request) => Promise<Response>}
 */
export function sessionsRoute(getQuery) {
  return async (request) => {
    const query = getQuery()
    if (query === undefined) return new Response(JSON.stringify({ error: 'this DSH host has no session-query service' }), { status: 502, headers: JSON_HEADERS })
    try {
      const records = await query.listSessions(request.signal)
      const sessions = records.map((record) => ({
        id: typeof record?.header?.id === 'string' ? record.header.id : null,
        cwd: typeof record?.header?.cwd === 'string' ? record.header.cwd : null,
        live: record?.live === true,
        persisted: record?.persisted === true,
      }))
      return new Response(JSON.stringify({ sessions }), { status: 200, headers: JSON_HEADERS })
    } catch {
      return new Response(JSON.stringify({ error: 'the sessions could not be listed' }), { status: 502, headers: JSON_HEADERS })
    }
  }
}

/**
 * `GET /api/ratchet-view/stream`: an NDJSON stream, one `{ summary }` line at once and one whenever the project's
 * revision changes (or `{ error }` when a read fails), read from the UI server every `pollMs`, until the browser
 * goes away. It answers whether the Host can push to the page (stage 0, question 2).
 * @param {ReturnType<typeof createBridge>} bridge
 * @param {{ pollMs: number }} config
 * @returns {(request: Request) => Promise<Response>}
 */
export function streamRoute(bridge, { pollMs }) {
  return async (request) => {
    const projectId = new URL(request.url).searchParams.get('project')
    const encoder = new TextEncoder()
    let timer = null
    let last = null
    const body = new ReadableStream({
      start(controller) {
        const tick = async () => {
          let line
          try {
            const summary = await summarize(bridge, projectId)
            line = summary.rev === last?.rev && last.tasks === summary.tasks ? null : { summary }
            last = summary
          } catch (error) {
            line = failure(error)
            last = null
          }
          if (request.signal.aborted) return
          try {
            if (line !== null) controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`))
          } catch {
            return // the stream was closed by the browser
          }
          timer = setTimeout(tick, pollMs)
        }
        request.signal.addEventListener('abort', () => {
          clearTimeout(timer)
          try {
            controller.close()
          } catch {}
        })
        tick()
      },
      cancel() {
        clearTimeout(timer)
      },
    })
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
}
