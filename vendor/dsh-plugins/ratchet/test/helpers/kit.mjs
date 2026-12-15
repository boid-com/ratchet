/**
 * Test kit: throwaway git repositories, the ratchet CLI, and scripted fake agents.
 *
 * Everything here drives ratchet from the outside (CLI + files under .ratchet/), so tests written
 * with it depend only on docs/DESIGN.md, not on the implementation.
 *
 *   const repo = makeRepo({ files: { 'src/add.mjs': '...', 'test/add.test.mjs': '...' } })
 *   initProject(repo, { config: { roles: { worker: ['w'] }, runners: { w: agent(repo, 'w', `...body...`) } } })
 *   repo.run(['task', 'add', '--title', 't', '--goal', 'g', '--check', 'node --test test/'])
 *   const r = repo.run(['tick'])          // { code, stdout, stderr }
 *   repo.task('T0001').status              // read the ledger
 *   repo.journal().filter(e => e.type === 'attempt.end')
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** Absolute path of the CLI entry point. */
export const RATCHET_BIN = resolve(HERE, '../../bin/ratchet.mjs')

const created = []

/** A fresh temporary directory (real path, so it compares equal to what git and node report). */
export function tmp(prefix = 'ratchet-test-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  created.push(dir)
  return dir
}

/** Remove every temporary directory this process created. Call from `after()`. */
export function cleanup() {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Test Human',
  GIT_AUTHOR_EMAIL: 'human@example.invalid',
  GIT_COMMITTER_NAME: 'Test Human',
  GIT_COMMITTER_EMAIL: 'human@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
}

/**
 * The variables by which ratchet knows an agent (FLOW.md F24). The tests act as a person: where the suites run
 * inside an agent's shell, these are left out of what the CLI is given, and a test that plays an agent passes them.
 */
const AGENT_MARKERS = ['RATCHET_ROLE', 'CLAUDECODE', 'DSH_SHELL', 'DSH_SESSION_ID', 'CODEX_TOOL_CALL_ID', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'AI_AGENT']

/** This process's environment as a person's shell has it: without the markers of an agent (FLOW.md F24). */
export function personEnv() {
  const env = { ...process.env }
  for (const name of AGENT_MARKERS) delete env[name]
  return env
}

function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } })
  if (r.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} failed (${r.status}) in ${cwd}\n${r.stderr}`)
  }
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() }
}

/**
 * Create a git repository with one initial commit on `main`.
 * @param {{ files?: Record<string, string>, main?: string }} [options]
 */
export function makeRepo({ files = {}, main = 'main' } = {}) {
  const dir = tmp('ratchet-repo-')
  const aux = tmp('ratchet-aux-') // fake agents and their counters live here, outside the repository
  git(dir, ['init', '-q', '-b', main])
  git(dir, ['config', 'commit.gpgsign', 'false'])
  const repo = {
    dir,
    aux,
    main,
    /** Run git in the repository; returns trimmed stdout. Throws on failure. */
    git: (...args) => git(dir, args).stdout,
    /** Run git and return { code, stdout, stderr } without throwing. */
    tryGit: (...args) => git(dir, args, { allowFail: true }),
    write(rel, content) {
      const file = join(dir, rel)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, content)
      return file
    },
    read: (rel) => readFileSync(join(dir, rel), 'utf8'),
    exists: (rel) => existsSync(join(dir, rel)),
    /** Stage everything and commit on the current branch; returns the commit sha. */
    commit(message = 'change') {
      git(dir, ['add', '-A'])
      git(dir, ['commit', '-q', '--allow-empty', '-m', message])
      return git(dir, ['rev-parse', 'HEAD']).stdout
    },
    /** Resolve a ref to a commit sha, or null when it does not exist. */
    rev(ref = 'HEAD') {
      const r = git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true })
      return r.code === 0 ? r.stdout : null
    },
    /** File content at a ref, or null when absent. */
    show(ref, rel) {
      const r = git(dir, ['show', `${ref}:${rel}`], { allowFail: true })
      return r.code === 0 ? r.stdout : null
    },
    /** Path inside the state directory. */
    state: (...parts) => join(dir, '.ratchet', ...parts),
    readState(...parts) {
      return JSON.parse(readFileSync(join(dir, '.ratchet', ...parts), 'utf8'))
    },
    /** One task record from the ledger. */
    task(id) {
      return JSON.parse(readFileSync(join(dir, '.ratchet', 'tasks', `${id}.json`), 'utf8'))
    },
    /** Every task record, sorted by id. */
    tasks() {
      const d = join(dir, '.ratchet', 'tasks')
      if (!existsSync(d)) return []
      return readdirSync(d).filter((f) => f.endsWith('.json')).sort()
        .map((f) => JSON.parse(readFileSync(join(d, f), 'utf8')))
    },
    /** Every journal event in order, oldest first, across rotated files. */
    journal() {
      const d = join(dir, '.ratchet', 'journal')
      if (!existsSync(d)) return []
      const rotated = readdirSync(d)
        .map((f) => ({ f, m: f.match(/^journal\.(\d+)\.jsonl$/) }))
        .filter((x) => x.m)
        .sort((a, b) => Number(b.m[1]) - Number(a.m[1])) // highest number is the oldest
        .map((x) => x.f)
      const names = [...rotated, 'journal.jsonl'].filter((f) => existsSync(join(d, f)))
      return names.flatMap((f) => readFileSync(join(d, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
    },
    /** Open escalation records. */
    escalations() {
      const d = join(dir, '.ratchet', 'escalations')
      if (!existsSync(d)) return []
      return readdirSync(d).filter((f) => f.endsWith('.json')).sort()
        .map((f) => JSON.parse(readFileSync(join(d, f), 'utf8')))
    },
    /** Run the CLI against this repository. */
    run: (args, options) => ratchet(repo, args, options),
    /** Run the CLI with --json and parse stdout (whatever the exit code; throws if stdout is not JSON). */
    json(args, options) {
      const r = ratchet(repo, [...args, '--json'], options)
      try {
        return JSON.parse(r.stdout)
      } catch {
        throw new Error(`ratchet ${args.join(' ')} --json exited ${r.code} without JSON on stdout\n${r.stdout}\n${r.stderr}`)
      }
    },
    /** The work root this repository's project is configured with by initProject (outside the repository). */
    work: join(aux, 'work'),
    status: () => repo.json(['status']),
  }
  for (const [rel, content] of Object.entries(files)) repo.write(rel, content)
  repo.commit('initial')
  return repo
}

/**
 * Run the ratchet CLI to completion.
 * @returns {{ code: number|null, stdout: string, stderr: string, signal: string|null }}
 */
export function ratchet(repo, args, { env = {}, input, timeoutMs = 180_000 } = {}) {
  const r = spawnSync(process.execPath, [RATCHET_BIN, ...args, '--repo', repo.dir], {
    encoding: 'utf8',
    input,
    timeout: timeoutMs,
    env: { ...personEnv(), ...GIT_ENV, ...env },
  })
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', signal: r.signal }
}

/**
 * Start the ratchet CLI without waiting; for tests that need two supervisors or need to kill one. `bin` runs
 * another entry in place of the CLI's (one around `main`, such as `signal-at-handover.mjs`).
 * @returns {{ child: import('node:child_process').ChildProcess, done: Promise<{code:number|null, signal:string|null, stdout:string, stderr:string}> }}
 */
export function ratchetAsync(repo, args, { env = {}, bin = RATCHET_BIN } = {}) {
  const child = spawn(process.execPath, [bin, ...args, '--repo', repo.dir], {
    env: { ...personEnv(), ...GIT_ENV, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => { stdout += d })
  child.stderr.on('data', (d) => { stderr += d })
  const done = new Promise((res) => child.on('close', (code, signal) => res({ code, signal, stdout, stderr })))
  return { child, done }
}

export const DEFAULT_GOAL = `# Goal

Make the example library correct and tested.

## Success criteria

- Every task's check passes on the integration branch.

## Constraints

- Do not change test files.

## Non-goals

- No new dependencies.
`

function merge(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [k, v] of Object.entries(extra)) out[k] = merge(out[k], v)
  return out
}

/** Deep-merge `partial` into .ratchet/config.json and re-seal the integrity manifest. */
export function configure(repo, partial) {
  const file = repo.state('config.json')
  const current = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, `${JSON.stringify(merge(current, partial), null, 2)}\n`)
  const r = ratchet(repo, ['trust'])
  if (r.code !== 0) throw new Error(`ratchet trust failed (${r.code})\n${r.stderr}`)
}

/**
 * `ratchet init`, write and approve the goal, then apply `config` on top of FAST and a work root outside
 * the repository. `ratchet init` itself writes verification.mode "off"; pass a verifier runner and a mode
 * to turn verification on. Tests that need protected paths set project.protected or pass --protect.
 */
export function initProject(repo, { goal = DEFAULT_GOAL, config = {} } = {}) {
  let r = ratchet(repo, ['init', '--main', repo.main, '--authorization', 'human'])
  if (r.code !== 0) throw new Error(`ratchet init failed (${r.code})\n${r.stderr}\n${r.stdout}`)
  writeFileSync(repo.state('GOAL.md'), goal)
  r = ratchet(repo, ['goal', 'approve'])
  if (r.code !== 0) throw new Error(`ratchet goal approve failed (${r.code})\n${r.stderr}`)
  configure(repo, merge(merge(FAST, { worktreeRoot: repo.work }), config))
}

/** Timings small enough for tests; a test that exercises a monitor overrides the one it needs. */
export const FAST = {
  limits: { attemptSeconds: 60 },
  monitor: { pollSeconds: 0.2, killGraceSeconds: 1, stallSeconds: 60, silenceSeconds: 60 },
  tick: { maxSeconds: 120 },
  verification: { timeoutSec: 60, canary: { required: false } },
  audit: { timeoutSec: 60 },
  plan: { timeoutSec: 60 },
}

const PREAMBLE = `// Generated fake agent. Speaks the "dsh-json" stream format on stdout.
import fs from 'node:fs'
import path from 'node:path'
const ROLE = process.env.RATCHET_ROLE, TASK_ID = process.env.RATCHET_TASK_ID, ATTEMPT = Number(process.env.RATCHET_ATTEMPT || 0)
const OUT_DIR = process.env.RATCHET_OUT_DIR, REPORT_FILE = process.env.RATCHET_REPORT_FILE, TASK_FILE = process.env.RATCHET_TASK_FILE
const STATE_DIR = __STATE_DIR__
const prompt = await new Promise((res) => { let s = ''; process.stdin.on('data', (d) => { s += d }); process.stdin.on('end', () => res(s)); if (process.stdin.isTTY) res('') })
let seq = 0
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
emit({ type: 'session', sessionId: 'session-fake', cwd: process.cwd() })
/** Emit a tool call and its result, in the shapes dsh --json writes. Pass { error: 'text' } to make it a failed call. */
const tool = (name, args = {}, { error } = {}) => {
  const callId = 'call_' + (++seq)
  emit({ type: 'tool_call', callId, tool: name, input: args })
  emit(error
    ? { type: 'tool_result', callId, status: 'error', result: 'Error: ' + error, error: { name: 'ToolError', code: 'TOOL_ERROR', reason: error } }
    : { type: 'tool_result', callId, status: 'completed', result: 'ok' })
}
const say = (text) => emit({ type: 'text', text })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Write a file relative to the working directory, announcing it as a tool call. */
const write = (rel, content) => { tool('write', { file_path: rel }); fs.mkdirSync(path.dirname(path.resolve(rel)), { recursive: true }); fs.writeFileSync(rel, content) }
/** Write the role's structured output file: out('verdict', {...}) -> $RATCHET_OUT_DIR/verdict.json */
const out = (name, obj) => { fs.mkdirSync(OUT_DIR, { recursive: true }); fs.writeFileSync(path.join(OUT_DIR, name + '.json'), JSON.stringify(obj)) }
/** File a structured report (worker). */
const report = (obj) => { fs.mkdirSync(path.dirname(REPORT_FILE), { recursive: true }); fs.writeFileSync(REPORT_FILE, JSON.stringify(obj)) }
/** Increment and return a counter that persists across invocations of this agent (1 on the first call). */
const bump = (key = 'calls') => { const f = path.join(STATE_DIR, key); let n = 0; try { n = Number(fs.readFileSync(f, 'utf8')) } catch {} n += 1; fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(f, String(n)); return n }
/** Append a line to a log outside the repository, for assertions about what the agent was given. */
const note = (key, text) => { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.appendFileSync(path.join(STATE_DIR, key + '.log'), text + '\\n') }
/** End normally: the run completed. */
const done = (text = 'done') => { emit({ type: 'final', sessionId: 'session-fake', reason: { kind: 'completed' }, text }); process.exit(0) }
/** End abnormally with the given reason kind (for example 'error', 'max-tokens' or 'aborted'). */
const fail = (kind = 'error', text = '') => { emit({ type: 'final', sessionId: 'session-fake', reason: { kind }, text }); process.exit(1) }
note('prompts', JSON.stringify({ role: ROLE, task: TASK_ID, attempt: ATTEMPT, prompt }))
`

/**
 * Define a scripted fake agent and return a runner definition for config.runners.
 *
 * `body` is the text of an async function body. In scope: fs, path, prompt (the brief), ROLE, TASK_ID,
 * ATTEMPT, OUT_DIR, REPORT_FILE, TASK_FILE, and the helpers emit, tool, say, sleep, write, out, report,
 * bump, note, done, fail. The process's working directory is the role's working directory. A body that
 * returns without calling done() or fail() ends normally.
 *
 * @param {ReturnType<typeof makeRepo>} repo
 * @param {string} name unique per repository
 * @param {string} body
 * @param {{ frontier?: boolean, format?: string, env?: Record<string,string> }} [options]
 */
export function agent(repo, name, body, { frontier = false, format = 'dsh-json', env } = {}) {
  const dir = join(repo.aux, 'agents', name)
  mkdirSync(dir, { recursive: true })
  const script = join(dir, 'agent.mjs')
  const stateDir = join(dir, 'state')
  writeFileSync(script, `${PREAMBLE.replace('__STATE_DIR__', JSON.stringify(stateDir))}\n${body}\ndone()\n`)
  return { preset: 'command', format, frontier, argv: [process.execPath, script], ...(env ? { env } : {}) }
}

/** What a fake agent recorded with note(key, ...), as an array of lines. */
export function notes(repo, name, key) {
  const f = join(repo.aux, 'agents', name, 'state', `${key}.log`)
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []
}

/** Every prompt a fake agent received, in order: [{ role, task, attempt, prompt }]. */
export function prompts(repo, name) {
  return notes(repo, name, 'prompts').map((l) => JSON.parse(l))
}

/** How many times a fake agent's counter was bumped (0 if never). */
export function counter(repo, name, key = 'calls') {
  const f = join(repo.aux, 'agents', name, 'state', key)
  return existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0
}

/** Poll until `fn()` is truthy or the deadline passes. */
export async function waitFor(fn, { timeoutMs = 15_000, everyMs = 50 } = {}) {
  const end = Date.now() + timeoutMs
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > end) throw new Error('waitFor: timed out')
    await new Promise((r) => setTimeout(r, everyMs))
  }
}
