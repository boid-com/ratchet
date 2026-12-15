/**
 * The client side of the `task` topic (lane A's core module): the full task, its tries and its questions,
 * a snapshot and then changes of single entities (`task`, `attempt` by number, `question` by id).
 */
import {
  type Attempt,
  AttemptSchema,
  type Change,
  parse,
  type QuestionDetail,
  QuestionDetailSchema,
  type Task,
  TaskSchema,
  type TaskView,
  TaskViewSchema,
} from '@ratchet-ui/shared'
import { type FrameTarget, type LiveClient, live } from '../../lib/live/client.svelte.ts'
import { pastTask } from '../../lib/live/past.svelte.ts'
import { nav } from '../../lib/nav/location.svelte.ts'

export class TaskStore implements FrameTarget {
  rev = -1
  view = $state.raw<TaskView | null>(null)
  error = $state<string | null>(null)
  /** Why the topic ended (the task no longer exists), or null. */
  ended = $state<string | null>(null)

  applySnapshot(rev: number, data: unknown): boolean {
    const view = parse(TaskViewSchema, data)
    if (view === null) {
      this.error = 'The server sent a task this page cannot read.'
      return false
    }
    this.view = view
    this.rev = rev
    this.error = null
    return true
  }

  applyDelta(rev: number, changes: Change[]): 'applied' | 'duplicate' | 'gap' | 'invalid' {
    const view = this.view
    if (view === null) return 'gap'
    if (rev <= this.rev) return 'duplicate'
    let task: Task = view.task
    const attempts = new Map<number, Attempt>(view.attempts.map((attempt) => [attempt.n, attempt]))
    const questions = new Map<string, QuestionDetail>(view.questions.map((question) => [question.id, question]))
    for (const change of changes) {
      if (change.entity === 'task' && change.op === 'upsert') {
        const value = parse(TaskSchema, change.value)
        if (value === null) return 'invalid'
        task = value
      } else if (change.entity === 'attempt') {
        if (change.op === 'delete') attempts.delete(Number(change.id))
        else {
          const value = parse(AttemptSchema, change.value)
          if (value === null) return 'invalid'
          attempts.set(value.n, value)
        }
      } else if (change.entity === 'question') {
        if (change.op === 'delete') questions.delete(change.id)
        else {
          const value = parse(QuestionDetailSchema, change.value)
          if (value === null) return 'invalid'
          questions.set(value.id, value)
        }
      }
    }
    this.view = {
      task,
      attempts: [...attempts.values()].sort((a, b) => a.n - b.n),
      questions: [...questions.values()],
    }
    this.rev = rev
    return 'applied'
  }

  fail(message: string): void {
    this.error = message
  }

  end(reason: string): void {
    this.ended = reason
  }
}

/**
 * Hold the `task` topic while the calling component lives; follows changing ids. In history mode (`?at=`)
 * the task as it was then, read once (lane F, `past.svelte.ts`).
 */
export function useTask(
  project: () => string | null,
  taskId: () => string | null,
  client: () => LiveClient = () => live,
  at: () => string | null = () => nav.at,
): { readonly current: TaskStore | null } {
  let store = $state.raw<TaskStore | null>(null)
  $effect.pre(() => {
    const p = project()
    const task = taskId()
    const moment = at()
    if (p === null || task === null) {
      store = null
      return
    }
    if (moment !== null) {
      const past = new TaskStore()
      const controller = new AbortController()
      pastTask(p, task, moment, past, controller.signal)
      store = past
      return () => controller.abort()
    }
    const handle = client().topic({ k: 'task', p, task }, () => new TaskStore())
    store = handle.store
    return () => handle.release()
  })
  return {
    get current() {
      return store
    },
  }
}
