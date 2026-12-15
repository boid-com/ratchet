/**
 * What a worker itself wrote about the operator's messages it was given during its try (follow-up item 4):
 * per worker run, from `GET /api/projects/:p/runs/:run/guidance-words`. Quotes, never a verdict: the thread
 * shows them under the message, each linked to its place in the transcript.
 */
import { type GuidanceWords, GuidanceWordsSchema, taskRunId } from '@ratchet-ui/shared'
import { SvelteMap } from 'svelte/reactivity'
import { api } from '../../../lib/live/api.ts'
import { pathOf } from '../../../router.ts'

export type WordsAbout = GuidanceWords['words'][number]

/** The worker run that was given a message during try `attempt` of `taskId`. */
export const workerRun = (taskId: string, attempt: number) => taskRunId(taskId, attempt, 'worker')

export class WorkerWords {
  readonly projectId: string
  readonly #byRun = new SvelteMap<string, GuidanceWords['words']>()

  constructor(projectId: string) {
    this.projectId = projectId
  }

  /** The worker's words about one message, or null while none were read. */
  about(runId: string, guidanceId: string): WordsAbout | null {
    return this.#byRun.get(runId)?.find((words) => words.guidanceId === guidanceId) ?? null
  }

  /** Where one quoted sentence is in the transcript. */
  href(runId: string, eventId: string): string {
    return `${pathOf('p', this.projectId, 'runs', runId)}?event=${encodeURIComponent(eventId)}`
  }

  /**
   * Read a run's words again. A run whose transcript is not there yet (the worker has not started, or a
   * Claude run whose record of the message is written when it ends) keeps what was read before.
   */
  async load(runId: string): Promise<void> {
    const path = `/api/projects/${encodeURIComponent(this.projectId)}/runs/${encodeURIComponent(runId)}/guidance-words`
    try {
      this.#byRun.set(runId, (await api.get(path, GuidanceWordsSchema)).words)
    } catch {
      // Nothing to show yet; the next read (the thread or the try changed) asks again.
    }
  }
}
