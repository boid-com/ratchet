/**
 * A throwaway ratchet project for unit tests of the ledger and the gates: a git repository with one
 * commit, a state directory, a work root outside the repository, an integration branch at the first
 * commit, and the context (`ctx`) the modules take. Everything lives in one temporary directory whose
 * path contains a space.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { initConfig } from '../../src/config.mjs'
import { createContext } from '../../src/context.mjs'
import { createTask, integrationRef, loadTask, transitionTask } from '../../src/ledger.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { personEnv } from './kit.mjs'

const created = []

/** Remove every temporary directory made here. Call from `after()`. */
export function cleanup() {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
}

/** The environment of the human's own git: nothing inherited that could point git elsewhere. */
const HUMAN_ENV = (() => {
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (name.startsWith('GIT_') || (name.startsWith('RATCHET_') && name !== 'RATCHET_UNIT_PREFIX')) delete env[name]
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'Test Human',
    GIT_AUTHOR_EMAIL: 'human@example.invalid',
    GIT_COMMITTER_NAME: 'Test Human',
    GIT_COMMITTER_EMAIL: 'human@example.invalid',
  }
})()

/** The environment the context is built with: a person's (`personEnv`), without git and ratchet variables. */
export function cleanEnv(extra = {}) {
  const env = personEnv()
  for (const name of Object.keys(env)) {
    if (name.startsWith('GIT_') || (name.startsWith('RATCHET_') && name !== 'RATCHET_UNIT_PREFIX')) delete env[name]
  }
  return { ...env, ...extra }
}

function deepMerge(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base !== null && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(extra)) out[key] = deepMerge(out[key], value)
  return out
}

/** Files of the default project: one source file and one protected check script. */
export const FILES = {
  'src/value.txt': 'old\n',
  'test/check.sh': 'if grep -q "^new$" src/value.txt; then exit 0; fi\necho "CHECK-FAILED value=$(cat src/value.txt)"\nexit 1\n',
}

/** The check of the default project: fails until src/value.txt holds the line `new`. */
export const CHECK = 'sh test/check.sh'

/**
 * Make a project.
 * @param {{ files?: Record<string, string>, config?: object, env?: Record<string, string> }} [options]
 *   `config` is merged over `initConfig()` with `project.protected: ["test/**"]`
 */
export async function makeProject({ files = FILES, config = {}, env = {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet unit ')))
  created.push(root)
  const repo = join(root, 'project repo')
  mkdirSync(repo)
  const human = (args, { allowFail = false, cwd = repo } = {}) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: HUMAN_ENV })
    if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} failed (${r.status}) in ${cwd}\n${r.stderr}`)
    return r.stdout.replace(/\n$/, '')
  }
  const write = (rel, content, dir = repo) => {
    const file = join(dir, rel)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    return file
  }
  human(['init', '-q', '-b', 'main'])
  // As `ratchet init` does: the state directory is excluded without touching a tracked file.
  mkdirSync(join(repo, '.git', 'info'), { recursive: true })
  writeFileSync(join(repo, '.git', 'info', 'exclude'), '.ratchet/\n')
  for (const [rel, content] of Object.entries(files)) write(rel, content)
  human(['add', '-A'])
  human(['commit', '-q', '--allow-empty', '-m', 'initial'])
  const head = human(['rev-parse', 'HEAD'])
  const base = {
    worktreeRoot: join(root, 'work root'),
    project: { protected: ['test/**'] },
    monitor: { killGraceSeconds: 1 },
  }
  const ctx = createContext({
    repo,
    stateDir: join(repo, '.ratchet'),
    config: deepMerge(deepMerge(initConfig({ authorization: 'human' }), base), config),
    env: cleanEnv(env),
    log: () => {},
  })
  await ctx.git.updateRef(integrationRef(ctx.config), head, null)
  saveState(ctx, { ...loadState(ctx), integration: head })

  const project = {
    root,
    repo,
    ctx,
    head,
    /** Run the human's git in the repository; returns trimmed stdout. */
    git: (...args) => human(args),
    tryGit: (...args) => human(args, { allowFail: true }),
    write,
    /** Commit the human's working tree on the current branch; returns the commit id. */
    commit(message = 'change') {
      human(['add', '-A'])
      human(['commit', '-q', '--allow-empty', '-m', message])
      return human(['rev-parse', 'HEAD'])
    },
    rev: (ref) => {
      const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repo, encoding: 'utf8', env: HUMAN_ENV })
      return r.status === 0 ? r.stdout.trim() : null
    },
    show: (ref, rel) => {
      const r = spawnSync('git', ['show', `${ref}:${rel}`], { cwd: repo, encoding: 'utf8', env: HUMAN_ENV })
      return r.status === 0 ? r.stdout : null
    },
    treeOf: (ref) => human(['rev-parse', `${ref}^{tree}`]),
    state: () => loadState(ctx),
    journal: (type) => ctx.journal.read().filter((event) => type === undefined || event.type === type),
    readState: (...parts) => JSON.parse(readFileSync(join(ctx.stateDir, ...parts), 'utf8')),
    /**
     * Store a task and put it in the given status without running the contract gate.
     * @returns {object} the stored record
     */
    task(partial = {}, { status = 'ready' } = {}) {
      const input = { title: 'a task', goal: 'make the check pass', check: { cmd: CHECK, timeoutSec: 30 }, ...partial }
      const { task } = createTask(ctx, input)
      if (status === 'proposed') return task
      if (status === 'ready') return transitionTask(ctx, task.id, 'ready', { reason: 'test' })
      if (status === 'running') {
        transitionTask(ctx, task.id, 'ready', { reason: 'test' })
        return transitionTask(ctx, task.id, 'running', { reason: 'test', lease: { lockToken: 'test-token', attempt: 1, startedAt: ctx.clock.iso() } })
      }
      throw new Error(`unit-project: status ${status} is not supported here`)
    },
    reload: (id) => loadTask(ctx, id),
    /**
     * A worker's directory: a scratch repository of `commit`, changed by `edit(dir)`.
     * @returns {Promise<string>} the directory
     */
    async workdir(commit, edit = () => {}, { taskId = 'T0001', attempt = 1 } = {}) {
      const dir = ctx.paths.scratch({ taskId, attempt, purpose: 'worker' })
      await ctx.git.materialize({ commit, dir })
      await edit(dir)
      return dir
    },
  }
  return project
}
