/**
 * Observations in a review (FLOW.md F6): what a reviewer may say besides a counterexample. This module is
 * the pure part: the number a measurement printed, when an observation holds, what it does to the decision
 * of section 7.4, and how it is told to the next worker or to a follow-up task. Running the evidence and the
 * second reviewer is `verifier.mjs`.
 *
 * An observation is never a hidden check and never accepts anything. Under `verification.observations:
 * "block-on-high"` it can only hold a candidate back (decision `observation`), and from Q10's
 * `deferFromRound` on it becomes a follow-up task instead, so that a review converges.
 */
import { createHash } from 'node:crypto'
import { hideHeldoutNames } from './gate.mjs'

/** What the worker must not learn (principle 6): the task's held-out files, by path and by content. */
const NOTHING_HELD = Object.freeze({ paths: Object.freeze([]), contents: Object.freeze([]) })

/** The most observations of one verdict that are examined; the rest are recorded as `ignored`. */
export const MAX_OBSERVATIONS = 5

/** The most second reviewers asked in one verification (FLOW.md F6.3). */
export const MAX_CONFIRMATIONS = 3

/** The line a measurement prints its number on. */
export const MEASURE_PREFIX = 'RATCHET-MEASURE:'

/** How many lines of a reading the next brief quotes; the worker can open the file for the rest. */
const QUOTED_LINES = 40
/** How much of a measurement's files the next brief shows. */
const MAX_SHOWN_FILE_CHARS = 4000

/**
 * The number a measurement printed: the first number on its last `RATCHET-MEASURE:` line.
 * @param {string} output the command's output
 * @returns {number | null} null when no such line has a number
 */
export function measuredValue(output) {
  const lines = String(output ?? '').split('\n').map((line) => line.trimStart()).filter((line) => line.startsWith(MEASURE_PREFIX))
  const last = lines.at(-1)
  if (last === undefined) return null
  const match = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(last.slice(MEASURE_PREFIX.length).trim())
  if (match === null) return null
  const value = Number(match[0])
  return Number.isFinite(value) ? value : null
}

/**
 * The state of a measurement the supervisor ran (FLOW.md F6.2).
 * @param {number | null} measured the supervisor's number
 * @param {{ limit: number | null, worse: 'above' | 'below' | null }} evidence
 * @returns {'reproduced' | 'not-reproduced' | 'recorded'}
 */
export function measurementState(measured, evidence) {
  if (measured === null) return 'not-reproduced'
  if (evidence.limit === null || evidence.worse === null) return 'recorded'
  const worse = evidence.worse === 'above' ? measured > evidence.limit : measured < evidence.limit
  return worse ? 'reproduced' : 'not-reproduced'
}

/**
 * Whether an examined observation holds (FLOW.md F6.3): a high one whose measurement the supervisor
 * reproduced, or whose reading or look a second reviewer agreed with.
 * @param {{ severity: string | null, state: string, confirmed?: boolean | null }} entry
 * @returns {boolean}
 */
export function holds(entry) {
  if (entry.severity !== 'high') return false
  if (entry.state === 'reproduced') return true
  return (entry.state === 'quoted' || entry.state === 'seen') && entry.confirmed === true
}

/**
 * Whether an examined observation needs a second reviewer before it can hold: a high reading or look.
 * @param {{ severity: string | null, state: string }} entry
 * @returns {boolean}
 */
export function needsConfirmation(entry) {
  return entry.severity === 'high' && (entry.state === 'quoted' || entry.state === 'seen')
}

/**
 * What observations do to the decision of a verification (FLOW.md F6.3). Pure.
 *
 * | Mode | Holding observations | Round | Result |
 * |---|---|---|---|
 * | `off`, `advise` | any | any | the decision unchanged |
 * | `block-on-high` | none | any | unchanged |
 * | `block-on-high` | some, the review would let the candidate proceed | below `deferFromRound` | decision `observation`: held back as a `verify-fail` |
 * | `block-on-high` | some, the review would let the candidate proceed | from `deferFromRound` | decision `deferred`, flag `deferred`: they become follow-ups |
 * | `block-on-high` | some, the review already holds the candidate back | any | unchanged |
 *
 * @param {object} facts
 * @param {'off' | 'advise' | 'block-on-high'} facts.mode
 * @param {{ decision: string, proceed: boolean, outcome: string | null, block: boolean, flags: string[] }} facts.consequence
 *   what the review decided without the observations
 * @param {number} facts.held how many observations hold
 * @param {number} facts.round the round being decided (`verifyRounds + 1`)
 * @param {number} facts.deferFromRound `verification.deferFromRound`
 * @returns {{ consequence: object, effect: 'none' | 'failed' | 'deferred' }}
 */
export function observationOutcome({ mode, consequence, held, round, deferFromRound }) {
  if (mode !== 'block-on-high' || held === 0 || !consequence.proceed) return { consequence, effect: 'none' }
  if (round >= deferFromRound) {
    const flags = [...new Set([...consequence.flags, 'deferred'])]
    return { consequence: { ...consequence, decision: 'deferred', flags }, effect: 'deferred' }
  }
  return { consequence: { decision: 'observation', proceed: false, outcome: 'verify-fail', block: false, flags: [] }, effect: 'failed' }
}

/**
 * The key of the follow-up an observation of a task gets: one per observation.
 * @param {{ id: string }} task
 * @param {{ title: string, statement: string, evidence: object | null }} entry
 * @returns {string} `observation:<task>:<hash>`
 */
export function observationKey(task, entry) {
  const hash = createHash('sha1').update(JSON.stringify([entry.title, entry.statement, entry.evidence])).digest('hex').slice(0, 12)
  return `observation:${task.id}:${hash}`
}

/**
 * Whether an examined observation is told to a worker: its evidence was found (a measurement that ran, a
 * reading the candidate has, an image of the look).
 * @param {{ valid?: boolean, state: string }} entry
 * @returns {boolean}
 */
export function toldToWorker(entry) {
  return ['reproduced', 'not-reproduced', 'recorded', 'quoted', 'seen'].includes(entry.state)
}

/**
 * Whether a measurement uses a held-out file: one of its files has a held-out path or content, or its command
 * names a held-out file.
 * @param {{ cmd: string, files?: Record<string, string> }} evidence
 * @param {{ paths: readonly string[], contents: readonly string[] }} held
 * @returns {boolean}
 */
function usesHeldOut(evidence, held) {
  const files = Object.entries(evidence.files ?? {})
  const paths = new Set(held.paths)
  return files.some(([path, content]) => paths.has(path) || held.contents.includes(content))
    || hideHeldoutNames(evidence.cmd, held.paths) !== evidence.cmd
}

/**
 * One observation as the next worker or a follow-up task reads it: the reviewer's words and the evidence as
 * the supervisor found it, in full, except what a hidden check holds out (principle 6): every name of a
 * held-out file is hidden, and a measurement that uses one is told by its number only.
 * @param {object} entry an examined observation
 * @param {{ held?: { paths: readonly string[], contents: readonly string[] } }} [options] the task's held-out
 *   files (earlier hidden checks, and the counterexamples reproduced in the same review)
 * @returns {string[]}
 */
export function observationLines(entry, { held = NOTHING_HELD } = {}) {
  const hide = (text) => hideHeldoutNames(String(text), held.paths)
  const head = hide(`- [${entry.severity}] ${entry.title === '' ? 'Observation' : entry.title}: ${entry.statement}`)
  const evidence = entry.evidence
  const lines = [head]
  if (evidence.kind === 'measurement') {
    const unit = evidence.unit === '' ? '' : ` ${hide(evidence.unit)}`
    const number = entry.measured === null || entry.measured === undefined ? 'printed no RATCHET-MEASURE line' : `printed ${MEASURE_PREFIX} ${entry.measured}${unit}`
    const limit = evidence.limit === null ? '' : ` (the reviewer's limit: ${evidence.limit}${unit}, worse ${evidence.worse} it)`
    if (usesHeldOut(evidence, held)) {
      lines.push(`  Measured by the supervisor with a command that uses a file of a hidden check (not shown): it ${number}${limit}.`)
      return lines
    }
    lines.push(`  Measured by the supervisor: \`${evidence.cmd}\` ${number}${limit}.`)
    let shown = 0
    for (const [path, content] of Object.entries(evidence.files ?? {})) {
      if (shown + content.length > MAX_SHOWN_FILE_CHARS) {
        lines.push(`  (${path} is not shown: the files are longer than ${MAX_SHOWN_FILE_CHARS} characters)`)
        continue
      }
      shown += content.length
      lines.push(`  The command's file ${path}:`, '  ```', ...content.replace(/\s+$/, '').split('\n').map((line) => `  ${line}`), '  ```')
    }
  } else if (evidence.kind === 'reading') {
    lines.push(`  In ${hide(evidence.path)}, lines ${evidence.from} to ${evidence.to}:`)
    const quoted = hide(entry.quote ?? '').split('\n')
    lines.push('  ```', ...quoted.slice(0, QUOTED_LINES).map((line) => `  ${line}`), '  ```')
    if (quoted.length > QUOTED_LINES) lines.push(`  (${quoted.length - QUOTED_LINES} more lines: open the file)`)
  } else if (evidence.kind === 'look') {
    lines.push(hide(`  Seen in the screenshot ${evidence.image}${evidence.region === '' ? '' : `: ${evidence.region}`}. (The images of the try's look are in its evidence.)`))
  }
  return lines
}

/**
 * The observations part of a `verify-fail` feedback (FLOW.md F6.3), or null when none is told.
 * @param {readonly object[]} entries the examined observations
 * @param {{ failed: boolean, held?: { paths: readonly string[], contents: readonly string[] } }} options `failed`:
 *   the observations themselves failed the try (decision `observation`); otherwise they go with a
 *   counterexample's feedback. `held`: see `observationLines`
 * @returns {string | null}
 */
export function observationFeedback(entries, { failed, held = NOTHING_HELD }) {
  const told = entries.filter(toldToWorker)
  if (told.length === 0) return null
  const lines = failed
    ? ['verify-fail: an independent review observed a problem that the task\'s check does not cover. The change passes the task\'s check, but that is not enough. The reviewer observed:']
    : ['The reviewer also observed (not a hidden check; nothing of it is held back from you):']
  for (const entry of told) lines.push(...observationLines(entry, { held }))
  return lines.join('\n')
}

/**
 * The prompt of the second reviewer (FLOW.md F6.3): one observation and its evidence, nothing else.
 * @param {object} options
 * @param {{ title: string, statement: string, severity: string, evidence: object, quote?: string }} options.entry
 * @param {string | null} [options.image] for a look: the absolute path of the copy of its image
 * @returns {string}
 */
export function confirmPrompt({ entry, image = null }) {
  const { evidence } = entry
  const shown = evidence.kind === 'reading'
    ? [`Lines ${evidence.from} to ${evidence.to} of ${evidence.path}, as the change has them:`, '', '```', String(entry.quote ?? ''), '```'].join('\n')
    : [`The image: ${image}`, ...(evidence.region === '' ? [] : ['', `Where to look: ${evidence.region}`]), '', 'Open the image and look at it yourself.'].join('\n')
  return `${[
    '# A second look at one observation',
    'You are a second, independent reviewer in an unattended run supervised by ratchet. Another reviewer made the observation below about a change. You are shown only the observation and its evidence, on purpose: decide from them alone whether the evidence shows what the statement says.',
    '## The observation',
    [`Title: ${entry.title === '' ? '(none)' : entry.title}`, `Severity: ${entry.severity}`, '', entry.statement].join('\n'),
    '## The evidence',
    shown,
    '## Your answer',
    [
      'Write a file named confirm.json in the directory named by the environment variable RATCHET_OUT_DIR:',
      '',
      '{ "agrees": true | false, "reason": "..." }',
      '',
      '- agrees: true only if the evidence plainly shows what the statement says, and it is as serious as the severity claims. When in doubt, false.',
      '- reason: one or two sentences.',
    ].join('\n'),
  ].join('\n\n')}\n`
}
