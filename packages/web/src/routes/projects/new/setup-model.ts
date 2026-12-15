/**
 * The New project wizard's page model (PRJ-4): where each step stands, what its run said in words, and the
 * command line as it ran. Pure functions of the session the server keeps.
 */
import type { DoctorCheck, SetupRun, SetupSession, SetupStep } from '@ratchet-ui/shared'
import { formatDuration, plural } from '../../../lib/format/time.ts'

export type StepState = 'locked' | 'ready' | 'running' | 'done' | 'failed'

export function runOf(session: SetupSession, step: SetupStep): SetupRun | null {
  return session.runs.find((run) => run.step === step) ?? null
}

/**
 * A step is ready once every earlier step has succeeded (the schedule is optional and blocks nothing); it is
 * done or failed by its latest run, and running while the server runs it.
 */
export function stepState(session: SetupSession, step: SetupStep): StepState {
  if (session.running === step) return 'running'
  const run = runOf(session, step)
  if (run) return run.ok ? 'done' : 'failed'
  const index = session.steps.indexOf(step)
  const earlier = session.steps.slice(0, index).filter((s) => s !== 'schedule')
  return earlier.every((s) => runOf(session, s)?.ok) ? 'ready' : 'locked'
}

/** Steps with nothing to fill in: running them again needs no form. */
export const NO_FIELDS: ReadonlySet<SetupStep> = new Set(['repository', 'doctor'])

/** The project can be opened once Ratchet is set up in the folder. */
export function canOpen(session: SetupSession): boolean {
  return runOf(session, 'init')?.ok === true
}

/** Whether the health check passed: the project is ready to work. */
export function healthy(session: SetupSession): boolean {
  return runOf(session, 'doctor')?.ok === true
}

export interface CheckCounts {
  pass: number
  warn: number
  fail: number
  skip: number
}

export function countChecks(checks: readonly DoctorCheck[]): CheckCounts {
  const counts: CheckCounts = { pass: 0, warn: 0, fail: 0, skip: 0 }
  for (const check of checks) counts[check.status]++
  return counts
}

/** The health check's result in one line: "14 passed · 2 warnings · 1 failed". */
export function checkSummary(checks: readonly DoctorCheck[]): string {
  const counts = countChecks(checks)
  return [
    `${counts.pass} passed`,
    counts.warn > 0 ? plural(counts.warn, 'warning', 'warnings') : null,
    counts.fail > 0 ? `${counts.fail} failed` : null,
    counts.skip > 0 ? `${counts.skip} not run` : null,
  ]
    .filter((part) => part !== null)
    .join(' · ')
}

/** What a run said, in words: success with its duration, or the reason it did not succeed. */
export function runWords(run: SetupRun): string {
  const { result } = run
  const took =
    result.ms === null
      ? ''
      : result.ms < 1000
        ? ' in under a second'
        : ` in ${formatDuration(result.ms, { seconds: true })}`
  if (run.ok) return `Done${took}.`
  if (run.step === 'doctor' && run.checks !== null && result.outcome === 'no') {
    const failed = run.checks.filter((check) => check.status === 'fail').length
    return `The health check found ${plural(failed, 'problem', 'problems')}${took}. Fix ${failed === 1 ? 'it' : 'them'} and run it again.`
  }
  const reason = result.message ?? 'It gave no reason.'
  switch (result.outcome) {
    case 'refused':
      return `Not done: ${reason}`
    case 'lock-busy':
      return `Not done: another Ratchet command was running. ${reason}`
    case 'stopped':
      return `Not done: the project is paused or stopped. ${reason}`
    case 'interrupted':
      return 'Not done: the command was interrupted.'
    case 'no':
      return `It ran and said no: ${reason}`
    default:
      return `It failed: ${reason}`
  }
}

/** The command line as one string, each word quoted when the shell would need it. */
export function commandLine(words: readonly string[]): string {
  return words
    .map((word) => (word === '&&' || /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`))
    .join(' ')
}

/** Paths typed one per line (or separated by commas) as a list. */
export function pathList(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
}
