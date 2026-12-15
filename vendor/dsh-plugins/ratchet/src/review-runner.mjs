/** Start an independent review in a fresh context and summarize its execution. */
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { withInputNote } from './agent-commands.mjs'
import { scrubStatePaths } from './brief.mjs'
import { withBudget } from './budget.mjs'
import { isRatchetError } from './errors.mjs'
import { assertSealed } from './escalations.mjs'
import { ensureDir, listDir, removeRecursive, writeAtomic, writeJson } from './fsx.mjs'
import { refusesTrespass, runMonitored, trespassRules } from './monitor.mjs'
import { availability, chooseRunner, noteFallback } from './providers.mjs'
import { createIo, removeIo } from './runners.mjs'
import { readStructured } from './structured.mjs'

/**
 * The number of the next record under `audits/`, `plans/` or `canary/`: one above the highest numbered
 * directory there (1 for the first).
 * @param {string} dir the directory that holds the numbered records
 * @returns {number}
 */
export function nextRecordNumber(dir) {
  const highest = listDir(dir)
    .filter((name) => /^[1-9]\d{0,8}$/.test(name))
    .reduce((max, name) => Math.max(max, Number(name)), 0)
  return highest + 1
}

/**
 * What a runner result says about how the run went, for a record or an evidence file.
 * @param {object | null} run a runner result
 * @returns {object | null}
 */
export function summarizeRun(run) {
  if (run === null || run === undefined) return null
  return {
    runner: run.runner,
    ended: run.ended,
    killReason: run.killReason,
    killDetail: run.killDetail ?? null,
    exitCode: run.exitCode,
    signal: run.signal,
    fault: run.fault,
    ms: Math.round(run.ms ?? 0),
    toolCalls: run.toolCalls,
    toolErrors: run.toolErrors,
    usage: run.usage,
  }
}

/**
 * Run one fresh-context role (verifier, planner or auditor) once and read its structured output.
 *
 * The role gets a new scratch repository of `commit`, a new I/O directory, and nothing else: no history
 * and nothing of any earlier run. The invocation is charged to the frontier budget before it starts
 * (a blocked invocation starts nothing), runs under the monitors of section 9.4, and when the runner has
 * exited the integrity manifest is verified before anything the role wrote is read. A run that did not
 * end normally, or whose output is missing, unparseable or of the wrong shape, is `undetermined`.
 * The scratch repository and the I/O directory are removed on every path.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {'verifier' | 'planner' | 'auditor'} options.role
 * @param {string} options.runner a name in `config.runners`
 * @param {string} options.commit the commit the role's directory is a scratch repository of
 * @param {'verdict' | 'plan' | 'audit'} options.output the structured output to read
 * @param {(place: { cwd: string, io: object }) => string | Promise<string>} options.prompt builds the
 *   prompt once the directories exist (the verifier's writes the diff into the I/O directory first)
 * @param {(name: string) => string} options.recordFile where `<role>.out`, `<role>.err` and
 *   `<role>.prompt.md` are stored (evidence, or the record of an audit, plan or canary)
 * @param {object} [options.git] the repository `commit` is in (default: the project's)
 * @param {string} [options.purpose] names the directories (default: the role)
 * @param {string | null} [options.taskId] verifier: the task id (`CANARY` for a canary)
 * @param {number | null} [options.attempt] verifier: the attempt number (0 for a canary)
 * @param {number | null} [options.acceptanceCount] verifier: the number of acceptance statements
 * @param {((place: { cwd: string, value: object }) => unknown) | null} [options.use] called with the
 *   valid output while the role's directory still exists (the planner reads its contract files there)
 * @param {object | null} [options.state] the caller's state document (the budget is kept in step)
 * @param {AbortSignal | null} [options.signal]
 * @param {boolean} [options.fallback] FLOW.md F21.4: whether `runners.<runner>.fallback` may serve while the
 *   runner's provider is unavailable (default true; a review and a canary run exactly the runner named)
 * @param {'prompt' | null} [options.subject] FLOW.md F21.7: what this run is about, for telling refusals apart.
 *   Default `<role>:<taskId or purpose>:<attempt>`. `'prompt'` (RR-9: a plan, an audit, a manager review, which
 *   have no task or attempt): `<role>:<purpose>:<digest of the prompt>`, so two runs on different input are two
 *   calls, and the same prompt failing alike again is the same call (not a provider's refusal)
 * @returns {Promise<{ started: boolean, blocked: 'calls' | 'usd' | 'unavailable' | null, aborted: boolean, run: object | null, runner: string,
 *   state: 'ok' | 'undetermined', reason: string | null, detail: string, value: object | null, text: string | null,
 *   source: string | null, problems: string[], used: unknown }>}
 *   `blocked`: the budget refused the call (nothing started), or `unavailable`: no runner of the chain could
 *   serve (F21.2; nothing is charged); `runner`: the runner that ran (a fallback, F21.4); `aborted`: the supervisor's signal or a
 *   halt cut the run short; `reason` (when undetermined): `budget`, `aborted`, `trespass` (the trespass
 *   monitor stopped it, section 9.4), `runner`, `unreadable` (a file system error while reading its
 *   output), or a reason of `structured.readStructured`; `used`: what `use` returned
 * @throws {RatchetError} `E_INTEGRITY_VIOLATION`, `E_LOCK_LOST`, `E_GIT...` (the scratch repository)
 */
export async function runFreshRole(ctx, {
  role, runner, commit, output, prompt, recordFile, git = ctx.git, purpose = role, taskId = null, attempt = null,
  acceptanceCount = null, use = null, state = null, signal = null, fallback = true, subject = null,
}) {
  let serving = runner
  const answer = (fields) => ({
    started: false, blocked: null, aborted: false, run: null, runner: serving, state: 'undetermined', reason: null, detail: '', value: null, text: null,
    source: null, problems: [], used: undefined, ...fields,
  })
  const cwd = ctx.paths.scratch({ taskId, attempt, purpose })
  const io = createIo(ctx, { role, taskId, attempt, purpose })
  try {
    await git.materialize({ commit, dir: cwd })
    // FLOW.md F13.1: the note is part of the prompt as recorded.
    const text = withInputNote(ctx.config, scrubStatePaths(await prompt({ cwd, io }), ctx.stateDir))
    ensureDir(dirname(recordFile(`${role}.out`)))
    writeAtomic(recordFile(`${role}.prompt.md`), text)
    // FLOW.md F21: the runner, or while its provider is out the first of its fallbacks that can serve; a run its
    // provider stops at once moves on to the next.
    const tried = new Set()
    let charged
    for (;;) {
      const choice = fallback ? chooseRunner(ctx, state, runner, { exclude: (name) => tried.has(name) }) : { runner: availability(ctx, state, runner).available ? runner : null, fallback: false }
      if (choice.runner === null) {
        charged = { blocked: true, reason: 'unavailable', result: null, until: availability(ctx, state, runner).record?.until ?? null }
        break
      }
      serving = choice.runner
      if (choice.fallback) await noteFallback(ctx, { role, from: runner, to: serving, state, signal })
      // Each Claude role can recover from one refused path, with only digests of the forbidden paths.
      const refuses = refusesTrespass(ctx.config, serving, role)
      if (refuses) writeJson(io.taskFile, { cwd, trespass: trespassRules(ctx, { cwd, ioDir: io.dir }) })
      charged = await withBudget(ctx, { role, runner: serving, subject: subject === 'prompt' ? `${role}:${purpose}:${createHash('sha256').update(text).digest('hex').slice(0, 16)}` : `${role}:${taskId ?? purpose}:${attempt ?? ''}`, state, signal }, () => runMonitored(ctx, {
        refuses,
        runner: serving, role, cwd, io, prompt: text, taskId, attempt, stdoutFile: recordFile(`${role}.out`), stderrFile: recordFile(`${role}.err`), signal,
      }))
      if (!fallback || !charged.blocked || charged.reason !== 'unavailable' || charged.result === null) break
      tried.add(serving)
    }
    if (charged.blocked && charged.reason === 'unavailable') {
      const record = availability(ctx, state, serving).record ?? availability(ctx, state, runner).record
      const why = record === null ? 'its provider is unavailable' : `its provider is unavailable until ${record.until} (${record.cause})`
      return answer({ started: charged.result?.started ?? false, blocked: 'unavailable', run: charged.result, reason: 'unavailable', detail: `the ${role} did not run: ${serving} cannot be used now, ${why}` })
    }
    if (charged.blocked) {
      return answer({ blocked: charged.reason, reason: 'budget', detail: `the frontier budget does not allow starting ${serving} today (${charged.reason})` })
    }
    assertSealed(ctx, `the ${role} ran`)
    const run = charged.result
    if (run.ended === 'killed' && (run.killReason === 'aborted' || run.killReason === 'halt')) {
      return answer({ started: run.started, aborted: true, run, reason: 'aborted', detail: `the ${role} was stopped (${run.killReason})` })
    }
    if (run.ended !== 'normal') {
      const how = run.ended === 'killed' ? `was killed (${run.killReason}${run.killDetail ? `: ${run.killDetail}` : ''})` : `ended abnormally (${run.faultDetail ?? `exit code ${run.exitCode ?? 'none'}`})`
      // Section 9.4: a run the trespass monitor stopped is undetermined for its role, whatever it wrote.
      const reason = run.ended === 'killed' && run.killReason === 'trespass' ? 'trespass' : 'runner'
      return answer({ started: run.started, run, reason, detail: `the ${role} ${how}` })
    }
    let read
    try {
      read = readStructured({ name: output, outDir: io.outDir, finalText: run.finalText, checkout: cwd, acceptanceCount })
    } catch (error) {
      // What the role left in its directories cannot make the supervisor fail: a file system error while
      // reading it is an output that cannot be read (section 8.3).
      if (isRatchetError(error) || typeof error?.code !== 'string') throw error
      return answer({ started: true, run, reason: 'unreadable', detail: `the ${role}'s output could not be read (${error.code})` })
    }
    if (read.state !== 'ok') {
      return answer({ started: true, run, reason: read.reason, detail: read.detail ?? '', text: read.text, source: read.source, problems: read.problems })
    }
    const used = use === null ? undefined : await use({ cwd, value: read.value })
    return answer({ started: true, run, state: 'ok', value: read.value, text: read.text, source: read.source, used })
  } finally {
    removeIo(io)
    removeRecursive(cwd)
  }
}
