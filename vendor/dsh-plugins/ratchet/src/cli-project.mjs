/** Initialize a project, pin its goal and run product discovery. */
import { relative, resolve, sep } from 'node:path'
import { actorFields, humanAction, open, refuseAgent, usage } from './cli-common.mjs'
import { locked } from './cli-lock.mjs'
import { initConfig, loadConfig } from './config.mjs'
import { createContext, locateProject } from './context.mjs'
import { draftDiscovery, presentElement } from './discovery-runner.mjs'
import {
  answerDiscovery, approveDiscovery, decideElement, discoveryText, discoveryView, proposeDiscovery,
  startDiscovery,
} from './discovery.mjs'
import { EXIT, RatchetError, isRatchetError } from './errors.mjs'
import { exists, isFile, readFileLimited, readJsonIfExists, readTextIfExists, sha256, writeAtomic } from './fsx.mjs'
import { goalStatus, keepApprovedCopy } from './goal.mjs'
import { integrationRef } from './ledger.mjs'
import { assertWorkRoot, configFile } from './paths.mjs'
import { presetBlock } from './presets.mjs'
import { isObject } from './records.mjs'
import { loadState, updateState } from './state.mjs'

/** The line that marks the goal template; `goal approve` refuses a goal that still carries it. */
export const GOAL_TEMPLATE_MARKER = '<!-- ratchet goal template'

/** What `ratchet init` writes as `GOAL.md`. */
export const GOAL_TEMPLATE = `${GOAL_TEMPLATE_MARKER}: replace this whole file with your goal, then run "ratchet goal approve". -->
# Goal

Say in a few sentences what this project should achieve. Every worker reads this file, whole, in every brief.

## Success criteria

- What must be true when the goal is met, as statements a command can check.

## Constraints

- What no task may change, and the rules every task must respect.

## Non-goals

- What is out of scope.
`

const MAX_GOAL_BYTES = 4 * 1024 * 1024

/**
 * The entry `ratchet init` adds to `.git/info/exclude` for a state directory, or null when the state
 * directory is outside the working tree.
 * @param {object} ctx
 * @returns {string | null}
 */
function excludeEntry(ctx) {
  const rel = relative(ctx.repo, ctx.stateDir)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || resolve(ctx.repo, rel) !== ctx.stateDir) return null
  const posix = rel.split(sep).join('/')
  return posix.includes('/') ? `/${posix}/` : `${posix}/`
}

/**
 * Add the state directory to `.git/info/exclude` unless it is listed already. No tracked file is touched.
 * @param {object} ctx
 * @returns {Promise<boolean>} whether the file was changed
 */
async function addExclude(ctx) {
  const entry = excludeEntry(ctx)
  if (entry === null) return false
  const file = await ctx.git.gitPath('info/exclude')
  const text = readTextIfExists(file) ?? ''
  if (text.split('\n').some((line) => line.trim() === entry)) return false
  writeAtomic(file, `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${entry}\n`)
  return true
}

/** `ratchet init [--main <branch>] [--preset <name>]`: idempotent. A preset is merged into a new config.json only. */
export async function cmdInit(cli) {
  const preset = cli.options.preset ?? null
  // NX-23: an unknown preset is refused before anything is looked at or created.
  if (preset !== null) presetBlock(preset)
  const located = await locateProject({ repo: cli.repo ?? undefined, state: cli.state, env: cli.env, cwd: cli.cwd })
  const file = configFile(located.stateDir)
  const fresh = !isFile(file)
  const config = fresh ? initConfig({ mainBranch: cli.options.main ?? 'main', preset, authorization: cli.options.authorization ?? 'project' }) : loadConfig(file)
  const ctx = createContext({ repo: located.repo, stateDir: located.stateDir, config, env: cli.env, log: cli.log })
  assertWorkRoot({ repo: ctx.repo, stateDir: ctx.stateDir, workRoot: ctx.workRoot })
  if (!fresh && cli.options.main !== undefined && cli.options.main !== ctx.config.mainBranch) {
    ctx.log('info', `the project is already initialised with mainBranch "${ctx.config.mainBranch}"; --main ${cli.options.main} is ignored (edit config.json, then run "ratchet trust")`)
  }
  if (!fresh && preset !== null) {
    ctx.log('info', `the project is already initialised; --preset ${preset} is ignored ("ratchet config preset ${preset}" merges it into config.json)`)
  }
  const applied = fresh && preset !== null ? { preset } : {}
  const main = ctx.config.mainBranch
  const tip = await ctx.git.resolveRef(`refs/heads/${main}`)
  if (tip === null) {
    throw new RatchetError('E_PRECONDITION_NO_MAIN', `the branch ${main} does not exist in ${ctx.repo}; commit something on it first, or name your main branch with --main <branch>`, { branch: main })
  }
  const ref = integrationRef(ctx.config)

  return locked(cli, ctx, { verify: !fresh }, async () => {
    const state = loadState(ctx)
    const existing = await ctx.git.resolveRef(ref)
    if (existing === null && state.integration !== null) {
      throw new RatchetError(
        'E_PRECONDITION_INTEGRATION_MISSING',
        `the integration branch ${ctx.config.integrationBranch} is gone, but the state records it at ${state.integration}; init never moves it. Restore it with: git branch ${ctx.config.integrationBranch} ${state.integration}`,
        { branch: ctx.config.integrationBranch, expected: state.integration },
      )
    }
    const created = []
    if (fresh) {
      ctx.integrity.writeJson(ctx.paths.config(), config)
      created.push('config.json')
    }
    if (!exists(ctx.paths.goal())) {
      writeAtomic(ctx.paths.goal(), GOAL_TEMPLATE)
      created.push('GOAL.md')
    }
    if (await addExclude(ctx)) created.push('.git/info/exclude')
    let integration = existing
    if (integration === null) {
      const made = await ctx.git.updateRef(ref, tip, null, { message: `ratchet: init at ${main}` })
      // Another process created it meanwhile: the branch is where that process put it.
      integration = made.ok ? tip : made.actual
      if (made.ok) created.push(ctx.config.integrationBranch)
    }
    if (state.integration === null && integration !== null) {
      updateState(ctx, (stored) => {
        if (stored.integration === null) stored.integration = integration
      })
      created.push('state.json')
    }
    if (created.length > 0) humanAction(cli, ctx, { action: 'init', created, ...applied })
    cli.print(
      { repo: ctx.repo, stateDir: ctx.stateDir, authorization: ctx.config.authorization.mode, mainBranch: main, integrationBranch: ctx.config.integrationBranch, integration, created, ...applied },
      created.length === 0
        ? [`already initialised: ${ctx.stateDir} (nothing changed)`]
        : [
            `initialised ${ctx.stateDir}`,
            `created: ${created.join(', ')}`,
            `authorization: ${ctx.config.authorization.mode} (recorded for this project's production run)`,
            ...(applied.preset === undefined ? [] : [`config.json has the preset ${applied.preset} ("ratchet config preset ${applied.preset} --print" shows it)`]),
            `integration branch ${ctx.config.integrationBranch} is at ${integration}`,
            'next: write GOAL.md and run "ratchet goal approve"; set project.protected, project.regression, runners and roles.worker in config.json, then "ratchet trust" and "ratchet doctor"',
          ],
    )
    return EXIT.OK
  })
}

/**
 * Whether a goal text is still the template `ratchet init` wrote.
 * @param {string} text
 * @returns {boolean}
 */
export function isGoalTemplate(text) {
  return text.includes(GOAL_TEMPLATE_MARKER) || text.trim() === GOAL_TEMPLATE.trim()
}

/**
 * Read a goal file and check it as `goal approve` does: a regular file, not empty, not the template, at most
 * `brief.goalMaxChars` characters.
 * @param {string} file
 * @param {number} limit
 * @param {string} name how the messages call the file
 * @returns {{ data: Buffer, text: string }}
 */
function readGoalText(file, limit, name) {
  let read
  try {
    read = readFileLimited(file, MAX_GOAL_BYTES)
  } catch (error) {
    if (!isRatchetError(error, 'E_FILE_NOT_REGULAR')) throw error
    throw new RatchetError('E_USAGE_GOAL', `${file} is not a regular file`, { file })
  }
  if (read === null) throw new RatchetError('E_USAGE_GOAL', `there is no goal to approve: ${file} does not exist`, { file })
  if (read.truncated) throw new RatchetError('E_USAGE_GOAL', `${name} is far longer than brief.goalMaxChars (${limit} characters); shorten it: the goal goes whole into every brief`, { file })
  const text = read.data.toString('utf8')
  if (text.trim() === '') throw new RatchetError('E_USAGE_GOAL', `${name} is empty: write the goal first`, { file })
  if (isGoalTemplate(text)) throw new RatchetError('E_USAGE_GOAL', `${name} is still the template "ratchet init" wrote: replace it with your goal (and remove the line starting "${GOAL_TEMPLATE_MARKER}")`, { file })
  if (text.length > limit) {
    throw new RatchetError('E_USAGE_GOAL', `${name} is ${text.length} characters, more than brief.goalMaxChars (${limit}); shorten it: the goal goes whole into every brief and is never truncated`, { file, chars: text.length, limit })
  }
  return { data: read.data, text }
}

/**
 * Pin GOAL.md's bytes as the approved goal; call with the lock held.
 * @returns {{ sha256: string, approvedAt: string | null, changed: boolean }}
 */
function pinGoal(cli, ctx, data) {
  const digest = sha256(data)
  let previous = null
  try {
    previous = readJsonIfExists(ctx.paths.goalLock(), null)
  } catch (error) {
    if (!isRatchetError(error, 'E_JSON_INVALID')) throw error
  }
  if (isObject(previous) && previous.sha256 === digest) return { sha256: digest, approvedAt: previous.approvedAt ?? null, changed: false }
  const lock = { sha256: digest, approvedAt: ctx.clock.iso() }
  ctx.integrity.writeJson(ctx.paths.goalLock(), lock)
  // Section 6.1 step 3: a later edit of GOAL.md leaves work running under this text.
  keepApprovedCopy(ctx, data)
  // A new goal has not been checked and is not met (section 9.3, hold goal-met).
  updateState(ctx, (state) => {
    state.goalMet = null
    state.goalCheckedCommit = null
  })
  humanAction(cli, ctx, { action: 'goal.approve', sha256: digest })
  return { ...lock, changed: true }
}

/** `ratchet goal approve`: pin the hash of GOAL.md. */
export async function cmdGoalApprove(cli) {
  const ctx = await open(cli)
  refuseAgent(cli, ctx, 'goal approve')
  const { data, text } = readGoalText(ctx.paths.goal(), ctx.config.brief.goalMaxChars, 'GOAL.md')
  return locked(cli, ctx, {}, () => {
    const pinned = pinGoal(cli, ctx, data)
    cli.print(pinned, [pinned.changed ? `approved GOAL.md (${text.length} characters, sha256 ${pinned.sha256})` : `GOAL.md is already approved (sha256 ${pinned.sha256})`])
    return EXIT.OK
  })
}

/**
 * `ratchet goal set --file PATH [--approve]` (CORE-5): write GOAL.md from a file through the command line,
 * so no client writes inside the state directory; with `--approve`, also pin it. Same rules as
 * `goal approve`; takes the lock.
 */
export async function cmdGoalSet(cli) {
  if (typeof cli.options.file !== 'string' || cli.options.file === '') throw usage('goal set needs --file PATH')
  const ctx = await open(cli)
  const approve = cli.options.approve === true
  if (approve) refuseAgent(cli, ctx, 'goal set --approve')
  const source = resolve(cli.cwd ?? process.cwd(), cli.options.file)
  const { data, text } = readGoalText(source, ctx.config.brief.goalMaxChars, `the goal in ${cli.options.file}`)
  return locked(cli, ctx, {}, () => {
    const before = readTextIfExists(ctx.paths.goal())
    const changed = before !== text
    if (changed) writeAtomic(ctx.paths.goal(), text)
    humanAction(cli, ctx, { action: 'goal.set', sha256: sha256(data), chars: text.length, approve })
    const pinned = approve ? pinGoal(cli, ctx, data) : null
    cli.print(
      { file: ctx.paths.goal(), sha256: sha256(data), chars: text.length, changed, approved: pinned },
      [
        `${changed ? 'wrote' : 'kept'} GOAL.md (${text.length} characters, sha256 ${sha256(data)})`,
        pinned === null ? 'not approved yet: run "ratchet goal approve" to pin it' : pinned.changed ? 'approved it' : 'it was already the approved goal',
      ],
    )
    return EXIT.OK
  })
}

/** `ratchet plan`: run the planner now. */
function discoveryInput(cli, path) {
  try {
    const file = resolve(cli.cwd ?? process.cwd(), path)
    const read = readFileLimited(file, 1024 * 1024)
    if (read.truncated) throw usage('discovery input exceeds 1 MiB')
    const value = JSON.parse(read.data.toString('utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw usage('discovery input must be a JSON object')
    return value
  } catch (error) {
    if (isRatchetError(error)) throw error
    throw usage('cannot read discovery JSON: ' + String(error.message).slice(0, 300))
  }
}

export async function cmdDiscovery(cli) {
  const ctx = await open(cli)
  const action = cli.command.split(' ')[1]
  const show = () => { cli.printDocument(discoveryView(ctx), [discoveryText(ctx)]); return EXIT.OK }
  if (action === 'show') return show()
  // Section 11.2: the client's decisions say who recorded them.
  const who = actorFields(cli)
  return locked(cli, ctx, { stoppable: ['propose', 'present'].includes(action) }, async (signal) => {
    if (action === 'start') {
      const brief = cli.options.file ? readFileLimited(resolve(cli.cwd ?? process.cwd(), cli.options.file), 65536) : null
      if (brief?.truncated) throw usage('brief exceeds 64 KiB')
      startDiscovery(ctx, brief ? brief.data.toString('utf8') : undefined, who)
    } else if (action === 'answer') answerDiscovery(ctx, cli.args[0], cli.args[1], who)
    else if (action === 'import') {
      const value = discoveryInput(cli, cli.args[0])
      proposeDiscovery(ctx, Object.hasOwn(value, 'draft') ? value.draft : value, value.questions ?? [], who)
    } else if (action === 'propose') {
      const result = await draftDiscovery(ctx, { signal })
      if (result.state !== 'ok') { cli.print({ state: result.state, detail: result.detail }, [result.detail]); return EXIT.NO }
    } else if (action === 'approve') approveDiscovery(ctx, cli.options.revision, cli.options.confirm, who)
    else if (action === 'present') {
      if (!cli.options.file) throw usage('present requires --file manifest.json')
      const result = await presentElement(ctx, cli.args[0], discoveryInput(cli, cli.options.file), { signal })
      show()
      return result.technicalPassed ? EXIT.OK : EXIT.NO
    } else if (action === 'accept' || action === 'feedback') {
      const criteria = (cli.options.criterion ?? []).map(Number)
      decideElement(ctx, cli.args[0], cli.options.presentation, { accept: action === 'accept', feedback: cli.options.feedback, criteria }, who)
    }
    return show()
  })
}

/**
 * `ratchet goal show`: the approved goal and an edited GOAL.md waiting for approval (section 11.3); takes
 * no lock.
 */
export async function cmdGoalShow(cli) {
  const ctx = await open(cli)
  const status = goalStatus(ctx)
  let approvedAt = null
  try {
    approvedAt = readJsonIfExists(ctx.paths.goalLock(), null)?.approvedAt ?? null
  } catch (error) {
    if (!isRatchetError(error, 'E_JSON_INVALID')) throw error
  }
  const current = readTextIfExists(ctx.paths.goal())
  const approved = status.text === null ? null : { text: status.text, sha256: status.sha256, approvedAt: typeof approvedAt === 'string' ? approvedAt : null }
  const pending = current !== null && current !== status.text ? { text: current, sha256: sha256(current) } : null
  cli.print({ state: status.state, approved, pending, reason: status.reason }, [
    ...(approved === null ? ['no approved goal'] : [`approved${approved.approvedAt === null ? '' : ` ${approved.approvedAt}`}:`, approved.text.trimEnd()]),
    ...(pending === null ? [] : ['', 'GOAL.md was edited and waits for "ratchet goal approve":', pending.text.trimEnd()]),
    ...(status.reason === '' ? [] : ['', status.reason]),
  ])
  return EXIT.OK
}
