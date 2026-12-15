/**
 * Budgets (FLOW.md F8.5): commands that measure how fast something is, against stated bounds, run as jobs of
 * kind `budget` (FL-9), never in the done gate and never inside a try. Each run holds the exclusive `measure`
 * lease, which keeps new tries from starting (`measuring`), and waits for the tries already running to end
 * before it measures (`bin/budget-run.mjs`). The cycle reads the runs' `job.end` events, journals one
 * `budget.result` per measurement, and when one measurement has been over its bound in `budgets.overRuns`
 * consecutive results it asks for it to be brought back, once: a task through the contract gate, under the
 * policy for every task the supervisor makes for itself (`maintenance.mjs`): it waits while
 * `stewardship.maxPending` maintenance tasks are queued, and a budget whose tasks ended twice without bringing
 * it back is given up (journaled as a refusal, and said once in NOTES.md).
 *
 * A budget is advice, never a gate: its numbers are unsealed output the tip's own code writes, so nothing
 * here accepts, rejects or changes work. A bound work must meet belongs in a task's check or the done gate.
 *
 * Off by default: `project.budgets` is empty, so no job is declared and nothing here runs.
 */
import { fileURLToPath } from 'node:url'
import { submitTasks } from './contract.mjs'
import { measureLeaseHeld } from './resources.mjs'
import { markJobConsumed, readJobOutput, registerJobKind, unconsumedJobEnds } from './jobs.mjs'
import { mintRefusal } from './maintenance.mjs'
import { addNote } from './notes.mjs'
import { shellQuote } from './steward.mjs'

/** The wrapper a budget job runs: it waits for the running tries, then runs the budget's command. */
const BUDGET_RUN = fileURLToPath(new URL('../bin/budget-run.mjs', import.meta.url))
/** The check of a task that brings a measurement back within its bound. */
const BUDGET_CHECK = fileURLToPath(new URL('../bin/budget-check.mjs', import.meta.url))

/** The most a budget's result.json may hold. */
const RESULT_MAX_BYTES = 64 * 1024

/** A budget's job id. */
export const budgetJobId = (budgetId) => `budget-${budgetId}`

const encoded = (text) => Buffer.from(text).toString('base64')

registerJobKind('budget', {
  jobs(config) {
    return Object.fromEntries(
      (config.project?.budgets ?? []).map((budget) => [
        budgetJobId(budget.id),
        {
          on: budget.on,
          cmd: `node ${shellQuote(BUDGET_RUN)} --cmd ${encoded(budget.cmd)}`,
          timeoutSec: budget.timeoutSec,
          lease: 'measure',
          // FL-9 runs a job confined unless it says otherwise (where bubblewrap is missing).
          ...(budget.confine === false ? { confine: false } : {}),
        },
      ]),
    )
  },
  // The wrapper reads which tries run from the state directory (read only).
  env: (_job, ctx) => ({ RATCHET_STATE_DIR: ctx.stateDir }),
  // In the job's process, after its command: the measurements it wrote in RATCHET_JOB_OUT (`outDir`).
  end({ outDir }) {
    return { measurements: measurementsIn(outDir) }
  },
})

/**
 * The measurements a budget command wrote (`result.json` in its run directory), each a finite number with a
 * name; anything else is left out.
 * @param {string} dir
 * @returns {{ name: string, value: number, unit: string | null }[]}
 */
export function measurementsIn(dir) {
  // The job wrote it: read the way FL-9 reads a job's output (no link, no FIFO, regular file, bounded).
  const text = readJobOutput(dir, 'result.json', { maxBytes: RESULT_MAX_BYTES })
  let parsed
  try {
    parsed = text === null ? null : JSON.parse(text)
  } catch {
    return []
  }
  const list = Array.isArray(parsed?.measurements) ? parsed.measurements : []
  return list
    .filter((m) => typeof m?.name === 'string' && m.name !== '' && typeof m.value === 'number' && Number.isFinite(m.value))
    .map((m) => ({ name: m.name, value: m.value, unit: typeof m.unit === 'string' ? m.unit : null }))
}

/**
 * Whether the cycle has budget runs to act on (FLOW.md F8.5): so that an otherwise idle cycle still reads them.
 * @param {object} ctx
 * @returns {boolean}
 */
export function budgetsDue(ctx) {
  return (ctx.config.project.budgets ?? []).length > 0 && unconsumedJobEnds(ctx, 'budget').length > 0
}

/**
 * Whether a measurement holds the `measure` lease now (FLOW.md F8.5): then no try starts.
 * @param {object} ctx
 * @returns {boolean}
 */
export function measuring(ctx) {
  return (ctx.config.project.budgets ?? []).length > 0 && measureLeaseHeld(ctx.config, ctx.env)
}

/** Whether a value is over its bound. */
export const over = (value, { bound, worse }) => (worse === 'below' ? value < bound : value > bound)

/**
 * The results of one measurement since its last task was asked for, oldest first, from the journal.
 * @param {readonly object[]} events
 * @param {string} budget
 * @param {string} measurement
 * @returns {object[]} the `budget.result` events
 */
export function resultsSinceTask(events, budget, measurement) {
  const mine = (event) => event.budget === budget && event.measurement === measurement
  let from = 0
  events.forEach((event, i) => {
    if (event.type === 'budget.task' && mine(event)) from = i + 1
  })
  return events.slice(from).filter((event) => event.type === 'budget.result' && mine(event))
}

/**
 * Act on the budget runs the cycle has not acted on (FLOW.md F8.5). Lock holder only.
 * @param {object} ctx
 * @param {{ tasks: readonly object[], signal?: AbortSignal | null }} options
 * @returns {Promise<{ results: number, tasks: { budget: string, measurement: string, taskId: string | null }[] }>}
 */
export async function actOnBudgets(ctx, { tasks, signal = null }) {
  const budgets = new Map((ctx.config.project.budgets ?? []).map((budget) => [budgetJobId(budget.id), budget]))
  let results = 0
  for (const end of unconsumedJobEnds(ctx, 'budget')) {
    const budget = budgets.get(end.id)
    if (budget !== undefined && end.result === 'ok') {
      for (const declared of budget.measurements) {
        const found = (end.measurements ?? []).find((m) => m.name === declared.name)
        if (found === undefined) continue
        ctx.journal.append('budget.result', {
          budget: budget.id,
          measurement: declared.name,
          value: found.value,
          bound: declared.bound,
          over: over(found.value, declared),
          unit: declared.unit ?? found.unit,
          load: end.load ?? null,
          job: end.id,
          run: end.n,
        })
        results++
      }
    }
    markJobConsumed(ctx, end.id, end.n)
  }
  const asked = []
  const events = ctx.journal.read()
  const ledger = [...tasks]
  const { overRuns } = ctx.config.budgets
  for (const budget of budgets.values()) {
    for (const declared of budget.measurements) {
      const recent = resultsSinceTask(events, budget.id, declared.name).slice(-overRuns)
      if (recent.length < overRuns || !recent.every((event) => event.over)) continue
      const key = `budget:${budget.id}:${declared.name}`
      const values = recent.map((event) => ({ value: event.value, load: event.load, run: event.run }))
      // One task at a time, and none while the queue of maintenance is full: the results stay counted.
      const refusal = mintRefusal(ctx.config, ledger, key)
      if (refusal === 'open' || refusal === 'cap') continue
      if (refusal === 'given-up') {
        giveUp(ctx, { events, budget, declared, values, key, tasks: ledger })
        asked.push({ budget: budget.id, measurement: declared.name, taskId: null })
        continue
      }
      const [result] = await submitTasks(ctx, [budgetTask(budget, declared, values)], { origin: 'steward', signal })
      ledger.push(result.task)
      ctx.journal.append('budget.task', {
        budget: budget.id,
        measurement: declared.name,
        taskId: result.admitted ? result.taskId : null,
        values,
        ...(result.admitted ? {} : { refused: result.result }),
      })
      asked.push({ budget: budget.id, measurement: declared.name, taskId: result.admitted ? result.taskId : null })
    }
  }
  return { results, tasks: asked }
}

/**
 * A measurement whose tasks ended twice without bringing it back (`maintenance.mjs`): no more tasks. The refusal is
 * journaled as any refused task is (`budget.task { refused: "given-up" }`, so the count starts again), and the
 * person is told once in NOTES.md, not at every refusal after it.
 */
function giveUp(ctx, { events, budget, declared, values, key, tasks }) {
  const mine = (event) => event.type === 'budget.task' && event.budget === budget.id && event.measurement === declared.name
  const before = events.filter(mine).at(-1)
  ctx.journal.append('budget.task', { budget: budget.id, measurement: declared.name, taskId: null, values, refused: 'given-up' })
  if (before?.refused === 'given-up') return
  const ended = tasks.filter((task) => task.finding?.key === key).map((task) => `${task.id} (${task.status})`)
  const unit = declared.unit ? ` ${declared.unit}` : ''
  addNote(ctx, {
    from: 'ratchet',
    text: `The budget ${budget.id} measures ${declared.name} over its bound (${declared.bound}${unit}) again: ${values.map((v) => `${v.value}${unit}`).join(', ')}. ` +
      `Its tasks ended without bringing it back (${ended.join(', ')}), so ratchet makes no more tasks for ${declared.name}. ` +
      `Find what made it slower, or change the bound in project.budgets.`,
  })
}

/** The task that brings one measurement back within its bound, citing the runs that were over. */
function budgetTask(budget, declared, values) {
  const unit = declared.unit ? ` ${declared.unit}` : ''
  const direction = declared.worse === 'below' ? 'at least' : 'at most'
  const cited = values
    .map((v) => `- run ${v.run}: ${v.value}${unit}${v.load ? ` (load ${v.load.start ?? '?'} at the start, ${v.load.max ?? '?'} at most)` : ''}`)
    .join('\n')
  return {
    title: `Bring ${declared.name} back within ${declared.bound}${unit}`,
    goal:
      `The budget ${budget.id} measures ${declared.name} with \`${budget.cmd}\`; it must be ${direction} ${declared.bound}${unit}. ` +
      `It was over its bound in the last ${values.length} runs:\n${cited}\n\nFind what made it slower and bring it back within the bound. ` +
      'To measure, run this task\'s check: it runs the command with RATCHET_JOB_OUT set to a directory of its own and prints the value ' +
      '(the command run by hand may write its result.json into the repository).',
    acceptance: [`${declared.name} measured by \`${budget.cmd}\` is ${direction} ${declared.bound}${unit}.`],
    check: {
      cmd:
        `node ${shellQuote(BUDGET_CHECK)} --cmd ${encoded(budget.cmd)} --name ${shellQuote(declared.name)} ` +
        `--bound ${declared.bound} --worse ${declared.worse}`,
      timeoutSec: budget.timeoutSec + 30,
    },
    scope: [],
    finding: { kind: 'budget', key: `budget:${budget.id}:${declared.name}`, paths: [] },
  }
}
