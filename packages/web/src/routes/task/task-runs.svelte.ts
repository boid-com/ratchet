/** The agent runs of one task (`GET /api/projects/:p/runs?task=`), fetched again when `version()` changes. */
import { type AgentRun, type RunList, RunListSchema } from '@ratchet-ui/shared'
import { readForView } from '../../lib/live/api.ts'
import { runsAsOf } from '../../lib/live/past.svelte.ts'
import { nav } from '../../lib/nav/location.svelte.ts'

export interface TaskRuns {
  readonly runs: AgentRun[]
  readonly triesWithoutRun: RunList['triesWithoutRun']
  readonly problem: string | null
  /** The run of a role in a try (`worker`, `verify`, `coach`), or null. */
  of(attempt: number, purpose: string): AgentRun | null
}

/** Longer than the run index keeps a build (1 s). */
const SETTLE_MS = 1200

export function useTaskRuns(project: () => string, task: () => string, version: () => unknown): TaskRuns {
  let list = $state.raw<RunList>({ runs: [], triesWithoutRun: [] })
  let problem = $state<string | null>(null)
  $effect(() => {
    const p = project()
    const t = task()
    version()
    // In history mode the runs as they were then (lane F).
    const moment = nav.at
    if (p === '' || t === '') return
    const read = () =>
      readForView(
        // The same transcript usage powers the task panel and the conversation header.
        `/api/projects/${encodeURIComponent(p)}/runs?task=${encodeURIComponent(t)}&usage=transcripts`,
        RunListSchema,
        (answer) => {
          list = { ...answer, runs: runsAsOf(answer.runs, moment) }
          problem = null
        },
        (message) => {
          problem = message
        },
      )
    let cancel = read()
    // The index can be one second old. Retire the first request before the second
    // starts so a slow response cannot overwrite a more recent transcript.
    const again = setTimeout(() => {
      cancel()
      cancel = read()
    }, SETTLE_MS)
    return () => {
      clearTimeout(again)
      cancel()
    }
  })
  return {
    get runs() {
      return list.runs
    },
    get triesWithoutRun() {
      return list.triesWithoutRun.filter((entry) => entry.taskId === task())
    },
    get problem() {
      return problem
    },
    of(attempt, purpose) {
      return list.runs.find((run) => run.attempt === attempt && run.purpose === purpose && run.record === null) ?? null
    },
  }
}
