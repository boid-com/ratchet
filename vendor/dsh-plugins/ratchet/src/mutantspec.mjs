/**
 * The specification of one "is this planted bug caught?" check (QUALITY.md section Q5), as it travels on
 * a command line: base64url of JSON, so that no shell quoting can break a mutant's text or a test command.
 *
 *   { "mutant": { "path", "line", "column", "operator", "before", "after", "id" }, "cmd": "...", "repeat": 3, "timeoutSec": 300 }
 *
 * Shared by the steward, which writes the spec into a task's check command, and by
 * `bin/protection-check.mjs`, which reads it in a checkout.
 */

/** How often the test command must pass on the unchanged code when a spec names no number. */
export const DEFAULT_REPEAT = 3

/** The timeout of one run of the test command when a spec names none. */
export const DEFAULT_TIMEOUT_SEC = 300

/**
 * Encode a spec for the command line.
 * @param {{ mutant: object, cmd: string, repeat?: number, timeoutSec?: number }} spec
 * @returns {string} base64url of its JSON
 */
export function encodeSpec(spec) {
  return Buffer.from(JSON.stringify(spec), 'utf8').toString('base64url')
}

/**
 * Decode and validate a spec.
 * @param {unknown} text the encoded spec
 * @returns {{ spec: { mutant: object, cmd: string, repeat: number, timeoutSec: number }, problem: null } | { spec: null, problem: string }}
 */
export function decodeSpec(text) {
  if (typeof text !== 'string' || text === '') return { spec: null, problem: 'the spec is required' }
  let raw
  try {
    raw = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'))
  } catch {
    return { spec: null, problem: 'the spec is not base64url JSON' }
  }
  const isText = (value) => typeof value === 'string' && value !== ''
  const mutant = raw?.mutant
  if (raw === null || typeof raw !== 'object' || mutant === null || typeof mutant !== 'object') return { spec: null, problem: 'the spec needs a mutant' }
  if (!isText(mutant.path) || mutant.path.startsWith('/') || mutant.path.split('/').includes('..')) return { spec: null, problem: 'mutant.path must be a path inside the checkout' }
  if (!isText(mutant.operator) || typeof mutant.before !== 'string' || typeof mutant.after !== 'string' || !Number.isInteger(mutant.line) || !Number.isInteger(mutant.column)) {
    return { spec: null, problem: 'the mutant needs operator, before, after, line and column' }
  }
  if (!isText(raw.cmd)) return { spec: null, problem: 'the spec needs the test command (cmd)' }
  const repeat = raw.repeat ?? DEFAULT_REPEAT
  const timeoutSec = raw.timeoutSec ?? DEFAULT_TIMEOUT_SEC
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) return { spec: null, problem: 'repeat must be an integer from 1 to 10' }
  if (typeof timeoutSec !== 'number' || !(timeoutSec > 0)) return { spec: null, problem: 'timeoutSec must be a number above 0' }
  return { spec: { mutant, cmd: raw.cmd, repeat, timeoutSec }, problem: null }
}
