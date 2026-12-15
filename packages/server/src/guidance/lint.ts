/**
 * The check of a guidance text before it is sent (ARCHITECTURE §9.5, PRODUCT GDN-2).
 *
 * Refusals are exactly what `ratchet task tell` refuses (CORE-3, Ratchet's `guidance.mjs`), so the user
 * learns in the composer what Ratchet would say after the command waited its turn: the text names what the
 * trespass monitor kills a worker for (the repository, the state directory, `/.ratchet`, `heldout`), or it
 * carries the reviewer's evidence to the worker (a held-out file of the task, the command of a reviewer's
 * check). Ratchet compares without regard to case and so does this. Beyond Ratchet's rule the user is
 * warned when the text repeats a long passage of the reviewer's findings for the task.
 *
 * Pure: the facts about the project and the task are read elsewhere (`facts.ts`).
 */
import { GUIDANCE_MAX_CHARS, type GuidanceLint, type GuidanceSpan, type TrespassSpellings } from '@ratchet-ui/shared'

export interface LintFacts {
  readonly repo: string
  readonly stateDir: string
  /** Other spellings of the two directories (their real paths through a symlink), which Ratchet also matches. */
  readonly spellings?: TrespassSpellings
  /** The task's held-out files, as paths relative to their check's directory. Empty for planner and manager. */
  readonly heldout: readonly string[]
  /** The task's reviewer-added checks. */
  readonly reviewerChecks: readonly { id: string; cmd: string }[]
  /** Passages of the reviewer's findings for the task. */
  readonly reviewerOutputs: readonly string[]
}

/** A held-out file's bare name shorter than this is matched only by its whole path (Ratchet's NAME_MIN_CHARS). */
const NAME_MIN_CHARS = 6
/** The shortest passage shared with the reviewer's output that is worth a warning. */
export const QUOTE_MIN_CHARS = 48

/** Lower case, one code unit for one code unit, so offsets into the folded text are offsets into the text. */
function fold(text: string): string {
  let out = ''
  for (const unit of text.split('')) {
    const lower = unit.toLowerCase()
    out += lower.length === 1 ? lower : unit
  }
  return out
}

function occurrences(folded: string, needle: string): [number, number][] {
  const found: [number, number][] = []
  if (needle === '') return found
  for (let at = folded.indexOf(needle); at !== -1; at = folded.indexOf(needle, at + needle.length)) {
    found.push([at, at + needle.length])
  }
  return found
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

export function lintGuidance(text: string, facts: LintFacts): GuidanceLint {
  const folded = fold(text)
  const refused: string[] = []
  const warnings: string[] = []
  const spans: GuidanceSpan[] = []
  const refuse = (reason: string, places: [number, number][] = []) => {
    refused.push(reason)
    for (const [start, end] of places) spans.push({ start, end, level: 'refused', reason })
  }
  /** Refuse when one of the needles occurs; every occurrence is marked. */
  const refuseWhere = (needles: readonly string[], reason: string) => {
    const places = needles.flatMap((needle) => occurrences(folded, fold(needle)))
    if (places.length > 0) refuse(reason, places)
  }

  if (text.trim() === '') refuse('It is empty.')
  if (text.trim().length > GUIDANCE_MAX_CHARS) {
    refuse(`It is longer than ${GUIDANCE_MAX_CHARS.toLocaleString('en-US')} characters.`, [
      [GUIDANCE_MAX_CHARS, text.length],
    ])
  }
  const killed = 'Ratchet stops a worker that names it.'
  refuseWhere([facts.repo, ...(facts.spellings?.repo ?? [])], `It names the path of the project repository. ${killed}`)
  refuseWhere(
    [facts.stateDir, ...(facts.spellings?.stateDir ?? [])],
    `It names the path of Ratchet's state directory. ${killed}`,
  )
  refuseWhere(['/.ratchet'], `It names the path component /.ratchet. ${killed}`)
  refuseWhere(['heldout'], `It contains the word "heldout". ${killed}`)
  refuseWhere(
    facts.heldout.flatMap((path) => {
      const name = baseName(path)
      return name.length >= NAME_MIN_CHARS && name !== path ? [path, name] : [path]
    }),
    'It names a file of the hidden checks of this task. Workers are not shown them.',
  )
  for (const check of facts.reviewerChecks) {
    refuseWhere(
      [check.cmd.trim()],
      `It quotes the command of the reviewer's check ${check.id}. Workers are not shown it.`,
    )
  }

  const quoted = sharedPassages(folded, facts.reviewerOutputs.map(fold))
  if (quoted.length > 0) {
    const reason =
      "It repeats a passage of the reviewer's findings for this task. A worker told what the reviewer looked at can aim at the review instead of the work."
    warnings.push(reason)
    for (const [start, end] of quoted) spans.push({ start, end, level: 'warning', reason })
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end)
  return { refused, warnings, spans }
}

/** The longest stretches of `folded`, at least `QUOTE_MIN_CHARS` long, that occur in one of the sources. */
function sharedPassages(folded: string, sources: readonly string[]): [number, number][] {
  const found: [number, number][] = []
  const inSource = (piece: string) => sources.some((source) => source.includes(piece))
  let start = 0
  while (start + QUOTE_MIN_CHARS <= folded.length) {
    if (!inSource(folded.slice(start, start + QUOTE_MIN_CHARS))) {
      start += 1
      continue
    }
    let end = start + QUOTE_MIN_CHARS
    while (end < folded.length && inSource(folded.slice(start, end + 1))) end += 1
    found.push([start, end])
    start = end
  }
  return found
}
