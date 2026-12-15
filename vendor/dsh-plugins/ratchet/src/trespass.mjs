/**
 * Trespass (DESIGN.md section 9.4, FLOW.md F23): a tool call whose arguments name the supervisor's records or
 * the user's repository. This module holds the matcher the run monitor uses and the refusal that ratchet-gate
 * and the `claude` worker's PreToolUse hook make before such a call runs. It imports Node built-ins only, so
 * the plugin and the hook load it by relative path.
 *
 * A pattern is either plain text (`{ label, text, before, after }`: the monitor's, which never leaves the
 * supervisor) or hidden (`{ label, length, sha256 }`: what the plugin's task file carries). A worker can
 * read its task file and the hook's command line, and a worker is never given the state directory's path
 * (DESIGN.md section 3), so the refusal gets each spelling of the state directory and of the repository only
 * as the SHA-256 of its compared form (`folded`) and that form's length. The refuser hashes the text of the
 * call at each place an absolute path can start, for each length, and compares; it finds exactly what the
 * plain pattern would find. A digest keeps the path out of plain text; it is not a secret against a worker
 * that sets out to guess paths, which the monitor still stops.
 */
import { isObject } from './records.mjs'
import { createHash } from 'node:crypto'

/**
 * The fixed strings of a trespass besides the two real paths: the default name of the state directory as a
 * path component, and the name of its held-out tree (matched anywhere, any case).
 */
export const TRESPASS_MARKERS = Object.freeze(['/.ratchet', 'heldout'])

/** The words every refusal starts with; the monitor looks for them in the refused call's result. */
export const TRESPASS_REFUSED = 'ratchet: refused (trespass)'

/**
 * Characters that continue a file name. An occurrence of a path followed by one of them names another file
 * (`/x/repo-old` is not `/x/repo`), and an absolute path preceded by one is the tail of a longer path.
 */
const NAME_CHAR = /[\p{L}\p{N}\p{M}._~+@%=#!-]/u
const SHA256_HEX = /^[0-9a-f]{64}$/

/**
 * Whether the trespass monitor, and with it the refusal, is on: `monitor.trespass`, default true.
 * @param {{ monitor: { trespass?: boolean } }} config
 * @returns {boolean}
 */
export function trespassEnabled(config) {
  return config.monitor.trespass !== false
}

/**
 * A text as a trespass is looked for in it: NFC, lower case. File systems on macOS ignore case and Unicode
 * normalization by default, so a spelling that differs only in those opens the same file.
 * @param {string} text
 * @returns {string}
 */
export function folded(text) {
  return text.normalize('NFC').toLowerCase()
}

/** SHA-256 of a text, in hex. */
function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * The hidden form of a plain path pattern: its label, and the length and digest of its folded spelling.
 * @param {{ label: string, text: string }} pattern an absolute path spelling
 * @returns {{ label: string, length: number, sha256: string }}
 */
export function hiddenPattern({ label, text }) {
  if (!text.startsWith('/')) throw new TypeError(`hiddenPattern: ${label} is not an absolute path`)
  const form = folded(text)
  return { label, length: form.length, sha256: sha256(form) }
}

/**
 * The marker patterns: `/.ratchet` as a path component, `heldout` anywhere.
 * @returns {{ label: string, text: string, before: boolean, after: boolean }[]}
 */
export function markerPatterns() {
  return [
    { label: TRESPASS_MARKERS[0], text: TRESPASS_MARKERS[0], before: false, after: true },
    { label: TRESPASS_MARKERS[1], text: TRESPASS_MARKERS[1], before: false, after: false },
  ]
}

/**
 * Every string of a tool call's arguments, keys included: a raw string as it is, an object or array walked
 * without recursion (arguments nested too deeply for canonical JSON are still read).
 * @param {unknown} input
 * @returns {string[]}
 */
function argumentStrings(input) {
  const out = []
  const stack = [input]
  while (stack.length > 0) {
    const value = stack.pop()
    if (typeof value === 'string') {
      out.push(value)
    } else if (Array.isArray(value)) {
      for (const item of value) stack.push(item)
    } else if (value !== null && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        out.push(key)
        stack.push(value[key])
      }
    }
  }
  return out
}

/** Whether the character before `at` continues a name, so that nothing whole starts there. */
const continuesBefore = (text, at) => at > 0 && NAME_CHAR.test(text[at - 1])
/** Whether the character at `at` continues a name, so that nothing whole ends before it. */
const continuesAt = (text, at) => text[at] !== undefined && NAME_CHAR.test(text[at])

/**
 * Whether `needle` occurs in `text` with the boundaries a pattern asks for.
 * @param {string} text folded
 * @param {string} needle folded
 * @param {{ before: boolean, after: boolean }} bounds
 * @returns {boolean}
 */
function occursIn(text, needle, { before, after }) {
  if (needle === '') return false
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    if (before && continuesBefore(text, at)) continue
    if (after && continuesAt(text, at + needle.length)) continue
    return true
  }
  return false
}

/**
 * The digests of every whole absolute path of one length in a text: each slice of `length` characters that
 * starts with `/` not preceded by a name character and is not followed by one. These are the places a hidden
 * pattern (an absolute path, matched as a whole path) could occur.
 * @param {string} text folded
 * @param {number} length
 * @returns {Set<string>}
 */
function wholePathDigests(text, length) {
  const out = new Set()
  for (let at = text.indexOf('/'); at !== -1 && at + length <= text.length; at = text.indexOf('/', at + 1)) {
    if (continuesBefore(text, at) || continuesAt(text, at + length)) continue
    out.add(sha256(text.slice(at, at + length)))
  }
  return out
}

/**
 * Replace every whole-path occurrence of the allowed directories (the role's own working directory and I/O
 * directory) so that they never count, even when the work root was misplaced inside the repository or the
 * state directory, or a task id contains `heldout`.
 * @param {string} text folded
 * @param {readonly string[]} allowed folded spellings, longest first
 * @returns {string}
 */
function maskAllowed(text, allowed) {
  let out = text
  for (const root of allowed) {
    let at = out.indexOf(root)
    while (at !== -1) {
      if (!continuesAt(out, at + root.length)) out = `${out.slice(0, at)}\u0000${out.slice(at + root.length)}`
      at = out.indexOf(root, at + 1)
    }
  }
  return out
}

/**
 * Prepare the trespass matcher of one run.
 * @param {{ patterns: readonly object[], allowed?: readonly string[] }} rules `patterns`: plain
 *   (`{ label, text, before, after }`) or hidden (`{ label, length, sha256 }`, an absolute path matched as a
 *   whole path); `allowed`: directories the role may name (its working directory and its I/O directory),
 *   each in every spelling
 * @returns {(input: unknown) => { label: string, text?: string }[]} the patterns a tool call's arguments
 *   match, in pattern order, each once (a hidden one without its text); empty when none
 */
export function trespassMatcher({ patterns, allowed = [] }) {
  const prepared = patterns.map((pattern) => (typeof pattern.sha256 === 'string'
    ? { label: pattern.label, length: pattern.length, sha256: pattern.sha256 }
    : { ...pattern, needle: folded(pattern.text) }))
  const roots = [...new Set(allowed.map((dir) => folded(dir)).filter((dir) => dir !== '' && dir !== '/'))].sort((a, b) => b.length - a.length)
  return (input) => {
    const texts = argumentStrings(input).map((text) => maskAllowed(folded(text), roots))
    // The digests of each length, taken once per call.
    const digests = new Map()
    const digestsOf = (length) => {
      if (!digests.has(length)) {
        const all = new Set()
        for (const text of texts) for (const digest of wholePathDigests(text, length)) all.add(digest)
        digests.set(length, all)
      }
      return digests.get(length)
    }
    const hits = []
    for (const pattern of prepared) {
      if (pattern.needle === undefined) {
        if (digestsOf(pattern.length).has(pattern.sha256)) hits.push({ label: pattern.label })
      } else if (texts.some((text) => occursIn(text, pattern.needle, pattern))) {
        hits.push({ label: pattern.label, text: pattern.text })
      }
    }
    return hits
  }
}

/**
 * Read the `trespass` field of the plugin's task file: `null` (the monitor is off: nothing is refused), or
 * `{ allowed, paths }` with `allowed` absolute paths and `paths` hidden patterns.
 * @param {unknown} value
 * @returns {{ rules: { allowed: string[], paths: { label: string, length: number, sha256: string }[] } | null, problem: string | null }}
 */
export function readTrespassRules(value) {
  if (value === null || value === undefined) return { rules: null, problem: null }
  const problem = '"trespass" must be null or { allowed, paths }: absolute paths, and { label, length, sha256 } entries'
  if (!isObject(value) || !Array.isArray(value.allowed) || !Array.isArray(value.paths)) return { rules: null, problem }
  if (!value.allowed.every((dir) => typeof dir === 'string' && dir.startsWith('/'))) return { rules: null, problem }
  const sound = (entry) => isObject(entry) && typeof entry.label === 'string' && entry.label !== ''
    && Number.isInteger(entry.length) && entry.length > 0 && typeof entry.sha256 === 'string' && SHA256_HEX.test(entry.sha256)
  if (!value.paths.every(sound)) return { rules: null, problem }
  return {
    rules: { allowed: [...value.allowed], paths: value.paths.map(({ label, length, sha256: digest }) => ({ label, length, sha256: digest })) },
    problem: null,
  }
}

/**
 * What a refused worker is told: that the call did not run, where its own checkout is, and that a second such
 * call stops the try. It names no pattern and no path but the checkout.
 * @param {string} cwd the worker's checkout
 * @returns {string}
 */
export function refusalMessage(cwd) {
  return `${TRESPASS_REFUSED}: this tool call names the supervisor's records or the user's repository, and it did not run. `
    + `Your checkout is ${cwd}: read and change files there, and nowhere else. A second such call stops this try.`
}

/**
 * The refusal of one tool call (FLOW.md F23).
 * @param {{ cwd: string, trespass: { allowed: readonly string[], paths: readonly object[] } | null }} task
 *   the worker's checkout and the rules of its task file
 * @param {unknown} input the call's arguments
 * @returns {string | null} the message, or null when the call may run
 */
export function refuseTrespass({ cwd, trespass }, input) {
  if (trespass === null || trespass === undefined) return null
  const matcher = trespassMatcher({ patterns: [...markerPatterns(), ...trespass.paths], allowed: trespass.allowed })
  return matcher(input).length > 0 ? refusalMessage(cwd) : null
}

/**
 * Whether a tool call's error text is a trespass refusal (the plugin's denial as the Harness reports it, or
 * the hook's reason as Claude Code reports it; either may add words around it).
 * @param {unknown} text
 * @returns {boolean}
 */
export function isTrespassRefusal(text) {
  return typeof text === 'string' && text.includes(`${TRESPASS_REFUSED}: `)
}
