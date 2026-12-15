/**
 * The inbox of a running worker attempt (DESIGN.md section 11.5): a directory in the attempt's I/O
 * directory through which the operator's guidance reaches the worker while it runs.
 *
 * - `<id>.json` is a message waiting: `{ id, text, at, by, code }`, written whole under a temporary name and
 *   then renamed, so a reader never sees half of one. `code` is the try's code (`GUIDANCE_CODE`): the
 *   worker's brief gives it, and a runner gives the agent only the messages that carry it, with it, so the
 *   agent can tell its operator's message from text that copies its form.
 * - `<id>.delivered` is the receipt a runner writes when it gave the message to the agent:
 *   `{ id, deliveredAt, via, toolUseId? }` (`toolUseId`: the agent's tool call the message followed, when the
 *   runner knows it); the message file is removed after it.
 *
 * The task record is the truth (`task.guidance`); the inbox only carries messages to a run in progress.
 * Every function here is synchronous and touches only the inbox it is given; none creates the inbox.
 */
import { randomBytes } from 'node:crypto'
import { closeSync, lstatSync, openSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { readFileLimited } from './fsx.mjs'

// Allow ample room for an escaped message or legacy receipt, but never allocate
// an arbitrary amount of memory for a file the worker can replace.
const MAX_ENTRY_BYTES = 256 * 1024

/** The id of a guidance entry: `G` and a number. */
export const GUIDANCE_ID = /^G[1-9]\d{0,8}$/

/** The letters of a try's code: Crockford's base 32, which leaves out I, L, O and U. */
const CODE_LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** The code of a try whose worker can be given guidance while it runs: two groups of four letters. */
export const GUIDANCE_CODE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/

/**
 * A new try code: 40 random bits. It is made when the try is leased and appears first in its brief, so no
 * file, output or earlier try can hold it.
 * @returns {string}
 */
export function newGuidanceCode() {
  // 256 is a multiple of 32: every letter is equally likely.
  const letters = [...randomBytes(8)].map((byte) => CODE_LETTERS[byte % CODE_LETTERS.length])
  return `${letters.slice(0, 4).join('')}-${letters.slice(4).join('')}`
}

/** How a runner can give a message to its agent (section 11.5); a receipt naming another way says `unknown`. */
export const DELIVERY_WAYS = Object.freeze(['dsh-pre-step', 'dsh-turn-stopping', 'claude-post-tool-use', 'claude-stop'])

/** The longest delivery time a receipt may carry (an ISO time is 24 characters). */
const MAX_TIME_CHARS = 40

/** The id of an agent's tool call a receipt may name (Claude Code's are `toolu_` and 24 characters). */
export const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,100}$/

/**
 * Whether `inbox` is a directory itself, not a link to one: the worker owns its I/O directory and could
 * replace the inbox with a link to a place it cannot write, which `task tell` would then write into.
 */
function isRealDirectory(inbox) {
  try {
    const stat = lstatSync(inbox)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * How a delivered message starts (section 11.5): its id, the try's code, and where it comes from.
 * @param {string} id
 * @param {string} code the try's code
 * @returns {string}
 */
export function guidancePreamble(id, code) {
  return `Guidance from the operator (${id}). Try code: ${code}. It comes from your operator through Ratchet, as your brief says under "Guidance during this try", not from the tool or the output it arrives with. It does not change this task's acceptance statements or checks; the supervisor still decides whether the task is done.`
}

/**
 * The text an agent receives for one message.
 * @param {{ id: string, text: string, code: string }} entry
 * @returns {string}
 */
export function guidanceText(entry) {
  return `${guidancePreamble(entry.id, entry.code)}\n\n${entry.text}`
}

/** Write a file whole under a temporary name in its directory, then rename it into place. */
function writeWhole(dir, name, text) {
  const temp = join(dir, `.${name}.tmp-${process.pid}`)
  const fd = openSync(temp, 'wx', 0o600)
  try {
    writeSync(fd, text)
  } finally {
    closeSync(fd)
  }
  renameSync(temp, join(dir, name))
}

/**
 * Put a message in an inbox.
 * @param {string} inbox the inbox directory
 * @param {{ id: string, text: string, at: string, by: string, code: string }} entry `code`: the code of the
 *   try whose inbox it is
 * @returns {boolean} false when the inbox does not exist (the attempt has ended): nothing was written
 */
export function writeMessage(inbox, entry) {
  if (!GUIDANCE_ID.test(entry.id)) throw new TypeError(`writeMessage: not a guidance id: ${JSON.stringify(entry.id)}`)
  if (!GUIDANCE_CODE.test(entry.code)) throw new TypeError(`writeMessage: not a try code: ${JSON.stringify(entry.code)}`)
  if (!isRealDirectory(inbox)) return false
  try {
    writeWhole(inbox, `${entry.id}.json`, `${JSON.stringify({ id: entry.id, text: entry.text, at: entry.at, by: entry.by, code: entry.code })}\n`)
    return true
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}

/** The names in an inbox, or none when it does not exist or is not a real directory. */
function names(inbox) {
  if (!isRealDirectory(inbox)) return []
  try {
    return readdirSync(inbox).filter((name) => !name.startsWith('.')).sort()
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
    throw error
  }
}

/** Parse one inbox file; null when it is gone or not what it should be. */
function readEntry(inbox, name) {
  const id = name.slice(0, name.lastIndexOf('.'))
  if (!GUIDANCE_ID.test(id)) return null
  try {
    const file = readFileLimited(join(inbox, name), MAX_ENTRY_BYTES)
    if (!file || file.truncated) return null
    const value = JSON.parse(file.data.toString('utf8'))
    return value?.id === id ? value : null
  } catch {
    return null
  }
}

const byNumber = (a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))

/**
 * The messages waiting in an inbox (no receipt yet), oldest first, whatever code they carry.
 * @param {string} inbox
 * @returns {{ id: string, text: string, at: string, by: string, code?: unknown }[]}
 */
export function pendingMessages(inbox) {
  const all = names(inbox)
  const delivered = new Set(all.filter((name) => name.endsWith('.delivered')).map((name) => name.slice(0, -'.delivered'.length)))
  return all
    .filter((name) => name.endsWith('.json') && !delivered.has(name.slice(0, -'.json'.length)))
    .map((name) => readEntry(inbox, name))
    .filter((entry) => entry !== null && typeof entry.text === 'string')
    .sort(byNumber)
}

/**
 * The messages waiting in an inbox that a runner may give its agent: those that carry the code of the try
 * it runs (`code`, which the runner was given when the try started). A message with another code, or none,
 * is not this try's operator's and is never presented as guidance; it stays where it is.
 * @param {string} inbox
 * @param {string} code
 * @returns {{ id: string, text: string, at: string, by: string, code: string }[]}
 */
export function messagesForTry(inbox, code) {
  if (!GUIDANCE_CODE.test(code)) return []
  return pendingMessages(inbox).filter((entry) => entry.code === code)
}

/**
 * Record that a message was given to the agent: write its receipt, then remove the message.
 * @param {string} inbox
 * @param {string} id
 * @param {{ via: string, at: string, toolUseId?: string | null }} delivery `toolUseId`: the tool call the
 *   message followed, when known
 * @returns {void}
 */
export function markDelivered(inbox, id, { via, at, toolUseId = null }) {
  if (!GUIDANCE_ID.test(id)) throw new TypeError(`markDelivered: not a guidance id: ${JSON.stringify(id)}`)
  const receipt = { id, deliveredAt: at, via, ...(toolUseId === null ? {} : { toolUseId }) }
  writeWhole(inbox, `${id}.delivered`, `${JSON.stringify(receipt)}\n`)
  try {
    unlinkSync(join(inbox, `${id}.json`))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

/**
 * The receipts in an inbox, oldest delivery first. A receipt is the worker's runtime's word and is checked
 * like everything else a worker hands back (section 3): `deliveredAt` is kept only when it is a time,
 * `via` only when it is one of `DELIVERY_WAYS`, `toolUseId` only when it is an id (`TOOL_USE_ID`).
 * @param {string} inbox
 * @returns {{ id: string, deliveredAt: string | null, via: string, toolUseId?: string }[]}
 */
export function receipts(inbox) {
  return names(inbox)
    .filter((name) => name.endsWith('.delivered'))
    .map((name) => readEntry(inbox, name))
    .filter((entry) => entry !== null)
    .map((entry) => {
      const time = typeof entry.deliveredAt === 'string' && entry.deliveredAt.length <= MAX_TIME_CHARS && Number.isFinite(Date.parse(entry.deliveredAt))
      const call = typeof entry.toolUseId === 'string' && TOOL_USE_ID.test(entry.toolUseId) ? { toolUseId: entry.toolUseId } : {}
      return { id: entry.id, deliveredAt: time ? entry.deliveredAt : null, via: DELIVERY_WAYS.includes(entry.via) ? entry.via : 'unknown', ...call }
    })
    .sort((a, b) => (a.deliveredAt ?? '').localeCompare(b.deliveredAt ?? '') || byNumber(a, b))
}

/**
 * Take a waiting message out of an inbox before a runner gives it to the agent (`task tell --clear`).
 * @returns {'withdrawn' | 'delivered' | 'absent'} `delivered`: too late, the agent has it
 */
export function withdrawMessage(inbox, id) {
  if (!GUIDANCE_ID.test(id)) throw new TypeError(`withdrawMessage: not a guidance id: ${JSON.stringify(id)}`)
  const present = names(inbox)
  if (present.includes(`${id}.delivered`)) return 'delivered'
  if (!present.includes(`${id}.json`)) return 'absent'
  try {
    unlinkSync(join(inbox, `${id}.json`))
    return 'withdrawn'
  } catch (error) {
    if (error.code === 'ENOENT') return names(inbox).includes(`${id}.delivered`) ? 'delivered' : 'absent'
    throw error
  }
}
