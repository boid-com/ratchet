/**
 * RS-1 (docs/briefs/RUN-STATES-BRIEF.md): the standing of a run, the answers to the owner's test. Is the run
 * moving; if not, since when, why (with the records behind it), what ends it, and who must act: a person, or
 * Ratchet by itself and then when; and whether anybody is told. Derived from the records and the journal only;
 * it extends the run state (`run.ts`) rather than standing beside it.
 *
 * The halt (S1) reads both journal forms: FL-17's `halt.reported { reason, since }` once a period, and release
 * da327fb's thousands of `tick.skipped { reason: "halt" }` cycles. Either way it is one standing, from its `halt`
 * to the `unhalt` that ends it.
 */
import {
  PLANNING_ONLY_STANDINGS,
  type RunState,
  type Standing,
  type Telling,
  UNKNOWN_RATCHET,
} from '@ratchet-ui/shared'
import type { ConfigFacts } from '../../ratchet/read/config.ts'
import type { JournalFacts } from './journal-facts.ts'
import { capable, lineOf, type StandingInput } from './standing-common.ts'
import { halted } from './standing-halt.ts'
import { wholeRun } from './standing-holds.ts'
import { goalClaimed, planningRefused, stalled, withStallReport } from './standing-progress.ts'
import { foreignOf, queuedOf, suiteWaitOf } from './standing-work.ts'

export { lineOf, type StandingInput } from './standing-common.ts'
export { withCauseEnded } from './standing-halt.ts'
export * from './standing-work.ts'
/** Where the project's own Ratchet line goes when the server cannot name it (as ratchet-view's guard writes it). */
export { UNKNOWN_RATCHET }

/** S10: whether anybody is told of a stop, and when the last notification went out. */
export function tellingOf(config: ConfigFacts, facts: JournalFacts): Telling {
  return {
    configured: config.notify.cmd.trim() !== '',
    haltRepeatMinutes: config.notify.haltRepeatMinutes,
    stallMinutes: config.notify.stallMinutes,
    last: facts.lastNotify,
  }
}

/** The standing of a run: what stands in its way, the one to read first first, and whether it moves. */
export function standingOf(
  input: StandingInput,
): Pick<RunState, 'moving' | 'standing' | 'told' | 'queued' | 'suiteWait' | 'foreign'> {
  const halt = halted(input)
  const whole = [...(halt === null ? [] : [halt]), ...wholeRun(input)].map((entry) => withStallReport(entry, input))
  // A stall is what is left when no other stop explains that nothing moves.
  const stall = whole.length === 0 ? stalled(input) : null
  const planning = [planningRefused(input), goalClaimed(input)].filter((entry): entry is Standing => entry !== null)
  const standing = [...whole, ...(stall === null ? [] : [stall]), ...planning]
  const line = lineOf(input.ratchet ?? null)
  return {
    moving: standing.every((entry) => PLANNING_ONLY_STANDINGS.includes(entry.kind)),
    standing: standing.map((entry) => ({ ...entry, remedy: entry.remedy.map(line) })),
    told: tellingOf(input.config, input.facts),
    queued: queuedOf(input.requests),
    suiteWait: suiteWaitOf(input),
    foreign: foreignOf(input.facts, input.described, capable(input), input.questions).map((work) => ({
      ...work,
      remedy: work.remedy.map(line),
    })),
  }
}
