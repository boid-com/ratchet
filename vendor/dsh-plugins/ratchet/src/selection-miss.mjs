/**
 * Selection misses (FLOW.md F11.7): the batched suite blamed a task whose done gate ran only selected targets
 * and passed them, so the selector did not choose a test the change broke. Each miss is journaled; at every
 * third miss of the same selector the project is asked to repair it: a steward task when the selector is a
 * command in the repository (its check proves the selector now names those tests), a note for the operator
 * when it is the map in `config.json` (no worker may change that file). The task is maintenance
 * (`maintenance.mjs`): one per selector at a time, none while `stewardship.maxPending` maintenance tasks are
 * queued, none after two ended without a repair; then the note says why no task was made.
 */
import { fileURLToPath } from 'node:url'
import { submitTasks } from './contract.mjs'
import { sha256 } from './fsx.mjs'
import { readReceipt } from './gate.mjs'
import { loadTasks } from './ledger.mjs'
import { UNFINISHED, mintRefusal } from './maintenance.mjs'
import { addNote } from './notes.mjs'
import { shellQuote } from './steward.mjs'

/** Misses of one selector before it is to be repaired. */
export const MISSES_TO_REPAIR = 3
const SELECTOR_CHECK = fileURLToPath(new URL('../bin/selector-check.mjs', import.meta.url))

/**
 * The selector's fingerprint: misses are counted per selector, so a repaired one starts again.
 * @param {object} select `project.regression.select`
 * @returns {string}
 */
export function selectorKey(select) {
  return sha256(JSON.stringify(select)).slice(0, 12)
}

/**
 * Note a miss, when the culprit's accepted try ran a selection (FLOW.md F11.7).
 * @param {object} ctx holding the supervisor lock
 * @param {{ culprit: object, tests: readonly string[] }} facts the task the batch blames and the tests it lost
 * @param {{ signal?: AbortSignal | null }} [options]
 * @returns {Promise<{ count: number, repair: object | null } | null>} null when it was no miss
 */
export async function noteSelectionMiss(ctx, { culprit, tests }, { signal = null } = {}) {
  const select = ctx.config.project.regression.select ?? null
  if (select === null || typeof culprit.accepted?.receipt !== 'string') return null
  const receipt = readReceipt(ctx, culprit.accepted.receipt)
  const selection = receipt?.regression?.selection
  // A selection that passed, or one that named nothing for a change to no source (deferred): either way the
  // gate let through a change the batch then blamed.
  if (selection === undefined || selection.all || !['pass', 'deferred'].includes(receipt.regression.state)) return null
  const selector = selectorKey(select)
  const changed = (await ctx.git.diffTree(culprit.accepted.base, culprit.accepted.commit)).map((change) => change.path).sort()
  const earlier = ctx.journal.read().filter((event) => event.type === 'selection.miss' && event.selector === selector)
  const count = earlier.length + 1
  const event = ctx.journal.append('selection.miss', { taskId: culprit.id, tests: [...tests], count, selector, changed, targets: selection.targets })
  if (count % MISSES_TO_REPAIR !== 0) return { count, repair: null }
  const misses = [...earlier.slice(-(MISSES_TO_REPAIR - 1)), event]
  return { count, repair: await askForRepair(ctx, { select, selector, misses, signal }) }
}

/**
 * Ask for the selector to be repaired: a steward task for a command, a note for a map.
 * @returns {Promise<object>} `{ kind: 'task', taskId, admitted }` or `{ kind: 'note' }`
 */
async function askForRepair(ctx, { select, selector, misses, signal }) {
  const lines = misses.map((miss) => `- ${miss.taskId}: a change to ${miss.changed.join(', ') || '(nothing)'} broke ${miss.tests.join(', ') || 'the suite'}; the selector named ${miss.targets.join(', ') || 'nothing'}`)
  // A suite that names no tests (`format: "exit"`) gives no case a repair task could be checked against.
  const unnamed = misses.some((miss) => miss.tests.length === 0)
  if (Array.isArray(select.map) || unnamed) {
    if (unnamed && !Array.isArray(select.map)) {
      addNote(ctx, { from: 'ratchet', text: `The test selector (\`${select.cmd}\`) missed ${MISSES_TO_REPAIR} times; a change's done gate did not run what it broke, and the batched suite found it:\n${lines.join('\n')}\nThe suite names no tests (project.regression.format "exit"), so ratchet cannot write the cases a repair task would be checked against. Change the selector, or give the suite a format that names its tests ("tap").` })
      return { kind: 'note' }
    }
    addNote(ctx, { from: 'ratchet', text: `The selection map of project.regression.select missed tests ${MISSES_TO_REPAIR} times; a change's done gate did not run the test it broke, and the batched suite found it:\n${lines.join('\n')}\nAdd entries to the map in config.json for these paths.` })
    return { kind: 'note' }
  }
  const key = `selector:${selector}`
  const tasks = loadTasks(ctx)
  const refusal = mintRefusal(ctx.config, tasks, key)
  if (refusal !== null) {
    const own = tasks.filter((task) => task.finding?.key === key)
    const why = refusal === 'open' ? `a repair task for it is still open (${own.filter((task) => UNFINISHED.includes(task.status)).map((task) => task.id).join(', ')}); these misses are not in its cases`
      : refusal === 'cap' ? `${ctx.config.stewardship.maxPending} maintenance tasks already wait for a worker (stewardship.maxPending)`
        : `its repair tasks ended without a repair (${own.map((task) => `${task.id} ${task.status}`).join(', ')})`
    addNote(ctx, { from: 'ratchet', text: `The test selector (\`${select.cmd}\`) missed ${MISSES_TO_REPAIR} times; a change's done gate did not run what it broke, and the batched suite found it:\n${lines.join('\n')}\nRatchet made no repair task: ${why}. Change the selector by hand, or see to the waiting work.` })
    return { kind: 'note' }
  }
  const cases = [...new Set(misses.map((miss) => `--case ${shellQuote(`${miss.changed.join(',')}=${miss.tests.join(',')}`)}`))]
  const [result] = await submitTasks(ctx, [{
    title: 'Make the test selector name the tests these changes broke',
    goal: `The selector (\`${select.cmd}\`) chooses which tests a change's done gate runs. It missed ${MISSES_TO_REPAIR} times: each change below passed the tests it chose and then broke a test it did not choose.\n${lines.join('\n')}\nChange the selector so that for each of these changes it names the tests it broke, without naming every test for every change.`,
    acceptance: [...new Set(misses.map((miss) => `For a change to ${miss.changed.join(', ')} the selector names ${miss.tests.join(', ')}.`))],
    check: { cmd: `node ${shellQuote(SELECTOR_CHECK)} --select ${shellQuote(select.cmd)} ${cases.join(' ')}`, timeoutSec: 300 },
    // The script is protected (F11.7): only a test steward, with it in its scope, may change it.
    profile: 'test-steward',
    scope: [select.script],
    rewrites: [select.script],
    finding: { kind: 'selector', key, paths: [select.script] },
  }], { origin: 'steward', signal })
  return { kind: 'task', taskId: result.taskId, admitted: result.admitted }
}
