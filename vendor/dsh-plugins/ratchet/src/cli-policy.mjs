/** Define areas, scoped rulings, requirement links and flaky-test records. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SHARED, admitArea, loadAreas, setAreas } from './areas.mjs'
import { areaWarning, humanAction, open, refuseAgent, settledLines, usage } from './cli-common.mjs'
import { locked } from './cli-lock.mjs'
import { EXIT, RatchetError } from './errors.mjs'
import { closeFlaky, commandHash, confirmFlaky, confirmationNotes, listFlaky, loadFlaky, splitId } from './flaky.mjs'
import { loadTask, loadTasks } from './ledger.mjs'
import { addLinks, dropLink, linksOn, loadLinks } from './links.mjs'
import {
  RULING_ROLES, RULING_STATES, assertRulingsOn, concerns, loadRuling, loadRulings, makeRuling,
  renderRulings, replacedBy, rulingsOn, rulingsWithPending, scopeFromOptions, scopeWords, settleRuling,
} from './rulings.mjs'

/** A ruling for `ruling list|show`: the record, whether it is in force and which ruling replaced it. */
function rulingView(ruling, replaced) {
  const replacedBy = replaced.get(ruling.n) ?? null
  return { ...ruling, inForce: ruling.state === 'adopted' && replacedBy === null, replacedBy }
}

/** One line of `ruling list|show` for a person. */
function rulingLineFor(view) {
  const state = view.pending === true
    ? 'in force; recorded at the next change of a ruling'
    : view.state === 'adopted' ? (view.inForce ? 'in force' : `replaced by ruling ${view.replacedBy}`) : view.state
  const scope = scopeWords(view.scope)
  const text = view.text.replace(/\s+/g, ' ').trim()
  return `ruling ${view.n} (${state}${scope === '' ? '' : `; for ${scope}`}): ${text.length > 160 ? `${text.slice(0, 159)}…` : text}`
}

/** A ruling number from the command line. */
function rulingNumber(raw) {
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) throw usage(`a ruling is named by its number, not ${JSON.stringify(raw)}`)
  return n
}

/** FLOW.md F3.1: an area with its tasks counted (`running`, `ready`, `open`). */
function areaView(area, tasks) {
  const mine = tasks.filter((task) => (task.area ?? null) === area.name)
  const running = mine.find((task) => task.status === 'running')
  return {
    name: area.name, paths: area.paths, note: area.note,
    running: running === undefined ? null : running.id,
    ready: mine.filter((task) => task.status === 'ready').length,
    open: mine.filter((task) => !['merged', 'superseded', 'rejected'].includes(task.status)).length,
  }
}

/** `ratchet area list`: the areas of the repository and how busy each is (FLOW.md F3.1). */
export async function cmdAreaList(cli) {
  const ctx = await open(cli)
  const record = loadAreas(ctx)
  const tasks = loadTasks(ctx)
  const areas = record === null ? [] : record.areas.map((area) => areaView(area, tasks))
  cli.print(
    { revision: record?.revision ?? 0, enforce: ctx.config.areas.enforce, areas, shared: record?.shared ?? [] },
    record === null
      ? ['no areas (ratchet area set --file <areas.json>)']
      : [
          ...areas.map((area) => `${area.name}: ${area.paths.join(' ')}${area.running === null ? '' : `; ${area.running} running`}; ${area.ready} ready, ${area.open} open${area.note === '' ? '' : ` (${area.note})`}`),
          `shared: ${record.shared.length === 0 ? 'what no area claims' : record.shared.join(' ')}`,
          `revision ${record.revision}, enforce ${ctx.config.areas.enforce}`,
        ],
  )
  return EXIT.OK
}

/** `ratchet area show <name>`: one area and its tasks. */
export async function cmdAreaShow(cli) {
  const [name] = cli.args
  const ctx = await open(cli)
  const record = loadAreas(ctx)
  const tasks = loadTasks(ctx)
  const area = name === SHARED ? { name: SHARED, paths: record?.shared ?? [], note: 'what no area claims, and the shared paths' } : record?.areas.find((entry) => entry.name === name)
  if (area === undefined) throw new RatchetError('E_NOT_FOUND_AREA', `no area ${JSON.stringify(name)}${record === null ? ' (the project has no areas)' : ` (areas: ${record.areas.map((entry) => entry.name).join(', ')}, ${SHARED})`}`)
  const listed = tasks.filter((task) => (task.area ?? null) === area.name).map((task) => ({ id: task.id, title: task.title, status: task.status }))
  cli.print({ ...areaView(area, tasks), tasks: listed }, [
    `${area.name}: ${area.paths.join(' ') || '(none)'}${area.note === '' ? '' : ` (${area.note})`}`,
    ...listed.map((task) => `  ${task.id} ${task.status}: ${task.title}`),
  ])
  return EXIT.OK
}

/** `ratchet area set --file <areas.json>`: write the record, sealed, under the lock (FLOW.md F3.1). */
export async function cmdAreaSet(cli) {
  if (typeof cli.options.file !== 'string' || cli.options.file === '') throw usage('area set needs --file PATH')
  const source = resolve(cli.cwd ?? process.cwd(), cli.options.file)
  let input
  try {
    input = JSON.parse(readFileSync(source, 'utf8'))
  } catch (error) {
    throw usage(`area set: cannot read ${cli.options.file} as JSON: ${error.message}`)
  }
  const ctx = await open(cli)
  return locked(cli, ctx, {}, () => {
    const record = setAreas(ctx, input, { by: cli.by ?? 'human' })
    humanAction(cli, ctx, { action: 'area.set', revision: record.revision })
    const outside = loadTasks(ctx)
      .filter((task) => (task.area ?? null) !== null && !['merged', 'superseded', 'rejected'].includes(task.status))
      .map((task) => ({ taskId: task.id, paths: admitArea(record, task).problems.map((p) => p.path || p.reason) }))
      .filter((entry) => entry.paths.length > 0)
    cli.print({ revision: record.revision, areas: record.areas.map((area) => area.name), shared: record.shared, outside }, [
      `areas revision ${record.revision}: ${record.areas.map((area) => area.name).join(', ')}`,
      ...outside.map((entry) => `${entry.taskId} is no longer inside its area: ${entry.paths.join(', ')}`),
    ])
    return EXIT.OK
  })
}

/**
 * `ratchet ruling list [--state S] [--for-task ID] [--role R]` (FLOW.md F7.1): the rulings, newest first; with
 * `--for-task` or `--role`, each marked `inScope` as a brief for that task and role would carry it. No lock.
 */
export async function cmdRulingList(cli) {
  const state = cli.options.state ?? 'all'
  if (state !== 'all' && !RULING_STATES.includes(state)) throw usage(`--state is one of ${[...RULING_STATES, 'all'].join(', ')}`)
  const role = cli.options.role ?? (cli.options['for-task'] === undefined ? null : 'worker')
  if (role !== null && !RULING_ROLES.includes(role)) throw usage(`--role is one of ${RULING_ROLES.join(', ')}`)
  const ctx = await open(cli)
  // A text DECISIONS.md holds and the rulings do not is listed (and briefed) as a pending ruling (FLOW.md F7.4).
  const rulings = rulingsOn(ctx) ? rulingsWithPending(ctx) : loadRulings(ctx)
  const replaced = replacedBy(rulings)
  const task = cli.options['for-task'] === undefined ? null : loadTask(ctx, cli.options['for-task'])
  const views = rulings
    .filter((ruling) => state === 'all' || ruling.state === state)
    .sort((a, b) => b.n - a.n)
    .map((ruling) => rulingView(ruling, replaced))
    .map((view) => (role === null ? view : { ...view, inScope: view.inForce && concerns(view, { task, role }) }))
  const brief = role === null ? null : renderRulings({ rulings, task, role, maxChars: ctx.config.brief.decisionsMaxChars })
  const budget = brief === null ? null : { chars: brief.chars, limit: ctx.config.brief.decisionsMaxChars, overLimit: brief.overLimit, inFull: brief.full, named: brief.lines, omitted: brief.omitted }
  cli.print({ scoped: rulingsOn(ctx), rulings: views, ...(budget === null ? {} : { brief: budget }) }, [
    ...(views.length === 0 ? ['no rulings recorded'] : views.map((view) => `${view.inScope === true ? '* ' : ''}${rulingLineFor(view)}`)),
    ...(budget === null ? [] : ['', `a brief for ${task === null ? `the ${role}` : `task ${task.id} (${role})`} carries ${budget.inFull.length} in full (*) and names ${budget.named.length}: ${budget.chars} of ${budget.limit} characters${budget.overLimit ? '; the rulings in full alone are over the limit' : ''}`]),
  ])
  return EXIT.OK
}

/** `ratchet ruling show <n>` (FLOW.md F7.1). No lock. */
export async function cmdRulingShow(cli) {
  const n = rulingNumber(cli.args[0])
  const ctx = await open(cli)
  const rulings = loadRulings(ctx)
  const view = rulingView(loadRuling(ctx, n), replacedBy(rulings))
  cli.print(view, [
    rulingLineFor(view),
    ...(view.reason === null ? [] : [`why: ${view.reason}`]),
    ...(view.replaces.length === 0 ? [] : [`replaces: ${view.replaces.map((old) => `ruling ${old}`).join(', ')}`]),
    `made ${view.at} by ${view.by}${view.decidedAt === null || view.decidedAt === view.at ? '' : `; ${view.state} ${view.decidedAt} by ${view.decidedBy}`}`,
  ])
  return EXIT.OK
}

/**
 * `ratchet ruling add "<text>" [--reason R] [--about A] [--scope KIND:VALUE]... [--replaces N]...` (FLOW.md
 * F7.1): a person's ruling, adopted at once. Under the supervisor lock.
 */
export async function cmdRulingAdd(cli) {
  const text = cli.args.join(' ')
  if (text.trim() === '') throw usage('ruling add needs the ruling: ratchet ruling add "<text>"')
  const scope = scopeFromOptions(cli.options.scope ?? [])
  const replaces = (cli.options.replaces ?? []).map(rulingNumber)
  const ctx = await open(cli)
  refuseAgent(cli, ctx, 'ruling add')
  assertRulingsOn(ctx, 'ratchet ruling add')
  return locked(cli, ctx, {}, () => {
    const by = cli.by ?? 'human'
    const record = makeRuling(ctx, { text, reason: cli.options.reason ?? null, about: cli.options.about ?? null, scope, replaces, source: null, by, state: 'adopted' })
    humanAction(cli, ctx, { action: 'ruling.add', n: record.n })
    const view = rulingView(record, replacedBy(loadRulings(ctx)))
    const warning = areaWarning(ctx, scope)
    cli.print({ ...view, ...(warning === null ? {} : { warning }) }, [
      `${rulingLineFor(view)}${replaces.length === 0 ? '' : `; replaces ${replaces.map((old) => `ruling ${old}`).join(', ')}`}`,
      ...(warning === null ? [] : [warning]),
    ])
    return EXIT.OK
  })
}

/** `ratchet ruling adopt <n>` / `ratchet ruling reject <n>` (FLOW.md F7.1): settle a proposed ruling. Under the lock. */
export async function cmdRulingSettle(cli) {
  const how = cli.command === 'ruling adopt' ? 'adopt' : 'reject'
  const n = rulingNumber(cli.args[0])
  const ctx = await open(cli)
  if (how === 'adopt') refuseAgent(cli, ctx, 'ruling adopt')
  assertRulingsOn(ctx, `ratchet ruling ${how}`)
  return locked(cli, ctx, {}, () => {
    const record = settleRuling(ctx, n, how, { by: cli.by ?? 'human' })
    humanAction(cli, ctx, { action: `ruling.${how}`, n })
    const view = rulingView(record, replacedBy(loadRulings(ctx)))
    cli.print(view, [rulingLineFor(view)])
    return EXIT.OK
  })
}

/** FLOW.md F14.3: one link in a line (`link 3: T0010 → API-1 statements 1, 2 (planner, plan 6): its check …`). */
function linkLine(link) {
  return `link ${link.n}: ${link.taskId} → ${link.requirement} statement${link.statements.length === 1 ? '' : 's'} ${link.statements.join(', ')} (${link.by}${link.plan === null ? '' : `, plan ${link.plan}`}): ${link.reason}`
}

/** `ratchet link list` (FLOW.md F14.3). No lock. */
export async function cmdLinkList(cli) {
  const ctx = await open(cli)
  const links = loadLinks(ctx)
  cli.print({ mode: ctx.config.requirementLinks.mode, links }, links.length === 0 ? ['no links recorded'] : links.map(linkLine))
  return EXIT.OK
}

/** `ratchet link add <task> <requirement> <statement>... --reason R` (FLOW.md F14.3): a person's link. Under the lock. */
export async function cmdLinkAdd(cli) {
  const [task, requirement, ...numbers] = cli.args
  const statements = numbers.map((raw) => {
    const s = Number(raw)
    if (!Number.isInteger(s) || s < 1) throw usage(`a statement is named by its number, from 1, not ${JSON.stringify(raw)}`)
    return s
  })
  if (statements.length === 0) throw usage('link add needs the statements the task\'s check proves: ratchet link add <task> <requirement> <statement>... --reason R')
  const reason = cli.options.reason ?? ''
  if (reason.trim() === '') throw usage('link add needs --reason: what in the task\'s check proves the statements')
  const ctx = await open(cli)
  if (!linksOn(ctx.config)) throw new RatchetError('E_USAGE_LINKS', `links need requirementLinks.mode "ask": ratchet config set requirementLinks.mode '"ask"'`, {})
  return locked(cli, ctx, {}, () => {
    const by = cli.by ?? 'human'
    const { made, refused } = addLinks(ctx, [{ task, requirement, statements, reason }], { by, tasks: loadTasks(ctx) })
    if (refused.length > 0) throw new RatchetError('E_USAGE_LINK', `the link is refused: ${refused[0].reason}`, { refused })
    humanAction(cli, ctx, { action: 'link.add', n: made[0]?.n ?? null })
    cli.print({ made, refused }, made.length === 0 ? ['already linked: nothing to add'] : made.map(linkLine))
    return EXIT.OK
  })
}

/** `ratchet link drop <n>` (FLOW.md F14.3): withdraw a link. Under the lock. */
export async function cmdLinkDrop(cli) {
  const n = Number(cli.args[0])
  if (!Number.isInteger(n) || n < 1) throw usage(`a link is named by its number, not ${JSON.stringify(cli.args[0])}`)
  const ctx = await open(cli)
  return locked(cli, ctx, {}, () => {
    const dropped = dropLink(ctx, n, { by: cli.by ?? 'human' })
    humanAction(cli, ctx, { action: 'link.drop', n })
    cli.print({ dropped }, [`withdrawn: ${linkLine(dropped)}`])
    return EXIT.OK
  })
}

/** A flaky record for `flaky list`: everything but the occurrences' output (FLOW.md F8.1). */
function flakySummary(record) {
  return { ...record, occurrences: record.occurrences.map(({ output, ...rest }) => rest) }
}

/** One line of `flaky list|show` for a person. */
function flakyLine(record) {
  const after = record.task !== null ? `, task ${record.task}` : record.escalation !== null ? `, escalation ${record.escalation}` : ''
  const closed = record.state === 'closed' ? ` (closed by ${record.closedBy})` : record.confirmedBy ? ` (confirmed by ${record.confirmedBy})` : ''
  return `${record.id}: ${record.count} time${record.count === 1 ? '' : 's'}, last ${record.lastAt}${after}${closed}`
}

/** `ratchet flaky list [--all]` (FLOW.md F8.1): the open records, highest count first. No lock. */
export async function cmdFlakyList(cli) {
  const ctx = await open(cli)
  const records = listFlaky(ctx, { all: cli.options.all === true })
  cli.print({ mode: ctx.config.flaky.mode, flaky: records.map(flakySummary) }, records.length === 0 ? ['no flaky checks recorded'] : records.map(flakyLine))
  return EXIT.OK
}

/** The lines of a whole record for a person: each occurrence with both runs, and what to weigh before confirming. */
function flakyDetail(record) {
  const notes = confirmationNotes(record)
  return [
    flakyLine(record),
    `from tries of: ${notes.tasks.join(', ') || 'no task'}`,
    ...(notes.warning === null ? [] : [`WARNING: ${notes.warning}`]),
    ...record.occurrences.flatMap((o) => [
      '',
      `--- ${o.at}${o.taskId === null ? '' : `, ${o.taskId}`}${o.attempt === null ? '' : ` try ${o.attempt}`}${o.load === null ? '' : `, load ${o.load.join(' ')}`}`,
      'first run (failed):',
      o.output,
      ...(o.rerunOutput === undefined ? [] : ['rerun (passed):', o.rerunOutput]),
    ]),
  ]
}

/** `ratchet flaky show <id>` (FLOW.md F8.1): one record, whole, with what to weigh before confirming. No lock. */
export async function cmdFlakyShow(cli) {
  const ctx = await open(cli)
  const record = loadFlaky(ctx, cli.args[0])
  if (record === null) throw new RatchetError('E_USAGE_FLAKY', `no flaky record ${cli.args[0]}`, { id: cli.args[0] })
  cli.print({ ...record, ...confirmationNotes(record) }, flakyDetail(record))
  return EXIT.OK
}

/** `ratchet flaky confirm <id> "<reason>"` (FLOW.md F8.2): a person says a check is flaky. Under the lock. */
export async function cmdFlakyConfirm(cli) {
  const [id, ...words] = cli.args
  const reason = words.join(' ')
  if (reason.trim() === '') throw usage('flaky confirm needs a reason: ratchet flaky confirm <id> "<why the check is flaky>"')
  const ctx = await open(cli)
  refuseAgent(cli, ctx, 'flaky confirm')
  // A confirmation is for a task's check as its command reads now (FLOW.md F8.2).
  const { kind, a: taskId, b: checkId } = splitId(id)
  if (kind !== 'check') throw new RatchetError('E_USAGE_FLAKY', `only a task's check can be confirmed, not ${id}`, { id })
  const task = loadTask(ctx, taskId)
  const check = checkId === 'main' ? task.check : task.extraChecks.find((extra) => extra.id === checkId)
  if (check === undefined) throw new RatchetError('E_USAGE_FLAKY', `task ${taskId} has no check ${checkId}`, { id })
  return locked(cli, ctx, {}, () => {
    const { record, settled } = confirmFlaky(ctx, { id, by: cli.by ?? 'human', reason, cmdHash: commandHash(check.cmd) })
    humanAction(cli, ctx, { action: 'flaky.confirm', id })
    cli.print({ ...flakySummary(record), ...confirmationNotes(record), cmd: check.cmd, settled }, [`confirmed for: ${check.cmd}`, ...settledLines(settled), ...flakyDetail(record)])
    return EXIT.OK
  })
}

/** `ratchet flaky close <id> "<reason>"` (FLOW.md F8.1): a person closes a record. Under the lock. */
export async function cmdFlakyClose(cli) {
  const [id, ...words] = cli.args
  const reason = words.join(' ')
  if (reason.trim() === '') throw usage('flaky close needs a reason: ratchet flaky close <id> "<what was found>"')
  const ctx = await open(cli)
  return locked(cli, ctx, {}, () => {
    const { record, settled } = closeFlaky(ctx, { id, by: cli.by ?? 'human', reason })
    humanAction(cli, ctx, { action: 'flaky.close', id })
    cli.print({ ...flakySummary(record), settled }, [flakyLine(record), ...settledLines(settled)])
    return EXIT.OK
  })
}
