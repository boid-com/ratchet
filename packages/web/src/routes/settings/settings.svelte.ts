/**
 * The Settings page's data (WP G2): `GET /settings`, fetched again when the journal records something that
 * changes it — a setting changed, a cycle started (a pending change is now in force), a try or a cycle
 * ended (the observed distributions grew). No timer.
 */
import { type JournalEvent, type SettingsView, SettingsViewSchema } from '@ratchet-ui/shared'
import { api, errorWords } from '../../lib/live/api.ts'
import { folded, JournalCue } from '../steer/refetch.ts'

/** Journal events after which the settings may read differently. */
export function changesSettings(event: JournalEvent): boolean {
  return (
    (event.type === 'human.action' && event.action === 'config') ||
    event.type === 'tick.start' ||
    event.type === 'tick.end' ||
    event.type === 'attempt.end'
  )
}

type Load<T> = { status: 'loading' } | { status: 'ready'; value: T } | { status: 'error'; problem: string }

export class SettingsData {
  readonly projectId: string
  view = $state<Load<SettingsView>>({ status: 'loading' })
  readonly #cue = new JournalCue(changesSettings)

  constructor(projectId: string) {
    this.projectId = projectId
  }

  /** Fetch the settings; calls that arrive meanwhile are folded into one more fetch. */
  readonly load = folded(async () => {
    try {
      const path = `/api/projects/${encodeURIComponent(this.projectId)}/settings`
      this.view = { status: 'ready', value: await api.get(path, SettingsViewSchema) }
    } catch (error) {
      // Keep showing what was read last; say so only when there is nothing to show.
      if (this.view.status !== 'ready') this.view = { status: 'error', problem: errorWords(error) }
    }
  })

  /** Look at the journal as it grows. */
  observe(events: readonly JournalEvent[]): void {
    if (this.#cue.look(events)) void this.load()
  }
}
