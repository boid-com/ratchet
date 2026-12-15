/**
 * The New project wizard's sessions (PRJ-4). A session belongs to one folder and runs its steps in order,
 * one at a time, each as one real command whose whole result is kept for the page (F12).
 *
 * Safety: a session starts only on a folder where no Ratchet project lives yet (`inspectPath`), so the
 * wizard can never change an existing project, the live run's included; every Ratchet process gets the
 * sandbox's own cache when the folder is a sandbox (ruling 1); a sandbox's schedule is installed only
 * into a systemd directory inside the sandbox (rule 3, ruling 2). Sessions live in memory: after a
 * restart the folder is a Ratchet project and is added from the Projects page.
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import {
  type CommandResult,
  type DoctorCheck,
  DoctorCheckSchema,
  type SetupRun,
  type SetupSession,
  type SetupStep,
  type SetupStepInput,
  trespassSpans,
} from '@ratchet-ui/shared'
import * as v from 'valibot'
import { childEnvironment } from '../child-environment.ts'
import { gitEnv } from '../git/readonly.ts'
import { type RatchetCall, type RatchetCli, type RatchetProject, ratchetEnv } from '../ratchet/cli.ts'
import { projectId } from '../ratchet/paths.ts'
import { inspectPath } from './inspect.ts'
import { configured } from './presets.ts'

export class SetupError extends Error {
  readonly code: 'invalid' | 'not_found' | 'conflict'
  constructor(code: 'invalid' | 'not_found' | 'conflict', message: string) {
    super(message)
    this.code = code
  }
}

export interface SetupServiceOptions {
  /** The server's data directory: goal and configuration drafts go under `setup/<session>/` there. */
  readonly dataDir: string
  readonly cli: RatchetCli
  /** The environment Ratchet and git start from (default: this process's). */
  readonly env?: NodeJS.ProcessEnv
  /** `XDG_CACHE_HOME` for a folder's Ratchet processes; non-null marks the folder as a sandbox. */
  readonly cacheHomeFor: (repo: string) => string | null
  readonly now?: () => Date
}

/** How long a setup command waits for the supervisor lock: nothing else runs on a new project. */
const LOCK_WAIT_SECONDS = 30

interface Session {
  readonly view: Omit<SetupSession, 'runs' | 'running'>
  readonly runs: Map<SetupStep, SetupRun>
  running: SetupStep | null
}

const within = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith('/')
}

/** A result for a step that did not start a process. */
function refused(code: string, message: string): CommandResult {
  return { outcome: 'refused', exitCode: null, code, message, document: null, stderrTail: '', ms: null }
}

/** Run one non-Ratchet program (git) and answer in the shape of a command result. */
function runProgram(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<CommandResult> {
  const started = performance.now()
  return new Promise((done) => {
    const child = spawn(argv[0] as string, argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    // Keep the tail only: git says little here, but nothing it prints may grow without bound.
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-65_536)
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    const finish = (exitCode: number | null, message: string | null) =>
      done({
        outcome: exitCode === 0 ? 'ok' : 'internal',
        exitCode,
        code: exitCode === 0 ? null : 'E_GIT',
        message,
        document: null,
        stderrTail: output.slice(-8192),
        ms: Math.round(performance.now() - started),
      })
    child.on('error', (error) => finish(null, `could not start ${argv[0]}: ${error.message}`))
    child.on('close', (code) =>
      finish(code, code === 0 ? null : output.trim().split('\n').at(-1) || `${argv[0]} failed`),
    )
  })
}

export class SetupService {
  private readonly sessions = new Map<string, Session>()
  private readonly options: SetupServiceOptions
  private readonly env: NodeJS.ProcessEnv
  private readonly now: () => Date

  constructor(options: SetupServiceOptions) {
    this.options = options
    this.env = options.env ?? childEnvironment()
    this.now = options.now ?? (() => new Date())
  }

  /** Start (or, for the same folder, resume) a session. */
  async start(path: string): Promise<SetupSession> {
    const folder = resolve(path)
    for (const session of this.sessions.values()) {
      if (session.view.path === folder) return this.viewOf(session)
    }
    const inspection = await inspectPath(folder)
    if (inspection.plan === 'refuse')
      throw new SetupError('invalid', inspection.problem ?? 'The wizard cannot start here.')
    const version = await this.options.cli.version()
    const stateDir = join(folder, '.ratchet')
    const session: Session = {
      view: {
        id: randomUUID(),
        path: folder,
        stateDir,
        projectId: projectId(folder, stateDir),
        plan: inspection.plan,
        steps:
          inspection.plan === 'create'
            ? ['repository', 'init', 'goal', 'configure', 'doctor', 'schedule']
            : ['init', 'goal', 'configure', 'doctor', 'schedule'],
        canSetGoal: version.capabilities.includes('goal.set'),
        createdAt: this.now().toISOString(),
      },
      runs: new Map(),
      running: null,
    }
    this.sessions.set(session.view.id, session)
    return this.viewOf(session)
  }

  get(id: string): SetupSession {
    return this.viewOf(this.session(id))
  }

  /** Run one step. A step the command refused is a run with `ok: false`, not an error. */
  async run<S extends SetupStep>(id: string, step: S, input: SetupStepInput<S>): Promise<SetupSession> {
    const session = this.session(id)
    const { steps } = session.view
    const index = steps.indexOf(step)
    if (index === -1) throw new SetupError('invalid', `This project does not have the step "${step}".`)
    if (session.running !== null)
      throw new SetupError('conflict', 'Another step of this project is running; wait for it.')
    const missing = steps.slice(0, index).filter((earlier) => earlier !== 'schedule' && !session.runs.get(earlier)?.ok)
    if (missing.length > 0) throw new SetupError('conflict', `Finish the earlier steps first (${missing.join(', ')}).`)
    session.running = step
    try {
      session.runs.set(step, await this.execute(session, step, input))
    } finally {
      session.running = null
    }
    return this.viewOf(session)
  }

  private session(id: string): Session {
    const session = this.sessions.get(id)
    if (!session) throw new SetupError('not_found', 'No such setup; start again from the Projects page.')
    return session
  }

  private viewOf(session: Session): SetupSession {
    return {
      ...session.view,
      runs: session.view.steps.flatMap((step) => {
        const run = session.runs.get(step)
        return run ? [run] : []
      }),
      running: session.running,
    }
  }

  private project(session: Session): RatchetProject {
    return {
      id: session.view.projectId,
      repo: session.view.path,
      stateDir: session.view.stateDir,
      mode: 'operate',
      cacheHome: this.options.cacheHomeFor(session.view.path),
    }
  }

  /** A file of the server's own for a `--file` option. */
  private draft(session: Session, name: string, content: string): string {
    const dir = join(this.options.dataDir, 'setup', session.view.id)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, name)
    writeFileSync(file, content, { mode: 0o600 })
    return file
  }

  private async ratchet(session: Session, step: SetupStep, call: RatchetCall): Promise<SetupRun> {
    const project = this.project(session)
    const run = await this.options.cli.run(project, call)
    const { argv, ...result } = run
    const checks = step === 'doctor' ? doctorChecks(result.document) : null
    return {
      step,
      ok: result.outcome === 'ok',
      command: ['ratchet', ...shown(argv)],
      at: this.now().toISOString(),
      result,
      checks,
    }
  }

  private async execute<S extends SetupStep>(session: Session, step: S, input: SetupStepInput<S>): Promise<SetupRun> {
    const at = () => this.now().toISOString()
    switch (step) {
      case 'repository': {
        const folder = session.view.path
        mkdirSync(folder, { recursive: true })
        const env = gitEnv(this.env)
        const init = ['git', 'init', '--quiet', '--initial-branch=main']
        const commit = ['git', 'commit', '--quiet', '--allow-empty', '--message=Start the project']
        let result = await runProgram(init, folder, env)
        if (result.outcome === 'ok') result = await runProgram(commit, folder, env)
        return {
          step,
          ok: result.outcome === 'ok',
          command: [...init, '&&', ...commit],
          at: at(),
          result,
          checks: null,
        }
      }
      case 'init': {
        const { mainBranch } = input as SetupStepInput<'init'>
        return this.ratchet(session, step, {
          command: ['init'],
          options: { main: mainBranch },
          wait: LOCK_WAIT_SECONDS,
        })
      }
      case 'goal': {
        const goal = input as SetupStepInput<'goal'>
        // Every agent reads the goal (or, in discovery, the brief): the rule the catalogue's goal.set applies.
        const words = goal.kind === 'discovery' ? goal.brief : goal.text
        const named = trespassSpans(words, { repo: session.view.path, stateDir: session.view.stateDir })
        if (named.length > 0) {
          const span = named[0] as (typeof named)[number]
          const what = span.label.startsWith('the ') ? `${span.label} (${span.found})` : `"${span.found}"`
          return {
            step,
            ok: false,
            command: ['ratchet', ...(goal.kind === 'discovery' ? ['discovery', 'start'] : ['goal', 'set'])],
            at: at(),
            result: refused(
              'trespass',
              `The ${goal.kind === 'discovery' ? 'brief' : 'goal'} names ${what}. An agent that repeats it is stopped at once; describe it another way.`,
            ),
            checks: null,
          }
        }
        if (goal.kind === 'discovery') {
          const file = this.draft(session, 'brief.md', `${goal.brief.trimEnd()}\n`)
          return this.ratchet(session, step, {
            command: ['discovery', 'start'],
            options: { file },
            wait: LOCK_WAIT_SECONDS,
          })
        }
        if (!session.view.canSetGoal) {
          return {
            step,
            ok: false,
            command: ['ratchet', 'goal', 'set'],
            at: at(),
            result: refused(
              'missing_capability',
              'This Ratchet cannot set a goal from the interface (it lacks "goal set"). Start discovery from a brief instead.',
            ),
            checks: null,
          }
        }
        const file = this.draft(session, 'goal.md', `${goal.text.trimEnd()}\n`)
        return this.ratchet(session, step, {
          command: ['goal', 'set'],
          options: { file, approve: true },
          wait: LOCK_WAIT_SECONDS,
        })
      }
      case 'configure': {
        const shownConfig = await this.options.cli.run(this.project(session), { command: ['config', 'show'] })
        if (shownConfig.outcome !== 'ok') {
          const { argv, ...result } = shownConfig
          return { step, ok: false, command: ['ratchet', ...shown(argv)], at: at(), result, checks: null }
        }
        const written = (shownConfig.document as { value?: unknown } | null)?.value
        const draft = this.draft(
          session,
          'config.json',
          `${JSON.stringify(configured(written, input as SetupStepInput<'configure'>), null, 2)}\n`,
        )
        return this.ratchet(session, step, { command: ['config', 'set'], options: { file: draft } })
      }
      case 'doctor':
        return this.ratchet(session, step, { command: ['doctor'], wait: LOCK_WAIT_SECONDS })
      case 'schedule': {
        const problem = this.scheduleProblem(session)
        if (problem !== null) {
          return {
            step,
            ok: false,
            command: ['ratchet', 'timer', 'install'],
            at: at(),
            result: refused('sandbox', problem),
            checks: null,
          }
        }
        const { intervalSec } = input as SetupStepInput<'schedule'>
        return this.ratchet(session, step, { command: ['timer', 'install'], options: { interval: intervalSec } })
      }
      default:
        throw new SetupError('invalid', `Unknown step ${String(step)}.`)
    }
  }

  /** A sandbox gets a schedule only in a systemd directory of its own, never the user's (rule 3, ruling 2). */
  private scheduleProblem(session: Session): string | null {
    const cache = this.options.cacheHomeFor(session.view.path)
    if (cache === null) return null
    const sandbox = realpathSync(dirname(session.view.path))
    const config = ratchetEnv(this.env, cache).XDG_CONFIG_HOME
    if (config !== undefined && within(sandbox, resolve(config))) return null
    return 'This is a test sandbox: its schedule is installed only into a systemd folder inside the sandbox, and none is set.'
  }
}

/** The argv as shown: Ratchet's own `--repo`, `--state` and `--json` left out, the rest as passed. */
function shown(argv: readonly string[]): string[] {
  return argv.filter((word) => !/^--(repo|state)=/.test(word) && word !== '--json')
}

function doctorChecks(document: unknown): DoctorCheck[] | null {
  const checks = (document as { checks?: unknown } | null)?.checks
  if (!Array.isArray(checks)) return null
  return checks.flatMap((check) => {
    const parsed = v.safeParse(DoctorCheckSchema, check)
    return parsed.success ? [parsed.output] : []
  })
}
