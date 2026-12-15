/**
 * Sandbox projects: throwaway git repositories driven by the vendored Ratchet with scripted agents
 * (the sandbox documentation §2.1, RULINGS 1–3).
 *
 *   const sandbox = await createSandbox({ template: 'demo-lib', agents: 'scripted' })
 *   await sandbox.addTask('add')                       // a template task, or a full TaskInput
 *   const tick = sandbox.tick()                        // real `ratchet tick`, running
 *   await sandbox.until((journal) => journal.some((e) => e.type === 'attempt.start'))
 *   await tick.done
 *   await sandbox.dispose()
 *
 * Layout of a sandbox (all inside `root`):
 *   repo/            the project's git repository; Ratchet's state directory is repo/.ratchet
 *   work/            Ratchet's work root (`worktreeRoot`)
 *   cache/           XDG_CACHE_HOME of every process the sandbox starts
 *   agents/          the scripted agents' plan, configuration drafts and logs of what they were given
 *   dsh-home/        DSH_HOME of scripted dsh-json agents: DSH-style session logs under sessions/
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ratchetFormat } from './emitters.ts'
import { namesPath } from './isolation.ts'
import { assertLiveSafe, claudeRunner, codexRunner, HAIKU, LIVE_CONFIG, SONNET, sandboxRoots } from './live.ts'
import type { AgentFormat, AgentPlan, PlannerKind, ReviewerBehaviour, TaskPlan, WorkerBehaviour } from './plan.ts'
import { type CliResult, git, type RunningCli, runCli, sandboxEnv, startCli } from './ratchet.ts'
import { type TaskSpec, TEMPLATES, type Template, type TemplateName } from './templates.ts'

export type {
  AgentFormat,
  AgentPlan,
  Counterexample,
  PlannerKind,
  ReviewerBehaviour,
  TaskPlan,
  WorkerBehaviour,
} from './plan.ts'
export type { TaskSpec, Template, TemplateName } from './templates.ts'
export { TEMPLATES } from './templates.ts'

const AGENT_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'agent.ts')

/** Where persistent sandboxes live (CLAUDE.md rule 3). */
export const PERSISTENT_ROOT = join(homedir(), '.cache', 'ratchet-ui', 'sandboxes')

/** Timings that make a tick with a scripted worker take about a second (Ratchet's own test kit uses these). */
export const FAST_CONFIG = Object.freeze({
  limits: { attemptSeconds: 60 },
  monitor: { pollSeconds: 0.2, killGraceSeconds: 1, stallSeconds: 60, silenceSeconds: 60 },
  tick: { maxSeconds: 120 },
  verification: { timeoutSec: 60, canary: { required: false } },
  audit: { timeoutSec: 60 },
  plan: { timeoutSec: 60 },
})

export interface SandboxOptions {
  template?: TemplateName
  /**
   * `scripted` (default) or `real`: real makes the worker Claude Haiku and the reviewer (when `reviewer` is
   * set) Claude Sonnet, unless `workerRunner` / `reviewerRunner` say otherwise (TESTING §3 A).
   */
  agents?: 'scripted' | 'real'
  /** Who works on tasks: the scripted agent (default for `scripted`) or a real Claude model. */
  workerRunner?: 'scripted' | 'haiku' | 'sonnet'
  /** Who reviews (turns verification on): scripted, Claude Sonnet, or Codex through the command runner. */
  reviewerRunner?: 'scripted' | 'sonnet' | 'codex'
  /** A persistent sandbox under ~/.cache/ratchet-ui/sandboxes/<name>; otherwise a temporary directory. */
  name?: string
  /** Parent directory of a temporary sandbox (default: the system temporary directory). */
  parent?: string
  /** The scripted worker's default behaviour. Default `solve`. */
  worker?: WorkerBehaviour
  /** Turn verification on with a scripted reviewer that behaves like this by default. Default: off. */
  reviewer?: ReviewerBehaviour
  workerFormat?: AgentFormat
  reviewerFormat?: AgentFormat
  /** Default pause between scripted steps, in milliseconds. Default 50. */
  stepMs?: number
  /** Steps the scripted coach and planner take before they finish (their lanes stay on Now). Default 0. */
  roleSteps?: number
  /** A scripted planner (role `planner`) that writes these plans, one entry per plan. Default: no planner. */
  planner?: PlannerKind[]
  /** Deep-merged over the sandbox's configuration (after FAST_CONFIG and the runners). */
  config?: Record<string, unknown>
}

export interface TaskInput {
  id: string
  title: string
  goal: string
  check: string
  accept?: string[]
  scope?: string[]
  deps?: string[]
  priority?: number
  /** Extra `ratchet task add` arguments, appended after `--`-free options. */
  args?: string[]
}

export interface AddTaskOptions extends TaskPlan {
  /** Override fields of a template task (for example its id, to add the same work twice). */
  override?: Partial<TaskInput>
}

export interface JournalEvent {
  ts: string
  seq: number
  type: string
  [field: string]: unknown
}

export interface TaskRecord {
  id: string
  status: string
  statusReason?: string
  attempts: Array<{ n: number; outcome: string; [field: string]: unknown }>
  [field: string]: unknown
}

export interface TickHandle extends RunningCli {}

export interface UntilOptions {
  timeoutMs?: number
  /** What the caller waits for, for the timeout message. */
  what?: string
}

export interface Sandbox {
  readonly root: string
  readonly repo: string
  readonly stateDir: string
  readonly workRoot: string
  readonly cacheHome: string
  readonly agentsDir: string
  /** DSH_HOME of the scripted dsh-json agents: their session logs are under `<dshHome>/sessions`. */
  readonly dshHome: string
  readonly env: Readonly<Record<string, string>>
  /** Run the CLI to completion (`--repo` is added). */
  ratchet(args: readonly string[], options?: { timeoutMs?: number }): CliResult
  /** Run the CLI with `--json` and parse stdout whatever the exit code. */
  json<T = Record<string, unknown>>(args: readonly string[]): T
  /**
   * Start the CLI without waiting; the process is killed by `dispose()` if still running. `env` adds to the
   * process's environment (for example Ratchet's test hooks `RATCHET_TEST` and `RATCHET_FAULT`).
   */
  start(args: readonly string[], options?: { env?: Record<string, string> }): RunningCli
  /** `ratchet tick --json`, running. */
  tick(options?: { env?: Record<string, string> }): TickHandle
  /** One tick to completion; throws unless it exits 0. */
  tickToEnd(): Promise<CliResult>
  /** Add a template task by id, or a task of your own, with the scripted agents' plan for it. */
  addTask(task: string | TaskInput, options?: AddTaskOptions): Promise<TaskRecord>
  /** Change the scripted agents' plan for a task (read by the next agent run). */
  planTask(taskId: string, plan: TaskPlan): void
  journal(): JournalEvent[]
  task(id: string): TaskRecord
  tasks(): TaskRecord[]
  escalations(): Array<Record<string, unknown>>
  readState<T = Record<string, unknown>>(...parts: string[]): T
  /** Wait until `predicate(journal)` is truthy; returns its value. Watches the journal, never sleeps blind. */
  until<T>(predicate: (journal: JournalEvent[]) => T | undefined | null | false, options?: UntilOptions): Promise<T>
  /** What the scripted agents were given, oldest first. */
  agentRuns(): Array<{ role: string; taskId: string | null; attempt: number; sessionId: string; prompt: string }>
  /** Commit files on the main branch as the human. */
  commit(files: Record<string, string>, message?: string): string
  /**
   * Commit files on top of `branch` as the human and move the branch there, without touching the working
   * tree: an outside commit on a branch Ratchet keeps (the integration branch), as an operator makes one.
   */
  commitOn(branch: string, files: Record<string, string>, message?: string): string
  /**
   * Let `ms` of the run's time pass at once: from now on every command and tick this handle starts reads its
   * wall clock that much later (`RATCHET_FAKE_NOW`, real time plus the offset, so it never goes back).
   */
  advanceClock(ms: number): void
  /** How far the run's clock is ahead of real time, in milliseconds (0 until `advanceClock`). */
  readonly clockOffsetMs: number
  /**
   * Stop tracked CLI children, scan for stragglers by default, and delete the sandbox unless `keep`.
   * Set `stragglers: false` when the caller contains descendants, such as in a private PID namespace.
   */
  dispose(options?: { keep?: boolean; stragglers?: boolean }): Promise<void>
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Deep merge for configuration objects: arrays and scalars replace. */
export function mergeConfig(base: unknown, extra: unknown): unknown {
  if (!isObject(extra)) return extra
  const out: Record<string, unknown> = isObject(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(extra)) out[key] = mergeConfig(out[key], value)
  return out
}

function readJsonLines(file: string): JournalEvent[] {
  if (!existsSync(file)) return []
  const text = readFileSync(file, 'utf8')
  const end = text.lastIndexOf('\n')
  if (end < 0) return []
  return text
    .slice(0, end)
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as JournalEvent)
}

function writeTree(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = join(dir, rel)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
}

function makeRoot(options: SandboxOptions): string {
  if (options.name !== undefined) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(options.name)) throw new Error(`sandbox name ${options.name} is not a plain name`)
    const root = join(PERSISTENT_ROOT, options.name)
    if (existsSync(root)) throw new Error(`a sandbox named ${options.name} already exists at ${root}; dispose it first`)
    mkdirSync(root, { recursive: true })
    return realpathSync(root)
  }
  return realpathSync(mkdtempSync(join(options.parent ?? tmpdir(), 'ratchet-ui-sandbox-')))
}

function scriptedRunner(plan: string, format: AgentFormat, log: string, frontier: boolean, dshHome: string) {
  return {
    preset: 'command',
    format: ratchetFormat(format),
    frontier,
    argv: [process.execPath, AGENT_SCRIPT, '--plan', plan, '--format', format, '--log', log],
    // dsh-json agents keep a DSH-style session log under DSH_HOME, found the way RULINGS 15 says.
    ...(format === 'dsh-json' ? { env: { DSH_HOME: dshHome } } : {}),
  }
}

/** Create, initialise and configure a sandbox project. */
export async function createSandbox(options: SandboxOptions = {}): Promise<Sandbox> {
  const template = TEMPLATES[options.template ?? 'demo-lib']
  const root = makeRoot(options)
  const repo = join(root, 'repo')
  const workRoot = join(root, 'work')
  const cacheHome = join(root, 'cache')
  const agentsDir = join(root, 'agents')
  const dshHome = join(root, 'dsh-home')
  const stateDir = join(repo, '.ratchet')
  const planFile = join(agentsDir, 'plan.json')
  for (const dir of [repo, workRoot, cacheHome, agentsDir]) mkdirSync(dir, { recursive: true })
  const env = sandboxEnv(cacheHome)
  const workerRunner = options.workerRunner ?? (options.agents === 'real' ? 'haiku' : 'scripted')
  const reviewerRunner =
    options.reviewerRunner ??
    (options.reviewer === undefined ? null : options.agents === 'real' ? 'sonnet' : 'scripted')
  /** Real agents: minutes per tick, niced (CLAUDE.md rule 8), and the live guard. */
  const real = workerRunner !== 'scripted' || (reviewerRunner !== null && reviewerRunner !== 'scripted')

  const plan: AgentPlan = {
    worker: options.worker ?? 'solve',
    reviewer: options.reviewer ?? 'approve',
    stepMs: options.stepMs ?? 50,
    ...(options.roleSteps === undefined ? {} : { roleSteps: options.roleSteps }),
    ...(options.planner === undefined ? {} : { planner: { script: options.planner } }),
    tasks: {},
  }
  const savePlan = () => writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`)
  savePlan()

  const cli = (args: readonly string[], timeoutMs?: number) =>
    runCli(repo, args, { env, nice: real, timeoutMs: timeoutMs ?? (real ? 1_800_000 : 180_000) })
  const must = (args: readonly string[]) => {
    const r = cli(args)
    if (r.code !== 0) throw new Error(`ratchet ${args.join(' ')} exited ${r.code}\n${r.stdout}\n${r.stderr}`)
    return r
  }

  try {
    git(repo, ['init', '-q', '-b', 'main'], env)
    git(repo, ['config', 'commit.gpgsign', 'false'], env)
    writeTree(repo, template.files)
    git(repo, ['add', '-A'], env)
    git(repo, ['commit', '-q', '-m', `Start ${template.name}`], env)

    must(['init', '--main', 'main'])
    // RULINGS 3: the sandbox tool may write GOAL.md in a sandbox it has just created, before `goal approve`.
    writeFileSync(join(stateDir, 'GOAL.md'), template.goal)
    must(['goal', 'approve'])

    const log = join(agentsDir, 'log')
    const runners: Record<string, unknown> = {
      worker:
        workerRunner === 'scripted'
          ? scriptedRunner(planFile, options.workerFormat ?? 'dsh-json', log, false, dshHome)
          : claudeRunner(workerRunner === 'haiku' ? HAIKU : SONNET, { frontier: false }),
    }
    let config: unknown = {
      worktreeRoot: workRoot,
      execution: { backend: 'process', key: '' },
      project: { protected: template.protected },
      roles: { worker: ['worker'] },
      runners,
    }
    if (options.planner !== undefined) {
      runners.planner = scriptedRunner(planFile, 'dsh-json', log, false, dshHome)
      config = mergeConfig(config, { roles: { planner: 'planner' } })
    }
    if (reviewerRunner !== null) {
      runners.reviewer =
        reviewerRunner === 'scripted'
          ? scriptedRunner(planFile, options.reviewerFormat ?? 'dsh-json', log, true, dshHome)
          : reviewerRunner === 'codex'
            ? codexRunner()
            : claudeRunner(SONNET)
      config = mergeConfig(config, { roles: { verifier: 'reviewer' }, verification: { mode: 'required' } })
    }
    config = mergeConfig(mergeConfig(real ? LIVE_CONFIG : FAST_CONFIG, config), options.config ?? {})
    if (real) {
      assertLiveSafe(config as Parameters<typeof assertLiveSafe>[0], {
        repo,
        sandboxRoots: sandboxRoots(PERSISTENT_ROOT),
      })
    }
    const current = JSON.parse(readFileSync(join(stateDir, 'config.json'), 'utf8')) as unknown
    const draft = join(agentsDir, 'config.json')
    writeFileSync(draft, `${JSON.stringify(mergeConfig(current, config), null, 2)}\n`)
    // `config set --file` validates and seals: nothing under .ratchet is written by us (RULINGS 3).
    must(['config', 'set', '--file', draft])
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }

  writeFileSync(
    join(agentsDir, 'sandbox.json'),
    `${JSON.stringify({ template: template.name, real, createdAt: new Date().toISOString() }, null, 2)}\n`,
  )
  const handle = buildHandle({ root, template, real, plan, planFile, env })
  MADE_HERE.set(handle, root)
  return handle
}

/**
 * The handles `createSandbox` made in this process, each with the root it was made with (ruling 38: only these
 * may ever be edited by hand). The root is kept here because a handle's own `root` is readonly only in its type.
 */
const MADE_HERE = new WeakMap<Sandbox, string>()

/** The root `createSandbox` made this very handle with in this process; undefined for any other object. */
export function rootMadeHere(sandbox: Sandbox): string | undefined {
  return MADE_HERE.get(sandbox)
}

interface HandleParts {
  root: string
  template: Template
  real: boolean
  plan: AgentPlan
  planFile: string
  env: Record<string, string>
}

/** The handle of a sandbox whose directories exist (made by `createSandbox` or opened by `openSandbox`). */
function buildHandle({ root, template, real, plan, planFile, env }: HandleParts): Sandbox {
  const repo = join(root, 'repo')
  const workRoot = join(root, 'work')
  const cacheHome = join(root, 'cache')
  const agentsDir = join(root, 'agents')
  const dshHome = join(root, 'dsh-home')
  const stateDir = join(repo, '.ratchet')
  const children = new Set<RunningCli>()
  const savePlan = () => writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`)
  let clockOffsetMs = 0
  /** The environment of the next Ratchet process: the sandbox's, with the run's clock when it is ahead. */
  const cliEnv = () =>
    clockOffsetMs === 0 ? env : { ...env, RATCHET_FAKE_NOW: new Date(Date.now() + clockOffsetMs).toISOString() }
  const cli = (args: readonly string[], timeoutMs?: number) =>
    runCli(repo, args, { env: cliEnv(), nice: real, timeoutMs: timeoutMs ?? (real ? 1_800_000 : 180_000) })
  const journalFile = join(stateDir, 'journal', 'journal.jsonl')
  const sandbox: Sandbox = {
    root,
    repo,
    stateDir,
    workRoot,
    cacheHome,
    agentsDir,
    dshHome,
    env,
    ratchet: (args, opts) => cli(args, opts?.timeoutMs),
    json<T>(args: readonly string[]): T {
      const r = cli([...args, '--json'])
      try {
        return JSON.parse(r.stdout) as T
      } catch {
        throw new Error(`ratchet ${args.join(' ')} --json exited ${r.code} without JSON\n${r.stdout}\n${r.stderr}`)
      }
    },
    start(args, opts = {}) {
      const running = startCli(repo, args, { env: { ...cliEnv(), ...opts.env }, nice: real })
      children.add(running)
      void running.done.then(() => children.delete(running))
      return running
    },
    tick(opts) {
      return sandbox.start(['tick', '--json'], opts)
    },
    async tickToEnd() {
      const r = await sandbox.tick().done
      if (r.code !== 0) throw new Error(`ratchet tick exited ${r.code}\n${r.stdout}\n${r.stderr}`)
      return r
    },
    async addTask(task, opts = {}) {
      const { override, ...taskPlan } = opts
      let input: TaskInput
      let spec: TaskSpec | undefined
      if (typeof task === 'string') {
        spec = template.tasks[task]
        if (spec === undefined) throw new Error(`template ${template.name} has no task ${task}`)
        input = { ...spec, ...override }
      } else {
        input = { ...task, ...override }
      }
      plan.tasks[input.id] = {
        ...(spec === undefined
          ? {}
          : {
              solution: spec.solution,
              ...(spec.wrong === undefined ? {} : { wrong: spec.wrong }),
              ...(spec.broken === undefined ? {} : { broken: spec.broken }),
              ...(spec.counterexample === undefined ? {} : { counterexample: spec.counterexample }),
            }),
        ...taskPlan,
      }
      savePlan()
      const args = [
        'task',
        'add',
        '--id',
        input.id,
        '--title',
        input.title,
        '--goal',
        input.goal,
        '--check',
        input.check,
      ]
      for (const a of input.accept ?? []) args.push('--accept', a)
      for (const s of input.scope ?? []) args.push('--scope', s)
      for (const d of input.deps ?? []) args.push('--dep', d)
      if (input.priority !== undefined) args.push('--priority', String(input.priority))
      args.push(...(input.args ?? []))
      const r = cli(args)
      if (r.code !== 0) throw new Error(`ratchet task add ${input.id} exited ${r.code}\n${r.stdout}\n${r.stderr}`)
      return sandbox.task(input.id)
    },
    planTask(taskId, taskPlan) {
      plan.tasks[taskId] = { ...plan.tasks[taskId], ...taskPlan }
      savePlan()
    },
    journal: () => readJsonLines(journalFile),
    task: (id) => JSON.parse(readFileSync(join(stateDir, 'tasks', `${id}.json`), 'utf8')) as TaskRecord,
    tasks() {
      const dir = join(stateDir, 'tasks')
      if (!existsSync(dir)) return []
      return readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as TaskRecord)
    },
    escalations() {
      const dir = join(stateDir, 'escalations')
      if (!existsSync(dir)) return []
      return readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, unknown>)
    },
    readState: <T>(...parts: string[]) => JSON.parse(readFileSync(join(stateDir, ...parts), 'utf8')) as T,
    until: (predicate, opts) => waitFor(() => predicate(sandbox.journal()), opts),
    agentRuns() {
      const file = join(agentsDir, 'log', 'runs.jsonl')
      return readJsonLines(file) as unknown as ReturnType<Sandbox['agentRuns']>
    },
    commit(files, message = 'human change') {
      writeTree(repo, files)
      git(repo, ['add', '-A'], env)
      git(repo, ['commit', '-q', '-m', message], env)
      return git(repo, ['rev-parse', 'HEAD'], env)
    },
    commitOn(branch, files, message = 'human change') {
      const parent = git(repo, ['rev-parse', `refs/heads/${branch}`], env)
      const index = join(root, 'commit-on.index')
      const withIndex = { ...env, GIT_INDEX_FILE: index }
      try {
        git(repo, ['read-tree', parent], withIndex)
        for (const [rel, content] of Object.entries(files)) {
          const blob = git(repo, ['hash-object', '-w', '--stdin'], env, content)
          git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},${rel}`], withIndex)
        }
        const tree = git(repo, ['write-tree'], withIndex)
        const commit = git(repo, ['commit-tree', tree, '-p', parent, '-m', message], env)
        git(repo, ['update-ref', `refs/heads/${branch}`, commit, parent], env)
        return commit
      } finally {
        rmSync(index, { force: true })
      }
    },
    advanceClock(ms) {
      if (!(ms >= 0)) throw new Error(`advanceClock needs a duration of 0 ms or more, got ${ms}`)
      clockOffsetMs += ms
    },
    get clockOffsetMs() {
      return clockOffsetMs
    },
    async dispose(opts = {}) {
      await stopAll([...children])
      if (opts.stragglers !== false) killStragglers(root)
      if (opts.keep !== true) rmSync(root, { recursive: true, force: true })
    },
  }
  return sandbox
}

/**
 * Reattach to a persistent sandbox made earlier with `createSandbox({ name })` (the morning demo keeps one
 * across runs). Its agents' plan and configuration are as they were left.
 */
export function openSandbox(name: string): Sandbox {
  const root = join(PERSISTENT_ROOT, name)
  const metaFile = join(root, 'agents', 'sandbox.json')
  if (!existsSync(metaFile)) throw new Error(`no sandbox named ${name} at ${root}`)
  const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as { template: TemplateName; real: boolean }
  const planFile = join(root, 'agents', 'plan.json')
  const plan = JSON.parse(readFileSync(planFile, 'utf8')) as AgentPlan
  return buildHandle({
    root: realpathSync(root),
    template: TEMPLATES[meta.template],
    real: meta.real,
    plan,
    planFile,
    env: sandboxEnv(join(root, 'cache')),
  })
}

/** Poll `probe` (every 25 ms) until it returns a truthy value or the deadline passes. */
export async function waitFor<T>(
  probe: () => T | undefined | null | false,
  { timeoutMs = 15_000, what = 'the condition' }: UntilOptions = {},
): Promise<T> {
  const started = Date.now()
  for (;;) {
    let value: T | undefined | null | false
    try {
      value = probe()
    } catch {
      value = undefined // a file being replaced or not yet there: look again
    }
    if (value !== undefined && value !== null && value !== false) return value
    if (Date.now() - started > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
    await new Promise((settle) => setTimeout(settle, 25))
  }
}

/** Ask every running CLI to stop (Ratchet then stops its own agents), then force what is left. */
async function stopAll(running: RunningCli[]): Promise<void> {
  const alive = running.filter((r) => r.child.exitCode === null && r.child.signalCode === null)
  for (const r of alive) r.child.kill('SIGTERM')
  const deadline = new Promise((settle) => setTimeout(settle, 15_000))
  await Promise.race([Promise.all(alive.map((r) => r.done)), deadline])
  for (const r of alive) if (r.child.exitCode === null && r.child.signalCode === null) r.child.kill('SIGKILL')
}

/**
 * Kill any process still running from inside the sandbox (an agent orphaned by a killed supervisor):
 * processes whose command line or working directory names the sandbox root, as a whole path: a sibling
 * sandbox whose name begins the same (`demo` and `demo-test-1`) is not touched.
 */
export function killStragglers(root: string): number[] {
  const killed: number[] = []
  if (!existsSync('/proc')) return killed
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue
    let cmdline = ''
    let cwd = ''
    try {
      cmdline = readFileSync(`/proc/${entry}/cmdline`, 'utf8')
      cwd = realpathSync(`/proc/${entry}/cwd`)
    } catch {
      continue
    }
    if (namesPath(cmdline, root) || cwd === root || cwd.startsWith(`${root}/`)) {
      try {
        process.kill(Number(entry), 'SIGKILL')
        killed.push(Number(entry))
      } catch {
        // already gone
      }
    }
  }
  return killed
}
