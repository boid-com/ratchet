/** Reproduce counterexamples and observations in isolated checkouts. Only supervisor-run checks can establish a finding. */
import { mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { verifierPrompt, violationLines } from './brief.mjs'
import { isRatchetError } from './errors.mjs'
import { assertSealed, openEscalation, openEscalations } from './escalations.mjs'
import { createExclusive, ensureDir, fileType, listDir, readFileLimited, removeFile, writeAtomic } from './fsx.mjs'
import { runSetup } from './gate.mjs'
import { copyLookImages, isImage } from './look.mjs'
import { MAX_OBSERVATIONS, MEASURE_PREFIX, confirmPrompt, measuredValue, measurementState } from './observations.mjs'
import { runStep } from './regression.mjs'
import { runFreshRole } from './review-runner.mjs'
import { decisionsFor, rulingsOn } from './rulings.mjs'
import { agentPathProblem } from './structured.mjs'
import { gateRanIds, reviewerTestsSlice } from './tests-brief.mjs'

/** The most counterexamples of one verdict the supervisor re-executes (section 7.4). */
export const MAX_COUNTEREXAMPLES = 5

const MAX_OUTPUT_READ_BYTES = 4 * 1024 * 1024

/** FLOW.md F6: how much of a reading is quoted, and how many of a verdict's ambiguities become questions. */
const MAX_QUOTE_CHARS = 8000

const MAX_AMBIGUITY_QUESTIONS = 3

const MAX_AMBIGUITY_CHARS = 2000

/**
 * Classify the supervisor's own re-execution of a counterexample (section 7.4).
 * @param {'pass' | 'fail' | 'undetermined'} state the tri-state result of the command
 * @param {string} output what the command printed
 * @returns {'reproduced' | 'invalid' | 'not-reproduced' | 'undetermined'}
 */
export function classifyCounterexample(state, output) {
  if (state === 'pass') return 'not-reproduced'
  if (state === 'fail') return violationLines(output).length > 0 ? 'reproduced' : 'invalid'
  return 'undetermined'
}

/**
 * The decision table of section 7.4, and what the decision means for the candidate. Pure.
 *
 * | Verifier result | `decision` |
 * |---|---|
 * | `verdict: "pass"` | `verified` |
 * | `verdict: "fail"`, at least one reproduced | `verify-fail` |
 * | `verdict: "fail"`, none reproduced, every counterexample `not-reproduced` or `invalid` | `objection` |
 * | `verdict: "fail"`, none reproduced, at least one `undetermined` | `undetermined` |
 * | no verdict (`verdict: null`) | `undetermined` |
 *
 * @param {object} facts
 * @param {'pass' | 'fail' | null} facts.verdict null: no parseable verdict, a runner that did not end
 *   normally, or verification unavailable
 * @param {readonly string[]} [facts.classifications] of the re-executed counterexamples
 * @param {'required' | 'advisory'} facts.mode `verification.mode`
 * @param {'flag' | 'block'} facts.onUnreproduced `verification.onUnreproduced`
 * @returns {{ decision: 'verified' | 'verify-fail' | 'objection' | 'undetermined', proceed: boolean,
 *   outcome: 'verify-fail' | 'verify-held' | null, block: boolean, flags: string[] }}
 *   `proceed`: integrate the candidate now; `outcome`: the attempt outcome when it does not proceed;
 *   `block`: the task becomes `blocked` with a `verify-disputed` escalation; `flags`: task flags to add
 */
export function verificationOutcome({ verdict, classifications = [], mode, onUnreproduced }) {
  const held = { proceed: false, outcome: 'verify-held', block: false, flags: [] }
  const undetermined = mode === 'advisory'
    ? { decision: 'undetermined', proceed: true, outcome: null, block: false, flags: ['unverified'] }
    : { decision: 'undetermined', ...held }
  if (verdict === 'pass') return { decision: 'verified', proceed: true, outcome: null, block: false, flags: [] }
  if (verdict !== 'fail') return undetermined
  if (classifications.includes('reproduced')) return { decision: 'verify-fail', proceed: false, outcome: 'verify-fail', block: false, flags: [] }
  if (classifications.includes('undetermined')) return undetermined
  if (onUnreproduced === 'block') return { decision: 'objection', ...held, block: true }
  return { decision: 'objection', proceed: true, outcome: null, block: false, flags: ['objection'] }
}

/**
 * Write a counterexample's files into a checkout. Every path must be acceptable as an agent-supplied path
 * in this checkout (section 3) and must be new: nothing may exist there, so a probe can never replace a
 * file of the candidate or of its installed dependencies.
 * @param {string} dir the checkout
 * @param {Record<string, string>} files path to content
 * @returns {{ ok: boolean, problem: string | null }} nothing is written unless every path is acceptable
 */
function writeProbeFiles(dir, files) {
  const entries = Object.entries(files)
  for (const [path] of entries) {
    const why = agentPathProblem(path, { checkout: dir })
    if (why !== null) return { ok: false, problem: `file ${JSON.stringify(path)}: ${why}` }
    if (fileType(join(dir, ...path.split('/'))) !== null) {
      return { ok: false, problem: `file ${JSON.stringify(path)}: the path exists in the checkout (a counterexample's files must be new paths)` }
    }
  }
  for (const [path, content] of entries) {
    const segments = path.split('/')
    let parent = dir
    for (const segment of segments.slice(0, -1)) {
      parent = join(parent, segment)
      const kind = fileType(parent)
      if (kind === null) mkdirSync(parent)
      else if (kind !== 'dir') return { ok: false, problem: `file ${JSON.stringify(path)}: ${segment} is not a directory` }
    }
    if (!createExclusive(join(parent, segments.at(-1)), content)) {
      return { ok: false, problem: `file ${JSON.stringify(path)}: the path exists in the checkout (a counterexample's files must be new paths)` }
    }
  }
  return { ok: true, problem: null }
}

/**
 * The output of a re-execution, as far as it is read back: the stored file (bounded), else the tail.
 * @param {string | null} file
 * @param {string} tail
 * @returns {string}
 */
function storedOutput(file, tail) {
  if (file === null) return tail
  try {
    const read = readFileLimited(file, MAX_OUTPUT_READ_BYTES)
    if (read === null) return tail
    const text = read.data.toString('utf8')
    return read.truncated ? `${text}\n${tail}` : text
  } catch (error) {
    if (!isRatchetError(error, 'E_FILE_NOT_REGULAR')) throw error
    return tail
  }
}

/**
 * Re-execute one counterexample (section 7.4, "Reproduction"): a fresh scratch repository of the
 * commit, `project.setup` (unless `setup` is false), the counterexample's files, then its command.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.git the repository the commit is in
 * @param {string} options.taskId names the scratch repository
 * @param {number} options.attempt
 * @param {string} options.commit the candidate
 * @param {{ cmd: string, timeoutSec: number, files: Record<string, string>, valid: boolean, problems: string[] }} options.counterexample
 * @param {string | null} options.outputFile where the command's output is stored
 * @param {boolean} options.setup run `project.setup` first
 * @param {AbortSignal | null} options.signal
 * @returns {Promise<{ classification: string, state: string | null, detail: string, tail: string, violations: string[], aborted: boolean, timeoutSec: number }>}
 */
export async function reproduce(ctx, { git, taskId, attempt, commit, counterexample, outputFile, setup, signal }) {
  const timeoutSec = Math.min(counterexample.timeoutSec, ctx.config.verification.timeoutSec)
  const result = (classification, detail, extra = {}) => ({ classification, state: null, detail, tail: '', violations: [], aborted: false, timeoutSec, ...extra })
  if (!counterexample.valid) return result('invalid', `the counterexample failed validation: ${counterexample.problems.join('; ')}`)
  const probe = await runProbe(ctx, { git, taskId, attempt, commit, cmd: counterexample.cmd, timeoutSec, files: counterexample.files, outputFile, setup, signal, what: 'the counterexample' })
  if (probe.kind === 'aborted') return result('undetermined', 'the supervisor was interrupted', { aborted: true, state: probe.ran?.state ?? null, tail: probe.ran?.tail ?? '' })
  if (probe.kind === 'setup') return result('undetermined', probe.detail, { tail: probe.tail })
  if (probe.kind === 'files') return result('invalid', `the counterexample's files could not be written: ${probe.problem}`)
  const classification = classifyCounterexample(probe.ran.state, probe.output)
  return result(classification, probe.ran.detail, { state: probe.ran.state, tail: probe.ran.tail, violations: classification === 'reproduced' ? violationLines(probe.output) : [] })
}

/**
 * Run a reviewer's command on a fresh scratch repository of a commit: `project.setup` first (unless `setup`
 * is false), then its files (new paths only), then the command. Shared by the re-execution of a
 * counterexample (section 7.4) and of a measurement (FLOW.md F6.2).
 *
 * @param {object} ctx
 * @param {{ git: object, taskId: string, attempt: number, commit: string, cmd: string, timeoutSec: number,
 *   files: Record<string, string>, outputFile: string | null, setup: boolean, signal: AbortSignal | null, what: string }} options
 * @returns {Promise<{ kind: 'ran', ran: object, output: string } | { kind: 'aborted', ran?: object }
 *   | { kind: 'setup', detail: string, tail: string } | { kind: 'files', problem: string }>}
 */
async function runProbe(ctx, { git, taskId, attempt, commit, cmd, timeoutSec, files, outputFile, setup, signal, what }) {
  const dir = ctx.paths.scratch({ taskId, attempt, purpose: 'reproduce' })
  return git.withScratch({ commit, dir }, async (cwd) => {
    if (setup) {
      const prepared = await runSetup(ctx, { cwd, signal })
      if (prepared.aborted === true) return { kind: 'aborted' }
      if (prepared.state !== 'skipped' && prepared.state !== 'pass') {
        return { kind: 'setup', detail: `project.setup did not pass in the checkout ${what} runs in: ${prepared.detail}`, tail: prepared.tail }
      }
    }
    let written
    try {
      written = writeProbeFiles(cwd, files)
    } catch (error) {
      // The candidate's own setup can leave a directory the supervisor cannot write into (EACCES): the
      // probe cannot run as written, which makes it a broken probe, never a supervisor error.
      if (isRatchetError(error) || typeof error?.code !== 'string') throw error
      written = { ok: false, problem: `a file could not be created in the checkout (${error.code})` }
    }
    if (!written.ok) return { kind: 'files', problem: written.problem }
    const ran = await runStep(ctx, { cmd, timeoutSec, cwd, outputFile, signal })
    if (ran.aborted === true) return { kind: 'aborted', ran }
    return { kind: 'ran', ran, output: storedOutput(outputFile, ran.tail) }
  })
}

/**
 * Remove the outputs of earlier re-executions from a record directory, so a later verification replaces
 * them instead of leaving a mixture.
 * @param {string} dir
 * @returns {void}
 */
function clearCounterexampleOutputs(dir) {
  for (const name of listDir(dir)) {
    if (/^counterexample-\d+\.out$/.test(name)) removeFile(join(dir, name))
  }
}

/**
 * One call of the verifier on one candidate, and the re-execution of what it returned. Decides nothing.
 *
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.git the repository the candidate is in
 * @param {string} options.runner
 * @param {{ id: string, title: string, goal: string, acceptance: readonly string[], check: { cmd: string } }} options.subject
 * @param {number} options.attempt
 * @param {string} options.candidate
 * @param {string} options.diffBase the commit the candidate's diff is taken against
 * @param {(name: string) => string} options.recordFile where the outputs go
 * @param {boolean} options.setup whether re-executions run `project.setup` first
 * @param {object | null} options.state
 * @param {AbortSignal | null} options.signal
 * @param {'off' | 'advise' | 'block-on-high'} [options.observations] FLOW.md F6: ask for observations and
 *   examine their evidence (default `off`: the prompt and the result are as before)
 * @param {{ images: readonly { name: string }[] } | null} [options.look] FLOW.md F6.4: the try's look; its
 *   images are given to a runner with `vision: true`
 * @returns {Promise<object>} `{ role, verdict, counterexamples, ambiguities, observations, looked, aborted }`:
 *   `role` is the result of `runFreshRole`; `verdict` is `pass`, `fail` or null; `observations` the examined
 *   observations (F6.2); `looked`: the reviewer was given the look's images
 */
export async function examine(ctx, { git, runner, subject, attempt, candidate, diffBase, recordFile, setup, state, signal, gaps = null, observations = 'off', look = null }) {
  const vision = ctx.config.runners[runner]?.vision === true
  const shownImages = look !== null && vision ? look.images.filter((image) => isImage(image.name)) : []
  let lookPaths = []
  ensureDir(dirname(recordFile('verify.json')))
  const role = await runFreshRole(ctx, {
    git,
    role: 'verifier',
    runner,
    // FLOW.md F21.4: the runner chosen for this review (or canary) runs, never a fallback picked mid-call.
    fallback: false,
    commit: candidate,
    output: 'verdict',
    purpose: 'verify',
    taskId: subject.id,
    attempt,
    acceptanceCount: subject.acceptance.length,
    recordFile,
    state,
    signal,
    prompt: async ({ io }) => {
      const diff = await git.diffPatch(diffBase, candidate)
      writeAtomic(io.diffFile, diff.truncated ? `${diff.patch}\n[the diff is longer than this file; it was cut here]\n` : diff.patch)
      // FLOW.md F6.4: a reviewer that can read images is given copies of the look's, in its own directory.
      if (shownImages.length > 0) lookPaths = copyLookImages(ctx, { taskId: subject.id, attempt, images: shownImages, into: join(io.dir, 'look') })
      // FLOW.md F11.8: the tests near this change that its gate did not run. Advice only.
      let testsSlice = null
      try {
        testsSlice = await reviewerTestsSlice(ctx, { changed: (await git.diffTree(diffBase, candidate)).map((change) => change.path), ran: gateRanIds(ctx, subject, attempt) })
      } catch (error) {
        ctx.log('warn', `the reviewer's tests slice could not be made: ${error.message}`)
      }
      return verifierPrompt({
        task: { title: subject.title, goal: subject.goal, acceptance: subject.acceptance, check: subject.check.cmd },
        diffFile: io.diffFile,
        setup: setup ? ctx.config.project.setup.cmd : '',
        maxCounterexamples: MAX_COUNTEREXAMPLES,
        worker: gaps,
        observations: observations !== 'off',
        look: lookPaths,
        testsSlice,
        // NX-10: with rulings as records, the rulings in force that concern this task reach its reviewer too.
        decisions: rulingsOn(ctx) ? decisionsFor(ctx, { task: subject, role: 'verifier' }).text : null,
      })
    },
  })
  const examined = {
    role, verdict: role.state === 'ok' ? role.value.verdict : null, counterexamples: [], ambiguities: role.state === 'ok' ? role.value.ambiguities : [],
    observations: [], looked: lookPaths.length > 0 && role.started, aborted: role.aborted,
  }
  // The outputs of an earlier verification are replaced, not mixed with, once a verifier has run again.
  if (role.blocked === null && !role.aborted) clearCounterexampleOutputs(dirname(recordFile('verify.json')))
  if (examined.verdict !== 'fail') {
    if (observations === 'off' || role.state !== 'ok' || examined.aborted) return examined
    return examineObservations(ctx, { git, examined, subject, attempt, candidate, recordFile, setup, shown: lookPaths.map((path) => basename(path)), signal })
  }

  for (const counterexample of role.value.counterexamples) {
    const base = { index: counterexample.index, title: counterexample.title, acceptance: counterexample.acceptance, cmd: counterexample.cmd, files: counterexample.files }
    if (counterexample.index >= MAX_COUNTEREXAMPLES) {
      examined.counterexamples.push({ ...base, timeoutSec: counterexample.timeoutSec, classification: 'ignored', state: null, detail: `only the first ${MAX_COUNTEREXAMPLES} counterexamples are re-executed`, tail: '', violations: [], output: null })
      continue
    }
    const name = `counterexample-${counterexample.index + 1}.out`
    const ran = await reproduce(ctx, { git, taskId: subject.id, attempt, commit: candidate, counterexample, outputFile: recordFile(name), setup, signal })
    examined.counterexamples.push({
      ...base, timeoutSec: ran.timeoutSec, classification: ran.classification, state: ran.state, detail: ran.detail, tail: ran.tail, violations: ran.violations,
      output: ran.state === null ? null : name,
    })
    if (ran.aborted) {
      examined.aborted = true
      break
    }
  }
  // Each re-execution ran the candidate's code with the supervisor's privileges: the manifest is verified
  // before anything that came of it is used (section 9.6).
  assertSealed(ctx, 'the counterexamples were re-executed')
  if (observations === 'off' || examined.aborted) return examined
  return examineObservations(ctx, { git, examined, subject, attempt, candidate, recordFile, setup, shown: lookPaths.map((path) => basename(path)), signal })
}

/**
 * Examine the evidence of a verdict's observations (FLOW.md F6.2): re-run each measurement as a
 * counterexample is re-run and read its number, quote each reading from the candidate itself, and check that
 * each look names an image the reviewer was shown. Decides nothing.
 *
 * @param {object} ctx
 * @param {{ git: object, examined: object, subject: { id: string }, attempt: number, candidate: string,
 *   recordFile: (name: string) => string, setup: boolean, shown: readonly string[], signal: AbortSignal | null }} options
 * @returns {Promise<object>} `examined` with `observations` filled in (and `aborted` when interrupted)
 */
async function examineObservations(ctx, { git, examined, subject, attempt, candidate, recordFile, setup, shown, signal }) {
  const given = examined.role.value.observations ?? []
  let ran = false
  for (const item of given) {
    const entry = {
      index: item.index, title: item.title, statement: item.statement, severity: item.severity, evidence: item.evidence, state: 'invalid',
      measured: null, quote: null, detail: '', problems: item.problems, output: null, confirmed: null, consequence: 'advice', followUp: null,
    }
    examined.observations.push(entry)
    if (item.index >= MAX_OBSERVATIONS) {
      Object.assign(entry, { state: 'ignored', detail: `only the first ${MAX_OBSERVATIONS} observations are examined` })
      continue
    }
    if (!item.valid) {
      entry.detail = `the observation failed validation: ${item.problems.join('; ')}`
      continue
    }
    // A git failure while one observation is examined makes that one undetermined; the counterexamples
    // already reproduced, and the other observations, keep what they found.
    try {
      const { evidence } = item
      if (evidence.kind === 'measurement') {
        const name = `observation-${item.index + 1}.out`
        const timeoutSec = Math.min(evidence.timeoutSec, ctx.config.verification.timeoutSec)
        ran = true
        const probe = await runProbe(ctx, { git, taskId: subject.id, attempt, commit: candidate, cmd: evidence.cmd, timeoutSec, files: evidence.files, outputFile: recordFile(name), setup, signal, what: 'the measurement' })
        if (probe.kind === 'aborted') {
          Object.assign(entry, { state: 'undetermined', detail: 'the supervisor was interrupted' })
          examined.aborted = true
          break
        }
        if (probe.kind === 'setup') Object.assign(entry, { state: 'undetermined', detail: probe.detail })
        else if (probe.kind === 'files') entry.detail = `the measurement's files could not be written: ${probe.problem}`
        else if (probe.ran.state === 'undetermined') Object.assign(entry, { state: 'undetermined', detail: probe.ran.detail ?? '', output: name })
        else {
          entry.measured = measuredValue(probe.output)
          entry.state = measurementState(entry.measured, evidence)
          entry.output = name
          if (entry.measured === null) entry.detail = `the command printed no ${MEASURE_PREFIX} line with a number`
        }
      } else if (evidence.kind === 'reading') {
        const file = await git.readFile(candidate, evidence.path, { maxBytes: MAX_OUTPUT_READ_BYTES })
        const lines = file === null || file.data === null ? null : file.data.toString('utf8').split('\n')
        if (lines === null) entry.detail = `the change has no file ${evidence.path}`
        else if (evidence.to > lines.length) entry.detail = `${evidence.path} has ${lines.length} lines; the reading names lines ${evidence.from} to ${evidence.to}`
        else Object.assign(entry, { state: 'quoted', quote: lines.slice(evidence.from - 1, evidence.to).join('\n').slice(0, MAX_QUOTE_CHARS) })
      } else if (shown.includes(evidence.image)) {
        entry.state = 'seen'
      } else {
        entry.detail = shown.length === 0 ? 'the reviewer was shown no image' : `${evidence.image} is not an image the reviewer was shown`
      }
    } catch (error) {
      if (!isRatchetError(error, 'E_GIT')) throw error
      Object.assign(entry, { state: 'undetermined', detail: `git failed while the evidence was examined: ${error.message}` })
    }
  }
  // A measurement ran the candidate's code with the supervisor's privileges (section 9.6).
  if (ran) assertSealed(ctx, 'the measurements were re-executed')
  return examined
}

/**
 * Ask a second, fresh reviewer whether a high reading or look holds (FLOW.md F6.3): the runner that reviewed,
 * shown only the observation and its evidence.
 * @param {object} ctx
 * @param {{ runner: string, subject: { id: string }, attempt: number, candidate: string, entry: object,
 *   recordFile: (name: string) => string, state: object | null, signal: AbortSignal | null }} options
 * @returns {Promise<{ confirmed: boolean | null, aborted: boolean }>} null: undetermined (it confirms nothing)
 */
export async function confirmObservation(ctx, { runner, subject, attempt, candidate, entry, recordFile, state, signal }) {
  let role
  try {
    role = await confirmRun(ctx, { runner, subject, attempt, candidate, entry, recordFile, state, signal })
  } catch (error) {
    // The second reviewer's scratch repository could not be made: it confirms nothing.
    if (!isRatchetError(error, 'E_GIT')) throw error
    return { confirmed: null, aborted: false }
  }
  if (role.aborted) return { confirmed: null, aborted: true }
  return { confirmed: role.state === 'ok' ? role.value.agrees : null, aborted: false }
}

/** The fresh run of `confirmObservation`. */
function confirmRun(ctx, { runner, subject, attempt, candidate, entry, recordFile, state, signal }) {
  return runFreshRole(ctx, {
    // FLOW.md F21.4: the second reviewer named runs, never a fallback picked mid-call.
    fallback: false,
    role: 'verifier',
    runner,
    commit: candidate,
    output: 'confirm',
    purpose: 'confirm',
    taskId: subject.id,
    attempt,
    recordFile: (name) => recordFile(`confirm-${entry.index + 1}-${name}`),
    state,
    signal,
    prompt: async ({ io }) => {
      let image = null
      if (entry.evidence.kind === 'look') {
        const [path] = copyLookImages(ctx, { taskId: subject.id, attempt, images: [{ name: entry.evidence.image }], into: join(io.dir, 'look') })
        image = path ?? null
      }
      return confirmPrompt({ entry, image })
    },
  })
}

/**
 * Put a verdict's ambiguities to a person (FLOW.md F6.5): one `ambiguity` escalation each about the task, at
 * most three, none whose text an open question of the task already asks. Nothing waits for an answer.
 * @param {object} ctx
 * @param {{ task: { id: string }, attempt: number, ambiguities: readonly string[], signal: AbortSignal | null }} options
 * @returns {Promise<string[]>} the ids of the escalations opened
 */
export async function askAmbiguities(ctx, { task, attempt, ambiguities, signal }) {
  const asked = new Set(openEscalations(ctx, { taskId: task.id, kind: 'ambiguity' }).map((escalation) => escalation.question.trim()))
  const opened = []
  for (const text of ambiguities) {
    if (opened.length >= MAX_AMBIGUITY_QUESTIONS) break
    const question = String(text).trim().slice(0, MAX_AMBIGUITY_CHARS)
    if (question === '' || asked.has(question)) continue
    const record = await openEscalation(ctx, {
      kind: 'ambiguity',
      taskId: task.id,
      question,
      recommendation: `The reviewer of ${task.id} (try ${attempt}) could not decide this from the task. Answer with: ratchet decide <id> "<answer>". The answer is a ruling about this task. Nothing waits for it.`,
      context: { attempt },
      signal,
    })
    asked.add(question)
    opened.push(record.id)
  }
  return opened
}

/**
 * How many counterexamples fell into each class.
 * @param {readonly { classification: string }[]} counterexamples
 * @returns {{ reproduced: number, invalid: number, notReproduced: number, undetermined: number }}
 */
export function countClasses(counterexamples) {
  const count = (classification) => counterexamples.filter((entry) => entry.classification === classification).length
  return { reproduced: count('reproduced'), invalid: count('invalid'), notReproduced: count('not-reproduced'), undetermined: count('undetermined') }
}
