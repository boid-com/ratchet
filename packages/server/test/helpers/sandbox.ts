/**
 * A minimal sandbox project on the vendored Ratchet, for lane D's integration tests until lane Q's
 * `tools/sandbox/` lands. It follows ruling 1: the sandbox is a temporary directory holding the
 * repository, the work root (`worktreeRoot`) and `XDG_CACHE_HOME`; `execution.backend` is `process` with
 * no key; every Ratchet process gets an environment without `GIT_*` and `RATCHET_*`. Following ruling 3,
 * it writes `GOAL.md` once, in the sandbox it has just created, before `goal approve`. Everything else
 * goes through the CLI.
 */
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type RatchetProject, ratchetEnv, vendoredEntry } from '../../src/ratchet/cli.ts'

export interface Sandbox {
  readonly dir: string
  readonly repo: string
  readonly stateDir: string
  readonly cacheHome: string
  readonly project: RatchetProject
  /** Run the vendored CLI synchronously against the sandbox; `--json` output parsed when present. */
  ratchet(args: readonly string[]): { code: number; stdout: string; stderr: string; json: unknown }
  /** Start a tick in the background. */
  tick(): { done: Promise<number>; pid: number }
  /** The journal events so far. */
  journal(): Array<Record<string, unknown> & { type: string; seq: number }>
  dispose(): void
}

export interface SandboxOptions {
  /**
   * Seconds the scripted worker sleeps before it solves a task whose id starts with `SLOW` (the cycle holds
   * the lock that long). A task whose id starts with `FAIL` is never solved; any other is solved at once.
   */
  readonly workerSeconds?: number
  /**
   * `claude`: the worker is a scripted stand-in for Claude Code run by Ratchet's `claude` runner. It makes a
   * tool call every 200 ms, running the PostToolUse hook the runner registered with the input Claude Code
   * gives it, until a hook hands it a message or 60 s pass; it then writes the message to
   * `src/<task>.guidance` and solves the task. Like Claude Code, it never writes the hook's answer to its
   * stream.
   */
  readonly worker?: 'scripted' | 'claude'
  /** With `worker: 'claude'`: seconds the stand-in keeps working after a hook handed it a message. */
  readonly workerLingerSeconds?: number
  /**
   * With `worker: 'claude'`: what the stand-in says (an assistant text, as a real worker reports) once it has
   * read a message; `{id}` becomes the message's id (`G1`). By default it says nothing.
   */
  readonly workerSays?: string
  /**
   * Give the project a scripted planner and manager (one frontier runner, `dsh-json`): each appends the
   * prompt it was given to `<sandbox>/prompts-<role>.jsonl`, the planner proposes no task, the manager finds
   * everything on track.
   */
  readonly roles?: boolean
}

/** The scripted planner and manager (see `SandboxOptions.roles`). */
const ROLE_AGENT = (log: string) => `
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
let prompt = ''
for await (const chunk of process.stdin) prompt += chunk
const role = process.env.RATCHET_ROLE
appendFileSync(${JSON.stringify(log)}.replace('ROLE', role), JSON.stringify({ role, prompt }) + '\\n')
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
emit({ type: 'session', sessionId: 'sandbox', cwd: process.cwd() })
const out = process.env.RATCHET_OUT_DIR
mkdirSync(out, { recursive: true })
if (role === 'planner') writeFileSync(join(out, 'plan.json'), JSON.stringify({ tasks: [] }))
if (role === 'manager') writeFileSync(join(out, 'manager.json'), JSON.stringify({ summary: 'All on track.', actions: [] }))
emit({ type: 'final', sessionId: 'sandbox', reason: { kind: 'completed' }, text: 'done' })
`

/** The scripted Claude Code (see `SandboxOptions.worker`). */
const FAKE_CLAUDE = `
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
for await (const _ of process.stdin);
const settings = JSON.parse(args[args.indexOf('--settings') + 1])
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
say({ type: 'system', subtype: 'init', session_id: 'sandbox' })
const hook = settings.hooks.PostToolUse[0].hooks[0].command
const task = process.env.RATCHET_TASK_ID
let message = null
for (let call = 0; call < 300 && message === null; call += 1) {
  // A different call each time: Ratchet's loop guard stops a run that repeats one call (identicalCallKillAt).
  const use = { type: 'tool_use', id: 'toolu_sandbox' + call, name: 'Bash', input: { command: 'true # ' + call } }
  say({ type: 'assistant', message: { content: [use] } })
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: use.id, content: '' }] } })
  // What Claude Code gives the hook; like Claude Code, the hook's answer is never written to the stream.
  const input = { session_id: 'sandbox', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: use.input, tool_response: { stdout: '' }, tool_use_id: use.id }
  const result = spawnSync('/bin/sh', ['-c', hook], { encoding: 'utf8', input: JSON.stringify(input) })
  const context = result.stdout.trim() === '' ? null : JSON.parse(result.stdout).hookSpecificOutput?.additionalContext
  if (typeof context === 'string') message = context
  else await new Promise((resolve) => setTimeout(resolve, 200))
}
if (message !== null) await new Promise((resolve) => setTimeout(resolve, Number(process.env.RATCHET_SANDBOX_LINGER_MS ?? 0)))
const says = process.env.RATCHET_SANDBOX_SAYS ?? ''
if (message !== null && says !== '') {
  const opens = 'Guidance from the operator ('
  const head = message.indexOf(opens)
  const id = head === -1 ? 'G?' : message.slice(head + opens.length, message.indexOf(')', head))
  say({ type: 'assistant', message: { content: [{ type: 'text', text: says.replaceAll('{id}', id) }] } })
}
writeFileSync('src/' + task + '.guidance', message ?? 'none')
writeFileSync('src/' + task + '.txt', 'done')
say({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
`

const GOAL = `# Goal

Small text files appear, one per task.

## Success criteria

1. **Files**: each task's file \`src/<task id>.txt\` exists.
`

function git(cwd: string, args: readonly string[]): void {
  const result = spawnSync('git', ['-c', 'user.name=sandbox', '-c', 'user.email=sandbox@example.invalid', ...args], {
    cwd,
    env: ratchetEnv(process.env, null),
    encoding: 'utf8',
  })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
}

export function createSandbox(options: SandboxOptions = {}): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-'))
  const repo = join(dir, 'repo')
  const cacheHome = join(dir, 'cache')
  const stateDir = join(repo, '.ratchet')
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'test'), { recursive: true })
  writeFileSync(join(repo, 'src', 'lib.mjs'), 'export const one = 1\n')
  writeFileSync(join(repo, 'test', 'check.sh'), '#!/bin/sh\ntest -f "src/$1.txt"\n')
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'sandbox'])
  const env = ratchetEnv(process.env, cacheHome)
  const entry = vendoredEntry()

  const ratchet = (args: readonly string[]) => {
    const result = spawnSync(process.execPath, [entry, ...args, '--repo', repo], { env, encoding: 'utf8' })
    let json: unknown = null
    try {
      json = JSON.parse(result.stdout)
    } catch {
      json = null
    }
    return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr, json }
  }
  const must = (args: readonly string[]) => {
    const result = ratchet(args)
    if (result.code !== 0) throw new Error(`ratchet ${args.join(' ')} exited ${result.code}: ${result.stderr}`)
    return result
  }

  must(['init', '--main', 'main'])
  writeFileSync(join(stateDir, 'GOAL.md'), GOAL)
  must(['goal', 'approve'])
  const config = JSON.parse(readFileSync(join(stateDir, 'config.json'), 'utf8'))
  const seconds = options.workerSeconds ?? 0
  Object.assign(config, {
    worktreeRoot: join(dir, 'work'),
    execution: { ...config.execution, backend: 'process', key: '' },
    runners: {
      ...config.runners,
      scripted: {
        preset: 'command',
        format: 'text',
        argv: [
          '/bin/sh',
          '-c',
          `case "$RATCHET_TASK_ID" in FAIL*) exit 0 ;; SLOW*) sleep ${seconds} ;; esac; echo done > "src/$RATCHET_TASK_ID.txt"`,
        ],
      },
    },
    roles: { ...config.roles, worker: ['scripted'] },
    project: { ...config.project, protected: ['test/**'] },
    monitor: { ...config.monitor, pollSeconds: 0.2, killGraceSeconds: 1 },
    limits: { ...config.limits, attemptSeconds: 120 },
    attempts: { ...config.attempts, perTier: 1 },
    tick: { ...config.tick, maxSeconds: 300 },
  })
  if (options.worker === 'claude') {
    const bin = join(dir, 'fake-claude.mjs')
    const linger = Math.round((options.workerLingerSeconds ?? 0) * 1000)
    const says = JSON.stringify(options.workerSays ?? '')
    writeFileSync(
      bin,
      `#!${process.execPath}\nprocess.env.RATCHET_SANDBOX_LINGER_MS = '${linger}'\nprocess.env.RATCHET_SANDBOX_SAYS = ${says}\n${FAKE_CLAUDE}`,
    )
    chmodSync(bin, 0o755)
    config.runners.claudeCode = { preset: 'claude', claudeBin: bin, model: 'sandbox' }
    config.roles.worker = ['claudeCode']
  }
  if (options.roles) {
    const bin = join(dir, 'role-agent.mjs')
    writeFileSync(bin, ROLE_AGENT(join(dir, 'prompts-ROLE.jsonl')))
    config.runners.scriptedRole = {
      preset: 'command',
      format: 'dsh-json',
      frontier: true,
      argv: [process.execPath, bin],
    }
    config.roles.planner = 'scriptedRole'
    config.roles.manager = 'scriptedRole'
  }
  const configFile = join(dir, 'config.json')
  writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`)
  must(['config', 'set', '--file', configFile])

  return {
    dir,
    repo,
    stateDir,
    cacheHome,
    project: { id: `sandbox-${dir.slice(-6)}`, repo, stateDir, mode: 'operate', cacheHome },
    ratchet,
    tick() {
      const child = spawn(process.execPath, [entry, 'tick', '--repo', repo], { env, stdio: 'ignore' })
      const done = new Promise<number>((resolve) => child.on('close', (code) => resolve(code ?? -1)))
      return { done, pid: child.pid ?? -1 }
    },
    journal() {
      const file = join(stateDir, 'journal', 'journal.jsonl')
      if (!existsSync(file)) return []
      return readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line))
    },
    dispose() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** Poll until `probe()` is truthy; fail with `what` after `timeoutMs`. */
export async function until<T>(probe: () => T, what: string, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value) return value as NonNullable<T>
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
