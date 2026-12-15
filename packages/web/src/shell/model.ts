/**
 * What the shell shows about the open project and the connection. App.svelte derives it from the live
 * store; the shell components only render it.
 */
import type { LinkState } from '../lib/live/socket.svelte.ts'
import type { Tone } from '../lib/ui/tone.ts'

export type { LinkState }

export interface RunPill {
  tone: Tone
  /** The state in at most three words: "Working", "Idle", "Stopped by you". */
  label: string
  /** The reason in at most three more words: "2 agents", "nothing eligible". */
  detail?: string
  pulse?: boolean
}

export interface ShellProject {
  id: string
  name: string
  /** null until the server has said. */
  mode: 'observe' | 'operate' | null
  run: RunPill | null
  /** Open questions in the "for you" lane. */
  questionsForYou: number
  /** Commands waiting, ours and others'. */
  commandsWaiting: number
}

export interface ShellLink {
  state: LinkState
  /** When the shown data was last known to be current (epoch ms), while offline. */
  staleSince: number | null
}
