/**
 * The `PAUSE` sentinel's record (FLOW.md F25.2): who paused the run, when, why, and until when.
 *
 * `ratchet pause [--for <duration>] [--reason "<text>"]` writes `{ at, by, reason, until }`; `reason` and `until`
 * are null when not given. A pause with `until` ends by itself at the first cycle after that time; one without
 * never does. A record written before (`{ at, by: "ratchet pause" }`) and a file made by hand read the same way:
 * what they do not say is null, and a file that gives no time of its own is dated by the file.
 */
import { isObject } from './records.mjs'
import { statSync } from 'node:fs'
import { readTextIfExists } from './fsx.mjs'
import { showDuration } from './stopped.mjs'

/** The `by` every PAUSE written before F25.2 carries: the command, not who ran it. */
const LEGACY_BY = 'ratchet pause'

/** The longest reason a pause records, in characters. */
export const PAUSE_REASON_MAX_CHARS = 500

/**
 * @param {unknown} value
 * @returns {string | null} the value when it is an ISO time Date.parse reads
 */
function isoOrNull(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null
}

/**
 * The PAUSE record, or null when the run is not paused.
 * @param {{ paths: { pause(): string } }} ctx
 * @returns {{ at: string | null, by: string | null, reason: string | null, until: string | null } | null}
 */
export function readPause(ctx) {
  const file = ctx.paths.pause()
  const text = readTextIfExists(file)
  if (text === null) return null
  let stored = null
  try {
    stored = JSON.parse(text)
  } catch {
    // A sentinel made by hand holds whatever its author put there.
  }
  const field = (name) => (isObject(stored) && typeof stored[name] === 'string' && stored[name].trim() !== '' ? stored[name].trim() : null)
  const by = field('by')
  return {
    at: isoOrNull(field('at')) ?? fileTime(file),
    by: by === LEGACY_BY ? null : by,
    reason: field('reason'),
    until: isoOrNull(field('until')),
  }
}

/**
 * @param {string} file
 * @returns {string | null} when the file was last written, or null when it cannot be read
 */
function fileTime(file) {
  try {
    return statSync(file).mtime.toISOString()
  } catch {
    return null
  }
}

/**
 * Whether a pause has reached its time limit.
 * @param {{ until: string | null } | null} pause
 * @param {number} now epoch milliseconds
 * @returns {boolean} false for a pause without one
 */
export function pauseExpired(pause, now) {
  return pause !== null && pause.until !== null && Date.parse(pause.until) <= now
}

/**
 * The pause in words: who, since when (and for how long), why, and when it ends.
 * @param {{ at: string | null, by: string | null, reason: string | null, until: string | null }} pause
 * @param {number} now epoch milliseconds
 * @returns {string} for example `paused since 2026-11-28T01:00:00.000Z (11 h 5 min) by agent:dsh: while this
 *   attempt finishes; nothing ends it but "ratchet resume"`
 */
export function pauseWords(pause, now) {
  const since = pause.at === null ? '' : ` since ${pause.at} (${showDuration(now - Date.parse(pause.at))})`
  const ends = pause.until === null ? 'nothing ends it but "ratchet resume"' : `it ends by itself at ${pause.until}, or with "ratchet resume"`
  return `paused${since} by ${pause.by ?? 'someone ratchet has no name for'}: ${pause.reason ?? 'no reason given'}; ${ends}`
}

/**
 * The checkpoint's sentence about a pause: who, since when, why, and what ends it.
 * @param {{ at: string | null, by: string | null, reason: string | null, until: string | null } | null} pause
 *   null for a pause whose file is gone (found during a cycle, resumed since)
 * @returns {string}
 */
export function pauseSentence(pause) {
  if (pause === null) return 'The supervisor is paused. Run "ratchet resume" to let it start work again.'
  const since = pause.at === null ? '' : ` since ${pause.at}`
  const ends = pause.until === null ? 'Run "ratchet resume" to let it start work again.' : `It resumes by itself at ${pause.until}, or with "ratchet resume".`
  return `The supervisor is paused${since} by ${pause.by ?? 'someone ratchet has no name for'}: ${pause.reason ?? 'no reason given'}. ${ends}`
}

/**
 * The notice `paused-long` (FLOW.md F25.2), or null: a pause without a time limit that has lasted more than
 * `limits.pauseNoticeMinutes` (null: never). Its reason names who paused, since when and why; it holds no
 * duration, so it does not change while the pause lasts.
 * @param {{ config: { limits: { pauseNoticeMinutes: number | null } } }} ctx
 * @param {{ at: string | null, by: string | null, reason: string | null, until: string | null } | null} pause
 * @param {number} now epoch milliseconds
 * @returns {{ kind: 'paused-long', reason: string } | null}
 */
export function pausedLongCondition(ctx, pause, now) {
  const minutes = ctx.config.limits.pauseNoticeMinutes
  if (pause === null || pause.until !== null || pause.at === null || minutes === null) return null
  if (now - Date.parse(pause.at) <= minutes * 60_000) return null
  return {
    kind: 'paused-long',
    reason: `paused since ${pause.at} by ${pause.by ?? 'someone ratchet has no name for'} (${pause.reason ?? 'no reason given'}), longer than ${minutes} min, and nobody has resumed it`,
  }
}
