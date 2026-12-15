/**
 * Steer: the standing decisions, the lessons for workers and the notes for operators (PRODUCT DIR-1…4,
 * ARCHITECTURE §5.2 `DirectiveVersion`, §9.5). Owned by lane G.
 *
 * Saving goes through the action catalogue (`decisions.set`, `lessons.set`, `lessons.add`, `note.add`);
 * this file holds what the browser and the server must agree on besides: the shapes of the read routes,
 * how Ratchet measures a directive, and the check that refuses text which would get a worker killed. The
 * check runs in the editor as the user types and again on the server before the command is queued.
 */
import * as v from 'valibot'
import { ActorSchema } from './commands.ts'
import { NoteSchema } from './core.ts'

// ---------------------------------------------------------------------------------------------
// Measures (Ratchet's `lessons.mjs`, `brief.mjs`)
// ---------------------------------------------------------------------------------------------

export const DIRECTIVE_KINDS = ['decisions', 'lessons'] as const
export type DirectiveKind = (typeof DIRECTIVE_KINDS)[number]

/** `brief.decisionsMaxChars` when a project does not set it (`config.mjs`). */
export const DECISIONS_DEFAULT_MAX = 6000
/** How many characters of `LESSONS.md` every worker brief includes (`brief.mjs` LESSONS_MAX_CHARS). */
export const LESSONS_IN_BRIEFS = 2000

/** What the server shows in place of a secret (`packages/server/src/redact.ts` REDACTED). */
export const REDACTED_TEXT = '‹redacted›'

/**
 * The text as Ratchet stores it: trailing white space becomes one newline (`setDecisions`, `setLessons`).
 * Text that is only white space is stored as nothing (lessons: an empty file; decisions: Ratchet refuses it).
 */
export function storedDirectiveText(text: string): string {
  if (text.trim() === '') return ''
  return text.replace(/\s*$/, '\n')
}

/** The size Ratchet compares with its limits: UTF-16 code units of the stored text (`text.length`). */
export function directiveChars(text: string): number {
  return storedDirectiveText(text).length
}

// ---------------------------------------------------------------------------------------------
// The trespass check (ARCHITECTURE §9.5; mirrors `monitor.mjs` trespassPatterns and occursIn)
// ---------------------------------------------------------------------------------------------

/** Characters that continue a file name (`monitor.mjs` NAME_CHAR). */
const NAME_CHAR = /[\p{L}\p{N}\p{M}._~+@%=#!-]/u
/** Punctuation that ends a sentence or clause rather than continuing a file name, when space or the end follows. */
const CLOSING = /[.,;:!?]/

/**
 * Whether the text after a path continues its file name. Stricter than Ratchet's monitor in one place: a
 * path closing a sentence (`… in /home/me/repo.`) is the path itself, since a worker that reads it will
 * name the path.
 */
function continuesName(folded: string, at: number): boolean {
  const next = folded[at]
  if (next === undefined || !NAME_CHAR.test(next)) return false
  if (!CLOSING.test(next)) return true
  const after = folded[at + 1]
  return after !== undefined && !/\s/.test(after)
}

/** One place in a text that names something a worker must never name. */
export interface TrespassSpan {
  /** Offsets into the checked text, `[start, end)`. */
  start: number
  end: number
  /** What it names: `the project repository`, `the state directory`, `/.ratchet`, `heldout`. */
  label: string
  /** The text found there. */
  found: string
}

interface Pattern {
  label: string
  needle: string
  before: boolean
  after: boolean
}

/**
 * Other spellings of a project's repository and state directory that Ratchet's monitor also matches: their
 * real paths when the project is reached through a symlink (`monitor.mjs`). Only the server can know them.
 */
export interface TrespassSpellings {
  readonly repo?: readonly string[]
  readonly stateDir?: readonly string[]
}

const stripSlashes = (path: string) => (path.length > 1 ? path.replace(/\/+$/, '') : path)

/**
 * Ratchet's trespass patterns for a project, in its order: the state directory, `/.ratchet` (as a path
 * component), `heldout` (anywhere), the repository (as whole paths). `spellings` adds other spellings of
 * the two directories (the server adds their real paths).
 */
function patternsOf(project: { repo: string; stateDir: string }, spellings: TrespassSpellings = {}): Pattern[] {
  const fold = (text: string) => text.normalize('NFC').toLowerCase()
  const paths = (first: string, more: readonly string[] = []) =>
    [...new Set([first, ...more].map(stripSlashes).filter((path) => path !== '' && path !== '/'))].map(fold)
  return [
    ...paths(project.stateDir, spellings.stateDir).map((needle) => ({
      label: 'the state directory',
      needle,
      before: true,
      after: true,
    })),
    { label: '/.ratchet', needle: '/.ratchet', before: false, after: true },
    { label: 'heldout', needle: 'heldout', before: false, after: false },
    ...paths(project.repo, spellings.repo).map((needle) => ({
      label: 'the project repository',
      needle,
      before: true,
      after: true,
    })),
  ]
}

/**
 * Every place in `text` that Ratchet's trespass monitor would kill a worker for naming, in text order.
 * Matching folds case and Unicode form as Ratchet does. A span inside a longer one already reported (the
 * repository at the start of the state directory's path) is not repeated.
 */
export function trespassSpans(
  text: string,
  project: { repo: string; stateDir: string },
  spellings: TrespassSpellings = {},
): TrespassSpan[] {
  const folded = text.normalize('NFC').toLowerCase()
  // Offsets index the text the user typed only when folding kept every character in place.
  const source = folded.length === text.length ? text : folded
  const spans: TrespassSpan[] = []
  for (const pattern of patternsOf(project, spellings)) {
    const { needle } = pattern
    for (let at = folded.indexOf(needle); at !== -1; at = folded.indexOf(needle, at + 1)) {
      const previous = folded[at - 1]
      if (pattern.before && previous !== undefined && NAME_CHAR.test(previous)) continue
      if (pattern.after && continuesName(folded, at + needle.length)) continue
      const end = at + needle.length
      if (spans.some((span) => span.start <= at && end <= span.end)) continue
      spans.push({ start: at, end, label: pattern.label, found: source.slice(at, end) })
    }
  }
  return spans.sort((a, b) => a.start - b.start || b.end - a.end)
}

/** Line and column (both from 1) of an offset, for messages that point at a span. */
export function lineAndColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset)
  const line = before.split('\n').length
  return { line, column: offset - before.lastIndexOf('\n') }
}

/** Why a directive text cannot be saved, each with the place it concerns when there is one. */
export interface DirectiveProblem {
  /** `past-briefs`: an edit that makes the lessons longer than briefs include (DIR-1; the editor's rule). */
  /** `template`: the goal is still the template `ratchet init` wrote (Ratchet refuses it). */
  code: 'trespass' | 'redacted' | 'over-limit' | 'empty' | 'past-briefs' | 'template'
  message: string
  span: { start: number; end: number } | null
}

/**
 * The problems at a place in a text every agent reads: a trespass pattern (a worker that repeats it is
 * stopped) and a part the server hid as a secret (saving would replace the real text with the marker).
 */
function placedProblems(
  text: string,
  project: { repo: string; stateDir: string },
  spellings: TrespassSpellings,
): DirectiveProblem[] {
  const problems: DirectiveProblem[] = []
  for (const span of trespassSpans(text, project, spellings)) {
    const { line, column } = lineAndColumn(text, span.start)
    // Paths are named by what they are; the literal markers by the text found (`HeldOut`).
    const what = span.label.startsWith('the ') ? `${span.label} (${span.found})` : `"${span.found}"`
    problems.push({
      code: 'trespass',
      message: `Line ${line}, column ${column} names ${what}. A worker that repeats it is stopped at once; describe it another way.`,
      span: { start: span.start, end: span.end },
    })
  }
  for (let at = text.indexOf(REDACTED_TEXT); at !== -1; at = text.indexOf(REDACTED_TEXT, at + 1)) {
    const { line } = lineAndColumn(text, at)
    problems.push({
      code: 'redacted',
      message: `Line ${line} holds text this page hides because it looks like a secret. Saving would replace the real text with "${REDACTED_TEXT}"; remove the marker or change the file with the Ratchet command instead.`,
      span: { start: at, end: at + REDACTED_TEXT.length },
    })
  }
  return problems
}

/** The line `ratchet init` puts in its goal template (Ratchet's `GOAL_TEMPLATE_MARKER`). */
export const GOAL_TEMPLATE_MARKER = '<!-- ratchet goal template'

/**
 * Everything that refuses `text` as the project's goal (CORE-5): what Ratchet's `goal set` refuses (an
 * empty text, its own template, more than `brief.goalMaxChars` characters as JavaScript counts them), and
 * what every text an agent reads is refused for (a trespass, a hidden secret).
 */
export function goalProblems(
  text: string,
  project: { repo: string; stateDir: string },
  limit: number,
  spellings: TrespassSpellings = {},
): DirectiveProblem[] {
  const problems: DirectiveProblem[] = []
  if (text.trim() === '')
    problems.push({
      code: 'empty',
      message: 'The goal cannot be empty: write what the project works toward.',
      span: null,
    })
  const marker = text.indexOf(GOAL_TEMPLATE_MARKER)
  if (marker !== -1)
    problems.push({
      code: 'template',
      message: 'This is still the template “ratchet init” wrote: replace it with the goal, and remove its marker line.',
      span: { start: marker, end: marker + GOAL_TEMPLATE_MARKER.length },
    })
  problems.push(...placedProblems(text, project, spellings))
  if (text.length > limit)
    problems.push({
      code: 'over-limit',
      message: `${text.length.toLocaleString('en')} characters is over the ${limit.toLocaleString('en')} a goal may have: it goes whole into every brief. Shorten it by ${(text.length - limit).toLocaleString('en')}.`,
      span: null,
    })
  return problems
}

/**
 * Everything that refuses saving `text` as the `kind` directive (DIR-1, DIR-3): a trespass pattern, a
 * part the server hid as a secret (saving would replace the real text with the marker), a size over the
 * limit, an empty decisions text (Ratchet refuses it: the rulings would be lost).
 */
export function directiveProblems(
  kind: DirectiveKind,
  text: string,
  project: { repo: string; stateDir: string },
  limit: number,
  spellings: TrespassSpellings = {},
): DirectiveProblem[] {
  const problems: DirectiveProblem[] = []
  if (kind === 'decisions' && text.trim() === '')
    problems.push({
      code: 'empty',
      message: 'The standing decisions cannot be empty: every ruling would be lost.',
      span: null,
    })
  problems.push(...placedProblems(text, project, spellings))
  const chars = directiveChars(text)
  if (chars > limit) {
    problems.push({
      code: 'over-limit',
      message:
        kind === 'decisions'
          ? `${chars.toLocaleString('en')} characters is over the limit of ${limit.toLocaleString('en')} that briefs include. Shorten it by ${(chars - limit).toLocaleString('en')}.`
          : `${chars.toLocaleString('en')} characters is over the ${limit.toLocaleString('en')} Ratchet accepts. Shorten it by ${(chars - limit).toLocaleString('en')}.`,
      span: null,
    })
  }
  return problems
}

// ---------------------------------------------------------------------------------------------
// Read routes
// ---------------------------------------------------------------------------------------------

/** One directive as it is now, with what its size means. */
export const DirectiveStateSchema = v.strictObject({
  kind: v.picklist(DIRECTIVE_KINDS),
  /** The text as stored, secrets shown as `REDACTED_TEXT`. */
  text: v.string(),
  /** Ratchet's measure (`directiveChars`). */
  chars: v.number(),
  /** The most this interface lets one save: `brief.decisionsMaxChars`, or the 20,000 Ratchet accepts. */
  limit: v.number(),
  /** How many characters reach a worker's brief (lessons: the first 2,000; decisions: all of it). */
  inBriefs: v.number(),
  /** The number of the version this text is (`DirectiveVersion.n`); null when no version is stored. */
  version: v.nullable(v.number()),
  /**
   * The file's revision (sha256 of its bytes). A save sends the revision its edit started from as `seen`
   * (`directives:<kind>`), so the queue refuses it when the file changed meanwhile.
   */
  revision: v.string(),
})
export type DirectiveState = v.InferOutput<typeof DirectiveStateSchema>

/**
 * The project's goal as Ratchet holds it (DESIGN §6.1 step 3, `goal show`): the approved text every brief, plan
 * and review uses, and `GOAL.md` when it holds another text nobody approved. Texts carry secrets as
 * `REDACTED_TEXT`.
 */
export const GoalStateSchema = v.strictObject({
  /** The approved goal (`goal.lock.json` with its kept copy); null when none is approved. */
  approved: v.nullable(v.strictObject({ text: v.string(), approvedAt: v.nullable(v.string()) })),
  /** `GOAL.md` when it differs from the approved text (Ratchet's notice "goal edited"), else null. */
  pending: v.nullable(v.strictObject({ text: v.string() })),
  /** The most characters a goal may have (`brief.goalMaxChars`). */
  limit: v.number(),
  /** `GOAL.md`'s revision (sha256 of its bytes): a change sends it as `seen` (`goal:goal`). */
  revision: v.string(),
})
export type GoalState = v.InferOutput<typeof GoalStateSchema>

/** `GET /api/projects/:p/directives`: both directives, the goal and the notes, newest note first (DIR-4). */
export const SteerSnapshotSchema = v.strictObject({
  decisions: DirectiveStateSchema,
  lessons: DirectiveStateSchema,
  goal: GoalStateSchema,
  notes: v.array(NoteSchema),
  /** Other spellings of the repository and state directory the server's check also refuses. */
  spellings: v.strictObject({ repo: v.array(v.string()), stateDir: v.array(v.string()) }),
})
export type SteerSnapshot = v.InferOutput<typeof SteerSnapshotSchema>

/**
 * How a version came about.
 * - `set`: `decisions set` / `lessons set` (from this interface or the command line)
 * - `add`: `lessons add`
 * - `answer`: an answer to a question appended a ruling (`decide`)
 * - `trust`: a hand edit an operator vouched for with `ratchet trust`
 * - `first-seen`: the text when this server first saw the project; history starts here
 * - `unknown`: the text changed and the journal does not say how
 */
export const VERSION_SOURCES = ['set', 'add', 'answer', 'trust', 'first-seen', 'unknown'] as const
export type VersionSource = (typeof VERSION_SOURCES)[number]

/** One saved version of a directive (ARCHITECTURE §5.2, DIR-2). */
export const DirectiveVersionSchema = v.strictObject({
  kind: v.picklist(DIRECTIVE_KINDS),
  /** 1, 2, … per project and kind. */
  n: v.number(),
  at: v.string(),
  /** Who made the change as Ratchet recorded it (`ui:owner` from this interface, `lead`, …); null when unknown. */
  author: v.nullable(ActorSchema),
  source: v.picklist(VERSION_SOURCES),
  /** The question whose answer appended to the decisions (`answer`). */
  questionId: v.nullable(v.string()),
  chars: v.number(),
  sha256: v.string(),
  /** The journal event that made the change, when known. */
  journalSeq: v.nullable(v.number()),
})
export type DirectiveVersion = v.InferOutput<typeof DirectiveVersionSchema>

/** A change the journal records but whose text this server never saw (before it watched, or while down). */
export const UnseenChangeSchema = v.strictObject({
  at: v.string(),
  author: v.nullable(v.string()),
  source: v.picklist(VERSION_SOURCES),
  questionId: v.nullable(v.string()),
  chars: v.nullable(v.number()),
  journalSeq: v.number(),
})
export type UnseenChange = v.InferOutput<typeof UnseenChangeSchema>

/** `GET /api/projects/:p/directives/:kind/versions`: newest first. */
export const DirectiveVersionsSchema = v.strictObject({
  versions: v.array(DirectiveVersionSchema),
  unseen: v.array(UnseenChangeSchema),
})
export type DirectiveVersions = v.InferOutput<typeof DirectiveVersionsSchema>

/** `GET /api/projects/:p/directives/:kind/versions/:n`: one version with its text. */
export const DirectiveVersionTextSchema = v.strictObject({
  version: DirectiveVersionSchema,
  text: v.string(),
})
export type DirectiveVersionText = v.InferOutput<typeof DirectiveVersionTextSchema>
