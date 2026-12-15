/**
 * Drive the product server the way the safety suite needs (TESTING §4): start `main.ts` as a process under
 * the write trap, with a recording fake as a project's Ratchet, read every route and subscribe to every
 * topic, and keep every response body and socket frame for inspection.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { REPO_ROOT } from '../sandbox/ratchet.ts'

export const WRITE_TRAP = join(REPO_ROOT, 'tools/safety/write-trap.mjs')
export const FAKE_RATCHET = join(REPO_ROOT, 'tools/safety/fake-ratchet.mjs')

export interface SafetyServer {
  url: string
  projects: Array<{ id: string; name: string; mode: string }>
  output(): string
  close(): Promise<void>
}

export interface Exchange {
  path: string
  status: number
  body: string
}

async function get(url: string, path: string): Promise<Exchange> {
  const r = await fetch(`${url}${path}`)
  return { path, status: r.status, body: await r.text() }
}

/**
 * The project read routes `readEverything` requests, as the server registers them (`api.get(...)`), and the
 * GET routes it leaves out with the reason. `tools/safety/test/safety-tools.test.ts` checks the two lists
 * against the server's sources, so a new read route cannot be missed by the safety suite.
 */
export const READ_ROUTES = [
  '/api/health',
  '/me',
  '/prefs',
  '/projects',
  '/projects/:p',
  '/projects/:p/tasks/:task',
  '/projects/:p/tasks/:task/attempts/:n/files',
  '/projects/:p/tasks/:task/attempts/:n/files/:name',
  '/projects/:p/journal',
  '/projects/:p/status',
  '/projects/:p/discovery',
  '/projects/:p/runs',
  '/projects/:p/runs/:run',
  '/projects/:p/runs/:run/events',
  '/projects/:p/runs/:run/guidance-words',
  '/projects/:p/graph',
  '/projects/:p/timeline',
  '/projects/:p/review',
  '/projects/:p/previews',
  '/projects/:p/previews/folders',
  '/projects/:p/previews/:id/excerpt',
  '/projects/:p/previews/:id/text',
  '/history/retention',
  '/projects/:p/actions',
  '/projects/:p/commands',
  '/projects/:p/directives',
  '/projects/:p/directives/:kind/versions',
  '/projects/:p/directives/:kind/versions/:n',
  '/projects/:p/settings',
  '/projects/:p/history',
  '/projects/:p/summary',
  '/projects/:p/summary/last-look',
  '/projects/:p/series',
  '/projects/:p/captures',
  '/projects/:p/console/sessions',
  '/projects/:p/feedback',
  '/projects/:p/guidance',
  '/projects/:p/discovery',
] as const

export const UNREAD_ROUTES: Readonly<Record<string, string>> = {
  '*': 'the built client (static files)',
  '/login': 'the login page (no project data)',
  '/projects/candidates': 'scans the host for projects to add; reads no registered project',
  '/setup/inspect': 'looks at a folder the user names (the wizard); reads no registered project',
  '/setup/:id': 'a wizard session; none exists in an observe-only test',
  '/projects/:p/commands/:id': 'one command; an observe-only project has none',
  '/projects/:p/console/sessions/:s': 'one console conversation; none exists in an observe-only test',
  '/projects/:p/history/versions': 'needs a record kind and id; the same store as /history',
  '/projects/:p/previews/:id/access': 'a preview address; the previews list is read and the fixture has none',
}

/** Read every project read route of `READ_ROUTES`: each task, every try's evidence files, every journal page, runs. */
export async function readEverything(
  url: string,
  projectId: string,
  { maxRuns = Number.POSITIVE_INFINITY, maxFiles = Number.POSITIVE_INFINITY } = {},
): Promise<Exchange[]> {
  const p = `/api/projects/${encodeURIComponent(projectId)}`
  const json = <T>(exchange: Exchange | undefined): T => JSON.parse(exchange?.body ?? '{}') as T
  const out: Exchange[] = [
    await get(url, '/api/health'),
    await get(url, '/api/me'),
    await get(url, '/api/prefs'),
    await get(url, '/api/projects'),
    await get(url, p),
    await get(url, '/api/history/retention'),
  ]
  const taskIds = (json<{ view?: { tasks?: Array<{ id: string }> } }>(out[4]).view?.tasks ?? []).map((t) => t.id)
  let files = 0
  for (const id of taskIds) {
    const task = await get(url, `${p}/tasks/${encodeURIComponent(id)}`)
    out.push(task)
    const view = json<{ view?: { attempts?: Array<{ n: number }>; lease?: { attempt?: number } | null } }>(task).view
    const tries = [...(view?.attempts ?? []).map((a) => a.n), ...(view?.lease?.attempt ? [view.lease.attempt] : [])]
    for (const n of new Set(tries)) {
      const listing = await get(url, `${p}/tasks/${encodeURIComponent(id)}/attempts/${n}/files`)
      out.push(listing)
      for (const name of json<{ names?: string[] | null }>(listing).names ?? []) {
        if (files++ >= maxFiles) break
        out.push(await get(url, `${p}/tasks/${encodeURIComponent(id)}/attempts/${n}/files/${encodeURIComponent(name)}`))
      }
    }
  }
  let after = 0
  for (let page = 0; page < 50; page++) {
    const r = await get(url, `${p}/journal?after=${after}&limit=500`)
    out.push(r)
    const events = json<{ events?: Array<{ seq: number }> }>(r).events ?? []
    if (events.length === 0) break
    after = events.at(-1)?.seq ?? after
  }
  out.push(await get(url, `${p}/status`))
  const runs = await get(url, `${p}/runs`)
  out.push(runs)
  for (const run of (json<{ runs?: Array<{ id: string }> }>(runs).runs ?? []).slice(0, maxRuns)) {
    out.push(await get(url, `${p}/runs/${encodeURIComponent(run.id)}`))
    out.push(await get(url, `${p}/runs/${encodeURIComponent(run.id)}/events`))
    out.push(await get(url, `${p}/runs/${encodeURIComponent(run.id)}/guidance-words`))
  }
  for (const kind of ['decisions', 'lessons']) {
    const versions = await get(url, `${p}/directives/${kind}/versions`)
    out.push(versions)
    for (const version of json<{ versions?: Array<{ n: number }> }>(versions).versions ?? []) {
      out.push(await get(url, `${p}/directives/${kind}/versions/${version.n}`))
    }
  }
  for (const tail of [
    'discovery',
    'graph',
    'timeline',
    'review',
    'previews',
    'previews/folders',
    'actions',
    'commands',
    'directives',
    'settings',
    'history',
    'summary',
    'summary/last-look',
    'series',
    'captures',
    'console/sessions',
    'feedback',
    'guidance',
    'discovery',
  ]) {
    out.push(await get(url, `${p}/${tail}`))
  }
  // The first lines and the shown text of every text preview (a log, a JSON file): project text, read like the rest.
  const previews = out.find((exchange) => exchange.path === `${p}/previews`)
  for (const preview of json<{ previews?: Array<{ id: string; kind: string }> }>(previews).previews ?? []) {
    if (preview.kind !== 'text') continue
    for (const part of ['excerpt', 'text']) {
      out.push(await get(url, `${p}/previews/${encodeURIComponent(preview.id)}/${part}`))
    }
  }
  return out
}

/**
 * Subscribe to every topic of a project (and the `tasks` and `runs` given) and collect frames until every
 * subscription has answered (snapshot, events, error or gone), or `timeoutMs` passes.
 */
export async function readTopics(
  url: string,
  projectId: string,
  { tasks = [], runs = [], timeoutMs = 10_000 }: { tasks?: string[]; runs?: string[]; timeoutMs?: number } = {},
): Promise<string[]> {
  const ws = new WebSocket(`${url.replace('http', 'ws')}/ws`)
  const frames: string[] = []
  ws.on('message', (data) => frames.push(data.toString()))
  await new Promise((open, fail) => {
    ws.once('open', open)
    ws.once('error', fail)
  })
  const topics: unknown[] = [
    { k: 'projects' },
    { k: 'project', p: projectId },
    { k: 'journal', p: projectId, after: 0 },
    { k: 'commands', p: projectId },
    { k: 'review', p: projectId },
    ...tasks.map((task) => ({ k: 'task', p: projectId, task })),
    ...runs.map((run) => ({ k: 'run', p: projectId, run })),
  ]
  topics.forEach((topic, id) => {
    ws.send(JSON.stringify({ t: 'sub', id, topic }))
  })
  const answered = () => {
    const ids = new Set(frames.map((f) => (JSON.parse(f) as { id?: number }).id))
    return topics.every((_, id) => ids.has(id))
  }
  const deadline = Date.now() + timeoutMs
  while (!answered() && Date.now() < deadline) await new Promise((settle) => setTimeout(settle, 25))
  ws.close()
  return frames
}

/**
 * The product server (`packages/server/src/main.ts`: registry, access and every module, one composition
 * root) under the write trap. Projects are added with `ratchet-ui projects add` before it starts; a
 * project given a `ratchetEntry` gets it as its Ratchet entry point (the field the commands module runs),
 * set in the server's own database in our temporary data directory, so a recording fake stands in for
 * Ratchet. The fake logs to `ratchetLog`.
 */
export async function startMainServer(options: {
  projects: Array<{ repo: string; stateDir: string; mode?: 'observe' | 'operate'; ratchetEntry?: string }>
  trapRoots: string[]
  ratchetLog?: string
  /** More of `serve`'s options (`--observe-only`). */
  serverArgs?: string[]
}): Promise<SafetyServer> {
  const dataDir = mkdtempSync(join(tmpdir(), 'ratchet-ui-safety-main-'))
  const main = join(REPO_ROOT, 'packages/server/src/main.ts')
  const env = {
    ...process.env,
    XDG_STATE_HOME: join(dataDir, 'state'),
    // The recording fake needs its own log path in the child, even with the
    // server's restricted environment. Otherwise zero launches could be a false pass.
    RATCHET_UI_PASS_ENV: options.ratchetLog ? 'FAKE_RATCHET_CALLS_LOG' : '',
    ...(options.ratchetLog ? { FAKE_RATCHET_CALLS_LOG: options.ratchetLog } : {}),
  }
  for (const p of options.projects) {
    const args = [main, 'projects', 'add', p.repo, '--state', p.stateDir, '--data', dataDir]
    if (p.mode === 'operate') args.push('--operate')
    const r = spawnSync(process.execPath, args, { cwd: REPO_ROOT, env, encoding: 'utf8' })
    if (r.status !== 0)
      throw new Error(`ratchet-ui projects add ${p.repo} failed (${r.status}):\n${r.stdout}${r.stderr}`)
  }
  const entries = options.projects.filter((p) => p.ratchetEntry !== undefined)
  if (entries.length > 0) {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(dataDir, 'ratchet-ui.sqlite'))
    for (const p of entries)
      db.prepare('UPDATE projects SET ratchet_cli = ? WHERE repo = ?').run(p.ratchetEntry as string, p.repo)
    db.close()
  }
  const child: ChildProcess = spawn(
    process.execPath,
    [
      '--import',
      WRITE_TRAP,
      main,
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--data',
      dataDir,
      ...(options.serverArgs ?? []),
    ],
    {
      cwd: REPO_ROOT,
      env: { ...env, RATCHET_UI_WRITE_TRAP: options.trapRoots.join(':') },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let output = ''
  const exited = new Promise<void>((settle) => child.once('exit', () => settle()))
  const url = await new Promise<string>((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`main.ts did not start:\n${output}`)), 30_000)
    const onData = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      const found = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1]
      if (found !== undefined) {
        clearTimeout(timer)
        done(found)
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('exit', (code) => {
      clearTimeout(timer)
      fail(new Error(`main.ts exited (${code}):\n${output}`))
    })
  })
  const listed = (await (await fetch(`${url}/api/projects`)).json()) as {
    projects: Array<{
      project?: { id: string; name: string; mode: string; repo: string }
      id?: string
      name?: string
      mode?: string
      repo?: string
    }>
  }
  const projects = options.projects.map((p) => {
    const item = listed.projects.map((x) => x.project ?? x).find((x) => x.repo === p.repo)
    if (item?.id === undefined) throw new Error(`main.ts does not list ${p.repo}: ${JSON.stringify(listed)}`)
    return { id: item.id, name: item.name ?? '', mode: item.mode ?? '' }
  })
  return {
    url,
    projects,
    output: () => output,
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        const force = setTimeout(() => child.kill('SIGKILL'), 5_000)
        await exited
        clearTimeout(force)
      }
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

/**
 * A writable copy of a fixture laid out so the product's registry finds everything in it: its DSH logs
 * moved to `<copy>/dsh-home/sessions` and the worker runner's `DSH_HOME` pointed there (RULINGS 15).
 * The committed fixture is never touched.
 */
export function fixtureCopy(fixtureDir: string): { root: string; stateDir: string; dshHome: string } {
  const root = mkdtempSync(join(tmpdir(), 'ratchet-ui-fixture-copy-'))
  cpSync(fixtureDir, root, { recursive: true })
  const dshHome = join(root, 'dsh-home')
  mkdirSync(dshHome)
  renameSync(join(root, 'dsh-sessions'), join(dshHome, 'sessions'))
  const configFile = join(root, 'state', 'config.json')
  const config = JSON.parse(readFileSync(configFile, 'utf8')) as {
    runners: Record<string, { preset?: string; env?: Record<string, string> }>
  }
  for (const runner of Object.values(config.runners)) {
    if (runner.preset === 'dsh') runner.env = { ...runner.env, DSH_HOME: dshHome }
  }
  writeFileSync(configFile, JSON.stringify(config, null, 2))
  return { root, stateDir: join(root, 'state'), dshHome }
}
