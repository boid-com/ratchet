/**
 * Batched regression (DESIGN.md section 7.10): with `project.regression.schedule: "batched"` the full
 * suite does not run in every done gate; it runs on the accepted work about once an hour or after a few
 * accepted tasks, and when it fails, the change that broke it is found and taken back out.
 *
 * - `batchDue` says whether a batched run is due (tick step 6 counts it as work; step 12a runs it).
 * - `runBatch` is one run: measure the integration tip; when the suite fails there, bisect the
 *   integration commits since the last commit it passed on (`green`), find the task whose integration
 *   broke it, build a revert commit on the tip without a checkout, measure that, and advance integration
 *   to it inside the integration lock (`integrate.advanceRevert`), returning the task to `ready` with
 *   feedback that names the failing tests. When nothing can be reverted the `baseline` hold rules apply as
 *   before, with one `infra` escalation carrying the output.
 * - `dispatchBaseline` is the baseline tick step 7 and the dispatch loop ask for: under the batched
 *   schedule none is measured for a new tip, except while the line is known to be red.
 *
 * Measurements go through `regression.ensureBaseline`: cached by commit in `state.baselines` and shared by
 * concurrent callers. Nothing here checks anything out in the project repository.
 */
import { reachableAcceptances } from './acceptance-history.mjs'
import { isObject } from './records.mjs'
import { join } from 'node:path'
import { withActivity } from './activity.mjs'
import { mergeTreeAppending } from './append-only.mjs'
import { RatchetError, isRatchetError } from './errors.mjs'
import { sha256 } from './fsx.mjs'
import { listEscalations, notify, openEscalation, openEscalations, resolveEscalation } from './escalations.mjs'
import { protectedFilesOnly, treeEntriesAt } from './contract.mjs'
import { advanceRevert } from './integrate.mjs'
import { FOREIGN_REF_PREFIX, foreignRef, integrationRef, loadTask, loadTasks } from './ledger.mjs'
import { addNote } from './notes.mjs'
import { serialized } from './pipeline.mjs'
import { flakyOn, recordFlaky } from './flaky.mjs'
import { cachedBaseline, changeState, ensureBaseline, judgeSuite, recordBaseline, regressionDeferred } from './regression.mjs'
import { loadState } from './state.mjs'
import { noteSelectionMiss } from './selection-miss.mjs'
import { REGRESSION_SUITE } from './test-ids.mjs'

const MINUTE_MS = 60_000

/** How many test names the feedback and the escalation list before "and N more". */
const MAX_NAMED_TESTS = 20

/** A failure can be reused only when its complete diagnostics and execution inputs match. */
export function diagnosedFailureFingerprint(config, entry, environment = process.env) {
  if (entry?.state !== 'fail' || entry.format !== 'tap' || entry.run !== 'fail' ||
      typeof entry.outputSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.outputSha256) ||
      typeof entry.failureDiagnostics !== 'string' || !/^[a-f0-9]{64}$/.test(entry.failureDiagnostics) ||
      !isObject(entry.failed) || Object.keys(entry.failed).length === 0) return null
  return sha256(JSON.stringify({
    diagnostics: entry.failureDiagnostics,
    key: entry.key,
    exitCode: entry.exitCode,
    failed: Object.entries(entry.failed).sort(([a], [b]) => a.localeCompare(b)),
    passed: isObject(entry.passed) ? Object.entries(entry.passed).sort(([a], [b]) => a.localeCompare(b)) : null,
    setup: config.project.setup,
    regression: config.project.regression,
    protected: config.project.protected,
    execution: config.execution,
    checks: config.checks,
    limits: config.limits,
    environment: Object.entries(environment).sort(([a], [b]) => a.localeCompare(b)),
  }))
}

/** A matching named failure is not enough to attribute a different tree to an earlier diagnosis. */
export async function repeatsDiagnosis(run, entry) {
  const { ctx, before, tip } = run
  const diagnosis = before.failing?.diagnosis
  if (before.failing?.held === true) return false
  if (!isObject(diagnosis) || diagnosis.green !== before.green || typeof diagnosis.fingerprint !== 'string' ||
      typeof diagnosis.escalationId !== 'string') return false
  if (!openEscalations(ctx).some((open) => open.id === diagnosis.escalationId && isObject(open.context) && open.context.hold === 'baseline')) return false
  if (diagnosedFailureFingerprint(ctx.config, entry, ctx.env) !== diagnosis.fingerprint) return false
  if (typeof before.failing.tip !== 'string' || await ctx.git.resolveCommit(before.failing.tip) === null) return false
  return (await ctx.git.treeOf(before.failing.tip)) === (await ctx.git.treeOf(tip))
}

/**
 * The `batch` record of a state document (section 5.3), or the record of a project on which no batched
 * run has run yet.
 * @param {object} state
 * @returns {{ green: string | null, at: string | null, acceptedSince: number, failing: { tip: string, at: string, held?: boolean } | null, runs: number }}
 */
export function batchOf(state) {
  const stored = isObject(state?.batch) ? state.batch : {}
  return {
    green: typeof stored.green === 'string' ? stored.green : null,
    at: typeof stored.at === 'string' ? stored.at : null,
    acceptedSince: Number.isInteger(stored.acceptedSince) ? stored.acceptedSince : 0,
    failing: isObject(stored.failing) ? stored.failing : null,
    runs: Number.isInteger(stored.runs) ? stored.runs : 0,
  }
}

/**
 * Whether a batched run is due (section 7.10, "Due"): the batched schedule with a regression command, an
 * integration tip that differs from `green`, and one of: no `green` yet; `batch.minutes` passed since
 * `at`; `batch.accepted` tasks accepted since; or, while the last run left the suite failing, a tip other
 * than the failing one, or the failing tip measured again since. Reads only.
 * @param {object} ctx
 * @param {{ state: object }} options
 * @returns {boolean}
 */
export function batchDue(ctx, { state }) {
  if (!regressionDeferred(ctx.config)) return false
  const tip = state.integration
  if (typeof tip !== 'string') return false
  const batch = batchOf(state)
  if (tip === batch.green) return false
  if (batch.failing !== null) {
    if (batch.failing.tip !== tip) return true
    const entry = cachedBaseline(state, tip, ctx.config)
    return entry !== null && Date.parse(entry.at) > Date.parse(batch.failing.at)
  }
  if (batch.green === null || batch.at === null) return true
  const { minutes, accepted } = ctx.config.project.regression.batch
  if (accepted > 0 && batch.acceptedSince >= accepted) return true
  return minutes > 0 && ctx.clock.now().getTime() - Date.parse(batch.at) >= minutes * MINUTE_MS
}

/**
 * The baseline tick step 7 and the dispatch loop need before an attempt starts on a tip (section 6.1).
 * Under `"every-attempt"` it is `ensureBaseline`. Under `"batched"` nothing is measured, except while the
 * line is known to be red (`batch.failing`, or the `baseline` hold): then the tip is measured as before,
 * so the `baseline` hold works as it always did (section 7.10, "What is not run").
 *
 * @param {object} ctx
 * @param {{ commit: string, state?: object | null, remeasure?: 'never' | 'unacceptable' | 'always', signal?: AbortSignal | null }} options
 * @returns {Promise<object>} as `ensureBaseline`; with nothing measured: `{ configured: false, entry: null,
 *   acceptable: true, tail: '', fresh: false, deferred: true }`
 */
export async function dispatchBaseline(ctx, { commit, state = null, remeasure = 'never', signal = null }) {
  if (!regressionDeferred(ctx.config)) return ensureBaseline(ctx, { commit, state, remeasure, signal })
  const current = state ?? loadState(ctx)
  const red = batchOf(current).failing !== null || current.holds.some((hold) => hold.kind === 'baseline')
  if (red) return ensureBaseline(ctx, { commit, state, remeasure, signal })
  return { configured: false, entry: null, acceptable: true, tail: '', fresh: false, deferred: true }
}

/**
 * The commits on `tip`'s first-parent chain down to `green` (without it), oldest first, or null when
 * `green` is not on that chain.
 * @param {object} ctx
 * @param {string} tip
 * @param {string} green
 * @returns {Promise<string[] | null>}
 */
async function firstParentChain(ctx, tip, green) {
  if (tip === green) return []
  const listed = (await ctx.git.ok(['rev-list', '--first-parent', tip, `^${green}`], { heavy: true })).split('\n').filter(Boolean)
  if (listed.length === 0) return null
  const oldest = listed.at(-1)
  const parent = (await ctx.git.run(['rev-parse', '--verify', '--quiet', `${oldest}^1`])).stdout.trim()
  return parent === green ? listed.reverse() : null
}

/**
 * What the ledger and the journal know about the commits the integration branch pointed at: the task
 * whose integration produced each one (its `accepted.commit`, else the `integrate.result` that names
 * it), and the other tips (syncs, earlier reverts, ratchet's own test fixes, section 7.9, and the commits a
 * person or a sync accepted onto the branch, FLOW.md F15.2, with who accepted them in `acceptedBy`).
 * @param {object} ctx
 * @returns {{ taskOf: Map<string, string>, others: Set<string>, acceptedBy: Map<string, { by: string, at: string }>,
 *   reverts: Set<string>, testFixes: Map<string, { taskId: string, n: number }> }}
 */
export function knownTips(ctx) {
  const taskOf = new Map()
  const others = new Set()
  const acceptedBy = new Map()
  const reverts = new Set()
  const testFixes = new Map()
  for (const event of ctx.journal.read()) {
    if (event.type === 'integrate.result' && typeof event.to === 'string' && typeof event.taskId === 'string') taskOf.set(event.to, event.taskId)
    if (event.type === 'sync.result' && event.result === 'advanced' && typeof event.to === 'string') others.add(event.to)
    if (event.type === 'batch.result' && typeof event.revert === 'string') {
      others.add(event.revert)
      reverts.add(event.revert)
    }
    // Section 7.9: a reviewed test fix moves the integration branch to a commit of its own (`commit` is null
    // when only the task's contract changed). It is ratchet's work, not work no task made.
    if (event.type === 'testfix.applied' && typeof event.commit === 'string' && typeof event.taskId === 'string') {
      others.add(event.commit)
      testFixes.set(event.commit, { taskId: event.taskId, n: event.n })
    }
    if (event.type === 'integration.accepted' && Array.isArray(event.commits)) {
      for (const commit of event.commits) {
        if (typeof commit !== 'string') continue
        others.add(commit)
        acceptedBy.set(commit, { by: String(event.by ?? 'unknown'), at: event.ts })
      }
    }
  }
  for (const task of loadTasks(ctx)) {
    if (isObject(task.accepted) && typeof task.accepted.commit === 'string') taskOf.set(task.accepted.commit, task.id)
  }
  return { taskOf, others, acceptedBy, reverts, testFixes }
}

/**
 * A commit, for a person: its id, author and subject (FLOW.md F15.1).
 * @param {object} ctx
 * @param {string} commit
 * @returns {Promise<{ commit: string, author: string, subject: string }>}
 */
async function describeCommit(ctx, commit) {
  const [author = '', subject = ''] = (await ctx.git.ok(['log', '-1', '--format=%an%x1f%s', commit])).trim().split('\x1f')
  return { commit, author, subject }
}

/**
 * @param {{ commit: string, author: string, subject: string }} described
 * @returns {string} `a12bc345 by contributor: "update examples"`
 */
function commitWords({ commit, author, subject }) {
  return `${commit.slice(0, 8)} by ${author || 'an unknown author'}: "${subject}"`
}

/**
 * FLOW.md F15.1: whether `commit` is `task`'s own contract base: on its first parent it adds only files of
 * the task's contract, each with the contract commit's blob and mode, and changes nothing else.
 * @param {object} ctx
 * @param {string} commit
 * @param {object | null} task
 * @returns {Promise<boolean>}
 */
async function isContractBaseOf(ctx, commit, task) {
  const files = task?.contract?.files ?? []
  if (files.length === 0 || typeof task.contract.commit !== 'string') return false
  const parent = (await ctx.git.run(['rev-parse', '--verify', '--quiet', `${commit}^1`])).stdout.trim()
  if (parent === '') return false
  const changes = await ctx.git.diffTree(parent, commit)
  if (changes.length === 0) return false
  const wanted = await treeEntriesAt(ctx, task.contract.commit, files)
  return changes.every((change) => change.status === 'A' && files.includes(change.path)
    && wanted.get(change.path)?.sha === change.newSha && wanted.get(change.path)?.mode === change.newMode)
}

/**
 * FLOW.md F15.1: the commits after `from`, up to `to`, on `to`'s first-parent chain, that no task made: neither
 * a point the ledger and journal know nor the contract base of the task whose point comes right after it. A
 * merge, a hand commit, or another task's contract base is foreign.
 * @param {object} ctx
 * @param {{ from: string, to: string, known: ReturnType<typeof knownTips> }} range
 * @returns {Promise<{ commit: string, author: string, subject: string }[] | null>} null when `from` is not on
 *   that chain
 */
export async function foreignCommits(ctx, { from, to, known }) {
  const chain = await firstParentChain(ctx, to, from)
  if (chain === null) return null
  const foreign = []
  let owner = null
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const commit = chain[i]
    const taskId = known.taskOf.get(commit)
    if (taskId !== undefined) {
      try {
        owner = loadTask(ctx, taskId)
      } catch {
        owner = null
      }
      continue
    }
    if (known.others.has(commit)) {
      owner = null
      continue
    }
    if (owner !== null && await isContractBaseOf(ctx, commit, owner)) {
      owner = null
      continue
    }
    // A task's contract base sits right under its point: past anything else, none is.
    owner = null
    foreign.unshift(commit)
  }
  return Promise.all(foreign.map((commit) => describeCommit(ctx, commit)))
}

/**
 * FLOW.md F15.1: the range of a revert holds work no task made. Nothing is reverted, no task is blamed, and the
 * owner is asked, with each foreign commit named. F17.5: with `project.regression.onForeign: "set-aside"` that
 * work is first taken out alone (`setAside`).
 * @param {object} run
 * @param {{ foreign: { commit: string, author: string, subject: string }[] | null, culprit: object, culpritCommit: string, previous: string, known: object }} facts
 * @returns {Promise<object>}
 */
async function foreignFound(run, { foreign, culprit, culpritCommit, previous, known, inLock = false }) {
  run.culprit = null
  const named = foreign === null || foreign.length === 0 ? `history that does not lead back to ${previous}` : foreign.map(commitWords).join('; ')
  const aside = foreign === null || foreign.length === 0 ? null : await setAside(run, foreign.map((entry) => entry.commit), { known, inLock })
  if (aside?.result !== undefined) return aside.result
  return nothingReverted(run, {
    reason: 'foreign',
    detail: `between ${previous}, where the suite passes, and ${culpritCommit} (${culprit.id}), where it fails, the integration branch holds work no task made: ${named}. Taking ${culprit.id} back out would take that out too, so nothing was taken out and no task is blamed${aside === null ? '' : `; it was not taken out alone either: ${aside.why}`}`,
    summary: `The full test suite fails, and the change that broke it lies among work that is not a task's (${named}); nothing was taken out. There is a question for you.`,
    foreign: foreign ?? [],
    held: aside?.held === true,
    recommendation: `Look at ${named}. If it adds test files for work that is not built yet, take it off the integration branch and give the files to their tasks ("ratchet task contract <task> --contract-ref <commit>"). If it belongs on the branch, repair what it broke on the main branch and run "ratchet sync". Until the suite passes on the integration tip no try starts (the baseline hold); the supervisor measures it again on every cycle and carries on by itself.`,
  })
}

/** FLOW.md F17.1: the integration branch put back this many times within this long halts instead. */
const REF_RESTORE_LIMIT = 3
const REF_RESTORE_WINDOW_MS = 30 * 60_000

/**
 * FLOW.md F17.1, F19: put the integration branch, moved outside ratchet, back to the tip the sealed state
 * names. Called after the state itself was verified (or put back), never before. The
 * branch goes to `state.integration` whichever way it was moved: forward or aside by a hand commit (the
 * commits are kept on the branch `ratchet/foreign/<stamp>`, never deleted by ratchet), back by a rewind
 * (restoring the accepted work), or away (it is made again). Ratchet's own record never moves.
 * Journal `integration.restored { from, to, kept }`.
 * @param {object} ctx holding the supervisor lock
 * @param {{ state: object, actual: string | null, limit?: boolean }} moved `limit`: refuse once the branch
 *   was put back `REF_RESTORE_LIMIT` times within `REF_RESTORE_WINDOW_MS` (the option's own restores; a
 *   person's `ratchet restore` has none)
 * @returns {Promise<{ done: true, from: string | null, to: string, kept: string | null, inFlight: boolean } | { done: false, why: 'no-tip' | 'in-flight' | 'ratchets-own' | 'checked-out' | 'too-often' | 'moved', checkouts?: string[], commit?: string }>}
 *   `inFlight`: an integration is in flight (`state.integrating`), and the branch went to the end of it that
 *   it holds (its `to`, else its `from`), where ratchet's recovery, which accepts either, finishes or undoes
 *   it (FLOW.md F19.3). `no-tip`: the sealed tip is not a commit; `in-flight`: an integration is in flight
 *   and the branch holds neither end of it; `ratchets-own`: a commit between the sealed tip and the
 *   branch is one the journal or the ledger names as ratchet's own (`commit`): the branch never goes back past
 *   ratchet's own work; `checked-out`: the branch is checked out in a worktree, and
 *   moving it would leave that person's working tree showing the difference as staged changes; `moved`: the
 *   branch moved again meanwhile
 */
export async function putBackIntegration(ctx, { state, actual, limit = true }) {
  const sealed = state.integration
  if (typeof sealed !== 'string' || (await ctx.git.resolveCommit(sealed)) === null) return { done: false, why: 'no-tip' }
  const present = typeof actual === 'string' && (await ctx.git.resolveCommit(actual)) !== null
  const inFlight = (state.integrating ?? null) !== null
  const target = inFlight ? await heldEnd(ctx, state.integrating, present ? actual : null) : sealed
  if (target === null) return { done: false, why: 'in-flight' }
  if (present) {
    const known = knownTips(ctx)
    const beyond = (await ctx.git.ok(['rev-list', actual, `^${target}`])).split('\n').filter(Boolean)
    const own = beyond.find((commit) => known.taskOf.has(commit) || known.others.has(commit))
    if (own !== undefined) return { done: false, why: 'ratchets-own', commit: own }
  }
  const checkouts = await ctx.git.branchCheckouts(ctx.config.integrationBranch)
  if (checkouts.length > 0) return { done: false, why: 'checked-out', checkouts }
  if (limit) {
    const since = ctx.clock.now().getTime() - REF_RESTORE_WINDOW_MS
    const recent = ctx.journal.read().filter((event) => event.type === 'integration.restored' && Date.parse(event.ts) >= since)
    if (recent.length >= REF_RESTORE_LIMIT) return { done: false, why: 'too-often' }
  }
  // The commits the outsider put on the branch are kept, not lost: unless they are all in the tip it goes to.
  let kept = null
  if (present && !(await ctx.git.isAncestor(actual, target))) {
    kept = foreignRef(ctx)
    await ctx.git.updateRef(kept, actual, null, { message: 'ratchet: commits put on the integration branch outside ratchet' })
  }
  const moved = await ctx.git.updateRef(integrationRef(ctx.config), target, actual, { message: 'ratchet: the integration branch put back to its sealed tip' })
  if (!moved.ok) return { done: false, why: 'moved' }
  ctx.journal.append('integration.restored', { from: actual, to: target, kept })
  return { done: true, from: actual, to: target, kept, inFlight }
}

/**
 * FLOW.md F20: where one piece of set-aside work stands, from the journal: `adopted` (`integration adopt` of
 * its commit went through, or `task contract` gave it to a task), `dismissed` (`integration discard`), else
 * `waiting` for a person. The latest settling event wins.
 * @param {readonly object[]} journal
 * @param {{ ref: string, commit: string }} work
 * @returns {{ state: 'waiting' | 'adopted' | 'dismissed', settled: { how: 'adopt' | 'contract' | 'discard', at: string, by: string | null } | null }}
 */
function settlement(journal, { ref, commit }) {
  for (let i = journal.length - 1; i >= 0; i -= 1) {
    const event = journal[i]
    const at = { at: event.ts, by: event.by ?? null }
    if (event.type === 'integration.discarded' && event.ref === ref) return { state: 'dismissed', settled: { how: 'discard', ...at } }
    if (event.type !== 'human.action' || event.commit !== commit) continue
    if (event.action === 'integration.adopt' && ['advanced', 'up-to-date'].includes(event.result)) return { state: 'adopted', settled: { how: 'adopt', ...at } }
    if (event.action === 'task.contract') return { state: 'adopted', settled: { how: 'contract', ...at } }
  }
  return { state: 'waiting', settled: null }
}

/**
 * FLOW.md F20: every piece of set-aside work on a `ratchet/foreign/` branch, how it came to be kept (`batch`:
 * taken out of a failing batched suite, with its question; `restore`: kept when the integration branch was
 * put back) and where it stands.
 * @param {object} ctx
 * @param {{ events?: readonly object[] | null }} [facts] journal records already read for this report
 * @returns {Promise<{ ref: string, commit: string, form: 'batch' | 'restore', question: string | null, state: string, settled: object | null }[]>}
 */
export async function setAsideWork(ctx, { events = null } = {}) {
  const refs = await ctx.git.listRefs(FOREIGN_REF_PREFIX)
  if (refs.length === 0) return []
  const journal = events ?? ctx.journal.read()
  const questionOf = new Map()
  for (const question of listEscalations(ctx, { kind: 'foreign-set-aside' })) {
    for (const entry of question.context?.setAside ?? []) if (typeof entry?.ref === 'string') questionOf.set(entry.ref, question.id)
  }
  return refs.map(({ ref, sha }) => ({
    ref, commit: sha, form: questionOf.has(ref) ? 'batch' : 'restore', question: questionOf.get(ref) ?? null, ...settlement(journal, { ref, commit: sha }),
  }))
}

/** FLOW.md F20: how a settled piece of set-aside work ended, in words. */
const ENDED = Object.freeze({ adopt: 'adopted', contract: 'given to a task', discard: 'not wanted' })

/**
 * FLOW.md F20: the work a `foreign-set-aside` question asks about, each piece with where it stands (a branch
 * deleted with `integration discard --delete` included).
 * @param {readonly object[]} journal
 * @param {object} question
 * @returns {{ ref: string, commit: string, state: string, settled: object | null }[]}
 */
function questionWork(journal, question) {
  return (question.context?.setAside ?? []).filter((entry) => typeof entry?.ref === 'string' && typeof entry?.commit === 'string')
    .map((entry) => ({ ref: entry.ref, commit: entry.commit, ...settlement(journal, entry) }))
}

/**
 * FLOW.md F20: the `foreign-set-aside` questions whose work still waits, for `decide`, which does not answer
 * them: what happens to the work does.
 * @param {object} ctx
 * @param {string} id
 * @returns {string[]} the refs of that question still waiting; empty for any other question
 */
export function setAsideStillWaiting(ctx, id) {
  const question = listEscalations(ctx, { kind: 'foreign-set-aside' }).find((entry) => entry.id === id)
  if (question === undefined || question.status !== 'open') return []
  return questionWork(ctx.journal.read(), question).filter((work) => work.state === 'waiting').map((work) => work.ref)
}

/**
 * FLOW.md F20: close each open `foreign-set-aside` question whose work is all settled, with how each piece
 * ended (`resolvedBy: "ratchet"`). Called after `integration adopt`, `task contract` and `integration discard`.
 * @param {object} ctx holding the lock
 * @returns {string[]} the ids closed
 */
export function settleSetAsideQuestions(ctx) {
  const journal = ctx.journal.read()
  const closed = []
  for (const question of openEscalations(ctx, { kind: 'foreign-set-aside' })) {
    const work = questionWork(journal, question)
    if (work.length === 0 || work.some((entry) => entry.state === 'waiting')) continue
    const ends = work.map((entry) => `${entry.ref.slice('refs/heads/'.length)} ${ENDED[entry.settled.how]}${entry.settled.by === null ? '' : ` (${entry.settled.by})`}`)
    resolveEscalation(ctx, question.id, { answer: `Settled by what happened to the work: ${ends.join('; ')}.`, by: 'ratchet' })
    closed.push(question.id)
  }
  return closed
}

/**
 * FLOW.md F19.3: the end of an integration in flight that the branch holds, its `to` first (ratchet moved the
 * branch, and commits were put on top), else its `from` (the move never reached the branch); null for
 * neither, or for a branch that is gone.
 * @param {object} ctx
 * @param {{ from?: string, to?: string }} integrating `state.integrating`
 * @param {string | null} actual the branch's commit
 * @returns {Promise<string | null>}
 */
async function heldEnd(ctx, integrating, actual) {
  if (actual === null) return null
  for (const end of [integrating.to, integrating.from]) {
    if (typeof end === 'string' && (await ctx.git.resolveCommit(end)) !== null && (await ctx.git.isAncestor(end, actual))) return end
  }
  return null
}

/**
 * FLOW.md F17.1, F19: what to do with what `putBackIntegration` kept, one sentence.
 * @param {object} ctx
 * @param {{ from: string | null, to: string, kept: string | null }} put
 * @returns {Promise<string>}
 */
export async function keptAdvice(ctx, { from, to, kept }) {
  if (kept === null) return 'Nothing was lost: the branch had been moved back, and the accepted work is on it again.'
  const seeded = await protectedFilesOnly(ctx, { from: to, to: from })
  const take = seeded !== null
    ? `They only add test files (${seeded.files.join(', ')}): give them to their tasks with "ratchet task contract <task> --contract-ref ${from}".`
    : `If you meant them for the branch, put them through the gate with "ratchet integration adopt ${from}".`
  // FLOW.md F20: the other way out, so that the work does not wait for a person for ever.
  return `${take} If they are not wanted, "ratchet integration discard ${kept.slice('refs/heads/'.length)}" records that (the branch stays, and the work can still be adopted, unless you add --delete).`
}

/**
 * FLOW.md F17.5: with `project.regression.onForeign: "set-aside"`, the work no task made that a failing batched
 * run found is taken out alone, on top of the tip: the tasks' work stays, each commit is kept on a
 * `ratchet/foreign/` branch, the owner is asked whether it belongs on the integration branch, and nothing waits
 * for the answer. Only when the suite passes without it, and never a merge, a commit of the main branch or one
 * of ratchet's own reverts: those hold as before.
 * @param {object} run
 * @param {string[]} commits oldest first
 * @param {{ known: { reverts: Set<string> }, inLock?: boolean }} options `inLock`: the caller holds the
 *   integration lock already
 * @returns {Promise<{ result: object } | { why: string, held?: boolean } | null>} null when the option is off
 */
async function setAside(run, commits, { known, inLock = false }) {
  const { ctx } = run
  if (ctx.config.project.regression.onForeign !== 'set-aside') return null
  for (const commit of commits) {
    const words = commit.slice(0, 8)
    if ((await parentsOf(ctx, commit)).length !== 1) return { why: `${words} is a merge` }
    if (known.reverts.has(commit)) return { why: `${words} is ratchet's own revert` }
    if (known.testFixes?.has(commit)) return { why: `${words} is ratchet's own test fix of ${known.testFixes.get(commit).taskId}` }
    if (await ctx.git.isAncestor(commit, ctx.config.mainBranch)) return { why: `${words} is on ${ctx.config.mainBranch}` }
  }
  const work = () => withActivity(ctx, { kind: 'integrate', taskId: null, detail: 'taking work no task made back out' }, () => takeOut(run, commits))
  return inLock ? work() : serialized(ctx, 'integrate', work)
}

/**
 * @param {object} ctx
 * @param {string} commit
 * @returns {Promise<string[]>} its parents
 */
async function parentsOf(ctx, commit) {
  return (await ctx.git.ok(['rev-list', '--parents', '-n', '1', commit])).trim().split(/\s+/).slice(1)
}

/**
 * FLOW.md F17.5, inside the integration lock: build the tip without `commits`, measure it, write its receipt,
 * keep the commits on their branches and advance to it; then ask the owner.
 * @param {object} run
 * @param {string[]} commits oldest first
 * @returns {Promise<{ result: object } | { why: string, held?: boolean }>}
 */
async function takeOut(run, commits) {
  const { ctx, current, before, n } = run
  const tip = current.integration
  let without = tip
  for (const commit of [...commits].reverse()) {
    const [parent] = await parentsOf(ctx, commit)
    const merged = await ctx.git.mergeTree({ base: commit, ours: without, theirs: parent })
    if (merged.conflict) return { why: `taking ${commit.slice(0, 8)} out conflicts with later work` }
    without = await ctx.git.commitTree({ tree: merged.tree, parents: [without], message: `ratchet: without ${commit}` })
  }
  const tree = await ctx.git.treeOf(without)
  if (tree === await ctx.git.treeOf(tip)) return { why: 'its change is no longer on the integration branch' }
  const described = await Promise.all(commits.map((commit) => describeCommit(ctx, commit)))
  const named = described.map(commitWords).join('; ')
  const candidate = await ctx.git.commitTree({ tree, parents: [tip], message: `ratchet: batched suite run ${n} takes out work no task made: ${commits.map((commit) => commit.slice(0, 8)).join(', ')}` })
  const measured = await measure(run, candidate, { detail: 'checking the full test suite without the work no task made' })
  if (measured.aborted === true) return { result: { ran: true, aborted: true, n } }
  const verdict = judgeForGreen(measured.entry, run.greenEntry, retiredOf(run.ctx, measured.entry))
  if (verdict.state !== 'pass') return { why: `the suite does not pass without it either (${measured.entry?.state}: ${verdict.detail || measured.entry?.detail || ''})` }

  const receiptFile = join(batchDir(ctx, n), 'receipt.json')
  ctx.integrity.writeJson(receiptFile, {
    batch: n,
    kind: 'set-aside',
    from: tip,
    candidate,
    tree,
    result: 'pass',
    regression: { state: measured.entry.state, passCount: measured.entry.passCount, exitCode: measured.entry.exitCode, at: measured.entry.at },
    setAside: commits,
    green: before.green,
    at: ctx.clock.iso(),
  })
  const kept = []
  for (const [i, commit] of commits.entries()) {
    const ref = foreignRef(ctx, commits.length === 1 ? '' : `-${i + 1}`)
    await ctx.git.updateRef(ref, commit, null, { message: 'ratchet: work no task made, taken out of the integration branch' })
    kept.push({ ...described[i], ref })
  }
  const summary = `The full test suite failed on ${tip}, and the cause lies in work no task made (${named}). That work was taken out and kept on ${kept.map((entry) => entry.ref).join(', ')}; the run goes on without it. There is a question for you; nothing waits for the answer.`
  const report = { tip: run.tip, green: before.green, culprit: null, commit: run.commit ?? null, measured: run.measured, summary, reason: 'foreign', foreign: described, setAside: kept }
  const advanced = await advanceRevert(ctx, { from: tip, to: candidate, receipt: ctx.paths.stateRel(receiptFile), batch: n, reverted: [], feedback: {}, report, state: current })
  if (advanced.result !== 'advanced') {
    for (const { ref, commit } of kept) await ctx.git.deleteRef(ref, commit)
    return { why: advanced.detail ?? advanced.result, held: advanced.result === 'held' }
  }
  await openEscalation(ctx, {
    kind: 'foreign-set-aside',
    taskId: null,
    question: `The full test suite failed on ${tip}, and the cause lies in work no task made: ${named}. Ratchet took it out (${candidate}), kept it on ${kept.map((entry) => entry.ref).join(', ')}, and goes on without it. Does it belong on the integration branch?`,
    recommendation: `If it adds test files for work that is not built yet, give them to their tasks ("ratchet task contract <task> --contract-ref <commit>"). If it belongs on the branch, repair what it breaks and bring it back with "ratchet integration adopt <commit>", which puts it through the gate first. If it is not wanted, say so with "ratchet integration discard <branch>" (${kept.map((entry) => entry.ref.slice('refs/heads/'.length)).join(', ')}). This question closes by itself once each is adopted, given to a task or discarded. Nothing waits for the answer.`,
    context: { batch: n, tip, revert: candidate, setAside: kept },
    notify: false,
    signal: run.signal,
  })
  await notify(ctx, { event: 'batch.result', message: summary, signal: run.signal })
  return { result: { ran: true, n, result: 'fail', summary, culprit: null, reverted: [], revert: candidate, setAside: commits } }
}

/**
 * The integration commits between `green` and `tip`, oldest first, ending with `tip`: the commits of
 * the first-parent chain that the integration branch pointed at (section 7.10 step 3). Contract-base
 * commits in between are left out.
 * @param {object} ctx
 * @param {{ tip: string, green: string, known: { taskOf: Map<string, string>, others: Set<string> } }} options
 * @returns {Promise<string[] | null>} null when `green` is not on the chain
 */
async function integrationPoints(ctx, { tip, green, known }) {
  const chain = await firstParentChain(ctx, tip, green)
  if (chain === null) return null
  return chain.filter((commit) => commit === tip || known.taskOf.has(commit) || known.others.has(commit))
}

/**
 * @param {readonly string[]} names
 * @returns {string}
 */
function nameTests(names) {
  if (names.length <= MAX_NAMED_TESTS) return names.join('; ')
  return `${names.slice(0, MAX_NAMED_TESTS).join('; ')} and ${names.length - MAX_NAMED_TESTS} more`
}

/**
 * The end of an output, at most `limits.outputTailChars` characters.
 * @param {object} ctx
 * @param {string} tail
 * @returns {string}
 */
function boundedTail(ctx, tail) {
  const max = ctx.config.limits.outputTailChars
  const text = String(tail ?? '').trimEnd()
  return max <= 0 ? '' : text.length > max ? text.slice(text.length - max) : text
}

/**
 * The feedback a reverted task's next brief gets (section 7.10, "Feedback").
 * @param {object} ctx
 * @param {{ because: { why: 'culprit' | 'overlap' | 'deps' | 'range', of?: string, paths?: string[] }, culpritId: string,
 *   tried: boolean, judged: { detail: string, lost: string[] }, tail: string }} facts `because`: why this task was taken
 *   out (RR-8): it broke the suite, its change and one taken out both change `paths`, it needs one taken out (`deps`),
 *   or everything after the culprit was taken out (`range`; `tried`: after a smaller take-back did not repair the suite)
 * @returns {string}
 */
function revertFeedback(ctx, { because, culpritId, tried, judged, tail }) {
  const cmd = ctx.config.project.regression.cmd
  if (because.why !== 'culprit') {
    const reason = {
      overlap: () => `; your change and ${because.of === culpritId ? 'that change' : `${because.of}, which was taken out with it,`} both change ${because.paths.join(', ')}, so it could not be taken out without yours.`,
      deps: () => `; your task needs ${because.of}, which was taken out${because.of === culpritId ? '' : ' with it'}, so yours was taken out too.`,
      range: () => (tried
        ? ', and taking out only the changes that had to come out with it did not repair the suite, so every change after it was taken out, yours too.'
        : ', and that change could not be taken out without yours.'),
    }[because.why]()
    return [
      `regression-batch: your change was accepted, then taken back out. The full test suite \`${cmd}\`, which runs on accepted work in batches, failed from an earlier change (${culpritId}) on${reason}`,
      'Your change is redone on top of the repaired work; it may need nothing new.',
    ].join('\n')
  }
  const lines = [
    `regression-batch: your change was accepted, then taken back out. The full test suite \`${cmd}\`, which runs on accepted work in batches rather than after every attempt, failed from your change on${judged.detail ? `: ${judged.detail}` : ''}.`,
  ]
  if (judged.lost.length > 0) lines.push(`Tests that passed before and do not pass now: ${nameTests(judged.lost)}.`)
  const end = boundedTail(ctx, tail)
  lines.push(...(end === '' ? ['It printed nothing that was kept.'] : ['The end of its output:', end]))
  lines.push('Make your change pass these tests too; run only the failing tests to check, not the whole suite.')
  return lines.join('\n')
}

/**
 * Run one batched run of the full suite (section 7.10) if one is due. The caller holds the supervisor
 * lock; under the pipeline it runs beside the attempts.
 *
 * | `result` | Meaning |
 * |---|---|
 * | `pass` | the suite passes on the tip: it is `green` now |
 * | `fail` | the suite fails; `reverted` lists the tasks taken back out (`revert` is the new tip), or none |
 * | `undetermined` | the suite could not be run to a result on the tip |
 *
 * @param {object} ctx
 * @param {{ state?: object | null, signal?: AbortSignal | null }} [options] `state`: the caller's state
 *   document, kept in step with the file
 * @returns {Promise<{ ran: boolean, aborted?: boolean, n?: number, result?: string, summary?: string, culprit?: string | null,
 *   reverted?: string[], revert?: string | null }>} `ran` false when no run was due; `aborted` when the
 *   supervisor's signal cut it short (nothing was decided)
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION` (a sealed file or a ratchet ref changed outside ratchet),
 *   `E_LOCK_LOST`; a git failure is caught and ends the run without a revert
 */
export async function runBatch(ctx, { state = null, signal = null } = {}) {
  const current = state ?? loadState(ctx)
  if (!batchDue(ctx, { state: current })) return { ran: false }
  const before = batchOf(current)
  const tip = current.integration
  const n = before.runs + 1
  const run = { ctx, current, before, tip, n, signal, measured: [], target: [], flakes: [] }
  try {
    if (before.failing !== null && before.failing.tip === tip && !(before.failing.held === true && !(await ctx.git.isBranchCheckedOut(ctx.config.integrationBranch)))) {
      return await recheck(run)
    }
    return await fullRun(run)
  } catch (error) {
    if (!isRatchetError(error, 'E_GIT')) throw error
    ctx.log('warn', `git failed during batched suite run ${n}: ${error.message}`)
    return { ran: true, aborted: true, n, result: 'undetermined', summary: '', culprit: null, reverted: [], revert: null }
  }
}

/**
 * Green is a clean execution of the full suite, not merely an improvement against a red TAP baseline.
 * Test-by-test comparisons still locate a regression, but cannot turn a failing command into a pass.
 */
function cleanSuite(entry) {
  return entry?.state === 'pass' && entry.run === 'pass' && entry.exitCode === 0
    && Object.values(entry.failed ?? {}).every((count) => count === 0)
}

function judgeForGreen(entry, green, options) {
  const judged = judgeSuite(entry, green, options)
  if (judged.state !== 'pass' || cleanSuite(entry)) return judged
  return {
    state: 'fail',
    lost: Object.keys(entry?.failed ?? {}),
    detail: entry?.detail || 'the full suite did not pass cleanly',
  }
}

/**
 * RR-6: judge a measurement for this run's search. As `judgeSuite`, except that once the tip has lost named tests
 * (`run.target`, TAP), a measurement that loses none of them does not show the tip's failure: it is `pass` for the
 * search, with the tests it lost in `other`. A failure carries only the target tests it lost. Without a target
 * (`exit`, `count`, or a tip that failed without losing a named test) every failure counts, as before.
 * @param {object} run
 * @param {object | null} entry
 * @returns {{ state: 'pass' | 'fail' | 'undetermined', lost: string[], detail: string, other: string[] }}
 */
function judgeForRun(run, entry) {
  const verdict = judgeSuite(entry, run.greenEntry, retiredOf(run.ctx, entry))
  if (verdict.state !== 'fail' || run.target.length === 0) return { ...verdict, other: [] }
  // A failure that loses no named test (an exit status alone) does not show the tip's failure either.
  if (verdict.lost.length === 0) return { state: 'pass', lost: [], detail: '', other: ['*'] }
  const hit = verdict.lost.filter((name) => run.target.includes(name))
  const other = verdict.lost.filter((name) => !run.target.includes(name))
  return hit.length > 0 ? { ...verdict, lost: hit, other } : { state: 'pass', lost: [], detail: '', other }
}

/**
 * RR-6: a commit the suite already passed on with the same files: the code of `commit` is that code, so a failure
 * measured on it says nothing about a change. Reads the cached measurements of this configuration only.
 * @param {object} run
 * @param {string} commit
 * @returns {Promise<string | null>} the commit that passed, or null
 */
async function passedSameTree(run, commit) {
  const { ctx, current } = run
  const tree = await ctx.git.treeOf(commit)
  if (tree === null) return null
  for (const other of Object.keys(current.baselines ?? {})) {
    if (other === commit) continue
    const entry = cachedBaseline(current, other, ctx.config)
    if (entry === null || !cleanSuite(entry) || judgeSuite(entry, run.greenEntry, retiredOf(run.ctx, entry)).state !== 'pass') continue
    if ((await ctx.git.resolveCommit(other)) === null) continue
    if ((await ctx.git.treeOf(other)) === tree) return other
  }
  return null
}

/**
 * RR-6: tests that failed on one measurement and not on another of the same code. They blame no change; they are
 * journaled (`suite.flaky`), carried by the run's `batch.result`, and with `flaky.mode: "record"` each is an
 * occurrence in the flaky ledger, as a done gate's are (FLOW.md F8).
 * @param {object} run
 * @param {readonly string[]} tests
 * @param {{ commit: string, how: 'rerun' | 'same-tree', same?: string | null, tail?: string }} facts
 */
function noteFlakes(run, tests, { commit, how, same = null, tail = '' }) {
  const names = [...new Set(tests.map((name) => (name.trim() === '' ? '*' : name)))].filter((name) => !run.flakes.some((flake) => flake.test === name))
  if (names.length === 0) return
  for (const test of names) run.flakes.push({ test, commit, how })
  run.ctx.journal.append('suite.flaky', { n: run.n, commit, how, tests: names, ...(same === null ? {} : { same }) })
  if (!flakyOn(run.ctx.config)) return
  for (const name of names) recordFlaky(run.ctx, { id: `suite:${REGRESSION_SUITE}:${name}`, output: tail })
}

/**
 * RR-6: whether a failing verdict of the search holds before anything is blamed on it. Never on code the suite
 * passed on (the same tree); otherwise only when a fresh measurement of the commit loses a target test again.
 * @param {object} run
 * @param {string} commit
 * @param {{ verdict: object, detail: string }} facts
 * @returns {Promise<{ held: true, verdict: object, tail: string } | { held: false, tests: string[] } | { undetermined: object } | { aborted: true }>}
 */
async function confirmFailure(run, commit, { verdict, detail }) {
  const tests = verdict.lost.length > 0 ? verdict.lost : ['*']
  const same = await passedSameTree(run, commit)
  if (same !== null) {
    noteFlakes(run, [...tests, ...(verdict.other ?? [])], { commit, how: 'same-tree', same })
    return { held: false, tests }
  }
  // The tip's failing measurement is cached only once the run has decided (step 1), the second one too.
  const again = await measure(run, commit, { remeasure: 'always', cache: commit === run.tip ? 'acceptable' : 'always', detail })
  if (again.aborted === true) return { aborted: true }
  const second = judgeForRun(run, again.entry)
  if (second.state === 'undetermined') return { undetermined: second }
  // What failed once and not on the second run of the same commit is flaky, whichever way the commit is judged.
  const unrepeated = [...verdict.lost, ...(verdict.other ?? [])].filter((name) => !second.lost.includes(name) && !second.other.includes(name))
  if (second.state === 'fail') {
    noteFlakes(run, unrepeated, { commit, how: 'rerun', tail: again.tail })
    return { held: true, verdict: second, tail: again.tail }
  }
  noteFlakes(run, [...tests, ...unrepeated, ...second.other], { commit, how: 'rerun', tail: again.tail })
  // `clean`: the second run lost nothing at all, so it may stand as the commit's measurement (a green's baseline).
  return { held: false, tests, clean: second.other.length === 0 && cleanSuite(again.entry) }
}

/**
 * Measure one commit for a run and note it in `measured`.
 * @param {object} run
 * @param {string} commit
 * @param {{ remeasure?: string, cache?: string, detail: string }} how
 * @returns {Promise<object>} as `ensureBaseline`
 */
async function measure(run, commit, { remeasure = 'never', cache = 'always', detail }) {
  const measured = await ensureBaseline(run.ctx, { commit, state: run.current, remeasure, signal: run.signal, cache, detail })
  if (measured.aborted !== true && measured.entry !== null) run.measured.push({ commit, state: measured.entry.state })
  return measured
}

/**
 * The measurement of `green` a commit is compared with: the cached one, measured again when it is gone
 * and the format needs it (`count`, `tap`; under `exit` only the run itself counts).
 * @param {object} run
 * @returns {Promise<{ entry: object | null, aborted: boolean }>}
 */
async function greenEntry(run) {
  const { ctx, before, current } = run
  if (before.green === null) return { entry: null, aborted: false }
  const cached = cachedBaseline(current, before.green, ctx.config)
  if (cached !== null || ctx.config.project.regression.format === 'exit') return { entry: cached, aborted: false }
  const measured = await measure(run, before.green, { detail: 'measuring the full test suite on the last version it passed on' })
  return { entry: measured.aborted === true ? null : measured.entry, aborted: measured.aborted === true }
}

/**
 * A run on the tip the last run left failing: only whether the suite passes there now (it was measured
 * again since, by the `baseline` hold's measurement before an attempt).
 * @param {object} run
 * @returns {Promise<object>}
 */
async function recheck(run) {
  const { ctx, current, tip } = run
  const green = await greenEntry(run)
  if (green.aborted) return { ran: true, aborted: true, n: run.n }
  const entry = cachedBaseline(current, tip, ctx.config)
  const judged = judgeForGreen(entry, green.entry, retiredOf(run.ctx, entry))
  const previous = run.before.failing?.diagnosis?.fingerprint
  if (typeof previous === 'string' && judged.state === 'fail' &&
      diagnosedFailureFingerprint(ctx.config, entry, ctx.env) !== previous) {
    // Changed or incomparable evidence requires a fresh investigation.
    return fullRun({ ...run, before: { ...run.before, failing: null }, changedDiagnosis: true })
  }
  if (judged.state === 'pass') return promote(run, { summary: 'The full test suite passes again on the latest finished work.' })
  changeState(ctx, current, (stored) => {
    const batch = batchOf(stored)
    stored.batch = { ...batch, failing: { ...batch.failing, at: ctx.clock.iso() } }
  })
  return { ran: true, n: run.n, result: judged.state, summary: '', culprit: null, reverted: [], revert: null, rechecked: true }
}

/**
 * The suite passes on the tip: it becomes `green`, the run's earlier question is resolved, and
 * `batch.result` is journaled.
 * @param {object} run
 * @param {{ summary: string }} facts
 * @returns {object}
 */
function promote(run, { summary }) {
  const { ctx, current, tip, n, before } = run
  const at = ctx.clock.iso()
  changeState(ctx, current, (stored) => {
    // Tasks accepted while the suite ran (beside the attempts, under the pipeline) are not in `tip`.
    const now = batchOf(stored)
    stored.batch = { ...now, green: tip, at, acceptedSince: Math.max(0, now.acceptedSince - before.acceptedSince), failing: null, runs: n }
  })
  for (const escalation of openEscalations(ctx, { kind: 'infra' })) {
    if (isObject(escalation.context) && Number.isInteger(escalation.context.batch)) {
      resolveEscalation(ctx, escalation.id, { answer: `Resolved by the supervisor: the full test suite passes again (on ${tip}).` })
    }
  }
  ctx.journal.append('batch.result', { n, result: 'pass', tip, green: before.green, culprit: null, commit: null, reverted: [], revert: null, measured: run.measured, summary, ...flakesOf(run) })
  return { ran: true, n, result: 'pass', summary, culprit: null, reverted: [], revert: null, ...flakesOf(run) }
}

/**
 * RR-6: the flaky tests a run found, for its `batch.result` (nothing when none).
 * @param {object} run
 * @returns {{ flakes?: { test: string, commit: string, how: string }[] }}
 */
function flakesOf(run) {
  return (run.flakes ?? []).length === 0 ? {} : { flakes: run.flakes }
}

/** RR-6: the flaky tests of a run in words, for a summary. */
function flakeWords(run) {
  const names = [...new Set(run.flakes.map((flake) => flake.test))]
  return names.length === 0 ? '' : ` ${nameTests(names)} failed on one run and not on another of the same code, and ${names.length === 1 ? 'is' : 'are'} recorded as flaky.`
}

/**
 * FLOW.md F11.7: the accepted (or merged) tasks the batched suite has not yet run on (their integrated commit is not an
 * ancestor of the last commit it passed on), for `status` and for FL-5's assurance. Empty unless the suite
 * is batched.
 * @param {object} ctx
 * @param {{ state?: object | null, tasks?: readonly object[] | null }} [facts]
 * @returns {Promise<Set<string>>}
 */
export async function suitePending(ctx, { state = null, tasks = null } = {}) {
  if (!regressionDeferred(ctx.config)) return new Set()
  const { green } = batchOf(state ?? loadState(ctx))
  const done = (tasks ?? loadTasks(ctx)).filter((task) =>
    (task.status === 'accepted' || task.status === 'merged') && typeof task.accepted?.commit === 'string')
  const included = await reachableAcceptances(ctx, done.map((task) => task.accepted.commit), green)
  return new Set(done.filter((task) => !included.has(task.accepted.commit)).map((task) => task.id))
}

/** RR-29: the comparison options of this project's suite (tests an operator retired). */
function retiredOf(ctx, entry = null) {
  return { retired: entry?.migrationRetiredDescriptions ?? ctx.config.project.regression.retired ?? [] }
}

/**
 * The run of section 7.10 steps 1 to 6 on a tip that differs from `green`.
 * @param {object} run
 * @returns {Promise<object>}
 */
async function fullRun(run) {
  const { ctx, tip, before } = run
  // Step 1. A failing measurement of the tip is cached only once the run has decided (step 6), so it does
  // not hold new attempts while the cause is looked for.
  const tipMeasured = await measure(run, tip, { remeasure: before.failing === null ? 'unacceptable' : 'never', cache: 'acceptable', detail: 'running the full test suite on the latest finished work' })
  if (tipMeasured.aborted === true) return { ran: true, aborted: true, n: run.n }
  run.tipEntry = tipMeasured.entry
  run.tipTail = tipMeasured.tail || tipMeasured.entry?.outputTail || ''
  const green = await greenEntry(run)
  if (green.aborted) return { ran: true, aborted: true, n: run.n }
  run.greenEntry = green.entry
  const judged = judgeForGreen(tipMeasured.entry, green.entry, retiredOf(ctx, tipMeasured.entry))
  run.judged = judged
  // RR-6: the search is about the tests the tip lost.
  run.target = judged.state === 'fail' ? [...judged.lost] : []
  // An unresolved diagnosis already covers this exact tree and exact failing output. Measure the
  // new tip, but do not spend another bisect or take work back for the same evidence.
  if (await repeatsDiagnosis(run, tipMeasured.entry)) {
    run.judged = { ...judged, state: 'fail' }
    return nothingReverted(run, {
      reason: 'unchanged-failure',
      detail: `the same tree and failing diagnostics were already diagnosed on ${before.failing.tip}`,
      summary: 'The full test suite still has an unresolved diagnosed failure; the repeated bisect was skipped.',
      tail: tipMeasured.tail,
    })
  }
  if (judged.state === 'pass') return promote(run, { summary: 'The full test suite passed on the latest finished work.' })
  if (judged.state === 'undetermined') {
    return nothingReverted(run, { reason: 'undetermined', detail: judged.detail, summary: 'The full test suite could not be run to a result; there is a question for you.' })
  }

  // Step 2: a suite the environment cannot pass now blames no change.
  if (before.green !== null && ctx.config.project.regression.recheckBaseline !== false) {
    const again = await measure(run, before.green, { remeasure: 'always', detail: 'checking the full test suite on the last version it passed on' })
    if (again.aborted === true) return { ran: true, aborted: true, n: run.n }
    const recheck = judgeForRun(run, again.entry)
    // RR-6: green is code the suite passed on: what it loses now is flaky; only the tip's own tests say the
    // environment cannot pass the suite now.
    if (recheck.state !== 'undetermined') noteFlakes(run, [...recheck.lost, ...recheck.other], { commit: before.green, how: 'rerun', tail: again.tail })
    // Green's measurement stays the one it passed with: a flaky one must not become what later work is judged by.
    if (recheck.state === 'pass' && recheck.other.length > 0 && green.entry !== null) recordBaseline(ctx, run.current, before.green, green.entry)
    if (recheck.state !== 'pass') {
      return nothingReverted(run, {
        reason: 'environment',
        detail: `the suite does not pass now on ${before.green} either, where it passed before (${again.entry?.state}: ${again.entry?.detail ?? ''})`,
        summary: 'The full test suite fails even on the last version it passed on, so the cause is the test environment, not a change; there is a question for you.',
        tail: again.tail,
      })
    }
  }

  // Step 3: bisect.
  if (before.green === null) {
    return nothingReverted(run, { reason: 'no-green', detail: 'the suite has not passed on any earlier version, so there is nothing to compare with', summary: 'The full test suite fails, and it has not passed on any earlier version to compare with; there is a question for you.' })
  }
  const known = knownTips(ctx)
  const points = await integrationPoints(ctx, { tip, green: before.green, known })
  if (points === null || points.length === 0) {
    return nothingReverted(run, { reason: 'no-range', detail: `${before.green}, where the suite last passed, is not on the first-parent history of ${tip}`, summary: 'The full test suite fails and the change that broke it could not be found; there is a question for you.' })
  }
  let lo = -1
  let hi = points.length - 1
  const tails = new Map([[tip, tipMeasured.tail]])
  const judgedOf = new Map([[tip, { ...judged, other: [] }]])
  // RR-6: every failing verdict of the search is provisional until the culprit's failure is shown twice; one that
  // does not hold is a flake, that point passes, and the search goes on above it.
  const failing = new Set([hi])
  for (;;) {
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2)
      const measured = await measure(run, points[mid], { detail: 'finding which change broke the full test suite' })
      if (measured.aborted === true) return { ran: true, aborted: true, n: run.n }
      const verdict = judgeForRun(run, measured.entry)
      tails.set(points[mid], measured.tail)
      judgedOf.set(points[mid], verdict)
      if (verdict.state === 'pass') lo = mid
      else if (verdict.state === 'fail') {
        hi = mid
        failing.add(mid)
      } else {
        return nothingReverted(run, { reason: 'undetermined', detail: `the suite could not be run to a result on ${points[mid]} while looking for the cause (${verdict.detail})`, summary: 'The full test suite fails and the change that broke it could not be found; there is a question for you.' })
      }
    }
    const confirmed = await confirmFailure(run, points[hi], { verdict: judgedOf.get(points[hi]), detail: 'checking again that this change breaks the full test suite' })
    if (confirmed.aborted === true) return { ran: true, aborted: true, n: run.n }
    if (confirmed.undetermined !== undefined) {
      return nothingReverted(run, { reason: 'undetermined', detail: `the suite could not be run to a result on ${points[hi]} when it was measured again (${confirmed.undetermined.detail})`, summary: 'The full test suite fails and the change that broke it could not be found; there is a question for you.' })
    }
    if (confirmed.held) {
      judgedOf.set(points[hi], confirmed.verdict)
      if (confirmed.tail) tails.set(points[hi], confirmed.tail)
      break
    }
    failing.delete(hi)
    lo = hi
    const next = [...failing].filter((index) => index > lo).sort((a, b) => a - b)[0]
    if (next === undefined) {
      // The tip's own failure did not hold: the suite passes on it, when one run of it lost nothing (that run is then
      // its cached measurement, and so green's). Two runs that each lost other tests leave no clean measurement to
      // judge later work by: nobody is blamed, and the next run measures again.
      if (confirmed.clean !== false) return promote(run, { summary: `The full test suite passed on the latest finished work when it was run again.${flakeWords(run)}` })
      return nothingReverted(run, {
        reason: 'flaky',
        detail: `the tip's failure did not hold on a second run, but that run lost other tests: no run of it lost nothing${flakeWords(run)}`,
        summary: `The full test suite gave different failures on two runs of the latest finished work, so no change is blamed.${flakeWords(run)}`,
      })
    }
    hi = next
  }
  const culpritCommit = points[hi]
  const previous = hi > 0 ? points[hi - 1] : before.green
  run.commit = culpritCommit
  run.culpritJudged = judgedOf.get(culpritCommit) ?? judged
  run.culpritTail = (tails.get(culpritCommit) ?? '') || tipMeasured.tail

  // Step 4: the culprit.
  const culpritId = known.taskOf.get(culpritCommit) ?? null
  if (culpritId === null) {
    // FLOW.md F15.1: say which commit, by whom, and how it came onto the branch.
    const named = commitWords(await describeCommit(ctx, culpritCommit))
    const accepted = known.acceptedBy.get(culpritCommit)
    const fixed = known.testFixes.get(culpritCommit)
    const how = fixed !== undefined ? `ratchet's test fix ${fixed.n} of ${fixed.taskId}, approved by its review`
      : accepted !== undefined ? `accepted onto the branch by ${accepted.by === 'trust' ? '"ratchet trust"' : accepted.by} at ${accepted.at}` : 'a merge of the main branch, an earlier revert, or a commit made outside ratchet'
    const aside = await setAside(run, [culpritCommit], { known })
    if (aside?.result !== undefined) return aside.result
    return nothingReverted(run, {
      reason: 'no-task',
      detail: `the first failing version ${named} is not the work of a task (${how})${aside === null ? '' : `; it was not taken out alone: ${aside.why}`}`,
      held: aside?.held === true,
      summary: fixed !== undefined
        ? `The full test suite fails since ratchet's test fix ${fixed.n} of ${fixed.taskId} (${named}); there is a question for you.`
        : `The full test suite fails since a change that did not come from a task (${named}); there is a question for you.`,
      // A test fix is ratchet's own work: never listed as foreign (the question names it in its detail).
      foreign: fixed !== undefined ? null : [await describeCommit(ctx, culpritCommit)],
    })
  }
  run.culprit = culpritId
  const culprit = loadTask(ctx, culpritId)
  if (culprit.status === 'merged') {
    const summary = `The full test suite fails since ${culprit.id} (${culprit.title}), which you have already merged; it needs a fix on your main branch.`
    addNote(ctx, { from: 'ratchet', text: `${summary} The suite command is ${ctx.config.project.regression.cmd}. ratchet does not take merged work back out.` })
    return nothingReverted(run, { reason: 'merged', detail: `${culprit.id} is merged into ${ctx.config.mainBranch}`, summary })
  }
  if (culprit.status !== 'accepted' || culprit.accepted?.commit !== culpritCommit) {
    return nothingReverted(run, { reason: 'no-task', detail: `${culprit.id} is ${culprit.status}, not accepted at ${culpritCommit}`, summary: 'The full test suite fails and the change that broke it could not be taken back out; there is a question for you.' })
  }

  // FLOW.md F15.1: a revert takes out everything between `previous` and the culprit; that must be the culprit's.
  const foreign = await foreignCommits(ctx, { from: previous, to: culpritCommit, known })
  if (foreign === null || foreign.length > 0) return foreignFound(run, { foreign, culprit, culpritCommit, previous, known })

  // Steps 5 and 6: build, measure and advance to the revert inside the integration lock.
  const reverted = await serialized(ctx, 'integrate', () => withActivity(
    ctx,
    { kind: 'integrate', taskId: culpritId, detail: 'taking a change that broke the full test suite back out' },
    () => revert(run, { culprit, culpritCommit, previous }),
  ))
  // FLOW.md F11.7: the culprit's done gate ran only selected tests (or none) and passed: the selector missed.
  // Noted after the revert, so a repair task is admitted on a green line; advice only, it never fails the run.
  try {
    await noteSelectionMiss(ctx, { culprit, tests: run.culpritJudged?.lost ?? [] }, { signal: run.signal })
  } catch (error) {
    ctx.log('warn', `the selection miss of ${culpritId} could not be noted: ${error?.message ?? error}`)
  }
  return reverted
}

/**
 * RR-8: the task whose integration `point` is, when it can be taken back out: still `accepted` at that commit (not
 * `merged`; and the point is not a sync, an earlier revert, a test fix or a commit a person accepted), and its change,
 * from the integration point before it, holds no work that is not its own (FLOW.md F15.1).
 * @param {object} ctx
 * @param {{ point: string, prior: string, known: object }} facts
 * @returns {Promise<object | null>}
 */
async function takeableAt(ctx, { point, prior, known }) {
  const id = known.taskOf.get(point)
  if (id === undefined) return null
  const task = loadTask(ctx, id)
  if (task.status !== 'accepted' || task.accepted?.commit !== point) return null
  const foreign = await foreignCommits(ctx, { from: prior, to: point, known })
  return foreign !== null && foreign.length === 0 ? task : null
}

/**
 * RR-8: the tip with the changes of `members` taken back out, newest first, each as section 7.10 step 5 takes out the
 * culprit's: a three-way merge without a checkout (base the point, ours the tip so far, theirs the point before it).
 * The commits made in between are only the next merge's input; no ref ever names them.
 * @param {object} ctx
 * @param {{ tip: string, members: string[], prior: Map<string, string> }} facts `members`: integration points,
 *   oldest first; `prior`: the integration point before each
 * @returns {Promise<{ conflict: false, tree: string } | { conflict: true, at: string, paths: string[] }>} `at`: the
 *   member whose change did not come out cleanly; `paths`: the files it conflicts in
 */
async function treeWithout(ctx, { tip, members, prior }) {
  const newestFirst = [...members].reverse()
  let ours = tip
  let tree = null
  for (const [i, point] of newestFirst.entries()) {
    // RR-10: what a later task added to an append-only path after this change's own addition stays; no overlap.
    const merged = await mergeTreeAppending(ctx, { base: point, ours, theirs: prior.get(point), direction: 'take-out' })
    if (merged.conflict) return { conflict: true, at: point, paths: merged.paths }
    tree = merged.tree
    if (i < newestFirst.length - 1) ours = await ctx.git.commitTree({ tree, parents: [ours], message: `ratchet: without ${point}` })
  }
  return { conflict: false, tree }
}

/**
 * RR-8: a later task that names one taken out in its `deps` needs that code by its own word (section 7.7), so it is
 * taken out with it. Oldest first, so that one taken out this way takes its own dependents along; only a task that
 * can be taken out is (a merged one stays, as it always did).
 * @param {string[]} order the culprit's point, then every later integration point, oldest first
 * @param {Map<string, object>} tasks the tasks that can be taken out, by point
 * @param {Map<string, object>} out what is taken out so far, by point; added to
 */
function takeDependents(order, tasks, out) {
  const taken = new Set()
  for (const point of order) {
    if (out.has(point)) {
      taken.add(out.get(point).task)
      continue
    }
    const task = tasks.get(point)
    const needs = Array.isArray(task?.deps) ? task.deps.find((id) => taken.has(id)) : undefined
    if (needs === undefined) continue
    out.set(point, { task: task.id, why: 'deps', of: needs })
    taken.add(task.id)
  }
}

/**
 * RR-8 (section 7.10 step 5): the fewest accepted tasks to take back out of the tip so that the culprit's change comes
 * out cleanly. First the culprit alone. When taking out a change conflicts in a file, the nearest later task that also
 * changed that file, and can be taken out, is taken out with it, and the changes are taken out again, until they come
 * out cleanly. A later task that needs one taken out (`deps`) goes with it, before the first try too. Every other later
 * task stays accepted. Only a task that can be taken out (`takeableAt`) is; the culprit's own change was checked before.
 * @param {object} run
 * @param {{ culprit: object, culpritCommit: string, previous: string, known: object, tip: string }} facts
 * @returns {Promise<{ tree: string, reverted: string[], because: object[], kept: string[], whole: boolean } | null>}
 *   `reverted`: oldest first, the culprit first; `because`: why each of the others is taken out
 *   (`{ task, why: "overlap", of, paths }` or `{ task, why: "deps", of }`); `kept`: the later tasks that stay; `whole`:
 *   every integration point after the culprit's is taken out. Null when no such set comes out cleanly: a file's
 *   conflict that no later task that can be taken out explains
 */
async function smallestTakeBack(run, { culprit, culpritCommit, previous, known, tip }) {
  const { ctx, before } = run
  const points = await integrationPoints(ctx, { tip, green: before.green, known })
  const at = points === null ? -1 : points.indexOf(culpritCommit)
  if (at < 0) return null
  const order = points.slice(at)
  const prior = new Map(order.map((point, i) => [point, i === 0 ? previous : order[i - 1]]))
  const tasks = new Map([[culpritCommit, culprit]])
  for (const point of order.slice(1)) {
    const task = await takeableAt(ctx, { point, prior: prior.get(point), known })
    if (task !== null) tasks.set(point, task)
  }
  const changed = new Map()
  const touches = async (point, path) => {
    if (!changed.has(point)) changed.set(point, new Set((await ctx.git.diffTree(prior.get(point), point)).map((change) => change.path)))
    return changed.get(point).has(path)
  }
  const out = new Map([[culpritCommit, { task: culprit.id, why: 'culprit' }]])
  for (;;) {
    takeDependents(order, tasks, out)
    const members = order.filter((point) => out.has(point))
    const built = await treeWithout(ctx, { tip, members, prior })
    if (!built.conflict) {
      const reverted = members.map((point) => out.get(point).task)
      const kept = order.slice(1).map((point) => known.taskOf.get(point)).filter((id) => id !== undefined && !reverted.includes(id))
      return { tree: built.tree, reverted, because: members.slice(1).map((point) => out.get(point)), kept, whole: members.length === order.length }
    }
    // For each file the change of `at` conflicts in: the nearest later task, not taken out yet, that changed it too.
    const later = order.slice(order.indexOf(built.at) + 1).filter((point) => !out.has(point) && tasks.has(point))
    const found = new Map()
    for (const path of built.paths) {
      for (const point of later) {
        if (!(await touches(point, path))) continue
        found.set(point, [...(found.get(point) ?? []), path])
        break
      }
    }
    if (found.size === 0) return null
    const of = out.get(built.at).task
    for (const [point, paths] of found) out.set(point, { task: tasks.get(point).id, why: 'overlap', of, paths })
  }
}

/**
 * Section 7.10 step 5's range: everything from the culprit to the tip, taken out as one commit with `previous`'s tree.
 * Every integration point in it must be the integration of a task that is still `accepted` there, and the range must
 * hold no work that is not a task's (FLOW.md F15.1).
 * @param {object} run
 * @param {{ culpritCommit: string, previous: string, known: object, tip: string }} facts
 * @returns {Promise<{ tree: string, reverted: string[], because: object[], kept: string[], whole: true } | { blocked: string }
 *   | { foreign: object[] | null }>} `blocked`: why not, as words that follow "the later work"; `foreign`: the work in it
 *   that no task made
 */
async function wholeRange(run, { culpritCommit, previous, known, tip }) {
  const { ctx, before } = run
  const points = await integrationPoints(ctx, { tip, green: before.green, known })
  const from = points === null ? -1 : points.indexOf(culpritCommit)
  if (from < 0) return { blocked: 'cannot be told apart' }
  const reverted = []
  for (const point of points.slice(from)) {
    const id = known.taskOf.get(point) ?? null
    const task = id === null ? null : loadTask(ctx, id)
    if (task === null || task.status !== 'accepted' || task.accepted?.commit !== point) {
      return { blocked: `includes ${id === null ? `${point}, not the work of a task` : `${id} (${task.status})`}` }
    }
    if (!reverted.includes(id)) reverted.push(id)
  }
  const foreign = await foreignCommits(ctx, { from: previous, to: tip, known })
  if (foreign === null || foreign.length > 0) return { foreign }
  return { tree: await ctx.git.treeOf(previous), reverted, because: reverted.slice(1).map((task) => ({ task, why: 'range' })), kept: [], whole: true }
}

/**
 * Build the revert commit with the take-back's tree on the tip and judge it (section 7.10 step 5). RR-8: a tree the
 * suite passed on before (a cached measurement of this configuration that lost nothing against `green`) is not run
 * again: that measurement is the revert's, and green's once it advances. Any other is measured and judged by
 * `revertVerdict`.
 * @param {object} run
 * @param {{ tree: string, reverted: string[], detail: string }} takeBack
 * @param {string} tip
 * @param {{ confirm?: boolean }} [options] `confirm`: a failure must hold on a second run (`revertVerdict`)
 * @returns {Promise<{ commit: string, verdict: object } | { aborted: true }>} `verdict.same`: the commit whose
 *   measurement it took
 */
async function revertCandidate(run, { tree, reverted, detail }, tip, { confirm = false } = {}) {
  const { ctx, current, n } = run
  const commit = await ctx.git.commitTree({ tree, parents: [tip], message: `ratchet: batched suite run ${n} takes back out ${reverted.join(', ')}` })
  const same = await passedSameTree(run, commit)
  if (same !== null) {
    const passed = cachedBaseline(current, same, ctx.config)
    recordBaseline(ctx, current, commit, passed)
    return { commit, verdict: { state: 'pass', lost: [], other: [], detail: '', entry: passed, flaky: [], same } }
  }
  const measured = await measure(run, commit, { detail })
  if (measured.aborted === true) return { aborted: true }
  const verdict = await revertVerdict(run, commit, measured, { confirm })
  return verdict.aborted === true ? { aborted: true } : { commit, verdict }
}

/**
 * The run's summary of a take-back that advanced (section 7.10, "Journal").
 * @param {object} culprit
 * @param {{ scope: string, reverted: string[], kept: string[], tried: object | null }} takeBack
 * @returns {string}
 */
function takeBackSummary(culprit, { scope, reverted, kept, tried }) {
  const others = reverted.filter((id) => id !== culprit.id)
  const head = `The full test suite failed after ${culprit.id} (${culprit.title})`
  if (others.length === 0) return `${head}; that change was taken back out and will be redone.`
  const changes = `${others.length} later change${others.length === 1 ? '' : 's'} (${others.join(', ')})`
  if (scope === 'range') return `${head}; ${tried === null ? '' : `taking out only ${tried.reverted.join(', ')} did not repair it, so `}it and ${changes} were taken back out and will be redone.`
  const stay = kept.length === 0 ? '' : kept.length === 1 ? ' The other later change stays.' : ` The ${kept.length} other later changes stay.`
  return `${head}; it and ${changes}, which could not stay without it, were taken back out and will be redone.${stay}`
}

/**
 * Section 7.10 step 5, inside the integration lock: choose what to take back out, build the revert commit on the
 * current tip, judge it, write its receipt and advance to it. RR-8: the smallest take-back first; when it does not
 * come out cleanly, or comes out but does not repair the suite, everything from the culprit to the tip.
 * @param {object} run
 * @param {{ culprit: object, culpritCommit: string, previous: string }} facts
 * @returns {Promise<object>}
 */
async function revert(run, { culprit, culpritCommit, previous }) {
  const { ctx, current, before, n } = run
  const tip = current.integration
  // Under the pipeline the tip moved while the suite ran: what the journal knows now names the tasks integrated since.
  const known = knownTips(ctx)
  const facts = { culprit, culpritCommit, previous, known, tip }
  const notTakenOut = (detail, { told = true } = {}) => nothingReverted(run, {
    reason: 'revert',
    detail,
    summary: told
      ? `The full test suite fails since ${culprit.id} (${culprit.title}), and taking that change back out did not repair it; there is a question for you.`
      : `The full test suite fails since ${culprit.id} (${culprit.title}), and whether taking that change back out repairs it could not be told; there is a question for you.`,
  })
  const words = (verdict) => `${verdict.entry?.state}: ${verdict.detail || verdict.entry?.detail || ''}`
  const range = { scope: 'range', detail: 'checking the full test suite without everything from the change that broke it on' }
  let takeBack = await smallestTakeBack(run, facts)
  if (takeBack !== null) {
    takeBack = { ...takeBack, scope: 'smallest', detail: 'checking the full test suite without the change that broke it' }
  } else {
    const whole = await wholeRange(run, facts)
    if (whole.blocked !== undefined) return notTakenOut(`the change of ${culprit.id} conflicts with later work, which ${whole.blocked}`)
    if (whole.foreign !== undefined) return foreignFound(run, { foreign: whole.foreign, culprit, culpritCommit, previous, known, inLock: true })
    takeBack = { ...whole, ...range }
  }
  if (takeBack.tree === await ctx.git.treeOf(tip)) return notTakenOut(`the change of ${culprit.id} is no longer on the integration branch`)
  // A failure of a smaller take-back takes more out, so it counts only when it holds on a second run.
  let candidate = await revertCandidate(run, takeBack, tip, { confirm: !takeBack.whole })
  if (candidate.aborted === true) return { ran: true, aborted: true, n }
  let tried = null
  if (candidate.verdict.state === 'fail' && candidate.verdict.holds === true && !takeBack.whole) {
    // Later work that stays needs what was taken out, or breaks the suite too: take out everything from the culprit on.
    const why = `the suite does not pass with only ${takeBack.reverted.join(', ')} taken out (${words(candidate.verdict)})`
    const whole = await wholeRange(run, facts)
    if (whole.blocked !== undefined) return notTakenOut(`${why}, and not everything after it can be taken out: the later work ${whole.blocked}`)
    if (whole.foreign !== undefined) {
      const named = (whole.foreign ?? []).map(commitWords).join('; ') || 'history that does not lead back to it'
      return notTakenOut(`${why}, and not everything after it can be taken out: it holds work no task made (${named})`)
    }
    tried = { reverted: takeBack.reverted, revert: candidate.commit, detail: why }
    takeBack = { ...whole, ...range }
    candidate = await revertCandidate(run, takeBack, tip)
    if (candidate.aborted === true) return { ran: true, aborted: true, n }
  }
  const { commit, verdict } = candidate
  if (verdict.state !== 'pass' || !cleanSuite(verdict.entry)) {
    // Undetermined, or two runs that each lost a different test: nothing shows whether taking it out repairs the suite.
    const told = verdict.state === 'fail' && (verdict.holds === true || takeBack.whole)
    return notTakenOut(tried === null
      ? `the suite does not pass without that change either (${words(verdict)})`
      : `${tried.detail}, nor with everything from it on taken out (${words(verdict)})`, { told })
  }

  const { reverted, tree } = takeBack
  // RR-8: which tasks were taken out and why, and which later ones stay.
  const record = { scope: takeBack.scope, because: takeBack.because, kept: takeBack.kept, ...(tried === null ? {} : { tried }) }
  const receiptFile = join(batchDir(ctx, n), 'receipt.json')
  const at = ctx.clock.iso()
  ctx.integrity.writeJson(receiptFile, {
    batch: n,
    kind: 'revert',
    from: tip,
    candidate: commit,
    tree,
    result: 'pass',
    // RR-6: the verdict; when it passed over flaky tests, the measurement's own state and those tests too. RR-8: a
    // tree the suite passed on before names the commit whose measurement it took (`same`).
    regression: {
      state: 'pass', passCount: verdict.entry.passCount, exitCode: verdict.entry.exitCode, at: verdict.entry.at,
      ...(verdict.same === undefined ? {} : { same: verdict.same }),
      ...(verdict.flaky.length === 0 ? {} : { measured: (verdict.measuredEntry ?? verdict.entry).state, flaky: verdict.flaky }),
    },
    culprit: culprit.id,
    commit: culpritCommit,
    reverted,
    takeBack: record,
    green: before.green,
    at,
  })
  const summary = takeBackSummary(culprit, { ...takeBack, tried })
  const because = new Map(takeBack.because.map((entry) => [entry.task, entry]))
  const feedback = Object.fromEntries(reverted.map((id) => [id, revertFeedback(ctx, {
    because: id === culprit.id ? { why: 'culprit' } : because.get(id), culpritId: culprit.id, tried: tried !== null, judged: run.culpritJudged, tail: run.culpritTail,
  })]))
  const report = { tip: run.tip, green: before.green, culprit: culprit.id, commit: culpritCommit, measured: run.measured, summary, takeBack: record, ...flakesOf(run) }
  const advanced = await advanceRevert(ctx, { from: tip, to: commit, receipt: ctx.paths.stateRel(receiptFile), batch: n, reverted, feedback, report, state: current })
  if (advanced.result !== 'advanced') {
    return nothingReverted(run, {
      reason: advanced.result,
      detail: advanced.detail ?? '',
      summary: `The full test suite fails since ${culprit.id} (${culprit.title}), and the change could not be taken back out now; there is a question for you.`,
      held: advanced.result === 'held',
    })
  }
  await notify(ctx, { event: 'batch.result', message: summary, signal: run.signal })
  return { ran: true, n, result: 'fail', summary, culprit: culprit.id, reverted, revert: commit, takeBack: record }
}

/**
 * RR-6: the judgement of the tip without the culprit, from its measurement. The tests the tip lost must pass. Other
 * tests it loses passed on the tip, so they are flaky when a second run does not lose them again; only losses that
 * hold make the revert fail. RR-8: with `confirm` (a smaller take-back, whose failure takes more out), a failure is
 * also measured again: one that does not repeat is flaky, and a failure `holds` only as `confirmFailure` holds a
 * culprit's (two runs that each lost a different test fail, but nothing held). (A revert whose tree passed before is
 * not measured at all: `revertCandidate`.)
 * @param {object} run
 * @param {string} commit the revert candidate
 * @param {object} measured its measurement
 * @param {{ confirm?: boolean }} [options]
 * @returns {Promise<{ state: string, holds?: true, lost: string[], detail: string, other: string[] } | { aborted: true }>}
 */
async function revertVerdict(run, commit, measured, { confirm = false } = {}) {
  const verdict = { ...judgeForRun(run, measured.entry), entry: measured.entry, flaky: [] }
  if (verdict.state === 'undetermined' || (verdict.state === 'fail' && !confirm)) return verdict
  if (verdict.state === 'pass' && verdict.other.length === 0 && cleanSuite(measured.entry)) return verdict
  // A failure that names no test (an exit status alone) is one unnamed test, as for the culprit.
  const first = verdict.state === 'fail' && verdict.lost.length === 0 && verdict.other.length === 0 ? ['*'] : [...verdict.lost, ...verdict.other]
  const again = await measure(run, commit, { remeasure: 'always', detail: 'checking again the full test suite without the change that broke it' })
  if (again.aborted === true) return { aborted: true }
  const second = judgeForRun(run, again.entry)
  // Two runs that disagree, or nothing: an undetermined second run shows no test to be flaky.
  if (second.state === 'undetermined') return { ...second, entry: again.entry, flaky: [] }
  const lostAgain = (name) => second.lost.includes(name) || second.other.includes(name) || (name === '*' && second.state === 'fail')
  const held = first.filter(lostAgain)
  const flaky = first.filter((name) => !held.includes(name))
  noteFlakes(run, flaky, { commit, how: 'rerun', tail: again.tail })
  // `holds`: the failure held on the second run, which alone lets a smaller take-back give way to more (RR-8).
  if (held.length > 0) return { state: 'fail', holds: true, lost: held, other: [], entry: again.entry, flaky, detail: `without that change ${nameTests(held)} fail${held.length === 1 ? 's' : ''} on two runs` }
  // The tip's own tests fail without the change too: the revert does not repair the suite.
  if (second.state === 'fail') return { ...second, holds: true, entry: again.entry, flaky }
  // Only a run that lost nothing stands as the revert's measurement, which becomes green's.
  if (second.other.length === 0 && cleanSuite(again.entry)) return { ...second, entry: again.entry, flaky, measuredEntry: measured.entry }
  if (second.other.length === 0 && !cleanSuite(again.entry)) {
    const failed = Object.keys(again.entry?.failed ?? {})
    return { state: 'fail', lost: failed, other: [], entry: again.entry, flaky,
      detail: `the full suite still failed without that change (exit ${again.entry?.exitCode ?? 'unknown'}${failed.length ? `; ${nameTests(failed)}` : ''})` }
  }
  if (second.other.length > 0) noteFlakes(run, second.other, { commit, how: 'rerun', tail: again.tail })
  // Two runs that each lost a different test: no run of it lost nothing, and no failure held.
  return { state: 'fail', lost: [], other: [], entry: again.entry, flaky: [...flaky, ...second.other], detail: `two runs without that change each lost a different test (${nameTests([...flaky, ...second.other])}); no run of it lost nothing` }
}

/**
 * Section 7.10 step 6: nothing is reverted. The tip's failing measurement is cached (the `baseline` hold
 * rules apply as before), `batch.failing` is set, one `infra` escalation carries the output, and
 * `batch.result` is journaled and notified.
 * @param {object} run
 * @param {{ reason: string, detail: string, summary: string, tail?: string, held?: boolean }} facts
 * @returns {Promise<object>}
 */
async function nothingReverted(run, { reason, detail, summary, tail = null, held = false, foreign = null, recommendation = null }) {
  const { ctx, current, tip, n, before } = run
  if (run.tipEntry !== null && run.tipEntry !== undefined && cachedBaseline(current, tip, ctx.config) === null) recordBaseline(ctx, current, tip, run.tipEntry)
  const at = ctx.clock.iso()
  const fingerprint = ['environment', 'merged', 'no-green', 'revert', 'unchanged-failure'].includes(reason)
    ? diagnosedFailureFingerprint(ctx.config, run.tipEntry, ctx.env)
    : null
  changeState(ctx, current, (stored) => {
    stored.batch = { ...batchOf(stored), failing: { tip, at, ...(held ? { held: true } : {}) }, runs: n }
  })
  const result = run.judged?.state === 'undetermined' ? 'undetermined' : 'fail'
  const output = boundedTail(ctx, tail ?? (run.culpritTail || run.tipTail || ''))
  const baselineQuestions = openEscalations(ctx).filter((open) => isObject(open.context) && open.context.hold === 'baseline')
  let question = run.changedDiagnosis === true ? undefined
    : baselineQuestions.find((open) => open.id === before.failing?.diagnosis?.escalationId) ?? baselineQuestions[0]
  if (question === undefined) {
    const cmd = ctx.config.project.regression.cmd
    question = await openEscalation(ctx, {
      kind: 'infra',
      taskId: null,
      question: `The full test suite (${cmd}) ${result === 'undetermined' ? 'could not be run to a result' : 'fails'} on the finished work at ${tip}, and ratchet could not take the cause out: ${detail}. What is wrong with the suite, its environment or the change?`,
      recommendation: recommendation ?? 'Read the output in the context. Repair the environment, or fix the cause on the main branch and run "ratchet sync". The supervisor runs the suite again and carries on by itself once it passes.',
      context: { hold: 'baseline', batch: n, tip, green: before.green, culprit: run.culprit ?? null, commit: run.commit ?? null, reason, detail, output,
        ...(run.changedDiagnosis === true ? { failure: { failed: run.tipEntry?.failed ?? null,
          outputSha256: run.tipEntry?.outputSha256 ?? null, diagnostics: run.tipEntry?.failureDiagnostics ?? null,
          diagnosticExcerpt: run.tipEntry?.failureExcerpt ?? '', outputTail: boundedTail(ctx, run.tipTail || '') } } : {}),
        ...(foreign === null ? {} : { foreign }), ...flakesOf(run) },
      notify: false,
      signal: run.signal,
    })
  }
  if (fingerprint !== null) {
    changeState(ctx, current, (stored) => {
      stored.batch.failing.diagnosis = { fingerprint, green: before.green, escalationId: question.id }
    })
  }
  ctx.journal.append('batch.result', {
    n, result, tip, green: before.green, culprit: run.culprit ?? null, commit: run.commit ?? null, reverted: [], revert: null, measured: run.measured, reason, summary,
    ...(foreign === null ? {} : { foreign }), ...flakesOf(run),
  })
  await notify(ctx, { event: 'batch.result', message: summary, signal: run.signal })
  return { ran: true, n, result, summary, culprit: run.culprit ?? null, reverted: [], revert: null, reason }
}

/**
 * The batched run's numbered record directory (`batches/<n>/`, section 7.10).
 * @param {object} ctx
 * @param {number} n
 * @returns {string}
 */
export function batchDir(ctx, n) {
  if (!Number.isInteger(n) || n < 1) throw new RatchetError('E_USAGE_PATH', `invalid batch number: ${JSON.stringify(n)}`, { value: n })
  return join(ctx.stateDir, 'batches', String(n))
}
