/**
 * The Steer page's data (WP G1): both directives and the notes from `GET /directives`, the versions of each
 * directive, and the text of any version asked for. Live without a timer: the page passes in the journal's
 * new events, and a change Ratchet recorded (a directive set, a lesson added, an answer's ruling, a note)
 * fetches again. The texts are small, so a fetch is cheaper than a socket topic of its own.
 */
import {
  type DirectiveKind,
  type DirectiveVersions,
  DirectiveVersionsSchema,
  DirectiveVersionTextSchema,
  type JournalEvent,
  type SteerSnapshot,
  SteerSnapshotSchema,
} from '@ratchet-ui/shared'
import { untrack } from 'svelte'
import { SvelteMap } from 'svelte/reactivity'
import { api, errorWords } from '../../lib/live/api.ts'
import { folded, JournalCue } from './refetch.ts'

/** Journal events after which the directives or the notes may read differently. */
export function changesSteer(event: JournalEvent): boolean {
  return (
    event.type === 'decisions.changed' ||
    event.type === 'lessons.changed' ||
    event.type === 'note.added' ||
    (event.type === 'human.action' &&
      (event.action === 'decide' ||
        event.action === 'trust' ||
        event.action === 'goal.set' ||
        event.action === 'goal.approve'))
  )
}

type Load<T> = { status: 'loading' } | { status: 'ready'; value: T } | { status: 'error'; problem: string }

export class SteerData {
  readonly projectId: string
  snapshot = $state<Load<SteerSnapshot>>({ status: 'loading' })
  readonly versions = new SvelteMap<DirectiveKind, Load<DirectiveVersions>>()
  /** Version texts by `<kind>:<n>`; a version never changes once stored. */
  readonly texts = new SvelteMap<string, Load<string>>()
  readonly #cue = new JournalCue(changesSteer)

  constructor(projectId: string) {
    this.projectId = projectId
  }

  get #base(): string {
    return `/api/projects/${encodeURIComponent(this.projectId)}/directives`
  }

  /** Fetch both directives and the notes; calls that arrive meanwhile are folded into one more fetch. */
  readonly load = folded(async () => {
    try {
      const value = await api.get(this.#base, SteerSnapshotSchema)
      const before = this.snapshot.status === 'ready' ? this.snapshot.value : null
      this.snapshot = { status: 'ready', value }
      for (const kind of ['decisions', 'lessons'] as const) {
        if (before !== null && before[kind].version !== value[kind].version && this.versions.has(kind))
          void this.loadVersions(kind)
      }
    } catch (error) {
      // Keep showing what was read last; say so only when there is nothing to show.
      if (this.snapshot.status !== 'ready') this.snapshot = { status: 'error', problem: errorWords(error) }
    }
  })

  async loadVersions(kind: DirectiveKind): Promise<void> {
    if (!untrack(() => this.versions.has(kind))) this.versions.set(kind, { status: 'loading' })
    try {
      this.versions.set(kind, {
        status: 'ready',
        value: await api.get(`${this.#base}/${kind}/versions`, DirectiveVersionsSchema),
      })
    } catch (error) {
      if (untrack(() => this.versions.get(kind))?.status !== 'ready')
        this.versions.set(kind, { status: 'error', problem: errorWords(error) })
    }
  }

  /** The text of one version, fetched once (again only after a failure). */
  async loadText(kind: DirectiveKind, n: number): Promise<void> {
    const key = `${kind}:${n}`
    const known = untrack(() => this.texts.get(key))
    if (known !== undefined && known.status !== 'error') return
    this.texts.set(key, { status: 'loading' })
    try {
      const answer = await api.get(`${this.#base}/${kind}/versions/${n}`, DirectiveVersionTextSchema)
      this.texts.set(key, { status: 'ready', value: answer.text })
    } catch (error) {
      this.texts.set(key, { status: 'error', problem: errorWords(error) })
    }
  }

  text(kind: DirectiveKind, n: number): Load<string> | undefined {
    return this.texts.get(`${kind}:${n}`)
  }

  /** Look at the journal as it grows: fetch again when a new event may have changed this page. */
  observe(events: readonly JournalEvent[]): void {
    if (this.#cue.look(events)) void this.load()
  }
}

/**
 * Unsaved edits by project and directive (`<project>:<kind>`): they survive going to another page and
 * coming back, not a reload. `base` is the saved text the edit started from, `baseRevision` its file revision.
 */
export const drafts = new Map<string, { draft: string; base: string; baseRevision: string }>()
