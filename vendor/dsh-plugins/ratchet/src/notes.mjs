/**
 * Notes for the operator (DESIGN.md section 9.8): short messages left in `.ratchet/NOTES.md` by the human
 * or by a supervisor watching the run, for whoever operates ratchet next (a person, or the agent driving
 * it from a chat). `ratchet status` and `ratchet digest` show the newest ones, so an operator that starts
 * every turn with either sees them without being told where to look.
 *
 * Notes are advice to the operator, never input to a role: no brief, prompt or task file contains them.
 * The file is covered by the integrity manifest, so a worker that writes into the state directory cannot
 * forge one. Adding a note takes no supervisor lock (like `pause` and `halt`): the sealed update is atomic
 * under the manifest's own mutex, so it works while a tick runs.
 */
import { readFileSync } from 'node:fs'
import { RatchetError } from './errors.mjs'

/** The first line of a new NOTES.md. */
export const NOTES_TITLE = '# Notes for the operator'
/** Longest note accepted, in characters. */
export const MAX_NOTE_CHARS = 4000
/** Longest author name accepted. */
export const MAX_FROM_CHARS = 60

const ENTRY = /^## (\S+) from (.+)$/

/**
 * Every note, oldest first.
 * @param {object} ctx
 * @returns {{ at: string, from: string, text: string }[]}
 */
export function readNotes(ctx) {
  let raw
  try {
    raw = readFileSync(ctx.paths.notes(), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const notes = []
  let current = null
  for (const line of raw.split('\n')) {
    const head = ENTRY.exec(line)
    if (head !== null) {
      if (current !== null) notes.push(current)
      current = { at: head[1], from: head[2].trim(), lines: [] }
    } else if (current !== null) current.lines.push(line)
  }
  if (current !== null) notes.push(current)
  return notes.map(({ at, from, lines }) => ({ at, from, text: lines.join('\n').trim() }))
}

/**
 * Append a note, sealed.
 * @param {object} ctx
 * @param {{ text: string, from?: string, event?: { by?: string, request?: string } }} note `from` defaults to
 *   "human"; `event` adds the actor and request to the `note.added` event (section 11.2)
 * @returns {{ at: string, from: string, text: string, count: number }}
 * @throws {RatchetError} `E_USAGE_NOTE` for an empty or oversized note or author
 */
export function addNote(ctx, { text, from = 'human', event = {} }) {
  const body = String(text ?? '').trim()
  const author = String(from ?? '').replace(/\s+/g, ' ').trim()
  if (body === '') throw new RatchetError('E_USAGE_NOTE', 'a note needs some text: ratchet note "<text>"', {})
  if (body.length > MAX_NOTE_CHARS) throw new RatchetError('E_USAGE_NOTE', `a note is at most ${MAX_NOTE_CHARS} characters (this one has ${body.length})`, {})
  if (author === '' || author.length > MAX_FROM_CHARS) throw new RatchetError('E_USAGE_NOTE', `--from must be 1 to ${MAX_FROM_CHARS} characters`, {})
  // A line that looks like an entry heading would split the note when it is read back.
  const safe = body.split('\n').map((line) => (ENTRY.test(line) || line.startsWith('## ') ? ` ${line}` : line)).join('\n')
  const at = ctx.clock.iso()
  ctx.integrity.update(ctx.paths.notes(), (current) => {
    const before = current === null ? `${NOTES_TITLE}\n` : current.toString('utf8').replace(/\s*$/, '\n')
    return `${before}\n## ${at} from ${author}\n\n${safe}\n`
  })
  ctx.journal.append('note.added', { ...event, from: author, chars: body.length })
  return { at, from: author, text: body, count: readNotes(ctx).length }
}

/**
 * The status view of the notes: how many there are and the newest few, newest first.
 * @param {object} ctx
 * @param {{ newest?: number, clip?: number }} [options]
 * @returns {{ count: number, newest: { at: string, from: string, text: string }[] }}
 */
export function notesSummary(ctx, { newest = 3, clip = 400 } = {}) {
  const notes = readNotes(ctx)
  return {
    count: notes.length,
    newest: notes.slice(-newest).reverse().map((note) => ({ ...note, text: note.text.length > clip ? `${note.text.slice(0, clip - 1)}…` : note.text })),
  }
}
