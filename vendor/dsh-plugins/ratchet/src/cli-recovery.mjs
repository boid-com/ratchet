/** Pause, recover, or reconcile integration history without bypassing protected checks. */
import { keptAdvice, putBackIntegration, setAsideWork, settleSetAsideQuestions } from './batch.mjs'
import { actorFields, brief, humanAction, open, refuseAgent, usage } from './cli-common.mjs'
import { locked } from './cli-lock.mjs'
import { protectedFilesOnly } from './contract.mjs'
import { EXIT, RatchetError, isRatchetError } from './errors.mjs'
import { openEscalation, openEscalations, resolveEscalation } from './escalations.mjs'
import { durationMs } from './flow.mjs'
import { createExclusive, exists, jsonText, readTextIfExists, removeFile, writeAtomic } from './fsx.mjs'
import { applyResume } from './holds.mjs'
import { acceptIntegration, checkRefs, syncMain } from './integrate.mjs'
import { FOREIGN_REF_PREFIX, integrationRef, loadTasks } from './ledger.mjs'
import { OPERATOR_FILES } from './lessons.mjs'
import { PAUSE_REASON_MAX_CHARS, pauseWords, readPause } from './pause.mjs'
import { isObject } from './records.mjs'
import { loadState, updateState } from './state.mjs'
import { sentinelExplained, sentinelOf } from './tick.mjs'
import { agentCaller } from './vouch.mjs'

/**
 * Change `state.json` from a command that holds no lock. A state file that is not what ratchet wrote is
 * a refusal: the command changes nothing, and the human seals the file first.
 * @param {object} ctx
 * @param {string} command
 * @param {(state: object) => void} change
 * @returns {object} the state as written
 * @throws {RatchetError} `E_PRECONDITION_STATE` (exit 3)
 */
function changeStateUnlocked(ctx, command, change) {
  try {
    return updateState(ctx, (state) => {
      change(state)
    })
  } catch (error) {
    if (!isRatchetError(error, 'E_INTEGRITY_VIOLATION') && !isRatchetError(error, 'E_STATE_INVALID')) throw error
    throw new RatchetError(
      'E_PRECONDITION_STATE',
      `state.json is not what ratchet wrote (${error.message}); "${command}" changed nothing. Restore the file, or run "ratchet trust" to accept it as it is, then run "ratchet ${command}" again.`,
      { command },
    )
  }
}

/**
 * `ratchet pause [--for <duration>] [--reason "<text>"]`: create `PAUSE`, recording who paused, when, why and
 * until when (FLOW.md F25.2); takes no lock. With `--for` the first cycle after that time resumes by itself. On
 * a run already paused, `--for` or `--reason` changes the pause (its start and what is not given are kept);
 * without either nothing changes.
 */
export async function cmdPause(cli) {
  const reason = cli.options.reason === undefined ? null : String(cli.options.reason).replace(/\s+/g, ' ').trim()
  if (reason !== null && (reason === '' || reason.length > PAUSE_REASON_MAX_CHARS)) throw usage(`--reason takes 1 to ${PAUSE_REASON_MAX_CHARS} characters`)
  const forMs = cli.options.for === undefined ? null : durationMs(cli.options.for)
  if (cli.options.for !== undefined && !(forMs > 0)) throw usage(`--for takes a duration in minutes, hours or days, such as 30m, 2h or 1d, got ${JSON.stringify(cli.options.for)}`)
  const ctx = await open(cli)
  const agent = agentCaller(cli.env, null)
  const by = cli.by ?? (agent === null ? 'human' : `agent:${agent}`)
  const until = forMs === null ? null : new Date(ctx.clock.now().getTime() + forMs).toISOString()
  const created = createExclusive(ctx.paths.pause(), jsonText({ at: ctx.clock.iso(), by, reason, until }))
  const changed = created || reason !== null || until !== null
  if (!created && changed) {
    const current = readPause(ctx)
    writeAtomic(ctx.paths.pause(), jsonText({ at: current?.at ?? ctx.clock.iso(), by, reason: reason ?? current?.reason ?? null, until: until ?? current?.until ?? null }))
  }
  // A sentinel somebody created by hand becomes the human's own by this command.
  if (changed || !sentinelExplained(ctx, 'pause')) humanAction(cli, ctx, { action: 'pause', ...(reason === null ? {} : { reason }), ...(until === null ? {} : { until }) })
  const pause = readPause(ctx)
  const ends = pause?.until ? `it resumes by itself at ${pause.until}, or with "ratchet resume"` : '"ratchet resume" continues'
  cli.print({ paused: true, changed, pause }, [created ? `paused: running work finishes, nothing new starts; ${ends}` : changed ? `the pause is changed: ${pauseWords(pause, ctx.clock.now().getTime())}` : 'already paused'])
  return EXIT.OK
}

/** `ratchet resume`: remove `PAUSE`, clear `no-progress` and the role retry caps; takes no lock. */
export async function cmdResume(cli) {
  const ctx = await open(cli)
  changeStateUnlocked(ctx, 'resume', (state) => {
    applyResume(state, ctx.config)
  })
  const removed = removeFile(ctx.paths.pause())
  humanAction(cli, ctx, { action: 'resume' })
  cli.print({ paused: false, changed: removed }, [removed ? 'resumed: PAUSE removed; the no-progress counter and the role retry caps are cleared' : 'not paused; the no-progress counter and the role retry caps are cleared'])
  return EXIT.OK
}

/** `ratchet halt "<reason>"`: create `HALT`; takes no lock and always works. */
export async function cmdHalt(cli) {
  const ctx = await open(cli)
  const reason = cli.args.join(' ').trim() || 'halted by the human'
  const at = ctx.clock.iso()
  const created = createExclusive(ctx.paths.halt(), jsonText({ reason, at }))
  if (created || !sentinelExplained(ctx, 'halt')) ctx.journal.append('halt', { reason, ...actorFields(cli) })
  if (created) {
    try {
      updateState(ctx, (state) => {
        state.halted = { reason, at }
      })
    } catch (error) {
      // The sentinel is what stops the supervisor; a state file that cannot be written does not undo it.
      if (!isRatchetError(error, 'E_INTEGRITY_VIOLATION') && !isRatchetError(error, 'E_STATE_INVALID')) throw error
      ctx.log('warn', `the supervisor is halted, but state.halted could not be recorded: ${error.message}`)
    }
  }
  cli.print({ halted: true, changed: created, reason }, [created ? `halted: ${reason}. Running work is killed at the next poll; "ratchet unhalt" continues` : 'already halted'])
  return EXIT.OK
}

/** `ratchet unhalt`: remove `HALT`, reset `consecutiveCrashes`; takes no lock. */
export async function cmdUnhalt(cli) {
  const ctx = await open(cli)
  changeStateUnlocked(ctx, 'unhalt', (state) => {
    state.halted = null
    state.consecutiveCrashes = 0
  })
  const removed = removeFile(ctx.paths.halt())
  ctx.journal.append('unhalt', { action: 'unhalt', ...actorFields(cli) })
  const sealed = ctx.integrity.verify()
  if (!sealed.ok) ctx.log('warn', `the state directory still differs from what ratchet wrote (${sealed.paths.join(', ')}): the next tick will halt again. "ratchet restore" puts those files back; "ratchet trust" seals them as they are.`)
  const closed = closeHaltQuestions(ctx, { recordHolds: sealed.ok && await refsHold(ctx) })
  cli.print({ halted: false, changed: removed, closed }, [
    removed ? 'unhalted: HALT removed and the crash counter reset' : 'not halted; the crash counter is reset',
    ...(closed.length === 0 ? [] : [`closed ${closed.join(', ')}: the halt that opened ${closed.length === 1 ? 'it' : 'them'} has ended`]),
  ])
  return EXIT.OK
}

/** FLOW.md F19.3: why ratchet closes a question a halt opened, by its kind. */
const HALT_ENDED = Object.freeze({
  'crash-loop': 'The halt ended: "ratchet unhalt" reset the crash counter. A new question opens if the supervisor fails again.',
  integrity: 'The halt ended: what was changed outside ratchet is put back or sealed, and the record and its branches are as ratchet wrote them. A new question opens if they change again.',
})

/**
 * FLOW.md F19.3: when a halt ends, close the questions it opened, with why (`resolvedBy: "ratchet"`), unless
 * something in them is still to be decided: an integrity question stays open while the record or a ratchet
 * branch still differs, as the next tick halts on it again. A halt's questions are about no task; a
 * `crash-loop` question about a task is a hold's (F17.5), which no halt opened and `unhalt` does not end.
 * @param {object} ctx
 * @param {{ recordHolds: boolean }} facts the sealed record verifies and every ratchet ref is where it says
 * @returns {string[]} the ids closed
 */
function closeHaltQuestions(ctx, { recordHolds }) {
  const closing = openEscalations(ctx).filter((escalation) => escalation.taskId === null && (escalation.kind === 'crash-loop' || (escalation.kind === 'integrity' && recordHolds)))
  return closing.map((escalation) => resolveEscalation(ctx, escalation.id, { answer: HALT_ENDED[escalation.kind], by: 'ratchet' }).id)
}

/**
 * FLOW.md F19: whether every ratchet ref is where the record says, after `unhalt`; when the integration branch
 * is not, say so: the next tick would halt again. Reads only; never throws.
 * @param {object} ctx
 * @returns {Promise<boolean>}
 */
async function refsHold(ctx) {
  try {
    const refs = await checkRefs(ctx)
    const moved = refs.violations.find((violation) => violation.ref === integrationRef(ctx.config))
    if (moved !== undefined) ctx.log('warn', `the integration branch ${ctx.config.integrationBranch} is at ${moved.actual ?? 'nothing'}, not at ${moved.expected}, the tip ratchet recorded: the next tick will halt again. "ratchet restore" puts it back and keeps its commits on a ratchet/foreign/ branch.`)
    return refs.ok
  } catch (error) {
    ctx.log('warn', `the ratchet branches could not be looked at: ${error?.message ?? error}`)
    return false
  }
}

/**
 * The content of the `sync` escalation for a sync that did not go through.
 * @param {object} ctx
 * @param {object} result from `integrate.syncMain`, `conflict` or `failed`
 * @returns {{ kind: 'sync', question: string, recommendation: string, context: object }}
 */
function syncEscalation(ctx, result) {
  const { mainBranch, integrationBranch } = ctx.config
  if (result.result === 'conflict') {
    return {
      kind: 'sync',
      question: `"ratchet sync" could not merge ${mainBranch} into ${integrationBranch}: the merge conflicts in ${result.paths.join(', ')}. Which side is right?`,
      recommendation: `Integration was left unchanged. Resolve the conflict on ${mainBranch} (for example by merging ${integrationBranch} into it and fixing the conflicts yourself), then run "ratchet sync" again and close this escalation with "ratchet decide".`,
      context: { result: 'conflict', from: result.from, main: result.main, paths: result.paths, messages: result.messages ?? [] },
    }
  }
  return {
    kind: 'sync',
    question: `"ratchet sync" did not advance ${integrationBranch}: on the merge of ${mainBranch}, project.${result.step} is ${result.state} (${result.detail}). Is ${mainBranch} broken, or the command?`,
    recommendation: `Integration was left unchanged. Repair ${mainBranch} (or the ${result.step} command in config.json, then "ratchet trust") so that setup and regression pass on the merge, run "ratchet sync" again and close this escalation with "ratchet decide".`,
    context: { result: 'failed', from: result.from, main: result.main, step: result.step, state: result.state, detail: result.detail, tail: result.tail ?? '' },
  }
}

/** `ratchet sync`: merge the main branch into integration behind the regression gate. */
export async function cmdSync(cli) {
  const ctx = await open(cli)
  return locked(cli, ctx, { stoppable: true }, async (signal) => {
    const result = await syncMain(ctx, { signal })
    if (result.result === 'aborted') return EXIT.INTERRUPTED
    humanAction(cli, ctx, { action: 'sync', result: result.result })
    const { mainBranch, integrationBranch } = ctx.config
    if (result.result === 'up-to-date' || result.result === 'advanced') {
      cli.print(
        { result: result.result, from: result.from, to: result.to, main: result.main },
        [result.result === 'advanced' ? `${integrationBranch} advanced from ${result.from} to ${result.to} (${mainBranch} is ${result.main})` : `${integrationBranch} already contains ${mainBranch} (${result.main}); nothing to do`],
      )
      return EXIT.OK
    }
    if (result.result === 'held') {
      cli.print({ result: 'held', detail: result.detail }, [`not synced: ${result.detail}`])
      return EXIT.NO
    }
    const content = syncEscalation(ctx, result)
    const same = openEscalations(ctx, { kind: 'sync' }).find((open) => isObject(open.context) && open.context.main === result.main && open.context.from === result.from && open.context.result === result.result)
    const escalation = same ?? await openEscalation(ctx, { ...content, signal })
    cli.print(
      { result: result.result, from: result.from, main: result.main, detail: result.detail, escalation: escalation.id },
      [`not synced: ${brief(result.detail, 600)}`, `escalation ${escalation.id} ${same === undefined ? 'was opened' : 'is open'}; ${integrationBranch} is unchanged`],
    )
    return EXIT.NO
  })
}

/**
 * `ratchet integration adopt <commit>` (FLOW.md F17.3): bring one commit into the integration branch behind
 * the same gate as `sync` (setup and the regression baseline on the result), journaled with `by: "adopt"`.
 * A person's command under the lock, never queued: it integrates code no task made and no reviewer read.
 */
export async function cmdIntegrationAdopt(cli) {
  const ctx = await open(cli)
  refuseAgent(cli, ctx, 'integration adopt')
  const source = await ctx.git.resolveCommit(cli.args[0])
  if (source === null) throw usage(`integration adopt: ${JSON.stringify(cli.args[0])} does not name a commit`)
  return locked(cli, ctx, { stoppable: true }, async (signal) => {
    const { integrationBranch } = ctx.config
    const again = await againOnTip(ctx, source)
    if (again.conflict) {
      cli.print({ result: 'conflict', commit: source }, [`not adopted (conflict): the change of ${source} was taken out of ${integrationBranch}, and making it again on the tip conflicts with later work; ${integrationBranch} is unchanged`])
      return EXIT.NO
    }
    const result = await syncMain(ctx, { signal, source: again.commit, by: 'adopt' })
    if (result.result === 'aborted') return EXIT.INTERRUPTED
    humanAction(cli, ctx, { action: 'integration.adopt', commit: source, result: result.result, ...(again.commit === source ? {} : { again: again.commit }) })
    const advanced = result.result === 'advanced'
    // FLOW.md F20: adopted set-aside work is settled; its question closes once all of it is.
    const settled = advanced || result.result === 'up-to-date' ? settleSetAsideQuestions(ctx) : []
    cli.print({ result: result.result, from: result.from, to: result.to, commit: source, ...(result.detail ? { detail: result.detail } : {}), ...(settled.length === 0 ? {} : { settled }) }, [
      advanced ? `${integrationBranch} advanced from ${result.from} to ${result.to}: ${source} is adopted`
        : result.result === 'up-to-date' ? `${integrationBranch} already contains ${source}; nothing to do`
          : `not adopted (${result.result}): ${brief(result.detail ?? '', 600)}; ${integrationBranch} is unchanged`,
      ...(settled.length === 0 ? [] : [`closed ${settled.join(', ')}: all the set-aside work it asked about is settled`]),
    ])
    return advanced || result.result === 'up-to-date' ? EXIT.OK : EXIT.NO
  })
}

/**
 * FLOW.md F20: the full ref of a piece of set-aside work, named as `refs/heads/ratchet/foreign/<stamp>`,
 * `ratchet/foreign/<stamp>` or `<stamp>`.
 * @param {string} name
 * @returns {string}
 */
function setAsideRef(name) {
  if (name.startsWith(FOREIGN_REF_PREFIX)) return name
  if (name.startsWith('ratchet/foreign/')) return `refs/heads/${name}`
  return `${FOREIGN_REF_PREFIX}${name}`
}

/**
 * `ratchet integration discard <branch> [--delete]` (FLOW.md F20): a person's word that a piece of set-aside
 * work is not wanted, journaled with who and when (`integration.discarded`, `human.action`). The branch, and so
 * the commits, stay unless `--delete` says to remove it. For work the batched suite took out, its question
 * closes once all its work is settled. Allowed while halted or paused; an inbox command.
 */
export async function cmdIntegrationDiscard(cli) {
  const ctx = await open(cli)
  const ref = setAsideRef(cli.args[0])
  const deleting = cli.options.delete === true
  return locked(cli, ctx, {}, async () => {
    const work = (await setAsideWork(ctx)).find((entry) => entry.ref === ref)
    if (work === undefined) throw usage(`integration discard: ${JSON.stringify(cli.args[0])} is no set-aside work; "ratchet status" lists each under ratchet/foreign/`)
    const name = ref.slice('refs/heads/'.length)
    if (work.state === 'adopted') {
      cli.print({ ref, commit: work.commit, state: 'adopted', changed: false }, [`not discarded: ${name} was ${work.settled.how === 'contract' ? 'given to a task' : 'adopted'} (${work.settled.at}); there is nothing to discard`])
      return EXIT.NO
    }
    if (work.state === 'dismissed' && !deleting) {
      cli.print({ ref, commit: work.commit, state: 'dismissed', changed: false }, [`${name} was already recorded as not wanted (${work.settled.at}${work.settled.by === null ? '' : `, ${work.settled.by}`}); nothing changed`])
      return EXIT.OK
    }
    ctx.journal.append('integration.discarded', { ref, commit: work.commit, deleted: deleting, form: work.form, question: work.question, ...actorFields(cli) })
    if (deleting) await ctx.git.deleteRef(ref, work.commit)
    humanAction(cli, ctx, { action: 'integration.discard', ref, commit: work.commit, deleted: deleting })
    const settled = settleSetAsideQuestions(ctx)
    cli.print({ ref, commit: work.commit, state: 'dismissed', changed: true, deleted: deleting, settled }, [
      deleting ? `${name} is recorded as not wanted, and the branch is deleted (the commit was ${work.commit})` : `${name} is recorded as not wanted; the branch stays, so its commit is still there and can still be adopted ("--delete" removes the branch)`,
      ...(settled.length === 0 ? [] : [`closed ${settled.join(', ')}: all the set-aside work it asked about is settled`]),
    ])
    return EXIT.OK
  })
}

/** FLOW.md F19: why `ratchet restore` left the integration branch where it is, by `putBackIntegration`'s reason. */
const NOT_PUT_BACK = Object.freeze({
  'no-tip': (branch, put, tip) => `${branch} was not put back: the tip the record names (${tip}) is not a commit`,
  'in-flight': (branch, put, tip, state) => `${branch} was not put back: an integration is in flight (from ${state.integrating.from} to ${state.integrating.to}), and the branch holds neither end of it, so ratchet cannot tell where its recovery would find it. The way out is a person's: put the branch at one of the two by hand ("git update-ref refs/heads/${branch} ${state.integrating.from}"), then "ratchet unhalt"; the next cycle's recovery finishes or undoes the integration`,
  'ratchets-own': (branch, put) => `${branch} was not put back: it holds ${put.commit}, which ratchet itself made or accepted after the tip its record names, so the record is behind ratchet's own work and no outside change explains that; putting the branch back would undo that work. "ratchet doctor" shows the refs and the ledger`,
  'checked-out': (branch, put) => `${branch} was not put back: it is checked out in ${put.checkouts.join(', ')}, and moving it would leave that working tree showing the difference as staged changes; switch that worktree to another branch and run "ratchet restore" again`,
  moved: (branch) => `${branch} was not put back: it moved again meanwhile; run "ratchet restore" again`,
})

/**
 * `ratchet restore` (FLOW.md F19): put back from ratchet's own record what was changed outside it, once and on
 * a person's word, as `limits.onOutsideEdit: "restore"` does by itself. First the files that keep a sealed
 * copy (state.json, task records while that option is on, the operator files as `limits.onOperatorEdit`
 * says), each edit set aside; then, once the record verifies, the integration branch to the tip the state
 * names, the commits it was moved to kept on `ratchet/foreign/<stamp>`, never back past ratchet's own work
 * (`putBackIntegration`). It accepts nothing and ends no halt: `unhalt` does, and `integration adopt` brings
 * what was kept in through the gate. Allowed while halted or paused; an inbox command that a halted cycle
 * applies too.
 */
export async function cmdRestore(cli) {
  const ctx = await open(cli)
  return locked(cli, ctx, { verify: false }, async () => {
    const { integrationBranch } = ctx.config
    const sealed = ctx.integrity.verify({ asked: true })
    const files = (sealed.restored ?? []).map((entry) => entry.path)
    const lines = files.length === 0 ? [] : [`put back from the sealed record: ${files.join(', ')} (each edit is kept under set-aside/; "ratchet notes" names the command for each field)`]
    const answer = (fields, code, more) => {
      humanAction(cli, ctx, { action: 'restore', files, ...fields })
      cli.print({ files, branch: null, remaining: [], ...fields }, [...lines, ...more])
      return code
    }
    if (!sealed.ok) {
      const named = (list) => list.map((violation) => `${violation.path} (${violation.reason})`).join(', ')
      const meant = sealed.violations.filter((violation) => Object.hasOwn(OPERATOR_FILES, violation.path))
      const unvouched = sealed.violations.filter((violation) => !meant.includes(violation))
      return answer({ remaining: sealed.paths }, EXIT.NO, [
        ...(meant.length === 0 ? [] : [`left as edited, since a hand edit of these is often meant: ${named(meant)}; if it is, "ratchet trust" seals it`]),
        ...(unvouched.length === 0 ? [] : [`not put back, as ratchet has no copy of them it can vouch for: ${named(unvouched)}; "ratchet trust" seals them as they are, if they are right`]),
        `${integrationBranch} was not looked at, as it is judged against the record once the record holds: after that, run "ratchet restore" again (it puts the branch back if it was moved), then "ratchet unhalt"; "ratchet integration adopt <commit>" brings in what it keeps, through the gate`,
      ])
    }
    // The configuration this process read is the one that was edited: no branch is judged by it.
    if (files.includes('config.json')) {
      return answer({}, EXIT.NO, [`config.json was put back, so run "ratchet restore" again for ${integrationBranch}: this run read config.json as it was edited, and judges no branch by it. Then "ratchet unhalt", and "ratchet integration adopt <commit>" for what it keeps. If the edit of config.json was meant, "ratchet config set" applies it (the note names each field)`])
    }
    const state = loadState(ctx)
    const refs = await checkRefs(ctx, { state, tasks: loadTasks(ctx) })
    const moved = refs.violations.find((violation) => violation.ref === integrationRef(ctx.config))
    const others = refs.violations.filter((violation) => violation !== moved)
    let branch = null
    if (moved !== undefined) {
      const put = await putBackIntegration(ctx, { state, actual: moved.actual, limit: false })
      if (!put.done) return answer({ remaining: refs.violations.map((violation) => violation.ref), refused: put.why }, EXIT.NO, [NOT_PUT_BACK[put.why](integrationBranch, put, state.integration, state)])
      branch = { from: put.from, to: put.to, kept: put.kept }
      const where = put.inFlight ? 'the end of the integration in flight that it held: the next cycle\'s recovery finishes or undoes that integration' : 'the tip ratchet recorded'
      lines.push(`${integrationBranch} put back from ${put.from ?? 'nothing'} to ${put.to}, ${where}${put.kept === null ? '' : `; the commits it was moved to are kept on ${put.kept.slice('refs/heads/'.length)}, which ratchet never deletes`}`, await keptAdvice(ctx, put))
    }
    if (others.length > 0) {
      return answer({ branch, remaining: others.map((violation) => violation.ref) }, EXIT.NO, [`still not where the record says, and ratchet puts back only the integration branch: ${others.map((violation) => `${violation.ref} is ${violation.actual ?? 'missing'}, expected ${violation.expected ?? 'no such ref'}`).join('; ')}`])
    }
    if (files.length === 0 && branch === null) return answer({}, EXIT.OK, ['nothing was changed outside ratchet; nothing to put back'])
    return answer({ branch }, EXIT.OK, sentinelOf(ctx) === 'halt' ? ['the supervisor is still halted: "ratchet unhalt" lets it work again'] : [])
  })
}

/**
 * FLOW.md F17.5: a commit the batched suite took out (an ancestor of the sealed tip whose change the tip no
 * longer has) is adopted again as a new commit on the tip that makes its change once more; any other commit is
 * adopted as it is.
 * @param {object} ctx holding the lock
 * @param {string} source
 * @returns {Promise<{ commit: string, conflict: boolean }>}
 */
async function againOnTip(ctx, source) {
  const tip = loadState(ctx).integration
  const asIs = { commit: source, conflict: false }
  if (typeof tip !== 'string' || source === tip || !(await ctx.git.isAncestor(source, tip))) return asIs
  const parents = (await ctx.git.ok(['rev-list', '--parents', '-n', '1', source])).trim().split(/\s+/).slice(1)
  if (parents.length !== 1) return asIs
  const merged = await ctx.git.mergeTree({ base: parents[0], ours: tip, theirs: source })
  if (merged.conflict) return { commit: source, conflict: true }
  if (merged.tree === await ctx.git.treeOf(tip)) return asIs
  return { commit: await ctx.git.commitTree({ tree: merged.tree, parents: [tip], message: `ratchet: adopt ${source} again` }), conflict: false }
}

/** `ratchet trust`: re-seal the integrity manifest after a manual edit. */
/** Characters of a field's value `trust` records in full (FLOW.md F15.2); a longer one is described. */
const TRUST_VALUE_CHARS = 200

/**
 * FLOW.md F15.2: what `trust` accepts in state.json, field by field, against its last sealed copy.
 * @param {unknown} before
 * @param {unknown} after
 * @returns {{ field: string, from: unknown, to: unknown }[]}
 */
function stateFieldChanges(before, after) {
  const shown = (value) => {
    if (value === undefined) return null
    const text = JSON.stringify(value)
    return text.length <= TRUST_VALUE_CHARS ? value : `<${Array.isArray(value) ? 'an array' : `a${typeof value === 'object' ? 'n object' : ` ${typeof value}`}`} of ${text.length} characters>`
  }
  const a = before !== null && typeof before === 'object' ? before : {}
  const b = after !== null && typeof after === 'object' ? after : {}
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
    .filter((field) => JSON.stringify(a[field]) !== JSON.stringify(b[field]))
    .map((field) => ({ field, from: shown(a[field]), to: shown(b[field]) }))
}

/**
 * FLOW.md F15.2: what a `trust` accepts: each file it seals as it is, with state.json's fields from and to,
 * and the integration ref's move when `integration` is one of them.
 * @param {object} ctx
 * @param {{ violations: { path: string, reason: string }[] }} before
 * @returns {{ changes: object[], moved: { ref: string, from: string, to: string } | null }}
 */
function trustChanges(ctx, before) {
  const parse = (text) => {
    try {
      return text === null ? null : JSON.parse(text)
    } catch {
      return null
    }
  }
  let moved = null
  const changes = before.violations.map((violation) => {
    if (violation.path !== 'state.json') return { path: violation.path, reason: violation.reason }
    const sealed = parse(readTextIfExists(ctx.paths.sealedCopy('state.json')))
    const now = parse(readTextIfExists(ctx.paths.state()))
    const fields = sealed === null || now === null ? null : stateFieldChanges(sealed, now)
    const integration = fields?.find((entry) => entry.field === 'integration')
    if (typeof integration?.from === 'string' && typeof integration?.to === 'string') moved = { ref: integrationRef(ctx.config), from: integration.from, to: integration.to }
    return { path: violation.path, reason: violation.reason, fields }
  })
  return { changes, moved }
}

/**
 * FLOW.md F15.4 (NX-22, the owner's decision): `trust` does not accept a move of the integration
 * branch whose commits only add protected files. Test files seeded by hand for work not built yet would hold the
 * line red or mislead the bisect; they belong in their tasks' contracts, and tests that pass already come in
 * through the gate. Throws, naming both ways, before anything is sealed.
 * @param {object} ctx
 * @param {{ commits: string[], files: string[] } | null} seeded what `protectedFilesOnly` found of the move
 * @param {{ from: string, to: string } | null} moved
 */
function refuseSeeded(ctx, seeded, moved) {
  if (seeded === null || moved === null) return
  const branch = ctx.config.integrationBranch
  const one = seeded.commits.length === 1
  throw new RatchetError(
    'E_PRECONDITION_SEEDED',
    `trust does not accept this move of ${branch}: ${one ? 'its commit only adds' : 'its commits only add'} protected files (${seeded.files.join(', ')}), test files that belong in their tasks' contracts. Run "ratchet restore" (it puts the branch back at ${moved.from}), then "ratchet task contract <task> --contract-ref ${moved.to}" (or "ratchet task add ... --contract-ref ${moved.to}" for a new task). If the tests pass already, "ratchet integration adopt ${moved.to}" brings them in through the gate`,
    { from: moved.from, to: moved.to, commits: seeded.commits, files: seeded.files },
  )
}

export async function cmdTrust(cli) {
  const ctx = await open(cli)
  refuseAgent(cli, ctx, 'trust')
  return locked(cli, ctx, { verify: false }, async () => {
    const before = ctx.integrity.verify({ restore: false })
    const { changes, moved } = trustChanges(ctx, before)
    refuseSeeded(ctx, moved === null ? null : await protectedFilesOnly(ctx, moved), moved)
    const sealed = ctx.integrity.trust()
    humanAction(cli, ctx, { action: 'trust', files: sealed.files, accepted: before.paths, ...(changes.length === 0 ? {} : { changes }), ...(moved === null ? {} : { refs: [moved] }) })
    // FLOW.md F15.2: the commits the branch was moved to are known points from now on.
    const commits = moved === null ? null : await acceptIntegration(ctx, { from: moved.from, to: moved.to, by: 'trust' })
    cli.print(
      { files: sealed.files, accepted: before.violations, ...(moved === null ? {} : { moved: { ...moved, commits: commits.length } }) },
      [
        `sealed ${sealed.files} file(s) and the journal as they are on disk`,
        ...(before.ok ? ['nothing had changed since the last seal'] : [`accepted: ${before.violations.map((violation) => `${violation.path} (${violation.reason})`).join(', ')}`]),
        // FLOW.md F19.3: what accepting a hand move means, in words a person can quote.
        ...(moved === null ? [] : [`accepted the move of ${ctx.config.integrationBranch} from ${moved.from} to ${moved.to}: ${commits.length} commit${commits.length === 1 ? '' : 's'} that no task made, which no gate checked ("ratchet restore" and "ratchet integration adopt <commit>" are the checked way)`]),
        ...(exists(ctx.paths.halt()) ? ['the supervisor is still halted: run "ratchet unhalt" when you are done'] : []),
      ],
    )
    return EXIT.OK
  })
}
