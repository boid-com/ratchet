/**
 * The preservation step of a test rewrite (QUALITY.md section Q11): the proof that tests an agent
 * rewrote still catch what they caught before. It is the done gate's, and it runs the same way as a
 * protection measurement (`protection.mjs`): plant a bug, run the tests, put the file back.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { applyMutant, describeMutant, loadControlSeconds, nullMutant, plantedTimeoutSec } from './mutate.mjs'
import { runStep } from './regression.mjs'

/**
 * The preservation step of a test rewrite (QUALITY.md Q11), on a checkout of the candidate: the tests the
 * task rewrote must still catch every planted bug they caught before.
 *
 * 1. A preserved bug whose line is gone cannot be checked: it is `stale`. One on a file the candidate
 *    changed fails the step: a test rewrite changes no product code, and changing the line a planted bug
 *    sits on is how a rewrite would hide what its tests no longer catch. When more than half of the kill
 *    set is stale (the code moved on since the task was made), the step is undetermined: what is left
 *    proves too little, and the kill set must be made again.
 * 2. Each command of `task.preserve` runs `stewardship.tests.repeat` times on the candidate as it is:
 *    every run must pass. Tests that pass only sometimes prove nothing about a planted bug.
 * 3. The null mutant (a line break appended, which no program can observe) is planted in each source file
 *    of the kill set, each command that watches the file runs once, and the file is put back. The command
 *    must pass: tests that notice that the file changed, not what it does, would catch every planted bug.
 * 4. Each preserved mutant is planted in its source file, its command runs once, and the file is put
 *    back. The command must fail, or not finish within `plantedTimeoutSec` while the unchanged code, run again
 *    at once, passes within half of it (`loadControlSeconds`, NX-15): the bug is still caught. A stop the
 *    unchanged code does not clear decides nothing.
 *
 * A task that rewrites tests and has no kill set is undetermined, never skipped: nothing would show that
 * the rewritten tests still catch anything (admission refuses such a task, `contract.mjs`).
 *
 * @param {object} ctx
 * @param {{ task: { preserve?: object[], rewrites?: string[] }, cwd: string, changed?: readonly string[], signal?: AbortSignal | null }} options
 *   `changed`: the paths the candidate changed against its base
 * @returns {Promise<{ state: 'pass' | 'fail' | 'undetermined' | 'skipped', checked: number, lost: string[], stale: number, repeat: number, feedback: string | null, detail: string | null, aborted: boolean }>}
 *   `skipped`: the task rewrites no test and is bound to nothing. `lost`: one description per planted bug
 *   that is no longer caught. `feedback`: the text for the worker when the step fails; `detail`: why it
 *   could not be decided, when it could not
 */
export async function preservationStep(ctx, { task, cwd, changed = [], signal = null }) {
  const preserve = task.preserve ?? []
  const repeat = ctx.config.stewardship.tests.repeat
  const result = (state, extra = {}) => ({ state, checked: 0, lost: [], stale: 0, repeat, feedback: null, detail: null, aborted: false, ...extra })
  if (preserve.length === 0) {
    if ((task.rewrites ?? []).length === 0) return result('skipped')
    return result('undetermined', { detail: 'the task rewrites tests and has no kill set: nothing shows that the rewritten tests still catch what the old ones caught' })
  }

  /** The file of a mutant as it is in the checkout, and with the mutant planted; null when it cannot be. */
  const plantable = (mutant) => {
    try {
      const original = readFileSync(join(cwd, mutant.path), 'utf8')
      return { original, mutated: applyMutant(original, mutant) }
    } catch {
      return null
    }
  }
  const stale = preserve.filter((entry) => plantable(entry.mutant) === null)
  const touched = new Set(changed)
  const underChange = [...new Set(stale.filter((entry) => touched.has(entry.mutant.path)).map((entry) => entry.mutant.path))].sort()
  if (underChange.length > 0) {
    return result('fail', {
      stale: stale.length,
      feedback: `gate-fail: this rewrite changed product code that the tests are measured on: ${underChange.join(', ')}. A test rewrite changes test files only. The bugs planted on the changed lines to show that the tests still catch them can no longer be checked. Leave ${underChange.length === 1 ? 'that file' : 'those files'} exactly as ${underChange.length === 1 ? 'it was' : 'they were'}.`,
    })
  }
  if (stale.length * 2 > preserve.length) {
    return result('undetermined', { stale: stale.length, detail: `${stale.length} of the ${preserve.length} planted bugs of the kill set no longer apply to the code, which changed since the task was made: the kill set must be made again` })
  }

  const commands = [...new Map(preserve.map((entry) => [entry.cmd, { cmd: entry.cmd, timeoutSec: entry.timeoutSec }])).values()]
  /** The slowest clean run of each command: the measure for a planted bug that never ends (Q5). */
  const cleanMs = new Map()
  for (const check of commands) {
    for (let run = 1; run <= repeat; run += 1) {
      const clean = await runStep(ctx, { cmd: check.cmd, timeoutSec: check.timeoutSec, cwd, signal })
      if (clean.aborted === true) return result('undetermined', { aborted: true })
      if (clean.state === 'fail') {
        return result('fail', { feedback: `gate-fail: the rewritten tests do not pass every time: run ${run} of ${repeat} of \`${check.cmd}\` failed on the unchanged code. A test that passes only sometimes proves nothing.` })
      }
      if (clean.state !== 'pass') return result('undetermined')
      cleanMs.set(check.cmd, Math.max(cleanMs.get(check.cmd) ?? 0, clean.ms ?? 0))
    }
  }

  /** Plant a text in a file for one run of a command within the planted limit, then put the file back. */
  const runPlanted = async (path, text, { cmd, timeoutSec }) => {
    const check = () => runStep(ctx, { cmd, timeoutSec: plantedTimeoutSec(cleanMs.get(cmd) ?? 0, timeoutSec), cwd, signal })
    if (ctx.gateInputs) return ctx.gateInputs.withMutation(cwd, path, text, check)
    const file = join(cwd, path)
    const original = readFileSync(file)
    writeFileSync(file, text)
    try {
      return await check()
    } finally {
      writeFileSync(file, original)
    }
  }

  const live = preserve.filter((entry) => !stale.includes(entry))
  const pairs = [...new Map(live.map((entry) => [`${entry.cmd}\n${entry.mutant.path}`, entry])).values()]
  for (const { cmd, timeoutSec, mutant } of pairs) {
    const control = nullMutant(mutant.path)
    const file = plantable(control)
    if (file === null) continue
    const nulled = await runPlanted(mutant.path, file.mutated, { cmd, timeoutSec })
    if (nulled.aborted === true) return result('undetermined', { stale: stale.length, aborted: true })
    if (nulled.state === 'fail') {
      return result('fail', {
        stale: stale.length,
        feedback: `gate-fail: the rewritten tests fail when only a line break is appended to ${mutant.path}, a change no program can observe: \`${cmd}\` notices that the file changed, not what it does. Such tests would report every planted bug as caught. A test must check behaviour, never the source text or its file.`,
      })
    }
    if (nulled.state !== 'pass') return result('undetermined', { stale: stale.length, detail: `\`${cmd}\` did not pass with a change no program can observe (${describeMutant(control)})` })
  }

  let checked = 0
  let undecided = 0
  // A planted bug that a test run took away (a test that rewrites source files) is stale as well.
  let gone = stale.length
  const lost = []
  for (const { cmd, timeoutSec, mutant } of live) {
    const file = plantable(mutant)
    if (file === null) {
      gone += 1
      continue
    }
    const planted = await runPlanted(mutant.path, file.mutated, { cmd, timeoutSec })
    if (planted.aborted === true) return result('undetermined', { checked, stale: gone, aborted: true })
    checked += 1
    if (planted.state === 'pass') lost.push(describeMutant(mutant, (file.original.split('\n')[mutant.line - 1] ?? '').trim()))
    else if (planted.state !== 'fail' && planted.timedOut !== true) undecided += 1
    else if (planted.timedOut === true) {
      // Tests that do not finish with the bug planted did not pass, unless the machine made them slow (NX-15).
      const again = await runStep(ctx, { cmd, timeoutSec: loadControlSeconds(plantedTimeoutSec(cleanMs.get(cmd) ?? 0, timeoutSec)), cwd, signal })
      if (again.aborted === true) return result('undetermined', { checked, stale: gone, aborted: true })
      if (again.state !== 'pass') undecided += 1
    }
  }
  if (lost.length > 0) {
    return result('fail', {
      checked, stale: gone, lost,
      feedback: `gate-fail: the rewritten tests no longer notice ${lost.length === 1 ? 'a bug' : `${lost.length} bugs`} that the tests caught before the rewrite. With each of these changes planted in the product code, the tests must fail, and they pass:\n${lost.map((line) => `- ${line}`).join('\n')}\nRestore what the old tests asserted.`,
    })
  }
  return result(undecided > 0 ? 'undetermined' : 'pass', { checked, stale: gone })
}
