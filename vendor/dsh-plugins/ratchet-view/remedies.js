/**
 * What the guard tells the operator to do instead (stage 1b): the supported command for each refused hand edit, fitted
 * to the run in view, and written as the full command line that runs it.
 *
 * - **The command line (lane R, RS-CMD):** every remedy starts with the project's own Ratchet line, as the UI server
 *   composes it for the website too (`run.ratchet.line` from the status route: the project's Ratchet entry, then
 *   `--repo`, then `--state`). A bare `ratchet` fails on a machine without one on the PATH, and a newer one there would
 *   act on an older release's state. Without the line (no bridge, or a server that cannot name it) the guard says so
 *   plainly and writes `<this project's ratchet>` where the line goes; it never guesses.
 * - **The release:** a remedy that needs a capability (`version --json`, section 11.1) is named only when the run's
 *   release has it (`run.capabilities`, read from that release's source); unknown, the guard names only what every
 *   release since `da327fb` has. The live run's `da327fb` has no `task priority`, `task edit`, `task hold`, `task
 *   contract`, `goal set`, `integration adopt` or `limits.onOutsideEdit`.
 * - **The state:** while the run is stopped, a remedy that refuses until `unhalt` (`task contract`, `task add
 *   --contract-ref`, `integration adopt`, `sync`) is not named. When it is stopped for something changed outside
 *   Ratchet (`integrity: <paths>`), every refusal carries the way out, and `unhalt` is named only at its step there:
 *   - a ratchet branch moved by hand: Ratchet's commands still work. A release with `ratchet restore` (FL-19,
 *     `records.restore-command`) puts the branch back itself, from this conversation. An older one has no command
 *     for it, so the way out is steps for a terminal outside the conversation, and the text says so.
 *   - a sealed file changed by hand (`state.json`, a task record, …; lane R, G-M1): until it is put back or
 *     accepted, every command that changes the state refuses, `unhalt` included. With `ratchet restore` the way out
 *     is restore, then unhalt; one restore covers a moved branch too. Without it the text says plainly that no
 *     command puts the file back and that `trust` accepts it as it is, unchecked (for `state.json` whatever it
 *     records, a moved branch included, as on 20 November). The commands for what was meant come after the way out,
 *     fitted to the run it leaves.
 * - **Who runs it (NX-21, NX-24):** a release with `vouch.person` refuses to an agent `trust`, `integration adopt`,
 *   `task drop-check`, `flaky confirm`, `goal approve`, `goal set --approve`, `task edit --accept`, `ruling adopt` and
 *   `ruling add`, `decide` and `decisions set`. The guard speaks to an agent, so each such step is still named, followed by "the owner's": the
 *   owner runs it, in their own terminal or on the web page. Without the capability nothing is added.
 * - **Tested:** `tools/dsh-view/test/guard-remedies.test.ts` takes every line the guard prints for a state, fills in
 *   its placeholders, and runs it through a shell, as printed, in a sandbox in that state; none may refuse.
 *
 * A remedy is one command: its words after the Ratchet line, with placeholders (`<task>`, `<n>`, `<question>`,
 * `<key>`, `<json>`, `<file>`, `<config-file>`, `<ref>`, `<commit>`, `"<title>"`, `"<why>"`, `"<answer>"`,
 * `"<text>"`, `"<goal>"`, `"<check>"`), and a note.
 */

/** What the guard knows of the run; a null field is unknown. */
export const UNKNOWN_RUN = Object.freeze({
  repo: null,
  halted: null,
  integration: null,
  sealedIntegration: null,
  capabilities: null,
  ratchet: null,
})

/** Where the Ratchet line goes when it is not known. */
export const UNKNOWN_LINE = "<this project's ratchet>"

/**
 * One remedy: its words, a note, the capability it needs (null: every release has it), whether it works while the run
 * is stopped, and whether it restarts the run (named only where no way out names that step).
 */
const remedy = (words, note, { needs = null, whileStopped = true, restarts = false } = {}) =>
  Object.freeze({ words, note, needs, whileStopped, restarts })

const NEW_TASK = ['task', 'add', '--title', '"<title>"', '--goal', '"<goal>"', '--check', '"<check>"', '--contract-ref']

/** The remedies, by what was edited by hand. */
export const REMEDIES = Object.freeze({
  config: [
    remedy(['config', 'set', '<key>', '<json>'], 'one key, validated and sealed; safe while a cycle runs'),
    remedy(['config', 'set', '--file', '<config-file>'], 'the whole file, validated and sealed'),
  ],
  task: [
    remedy(['task', 'priority', '<task>', '<n>'], 'for a waiting task', { needs: 'task.priority' }),
    remedy(['task', 'edit', '<task>', '--title', '"<title>"'], 'also --scope, --dep and more, for a waiting task', { needs: 'task.edit' }),
    remedy(['task', 'hold', '<task>', '"<why>"'], 'keeps a ready task from starting', { needs: 'task.hold' }),
    remedy(['task', 'retry', '<task>'], 'a failed, blocked or held task back to ready'),
    remedy(['task', 'contract', '<task>', '--contract-ref', '<ref>'], 'gives a task the test files <ref> adds', {
      needs: 'task.contract',
      whileStopped: false,
    }),
    remedy(['task', 'reject', '<task>'], 'withdraws a task'),
  ],
  question: [remedy(['decide', '<question>', '"<answer>"'], 'answers a question')],
  decisions: [remedy(['decisions', 'set', '--file', '<file>'], 'replaces DECISIONS.md, sealed')],
  lessons: [
    remedy(['lessons', 'add', '"<text>"'], 'adds one lesson, sealed'),
    remedy(['lessons', 'set', '--file', '<file>'], 'replaces LESSONS.md, sealed'),
  ],
  goal: [remedy(['goal', 'set', '--file', '<file>'], 'writes GOAL.md; --approve also pins it', { needs: 'goal.set' })],
  notes: [remedy(['note', '"<text>"'], 'leaves a note for the operator')],
  other: [
    remedy(['resume'], 'restarts dispatch after a pause'),
    remedy(['help'], 'every command this release has'),
    remedy(['unhalt'], 'restarts a stopped run, once the cause of the stop is dealt with', { restarts: true }),
  ],
  branch: [
    remedy(['task', 'contract', '<task>', '--contract-ref', '<ref>'], 'gives a task the test files <ref> adds', {
      needs: 'task.contract',
      whileStopped: false,
    }),
    remedy([...NEW_TASK, '<ref>'], 'a new task with the test files <ref> adds', { whileStopped: false }),
    remedy(['integration', 'adopt', '<commit>'], 'brings a commit made by hand onto the branch, behind the full test suite', {
      needs: 'integration.adopt',
      whileStopped: false,
    }),
    remedy(['sync'], 'brings the main branch in, behind the full test suite', { whileStopped: false }),
  ],
  // A `ratchet/foreign/` branch: work Ratchet set aside (FL-19's restore, the batched suite). `<branch>` is the one
  // the refused command named. FL-20 records it as not wanted, allowed while the run is stopped.
  foreign: [
    remedy(['integration', 'discard', '<branch>'], 'records that this set-aside work is not wanted; with --delete Ratchet also removes the branch, recorded', {
      needs: 'integration.discard',
    }),
    remedy(['integration', 'adopt', '<commit>'], 'brings a commit of <branch> in, behind the full test suite', {
      needs: 'integration.adopt',
      whileStopped: false,
    }),
  ],
})

/** What a person says about the files, by what follows `.ratchet/`. */
export function kindOf(rest) {
  const name = rest.split(/[\\/]/).pop() ?? ''
  if (rest === 'config.json') return 'config'
  if (/^tasks[\\/]/.test(rest)) return 'task'
  if (/^escalations[\\/]/.test(rest)) return 'question'
  if (name === 'DECISIONS.md') return 'decisions'
  if (name === 'LESSONS.md') return 'lessons'
  if (name === 'GOAL.md') return 'goal'
  if (name === 'NOTES.md') return 'notes'
  return 'other'
}

const has = (run, needs) => needs === null || (run.capabilities ?? []).includes(needs)

/**
 * The commands a release with `vouch.person` (NX-21, NX-24) refuses to an agent, which the operator here is. Their
 * steps are still named, as the owner's: the owner runs them. Without the capability the advice is as it was.
 */
const OWNERS_ONLY = Object.freeze([['trust'], ['integration', 'adopt'], ['task', 'drop-check'], ['flaky', 'confirm'], ['goal', 'approve'], ['ruling', 'adopt'], ['ruling', 'add'], ['decide'], ['decisions', 'set']])
const OWNERS =
  " — the owner's: Ratchet refuses it to an agent, so ask the owner to run it (in their own terminal, or on the project's web page where it offers it)"

/** What follows a step's note: that it is the owner's, where the release says so; else nothing. */
function ownersMark(step, run) {
  if (step.run !== 'ratchet' || !has(run, 'vouch.person')) return ''
  const { words } = step
  const starts = OWNERS_ONLY.some((head) => head.every((word, n) => words[n] === word))
  const flagged = (words[0] === 'goal' && words[1] === 'set' && words.includes('--approve')) || (words[0] === 'task' && words[1] === 'edit' && words.includes('--accept'))
  return starts || flagged ? OWNERS : ''
}

/**
 * What a stop for something changed outside Ratchet (`integrity: <paths>`) names: the ratchet branches moved by hand,
 * and the sealed files changed (paths in the state directory, such as `state.json` or `tasks/T0132.json`); null for
 * any other run.
 * @returns {{ branches: string[], files: string[] } | null}
 */
export function outsideChanges(run) {
  const match = /^integrity:\s*(.*)$/s.exec(run.halted?.reason ?? '')
  if (match === null) return null
  const named = match[1]
    .split(',')
    .map((path) => path.trim())
    .filter((path) => path !== '')
  return {
    branches: named.filter((path) => path.startsWith('refs/heads/ratchet/')).map((path) => path.slice('refs/heads/'.length)),
    files: named.filter((path) => !path.startsWith('refs/')),
  }
}

/** The remedies of a kind that fit the run: its release has them, and they work in its state. */
export function remediesFor(kind, run = UNKNOWN_RUN) {
  const stopped = run.halted !== null && run.halted !== undefined
  // In a stop for an outside change the way out names unhalt at its step; named alone it would come too early.
  const outside = outsideChanges(run) !== null
  return REMEDIES[kind].filter(
    (entry) => has(run, entry.needs) && (!stopped || entry.whileStopped) && !(entry.restarts && outside),
  )
}

/** `a`, `a and b`, `a, b and c`. */
function listOf(names) {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/** The state directory: from the project's Ratchet line, else the repository's `.ratchet`. */
function stateDirOf(run) {
  const argv = run.ratchet?.argv ?? []
  const at = argv.indexOf('--state')
  if (at >= 0 && typeof argv[at + 1] === 'string') return argv[at + 1]
  const inline = argv.find((arg) => arg.startsWith('--state='))
  return inline === undefined ? `${run.repo ?? '<repo>'}/.ratchet` : inline.slice('--state='.length)
}

const UNHALT = Object.freeze({ run: 'ratchet', words: ['unhalt'], why: 'lets the run work again' })

/**
 * The way out of a stop for something changed outside Ratchet, each step `{ run: 'git' | 'ratchet', words, why }`,
 * by one of three ways:
 * - `restore`: the release has `ratchet restore` (FL-19), which puts back the sealed files and a moved branch alike,
 *   from this conversation.
 * - `trust`: no restore, and a sealed file is changed. No command puts it back; `trust` accepts it, unchecked.
 * - `outside`: no restore, and only a branch was moved: steps for a terminal outside the conversation, and `instead`,
 *   Ratchet's own way, when the release has `limits.onOutsideEdit "restore"`.
 * The branch that keeps the hand commits is stamped with the halt's time, else `now` (`keepBranch`).
 * @returns {{ by: 'restore' | 'trust' | 'outside', branch: string | null, files: string[], steps: object[], notes: string[], instead: object[] | null } | null}
 */
export function wayOut(run, now = new Date()) {
  const changed = outsideChanges(run)
  const branch = changed?.branches[0] ?? null
  const files = changed?.files ?? []
  if (branch === null && files.length === 0) return null
  if (has(run, 'records.restore-command')) return restoreWay(run, branch, files)
  if (files.length > 0) return trustWay(run, branch, files, now)
  return outsideWay(run, branch, now)
}

/** The steps that bring the commits of a moved branch in once it is back: adopt, or contract. */
function keptCommitSteps(run) {
  return [
    ...(has(run, 'integration.adopt')
      ? [{ run: 'ratchet', words: ['integration', 'adopt', '<commit>'], why: "brings each kept commit in through the gate; restore's output names the kept commits, and git log on the ratchet/foreign/ branch lists them" }]
      : []),
    ...(has(run, 'task.contract')
      ? [{ run: 'ratchet', words: ['task', 'contract', '<task>', '--contract-ref', '<commit>'], why: 'instead, when the kept commits only add test files: gives them to the task' }]
      : []),
  ]
}

function restoreWay(run, branch, files) {
  const back = [
    ...(files.length > 0 ? [`${listOf(files)} back as Ratchet sealed ${files.length === 1 ? 'it' : 'them'}`] : []),
    ...(branch === null ? [] : [`${branch} back where Ratchet recorded it`]),
  ]
  const why = `puts ${back.join(' and ')}${branch === null ? '' : ', and keeps the commits it was moved to, if any, on ratchet/foreign/<stamp>'}; it exits 4 when it leaves something`
  return {
    by: 'restore',
    branch,
    files,
    steps: [{ run: 'ratchet', words: ['restore'], why }, UNHALT, ...(branch === null ? [] : keptCommitSteps(run))],
    notes: [...(branch === null && files.includes('state.json') ? followedBranch(run) : []), ...restoreLeaves(run, branch, files)],
    instead: null,
  }
}

/** A commit as the text names it. */
const short = (commit) => commit.slice(0, 12)

/**
 * What a hand edit of state.json did to the integration tip, from the status route's two tips (lane F): `moved` when
 * it records another tip than Ratchet sealed, `kept` when the same; null when either is unknown (no sealed copy, as on
 * da327fb, or a server that does not send it).
 */
function stateTip(run) {
  const sealed = run.sealedIntegration
  if (typeof sealed !== 'string' || typeof run.integration !== 'string') return null
  return sealed === run.integration ? 'kept' : 'moved'
}

/**
 * A `state.json` edited to follow a branch moved by hand (20 November): the stop names only `state.json`, but once
 * the record is back, restore puts the branch back to it too and keeps the commits aside (FL-19), which adopt brings in.
 */
function followedBranch(run) {
  const tip = stateTip(run)
  if (tip === 'kept') return []
  const said =
    tip === 'moved'
      ? `state.json was edited to follow a branch moved by hand, as on 20 November: it records ${short(run.integration)} where Ratchet sealed ${short(run.sealedIntegration)}. restore puts the branch back to ${short(run.sealedIntegration)} too and keeps the commits it was moved to on ratchet/foreign/<stamp>.`
      : 'If state.json had been edited to follow a branch moved by hand, as on 20 November, restore puts the branch back too and keeps the commits it was moved to on ratchet/foreign/<stamp>.'
  const adopt = { run: 'ratchet', words: ['integration', 'adopt', '<commit>'] }
  return [
    `${said}${has(run, 'integration.adopt') ? ' Once the run works again:' : ''}`,
    ...(has(run, 'integration.adopt')
      ? [`- ${commandOf(adopt, run)}   (brings a kept commit in through the gate; restore's output names the kept commits, and git log on the ratchet/foreign/ branch lists them)${ownersMark(adopt, run)}`]
      : []),
  ]
}

/**
 * What `ratchet restore` leaves, and so exits 4 for (FL-19 as landed, the flow lead's note of 21 November): its own
 * output then names what it left, why, and what to run next, in order.
 */
function restoreLeaves(run, branch, files) {
  // NX-21: with vouch.person, trust is the owner's.
  const owners = ownersMark({ run: 'ratchet', words: ['trust'] }, run) === '' ? '' : ' "trust" is the owner\'s: Ratchet refuses it to an agent, so ask the owner to run it.'
  return [
    'If restore exits 4, it names what it left, why, and what to run next, in order: run that.',
    ...(files.length === 0
      ? []
      : [`It leaves for "trust", which accepts a file as it is, unchecked, if it is right: a file it has no trustworthy copy of (a task record keeps one only with limits.onOutsideEdit "restore"), and config.json, LESSONS.md or DECISIONS.md under limits.onOperatorEdit "halt".${owners}`]),
    ...(branch === null
      ? []
      : [
          `It leaves ${branch} where it is when moving it could undo Ratchet's own work (a commit Ratchet made or accepted after the recorded tip; "doctor" shows the refs and the ledger), or when it is checked out in a worktree.`,
          // FL-19 (86549e99): in flight, restore puts the branch at the end of the integration it holds, and refuses
          // only when it holds neither; the move it then names is made by hand.
          `During an integration in flight it puts ${branch} at whichever end of that integration the branch holds. If it holds neither, restore names the end to put it at: a move by hand, from a terminal outside this conversation, then unhalt.`,
        ]),
    ...(branch !== null && files.includes('config.json') ? [`When it puts config.json back, it leaves ${branch} for a second "restore".`] : []),
  ]
}

/**
 * The name of the branch that keeps the hand commits: stamped with the halt's time, as the website's standing names
 * it (lane F), so both print the same command and every look at one halt reads the same; with no halt time, `now`.
 * Either way a branch left from an earlier halt is not in the way.
 */
function keepBranch(run, now) {
  const at = run.halted?.at
  const stamp = typeof at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(at) ? at : now.toISOString()
  return `outside/moved-${stamp.slice(0, 19).replace(/[:T]/g, '-')}`
}

/** Putting a moved branch back by hand, for a terminal outside the conversation, and what brings its commits in. */
function branchByHand(run, branch, now) {
  const sealed = run.integration ?? '<sealed-tip>'
  const keep = keepBranch(run, now)
  return {
    back: [
      { run: 'git', words: ['branch', keep, branch], why: 'keeps what was put on the branch by hand' },
      { run: 'git', words: ['update-ref', `refs/heads/${branch}`, sealed], why: 'puts the branch back where Ratchet sealed it' },
    ],
    bringIn: has(run, 'integration.adopt')
      ? [{ run: 'ratchet', words: ['integration', 'adopt', '<commit>'], why: `brings each commit of git log --oneline ${sealed}..${keep} onto the branch, behind the full test suite` }]
      : [
          { run: 'ratchet', words: [...NEW_TASK, '<commit>'], why: `gives a new task the test files a commit of git log --oneline ${sealed}..${keep} adds` },
          // Every release has sync: a hand commit that changes more than test files goes in through the main branch.
          { run: 'ratchet', words: ['sync'], why: `once a commit of git log --oneline ${sealed}..${keep} that changes other files is on the main branch: brings it in, behind the full test suite` },
        ],
  }
}

function trustWay(run, branch, files, now) {
  // A state.json changed by hand may record the moved tip; then the tip the UI read from it is not the sealed one, and
  // the branch cannot be put back by hand. When state.json is not named, or is known to keep the sealed tip, the
  // branch's own steps follow trust.
  const tip = stateTip(run)
  const byHand =
    branch !== null && (!files.includes('state.json') || tip === 'kept') ? branchByHand(run, branch, now) : null
  const accepts = `accepts ${listOf(files)} as ${files.length === 1 ? 'it is' : 'they are'}, unchecked: only once you have looked and the change is right`
  return {
    by: 'trust',
    branch,
    files,
    steps: [{ run: 'ratchet', words: ['trust'], why: accepts }, ...(byHand?.back ?? []), UNHALT, ...(byHand?.bringIn ?? [])],
    notes:
      branch === null || byHand !== null
        ? []
        : tip === 'moved'
          ? [`state.json records the integration tip ${short(run.integration)} where Ratchet sealed ${short(run.sealedIntegration)}: "trust" takes that move in, unchecked. If ${branch} is not at ${short(run.integration)}, the run then stops again for it alone, and its way out is the one for a moved branch.`]
          : [`"trust" takes in the move of ${branch} only if state.json records it ("integration" is the commit the branch was moved to); if not, the run stops again for ${branch} alone, and its way out is then the one for a moved branch.`],
    instead: null,
  }
}

function outsideWay(run, branch, now) {
  const byHand = branchByHand(run, branch, now)
  const instead = has(run, 'records.restore')
    ? [
        { run: 'ratchet', words: ['config', 'set', 'limits.onOutsideEdit', `'"restore"'`], why: 'from now on Ratchet puts what is changed outside it back itself, until this is set back to "halt"' },
        { run: 'ratchet', words: ['unhalt'], why: 'the next cycle puts the branch back and keeps the outside commits on ratchet/foreign/<time>' },
        ...(has(run, 'integration.adopt')
          ? [{ run: 'ratchet', words: ['integration', 'adopt', '<commit>'], why: 'then brings each commit of git log --oneline ratchet/integration..ratchet/foreign/<time> in, behind the full test suite' }]
          : []),
      ]
    : null
  return { by: 'outside', branch, files: [], steps: [...byHand.back, { run: 'ratchet', words: ['unhalt'], why: 'restarts the run' }, ...byHand.bringIn], notes: [], instead }
}

/** The Ratchet line to print: the project's own, or the stand-in that says it is not known. */
function ratchetLine(run) {
  return typeof run.ratchet?.line === 'string' && run.ratchet.line !== '' ? run.ratchet.line : UNKNOWN_LINE
}

/** One command as printed: the Ratchet line (or `git -C <repo>`) and the words. */
export function commandOf(step, run) {
  if (step.run === 'git') return `git -C ${run.repo ?? '<repo>'} ${step.words.join(' ')}`
  return `${ratchetLine(run)} ${step.words.join(' ')}`
}

/**
 * How to look at a state.json changed by hand before trusting it. A release with `integration.accepted` (FL-15) keeps
 * a sealed copy of it to compare with; da327fb keeps none.
 */
function lookAtState(run) {
  const dir = stateDirOf(run)
  if (has(run, 'integration.accepted')) return `Look first at what changed: diff ${dir}/sealed/state.json ${dir}/state.json`
  const none = run.capabilities === null || run.capabilities === undefined ? '' : ' (this release keeps no sealed copy to compare it with)'
  return `Look first at what it now records: cat ${dir}/state.json${none}`
}

/** What a way out begins with: what stopped the run, whether Ratchet can put it back, and where the steps run. */
function headOf(way, run) {
  const names = [...way.files, ...(way.branch === null ? [] : [way.branch])]
  const one = names.length === 1
  const stopped = `The run is stopped because ${listOf(names)} ${one ? 'was' : 'were'} ${way.files.length === 0 ? 'moved' : 'changed'} outside Ratchet.`
  if (way.by === 'outside') {
    return [`${stopped} This release of Ratchet has no command that puts it back while the run is stopped, and nothing in this conversation may move it. From a terminal outside this conversation:`]
  }
  if (way.by === 'restore' && way.files.length === 0) {
    return [`${stopped} The branch is moved only by Ratchet: "restore" puts it back where Ratchet recorded it, and "integration adopt <commit>" brings a commit in through the gate:`]
  }
  const refuses = `Until ${one ? 'it is' : 'they are'} put back${way.by === 'trust' ? ' or accepted' : ''}, Ratchet refuses the commands that change the state.`
  if (way.by === 'restore') {
    return [`${stopped} ${refuses} "restore" puts back what Ratchet sealed, where it can${way.branch === null ? '' : ', and the branch'}:`]
  }
  const stateJson = way.files.includes('state.json')
  const files = way.branch === null ? (one ? 'it' : 'them') : listOf(way.files)
  return [
    `${stopped} ${refuses} This release of Ratchet has no command that puts ${files} back, and "trust" accepts ${way.files.length === 1 ? 'it as it is' : 'them as they are'}, unchecked${stateJson ? stateWords(run) : ''}.`,
    ...(stateJson ? [lookAtState(run)] : []),
    way.steps.some((step) => step.run === 'git')
      ? 'If you accept that, from a terminal outside this conversation (nothing in it may move the branch):'
      : 'If you accept that:',
  ]
}

/** What trust would accept of a state.json changed by hand, said as plainly as the two tips allow. */
function stateWords(run) {
  const tip = stateTip(run)
  if (tip === 'moved') {
    return `: here state.json records the integration tip ${short(run.integration)} where Ratchet sealed ${short(run.sealedIntegration)}, so trust would take in a move of the branch that no gate checked (that is how the branch moved by hand on 20 November was taken in)`
  }
  if (tip === 'kept') return ': here state.json still records the integration tip Ratchet sealed'
  return ': for state.json that is whatever it now records, a moved branch included (that is how the branch moved by hand on 20 November was taken in)'
}

/** The lines that tell the way out of a stop for something changed outside Ratchet, or none. */
export function wayOutLines(run, now = new Date()) {
  const way = wayOut(run, now)
  if (way === null) return []
  return [
    ...headOf(way, run),
    ...way.steps.map((step, n) => `${n + 1}. ${commandOf(step, run)}   (${step.why})${ownersMark(step, run)}`),
    ...way.notes,
    ...(way.instead === null ? [] : ['Or let Ratchet do it:', ...way.instead.map((step) => `- ${commandOf(step, run)}   (${step.why})${ownersMark(step, run)}`)]),
  ]
}

/** Whether the way out of the run's stop is to accept a hand edit with `trust`: no release command puts it back. */
export function trustIsTheWayOut(run) {
  return wayOut(run)?.by === 'trust'
}

/** Said once when the project's Ratchet line is not known. */
export function lineNotKnown(run) {
  return ratchetLine(run) === UNKNOWN_LINE
    ? [
        `${UNKNOWN_LINE}: the Ratchet UI server did not give this project's Ratchet command line here. Use the project's own Ratchet entry with --repo and --state; a ratchet found on the PATH may be another release.`,
      ]
    : []
}

/** Remedies as printed: the full command line, then the note. */
function linesOf(entries, run) {
  return entries.map((entry) => {
    const step = { run: 'ratchet', words: entry.words }
    return `- ${commandOf(step, run)}   (${entry.note})${ownersMark(step, run)}`
  })
}

/** The remedy lines of a kind, or what to do when none fits. */
export function remedyLines(kind, run = UNKNOWN_RUN) {
  const fitting = linesOf(remediesFor(kind, run), run)
  if (fitting.length > 0) return fitting
  return [`- none of the supported commands for this works while the run is stopped; ${ratchetLine(run)} unhalt restarts it once the cause is dealt with`]
}

/**
 * What to do instead of a hand edit of a kind: `intro`, the supported commands that fit the run, then the way out of
 * its stop, if any. While a sealed file stands changed every command that changes the state refuses, so there the
 * way out comes first and the commands for what was meant follow, fitted to the run the way out leaves; and where no
 * command fits a stop, its way out is all there is to say.
 */
export function changeLines(kind, run, intro, now = new Date()) {
  const way = wayOutLines(run, now)
  if (way.length > 0 && (outsideChanges(run)?.files.length ?? 0) > 0) {
    const after = { ...run, halted: null }
    const meant = linesOf(
      remediesFor(kind, after).filter((entry) => !entry.restarts),
      after,
    )
    return [...way, ...(meant.length === 0 ? [] : ['A change you meant: make it once the run works again, with its command:', ...meant])]
  }
  if (way.length > 0 && remediesFor(kind, run).length === 0) return way
  return [intro, ...remedyLines(kind, run), ...way]
}
