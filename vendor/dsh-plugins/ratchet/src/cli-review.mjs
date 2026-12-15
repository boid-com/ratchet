/** Review accepted work, respond to questions, and maintain notes, decisions and feedback. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setAsideStillWaiting } from './batch.mjs'
import {
  actorFields, areaWarning, brief, humanAction, numberOption, open, operatorText, refuseAgent, table,
  reviewTasks, taskSummary, usage,
} from './cli-common.mjs'
import { locked } from './cli-lock.mjs'
import { refuseRetryWithoutCheck } from './contract.mjs'
import { EXIT, RatchetError, isRatchetError } from './errors.mjs'
import { decide, isEscalationId, listEscalations, loadEscalation } from './escalations.mjs'
import { addFeedback, disposeFeedback, listFeedback, loadFeedback } from './feedback.mjs'
import { readTextIfExists } from './fsx.mjs'
import { loadTask, transitionTask } from './ledger.mjs'
import { addLesson, lessonsSummary, readLessons, setDecisions, setLessons } from './lessons.mjs'
import { addNote, readNotes } from './notes.mjs'
import { assertRulingsOn, loadRuling, rulingsOn, scopeFromOptions, scopeWords } from './rulings.mjs'
import { decideApply } from './testfix.mjs'

/**
 * `ratchet feedback [list|show <id>|add|dispose <id>]` (FLOW.md F9.3): the owner's remarks. None takes the
 * supervisor lock; `add` and `dispose` are sealed writes, as a note is.
 */
export async function cmdFeedback(cli) {
  const [sub = 'list', id] = cli.args
  const ctx = await open(cli)
  const by = cli.by ?? 'human'
  if (sub === 'list') {
    const all = listFeedback(ctx)
    const shown = cli.options.all === true ? all : all.filter((remark) => remark.disposition === null)
    cli.print({ count: all.length, undisposed: all.filter((remark) => remark.disposition === null).length, remarks: shown },
      shown.length === 0 ? [all.length === 0 ? 'no remarks' : 'every remark has been disposed of ("ratchet feedback --all" lists them)'] : shown.map(remarkLine))
    return EXIT.OK
  }
  if (sub === 'show') {
    const remark = loadFeedback(ctx, id)
    cli.print(remark, [remarkLine(remark), remark.text, ...(remark.image ? [`image: ${ctx.paths.fromStateRel(remark.image.file)}`] : [])])
    return EXIT.OK
  }
  if (sub === 'add') {
    if (id !== undefined) throw usage('feedback add takes its remark as --text')
    const image = typeof cli.options.file === 'string' ? readFileSync(resolve(cli.cwd ?? process.cwd(), cli.options.file)) : null
    const remark = await addFeedback(ctx, { on: cli.options.on, text: cli.options.text, image, by, event: actorFields(cli) })
    humanAction(cli, ctx, { action: 'feedback.add', feedback: remark.id })
    cli.print(remark, [`${remark.id} recorded${remark.commit ? ` (looking at ${remark.commit.slice(0, 12)})` : ''}; it waits for a disposition`])
    return EXIT.OK
  }
  if (sub === 'dispose') {
    if (id === undefined) throw usage('feedback dispose <id> --as no-action --reason "…" | --as task --task <id>')
    let remark
    if (cli.options.as === 'no-action') {
      remark = disposeFeedback(ctx, id, { as: 'no-action', by, reason: cli.options.reason ?? '', event: actorFields(cli) })
    } else if (cli.options.as === 'task') {
      if (typeof cli.options.task !== 'string') throw usage('--as task needs --task <id>: the task that answers the remark')
      const task = loadTask(ctx, cli.options.task)
      remark = disposeFeedback(ctx, id, { as: 'task', by, reason: cli.options.reason ?? `answered by ${task.id}`, tasks: [task.id], event: actorFields(cli) })
    } else {
      throw usage('the owner disposes of a remark as no-action or task here; guidance goes through "task tell", a ruling through "ruling"')
    }
    humanAction(cli, ctx, { action: 'feedback.dispose', feedback: id, as: cli.options.as })
    cli.print(remark, [`${id} disposed of as ${remark.disposition.as}`])
    return EXIT.OK
  }
  throw usage('ratchet feedback [list|show <id>|add --on … --text …|dispose <id> --as …]')
}

function remarkLine(remark) {
  const state = remark.disposition === null ? 'waiting' : `${remark.disposition.as} (${remark.disposition.by})`
  return `${remark.id} ${remark.at} on ${remark.on.kind}:${remark.on.ref}: ${state}: ${brief(remark.text.replace(/\s+/g, ' '), 120)}`
}

/** `ratchet note "<text>" [--from NAME]`: leave a note for the operator; takes no lock. */
export async function cmdNote(cli) {
  const ctx = await open(cli)
  const note = addNote(ctx, { text: cli.args.join(' '), from: cli.options.from ?? cli.by ?? 'human', event: actorFields(cli) })
  cli.print(note, [`note ${note.count} recorded (${note.at}, from ${note.from}); "ratchet status" and "ratchet digest" show the newest notes`])
  return EXIT.OK
}

/**
 * Run a sealed change of LESSONS.md. A file that differs from what ratchet sealed is refused with the
 * way out, not sealed: only `ratchet trust` vouches for a hand edit.
 */
function lessonsChange(change) {
  try {
    return change()
  } catch (error) {
    if (!isRatchetError(error, 'E_INTEGRITY_VIOLATION')) throw error
    throw new RatchetError('E_PRECONDITION_LESSONS', `LESSONS.md is not what ratchet last sealed (${error.message}). If the change on disk is yours and correct, run "ratchet trust" (and "ratchet unhalt" if halted), then try again; otherwise restore the file`, {})
  }
}

function lessonsLines(summary, verb) {
  return [`LESSONS.md ${verb}: ${summary.chars} characters${summary.cut ? `; briefs include only the first ${summary.inBriefs}` : ''}. The next worker brief uses it; a run already started keeps the text it was given.`]
}

/** `ratchet lessons show`: the text every worker brief includes. */
export async function cmdLessonsShow(cli) {
  const ctx = await open(cli)
  const text = readLessons(ctx)
  const summary = lessonsSummary(text)
  cli.print({ text, ...summary }, text === null || text.trim() === '' ? ['no lessons ("ratchet lessons add" writes one)'] : [
    text.trimEnd(),
    '',
    `(${summary.chars} characters${summary.cut ? `; briefs include only the first ${summary.inBriefs}` : ''})`,
  ])
  return EXIT.OK
}

/** `ratchet lessons add "<text>"`: append a lesson with a sealed update; takes no lock. */
export async function cmdLessonsAdd(cli) {
  const ctx = await open(cli)
  ctx.integrity.verify()
  const summary = lessonsChange(() => addLesson(ctx, { text: cli.args.join(' '), by: cli.by ?? 'human', request: cli.request }))
  cli.print(summary, lessonsLines(summary, 'updated'))
  return EXIT.OK
}

/** `ratchet lessons set --file PATH`: replace LESSONS.md with a file's text, sealed; takes no lock. */
export async function cmdLessonsSet(cli) {
  if (typeof cli.options.file !== 'string' || cli.options.file === '') throw usage('lessons set needs --file PATH (an empty file clears LESSONS.md)')
  let text
  try {
    text = readFileSync(resolve(cli.cwd ?? process.cwd(), cli.options.file), 'utf8')
  } catch (error) {
    throw new RatchetError('E_USAGE_LESSONS', `cannot read ${cli.options.file}: ${error.message}`, {})
  }
  const ctx = await open(cli)
  ctx.integrity.verify()
  const summary = lessonsChange(() => setLessons(ctx, { text, by: cli.by ?? 'human', request: cli.request }))
  cli.print(summary, lessonsLines(summary, 'replaced'))
  return EXIT.OK
}

/** `ratchet decisions show`: DECISIONS.md and its size against the limit (section 11.3); takes no lock. */
export async function cmdDecisionsShow(cli) {
  const ctx = await open(cli)
  const text = readTextIfExists(ctx.paths.decisions()) ?? ''
  const limit = ctx.config.brief.decisionsMaxChars
  cli.print({ text, chars: text.length, limit, overLimit: text.length > limit }, text.trim() === '' ? ['no standing decisions'] : [
    text.trimEnd(),
    '',
    `(${text.length} of ${limit} characters${text.length > limit ? '; over the limit: consolidate it with "ratchet decisions set --file <path>"' : ''})`,
  ])
  return EXIT.OK
}

/** `ratchet decisions set --file PATH`: replace DECISIONS.md with a consolidated version, sealed; no lock. */
export async function cmdDecisionsSet(cli) {
  if (typeof cli.options.file !== 'string' || cli.options.file === '') throw usage('decisions set needs --file PATH')
  let text
  try {
    text = readFileSync(resolve(cli.cwd ?? process.cwd(), cli.options.file), 'utf8')
  } catch (error) {
    throw new RatchetError('E_USAGE_DECISIONS', `cannot read ${cli.options.file}: ${error.message}`, {})
  }
  const ctx = await open(cli)
  refuseAgent(cli, ctx, 'decisions set')
  const apply = () => {
    ctx.integrity.verify()
    let done
    try {
      done = setDecisions(ctx, { text, by: cli.by ?? 'human', request: cli.request })
    } catch (error) {
      if (!isRatchetError(error, 'E_INTEGRITY_VIOLATION')) throw error
      throw new RatchetError('E_PRECONDITION_DECISIONS', `DECISIONS.md is not what ratchet last sealed (${error.message}). If the change on disk is yours and correct, run "ratchet trust" (and "ratchet unhalt" if halted), then try again`, {})
    }
    cli.print(done, [
      done.ruling === undefined
        ? `DECISIONS.md replaced: ${done.chars} characters (briefs include it whole; limit ${done.limit})${done.overLimit ? '. It is still over the limit: shorten it further' : ''}. The next brief uses it.`
        : `DECISIONS.md replaced: ${done.chars} characters, as ruling ${done.ruling}, which replaces the unscoped rulings in force; scoped rulings stay. The next brief uses it.`,
    ])
    return EXIT.OK
  }
  // FLOW.md F7: a ruling is a record with a number, written under the supervisor lock like every ruling.
  return rulingsOn(ctx) ? locked(cli, ctx, {}, apply) : apply()
}

/** `ratchet notes [--all]`: the notes for the operator, newest first (the newest 10 unless --all). */
export async function cmdNotes(cli) {
  const ctx = await open(cli)
  const all = readNotes(ctx).reverse()
  const shown = cli.options.all ? all : all.slice(0, 10)
  cli.print({ count: all.length, notes: shown }, all.length === 0 ? ['no notes'] : [
    ...shown.flatMap((note) => [`## ${note.at} from ${note.from}`, '', note.text, '']),
    ...(shown.length < all.length ? [`(${all.length - shown.length} older notes; "ratchet notes --all" shows them)`] : []),
  ])
  return EXIT.OK
}

/** `ratchet review list`: accepted work waiting for the human. */
export async function cmdReviewList(cli) {
  const ctx = await open(cli)
  const limit = numberOption(cli, 'limit', { min: 1, integer: true })
  if (limit !== null && limit > 100) throw usage('--limit must be at most 100')
  const accepted = reviewTasks(ctx, null)
  const tasks = limit === null ? accepted : [...accepted].sort((a, b) =>
    String(a.accepted?.at ?? '\uffff').localeCompare(String(b.accepted?.at ?? '\uffff')) || a.id.localeCompare(b.id)).slice(0, limit)
  cli.print(
    { total: accepted.length, remaining: accepted.length - tasks.length, tasks: tasks.map((task) => ({ ...taskSummary(task), accepted: task.accepted, branch: `ratchet/task/${task.id}` })) },
    tasks.length === 0
      ? ['no accepted task awaits review']
      : [
          ...table([
            ['ID', 'FLAGS', 'COMMIT', 'ACCEPTED AT', 'TITLE'],
            ...tasks.map((task) => [task.id, task.flags.join(',') || '-', String(task.accepted?.commit ?? '').slice(0, 12), String(task.accepted?.at ?? ''), brief(task.title, 80)]),
          ]),
          `each accepted commit is on the branch ratchet/task/<id>; acknowledge with "ratchet review ack <id>", or merge ${ctx.config.integrationBranch} into ${ctx.config.mainBranch}`,
        ],
  )
  return EXIT.OK
}

/**
 * A queued --all refers to the queue at submission. Preserve the original order and
 * reject duplicates or mismatched IDs before any acknowledgment can be recorded.
 */
function queuedReview(cli, all) {
  if (cli.cycle?.requestCommand !== 'review ack') return null
  const snapshot = cli.cycle.reviewSnapshot
  if (!Array.isArray(snapshot)) {
    throw new RatchetError('E_PRECONDITION_REVIEW', 'this older queued review has no acceptance snapshot; submit the acknowledgment again', {})
  }
  const invalid = () => new RatchetError('E_PRECONDITION_REVIEW', 'the queued review acceptance snapshot is invalid; submit the acknowledgment again', {})
  const expected = new Map()
  for (const item of snapshot) {
    if (typeof item?.id !== 'string' || !item.accepted || !Number.isInteger(item.attempts) || expected.has(item.id)) throw invalid()
    expected.set(item.id, item)
  }
  if (!all && (expected.size !== new Set(cli.args).size || cli.args.some((id) => !expected.has(id)))) throw invalid()
  return expected
}

/** `ratchet review ack <id>... | --all`: set `review.ackedAt` and status `merged`. */
export async function cmdReviewAck(cli) {
  const all = cli.options.all === true
  if (all === (cli.args.length > 0)) throw usage('review ack takes task ids, or --all')
  const hasEvidence = cli.options.evidence !== undefined || cli.options.commit !== undefined
  if (hasEvidence && (all || cli.args.length !== 1 || cli.options.evidence === undefined || cli.options.commit === undefined)) {
    throw usage('review ack --commit and --evidence must be supplied together for exactly one task')
  }
  const ctx = await open(cli)
  const evidence = hasEvidence ? operatorText(ctx, cli.options.evidence, 'review ack --evidence') : null
  const commit = hasEvidence ? cli.options.commit : null
  if (hasEvidence && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw usage('--commit must be a full lowercase commit hash')
  return locked(cli, ctx, {}, () => {
    const snapshot = queuedReview(cli, all)
    const tasks = reviewTasks(ctx, snapshot !== null ? snapshot.keys() : all ? null : cli.args)
    const ids = tasks.map((task) => task.id)
    for (const task of tasks) {
      const { id } = task
      const expected = snapshot?.get(id)
      if (expected && (JSON.stringify(task.accepted) !== JSON.stringify(expected.accepted) || task.attempts.length !== expected.attempts)) {
        throw new RatchetError('E_PRECONDITION_REVIEW', `task ${id} has a different acceptance than the queued review; inspect it again`, { taskId: id })
      }
      if (hasEvidence && task.accepted?.commit !== commit) {
        throw new RatchetError('E_PRECONDITION_REVIEW', `task ${id} now has a different accepted commit; inspect it again`, { taskId: id, expected: commit, actual: task.accepted?.commit ?? null })
      }
    }
    const ackedAt = ctx.clock.iso()
    for (const id of ids) {
      transitionTask(ctx, id, 'merged', {
        reason: 'human-ack',
        by: 'human',
        change: (task) => {
          task.review = { ackedAt, ...(hasEvidence ? { commit, evidence, ...actorFields(cli) } : {}) }
        },
      })
    }
    if (ids.length > 0) humanAction(cli, ctx, { action: 'review.ack', taskIds: ids, ...(hasEvidence ? { commit, evidence } : {}) })
    cli.print({ acked: ids, ackedAt: ids.length === 0 ? null : ackedAt }, [ids.length === 0 ? 'no accepted task awaits review' : `acknowledged: ${ids.join(', ')} (now merged)`])
    return EXIT.OK
  })
}

/**
 * @param {object} escalation
 * @returns {string[]} one escalation in full, as text
 */
function escalationLines(escalation) {
  const lines = [
    `${escalation.id} (${escalation.kind}${escalation.taskId === null ? '' : `, task ${escalation.taskId}`}) ${escalation.status}, opened ${escalation.createdAt}`,
    `question: ${escalation.question}`,
  ]
  if (escalation.recommendation !== '') lines.push(`recommendation: ${escalation.recommendation}`)
  if (escalation.context !== null && escalation.context !== undefined) lines.push('context:', ...JSON.stringify(escalation.context, null, 2).split('\n').map((line) => `  ${line}`))
  if (escalation.status === 'resolved') lines.push(`answer (${escalation.resolvedAt}): ${escalation.answer}`)
  return lines
}

/** `ratchet escalations [<id>] [--all]`: list the open escalations, or show one in full. */
export async function cmdEscalations(cli) {
  const ctx = await open(cli)
  if (cli.args.length === 1) {
    const escalation = loadEscalation(ctx, cli.args[0])
    cli.print(escalation, escalationLines(escalation))
    return EXIT.OK
  }
  const escalations = listEscalations(ctx, { status: cli.options.all === true ? 'all' : 'open' })
  cli.print(
    { escalations },
    escalations.length === 0
      ? [cli.options.all === true ? 'no escalations' : 'no open escalations']
      : [
          ...escalations.flatMap((escalation) => [
            `${escalation.id} (${escalation.kind}${escalation.taskId === null ? '' : `, task ${escalation.taskId}`})${escalation.status === 'resolved' ? ' resolved' : ''}, opened ${escalation.createdAt}`,
            `  ${brief(escalation.question, 500)}`,
            ...(escalation.recommendation === '' ? [] : [`  recommendation: ${brief(escalation.recommendation, 500)}`]),
          ]),
          'show one in full with "ratchet escalations <id>"; answer with ratchet decide <id> "<answer>" [--retry | --supersede | --apply]',
        ],
  )
  return EXIT.OK
}

/** `ratchet decide <id> "<answer>" [--retry | --supersede | --apply]`. */
export async function cmdDecide(cli) {
  const [id, ...words] = cli.args
  const answer = words.join(' ')
  if (answer.trim() === '') throw usage('decide needs an answer: ratchet decide <id> "<answer>"')
  const flags = ['retry', 'supersede', 'apply'].filter((flag) => cli.options[flag] === true)
  if (flags.length > 1) throw usage(`decide takes one of --retry, --supersede and --apply, not ${flags.map((flag) => `--${flag}`).join(' and ')}`)
  const scope = (cli.options.scope ?? []).length > 0 ? scopeFromOptions(cli.options.scope) : null
  const ctx = await open(cli)
  refuseAgent(cli, ctx, 'decide')
  // FLOW.md F20: a question about set-aside work is answered by what happens to the work, one way only.
  const waiting = setAsideStillWaiting(ctx, id)
  if (waiting.length > 0) {
    throw new RatchetError('E_USAGE_SET_ASIDE', `${id} asks about set-aside work, and it is answered by what happens to that work: for each of ${waiting.map((ref) => ref.slice('refs/heads/'.length)).join(', ')}, "ratchet integration adopt <commit>" (through the gate), "ratchet task contract <task> --contract-ref <commit>", or "ratchet integration discard <branch>" if it is not wanted. The question closes by itself once each is settled.`, { id, waiting })
  }
  // A scope is checked before anything happens, --apply's test fix included (FLOW.md F7.1).
  if (scope !== null) assertRulingsOn(ctx, 'decide --scope')
  if (cli.options.apply === true) return decideWithApply(cli, ctx, id, answer, scope)
  return locked(cli, ctx, {}, async () => {
    // FLOW.md F25.3: a retry that cannot change what a held task's check reads is refused, before anything is written.
    if (cli.options.retry === true) await refuseRetryOfMissingCheck(ctx, id)
    const done = decide(ctx, id, answer, { retry: cli.options.retry === true, supersede: cli.options.supersede === true, by: cli.by, scope })
    const areas = areaWarning(ctx, scope)
    humanAction(cli, ctx, { action: 'decide', id, taskId: done.escalation.taskId, decision: done.action })
    cli.print(
      {
        escalation: done.escalation,
        task: done.task === null ? null : taskSummary(done.task),
        action: done.action,
        unchanged: done.unchanged,
        droppedDeps: done.droppedDeps,
        decisions: done.decisions,
        warning: done.warning ?? areas,
        ...(done.ruling === null ? {} : { ruling: done.ruling }),
      },
      [
        done.ruling === null
          ? `${id}: resolved; the ruling is in DECISIONS.md (${done.decisions.chars} of ${done.decisions.limit} characters)`
          : `${id}: resolved; the answer is ruling ${done.ruling}${scopeWords(loadRuling(ctx, done.ruling).scope) === '' ? '' : ` (for ${scopeWords(loadRuling(ctx, done.ruling).scope)})`}`,
        ...(done.task === null ? [] : [`${done.task.id}: ${done.task.status}${done.unchanged ? ' already; left as it was' : ''}${done.droppedDeps.length > 0 ? `; dropped the dead dependencies ${done.droppedDeps.join(', ')}` : ''}`]),
      ],
    )
    return EXIT.OK
  })
}

/**
 * FLOW.md F25.3: `decide <id> --retry` on an open `check-missing` question whose task is still held, while the
 * files the question names are still nowhere, is refused (exit 3, nothing changed). Any other question passes.
 * @param {object} ctx
 * @param {string} id
 * @returns {Promise<void>}
 */
async function refuseRetryOfMissingCheck(ctx, id) {
  if (!isEscalationId(id)) return
  const escalation = loadEscalation(ctx, id)
  if (escalation.kind !== 'check-missing' || escalation.status !== 'open' || escalation.taskId === null) return
  const paths = Array.isArray(escalation.context?.paths) ? escalation.context.paths : null
  await refuseRetryWithoutCheck(ctx, loadTask(ctx, escalation.taskId), { command: `decide ${id} --retry`, paths, escalationId: id })
}

/**
 * `ratchet decide <id> "<answer>" --apply` (section 7.9): apply the test fix a `test-fix` escalation asks
 * about, then record the ruling. A test fix that no longer applies exits 4 and leaves the question open.
 * @param {object} cli
 * @param {object} ctx
 * @param {string} id
 * @param {string} answer
 * @returns {Promise<number>}
 */
function decideWithApply(cli, ctx, id, answer, scope = null) {
  return locked(cli, ctx, { stoppable: true }, async (signal) => {
    const done = await decideApply(ctx, id, answer, { signal, by: cli.by, scope })
    if (done.result === 'aborted') return EXIT.INTERRUPTED
    humanAction(cli, ctx, { action: 'decide', id, taskId: done.task.id, decision: done.result === 'applied' ? 'apply' : 'apply-failed' })
    if (done.result === 'failed') {
      cli.print(
        { escalation: id, result: 'failed', detail: done.detail, task: taskSummary(done.task) },
        [`${id}: not applied: ${done.detail}`, `the question stays open; answer it with ratchet decide ${id} "<your ruling>" --retry (the task runs with its test unchanged) or --supersede`],
      )
      return EXIT.NO
    }
    cli.print(
      { escalation: done.decided.escalation, task: taskSummary(done.task), action: 'apply', commit: done.commit, decisions: done.decided.decisions, warning: done.decided.warning },
      [
        `${id}: the fix for the test of ${done.task.id} was applied${done.commit === null ? ' (the task\'s own test files were replaced)' : ` (${ctx.config.integrationBranch} is at ${done.commit})`}; the ruling is in DECISIONS.md (${done.decided.decisions.chars} of ${done.decided.decisions.limit} characters)`,
        `${done.task.id}: ${done.task.status}`,
      ],
    )
    return EXIT.OK
  })
}
