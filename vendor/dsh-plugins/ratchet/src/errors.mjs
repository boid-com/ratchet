/**
 * The one error type for expected failures, and the mapping from an error to the CLI exit status.
 *
 * Every expected failure is a RatchetError carrying a `code`. The CLI picks its exit status from the
 * code prefix (docs/CONVENTIONS.md, "Errors"); anything that is not a RatchetError is an internal error.
 */

/** CLI exit statuses (DESIGN.md section 11). */
export const EXIT = Object.freeze({
  /** Success; for `tick`: ran, idle, held or lock busy. */
  OK: 0,
  /** Internal error. */
  INTERNAL: 1,
  /** Halted or paused. */
  STOPPED: 2,
  /** Refused before doing anything; no file changed. */
  REFUSED: 3,
  /** The command ran and the answer is no. */
  NO: 4,
  /** Interrupted by a signal. */
  INTERRUPTED: 5,
})

/**
 * Code prefixes and the exit status each selects. A prefix matches a code that equals it or continues
 * it with `_`, so `E_NOT_FOUND` is never taken for `E_NO`.
 */
const EXIT_BY_PREFIX = Object.freeze([
  ['E_USAGE', EXIT.REFUSED],
  ['E_CONFIG', EXIT.REFUSED],
  ['E_NOT_FOUND', EXIT.REFUSED],
  ['E_TRANSITION', EXIT.REFUSED],
  ['E_PRECONDITION', EXIT.REFUSED],
  ['E_LOCK_BUSY', EXIT.REFUSED],
  ['E_HALTED', EXIT.STOPPED],
  ['E_PAUSED', EXIT.STOPPED],
  ['E_NO', EXIT.NO],
])

/**
 * An expected failure.
 *
 * @property {string} code machine-readable code, for example `E_CONFIG` or `E_NOT_FOUND_TASK`
 * @property {string} message human-readable description
 * @property {unknown} [details] optional structured context (present only when given)
 */
export class RatchetError extends Error {
  /**
   * @param {string} code non-empty code; its prefix selects the CLI exit status
   * @param {string} message what went wrong, for a human
   * @param {unknown} [details] optional structured context
   * @param {{ cause?: unknown }} [options] `cause` is attached as the standard `Error.cause`
   */
  constructor(code, message, details, options) {
    if (typeof code !== 'string' || code === '') throw new TypeError('RatchetError: code must be a non-empty string')
    super(String(message ?? ''), options && 'cause' in options ? { cause: options.cause } : undefined)
    this.name = 'RatchetError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/**
 * Whether a code equals a prefix or continues it with an underscore-separated suffix.
 * @param {string} code
 * @param {string} prefix
 * @returns {boolean}
 */
function codeMatches(code, prefix) {
  return code === prefix || code.startsWith(`${prefix}_`)
}

/**
 * Whether `error` is a RatchetError, optionally with a code that equals `prefix` or continues it with `_`.
 * @param {unknown} error
 * @param {string} [prefix] for example `E_CONFIG` (matches `E_CONFIG` and `E_CONFIG_MISSING`)
 * @returns {boolean}
 */
export function isRatchetError(error, prefix) {
  if (!(error instanceof RatchetError)) return false
  return prefix === undefined ? true : codeMatches(error.code, prefix)
}

/**
 * The CLI exit status for an error: 3, 2 or 4 by code prefix, and 1 for any other code or any value
 * that is not a RatchetError.
 * @param {unknown} error
 * @returns {number}
 */
export function exitCodeFor(error) {
  if (!(error instanceof RatchetError)) return EXIT.INTERNAL
  for (const [prefix, exit] of EXIT_BY_PREFIX) {
    if (codeMatches(error.code, prefix)) return exit
  }
  return EXIT.INTERNAL
}
