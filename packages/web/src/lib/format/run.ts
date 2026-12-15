/**
 * The run-state pill of the top bar and the project list (UX §2): state and reason in at most five words,
 * with a tone. What stops the run (RS-2: its standing) names it when there is one. Pure; the words come
 * from `@ratchet-ui/shared` (RULINGS 10).
 */
import { IDLE_REASON_SHORT_WORDS, RUN_STATE_WORDS, type RunState } from '@ratchet-ui/shared'
import type { Tone } from '../ui/tone.ts'
import { standingWord } from './standing.ts'

export interface RunPillWords {
  tone: Tone
  label: string
  detail?: string
  pulse?: boolean
}

const TONES: Record<RunState['state'], Tone> = {
  working: 'run',
  idle: 'mute',
  paused: 'warn',
  stopped: 'bad',
  held: 'warn',
  stuck: 'bad',
  'not-scheduled': 'mute',
}

export function runPill(run: RunState): RunPillWords {
  const standing = standingWord(run)
  if (standing !== null) return standing
  const pill: RunPillWords = { tone: TONES[run.state], label: RUN_STATE_WORDS[run.state] }
  if (run.state === 'working') {
    pill.pulse = true
    if (run.agents > 0) pill.detail = `${run.agents} ${run.agents === 1 ? 'agent' : 'agents'}`
  } else if (run.state === 'idle' && run.idleReason !== null) {
    pill.detail = IDLE_REASON_SHORT_WORDS[run.idleReason]
  }
  return pill
}
