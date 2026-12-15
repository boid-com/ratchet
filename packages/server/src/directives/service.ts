/**
 * The standing decisions, the lessons and the notes of each project, read from the files through the
 * read-only layer, with every version of the two directives kept (PRODUCT DIR-1…4; WP G1).
 *
 * A version is stored whenever this server sees a directive's text differ from the newest stored one: when
 * it first opens a project (history starts there) and whenever the journal records a change (ours, another
 * operator's `decisions set`, an answer's ruling, a trusted hand edit). Ratchet writes the file before it
 * journals the change, so the file read after the event holds the new text, and the event gives the version
 * its author and time. Captures of one project run one at a time, each reading the files itself, so an older
 * read can never be stored after a newer one. Saving is not done here: the browser issues the catalogue
 * actions (`decisions.set`, `lessons.set`, `note.add`) like any other command.
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  type DirectiveKind,
  type DirectiveState,
  type DirectiveVersions,
  type DirectiveVersionText,
  directiveChars,
  type JournalEvent,
  LESSONS_IN_BRIEFS,
  LESSONS_MAX_CHARS,
  type SteerSnapshot,
} from '@ratchet-ui/shared'
import type { ProjectContext } from '../module.ts'
import { stateLayout } from '../ratchet/paths.ts'
import { readConfig } from '../ratchet/read/config.ts'
import { readDirective, readNotes } from '../ratchet/read/text.ts'
import { directiveRevision } from '../ratchet/revision.ts'
import { otherSpellings } from '../ratchet/spellings.ts'
import { readGoal } from './goal.ts'
import { concernsSteer, type DirectiveChange, directiveChanges, unseenChanges } from './history.ts'
import { VersionStore } from './store.ts'

const KINDS: readonly DirectiveKind[] = ['decisions', 'lessons']
/** Journal event types that can change a directive (`history.ts`). */
const CHANGE_TYPES = ['decisions.changed', 'lessons.changed', 'human.action'] as const

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

export interface DirectivesServiceOptions {
  db: DatabaseSync
  now?: () => Date
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export class DirectivesService {
  readonly #store: VersionStore
  readonly #now: () => Date
  readonly #log: NonNullable<DirectivesServiceOptions['log']>
  /** Per project: the capture in progress (captures of one project never overlap). */
  readonly #captures = new Map<string, Promise<void>>()
  /** Per project: the journal subscription and the context it was made on. */
  readonly #watched = new Map<string, { context: ProjectContext; stop: () => void }>()

  constructor(options: DirectivesServiceOptions) {
    this.#store = new VersionStore(options.db)
    this.#now = options.now ?? (() => new Date())
    this.#log = options.log ?? (() => {})
  }

  /** The directives and notes as they are on disk now (GET /directives). */
  async snapshot(context: ProjectContext): Promise<SteerSnapshot> {
    await this.#captures.get(context.project.id)
    const read = await this.#read(context)
    const spellings = await otherSpellings(context.project)
    return {
      decisions: this.#state(context, 'decisions', read.decisions, read.decisionsMax, read.revisions.decisions),
      lessons: this.#state(context, 'lessons', read.lessons, LESSONS_MAX_CHARS, read.revisions.lessons),
      goal: read.goal,
      notes: read.notes,
      spellings,
    }
  }

  /** Every stored version of a directive, newest first, and the journal's changes it never saw the text of. */
  async versions(context: ProjectContext, kind: DirectiveKind): Promise<DirectiveVersions> {
    await this.#captures.get(context.project.id)
    const versions = this.#store.list(context.project.id, kind)
    return { versions, unseen: unseenChanges(this.#changes(context, kind, -1), versions) }
  }

  /** One version with its text, or null. */
  version(context: ProjectContext, kind: DirectiveKind, n: number): DirectiveVersionText | null {
    return this.#store.get(context.project.id, kind, n)
  }

  /** Read the files and store a version of each directive whose text changed (one capture at a time). */
  capture(context: ProjectContext): Promise<void> {
    const id = context.project.id
    const next = (this.#captures.get(id) ?? Promise.resolve()).then(async () => {
      const read = await this.#read(context)
      for (const kind of KINDS) this.#record(context, kind, read[kind])
    })
    const settled = next.catch(() => {})
    this.#captures.set(id, settled)
    void settled.then(() => {
      if (this.#captures.get(id) === settled) this.#captures.delete(id)
    })
    return next
  }

  /**
   * Follow the journals of these projects: a change of a directive is captured as soon as Ratchet records
   * it, whether or not anyone has the page open. Projects no longer listed are let go.
   */
  watch(contexts: readonly ProjectContext[]): void {
    const ids = new Set(contexts.map((context) => context.project.id))
    for (const [id, watched] of this.#watched) {
      if (ids.has(id)) continue
      watched.stop()
      this.#watched.delete(id)
    }
    for (const context of contexts) {
      const known = this.#watched.get(context.project.id)
      if (known?.context === context) continue
      known?.stop()
      const stop = context.index.subscribeEvents((events) => {
        if (concernsSteer(events)) void this.#safely(context)
      })
      this.#watched.set(context.project.id, { context, stop })
      void this.#safely(context)
    }
  }

  stop(): void {
    for (const watched of this.#watched.values()) watched.stop()
    this.#watched.clear()
  }

  /** Wait for every capture in progress (tests, orderly shutdown). */
  async settled(): Promise<void> {
    await Promise.all(this.#captures.values())
  }

  async #safely(context: ProjectContext): Promise<void> {
    try {
      await this.capture(context)
    } catch (error) {
      this.#log('warn', `directives: ${context.project.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async #read(context: ProjectContext) {
    const layout = stateLayout(context.project.stateDir)
    const { files } = context
    const [config, decisions, lessons, notes, goal, lock, sealed] = await Promise.all([
      files.read(layout.config),
      files.read(layout.decisions),
      files.read(layout.lessons),
      files.read(layout.notes),
      files.read(layout.goal),
      files.read(layout.goalLock),
      files.read(join(layout.stateDir, 'sealed', 'GOAL.md')),
    ])
    const facts = readConfig(config).facts
    return {
      goal: readGoal({ goal, lock, sealed }, facts.brief.goalMaxChars),
      decisions: readDirective('decisions', decisions, facts).text,
      lessons: readDirective('lessons', lessons, facts).text,
      revisions: { decisions: directiveRevision(decisions), lessons: directiveRevision(lessons) },
      decisionsMax: facts.brief.decisionsMaxChars,
      notes: readNotes(notes),
    }
  }

  #state(context: ProjectContext, kind: DirectiveKind, text: string, limit: number, revision: string): DirectiveState {
    const chars = directiveChars(text)
    return {
      kind,
      text,
      chars,
      limit,
      inBriefs: kind === 'lessons' ? Math.min(chars, LESSONS_IN_BRIEFS) : chars,
      version: this.#store.latest(context.project.id, kind)?.n ?? null,
      revision,
    }
  }

  /** The journal's changes of a directive after `after`, oldest first (as far as the live index holds). */
  #changes(context: ProjectContext, kind: DirectiveKind, after: number): DirectiveChange[] {
    const events: JournalEvent[] = CHANGE_TYPES.flatMap((type) => context.index.events(after, 100_000, type).events)
    return directiveChanges(
      kind,
      events.sort((a, b) => a.seq - b.seq),
    )
  }

  /** The newest journal sequence number the live index holds, or null when it holds none. */
  #head(context: ProjectContext): number | null {
    const { events, firstSeq } = context.index.events(-1, Number.MAX_SAFE_INTEGER)
    return events.at(-1)?.seq ?? firstSeq
  }

  /** Store a version of `text` when it differs from the newest stored one, attributed to the journal. */
  #record(context: ProjectContext, kind: DirectiveKind, text: string): void {
    const id = context.project.id
    const latest = this.#store.latest(id, kind)
    const hash = sha256(text)
    if (latest?.sha256 === hash) return
    const facts = { chars: directiveChars(text), sha256: hash, text }
    if (latest === null) {
      // History starts here: the journal's earlier changes are listed as unseen, without their text.
      this.#store.add(id, kind, {
        ...facts,
        kind,
        at: this.#now().toISOString(),
        author: null,
        source: 'first-seen',
        questionId: null,
        journalSeq: this.#head(context),
      })
      return
    }
    // The newest change the journal records since the last version made this text; any before it this
    // server did not see (it was down) and they stay listed as unseen.
    const cause = this.#changes(context, kind, latest.journalSeq ?? -1).at(-1) ?? null
    this.#store.add(id, kind, {
      ...facts,
      kind,
      at: cause?.at ?? this.#now().toISOString(),
      author: cause?.author ?? null,
      source: cause?.source ?? 'unknown',
      questionId: cause?.questionId ?? null,
      journalSeq: cause?.seq ?? this.#head(context),
    })
  }
}
