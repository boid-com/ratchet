/**
 * Guidance to one task in the browser (WP C7; PRODUCT GDN-1…3): the messages with their life from lane D's
 * guidance service (`GET /api/projects/:p/guidance?task=`), the check of a draft (`check: true`: what Ratchet
 * would refuse, where, and whether a running worker reads it now), and sending. Live without a timer: the
 * list is fetched again when the journal records something about this task's guidance or a try.
 */
import {
  type ActionSpec,
  type AttemptSummary,
  type Guidance,
  GuidanceSchema,
  type JournalEvent,
  type TaskStatus,
} from '@ratchet-ui/shared'
import * as v from 'valibot'
import { api, errorWords } from '../../../lib/live/api.ts'
import { folded, JournalCue } from '../../steer/refetch.ts'

const ListSchema = v.object({ guidance: v.array(GuidanceSchema) })

/** Journal events after which a task's guidance may read differently. */
export function changesGuidance(taskId: string): (event: JournalEvent) => boolean {
  return (event) =>
    event.taskId === taskId &&
    (event.type === 'task.told' ||
      event.type === 'guidance.delivered' ||
      event.type === 'guidance.briefed' ||
      event.type === 'guidance.cleared' ||
      event.type === 'attempt.start' ||
      event.type === 'attempt.end' ||
      (event.type === 'human.action' && event.action === 'task.tell'))
}

type Load<T> = { status: 'loading' } | { status: 'ready'; value: T } | { status: 'error'; problem: string }

/** What a composer needs: the check of a draft and sending it (to a task, the planner or the manager). */
export interface GuidanceSender {
  check(text: string): Promise<Guidance>
  send(text: string): Promise<Guidance>
}

export class TaskGuidance implements GuidanceSender {
  readonly projectId: string
  readonly taskId: string
  list = $state<Load<Guidance[]>>({ status: 'loading' })
  readonly #cue: JournalCue

  constructor(projectId: string, taskId: string) {
    this.projectId = projectId
    this.taskId = taskId
    this.#cue = new JournalCue(changesGuidance(taskId))
  }

  get #path(): string {
    return `/api/projects/${encodeURIComponent(this.projectId)}/guidance`
  }

  /** Fetch the task's messages, oldest first; calls that arrive meanwhile fold into one more fetch. */
  readonly load = folded(async () => {
    try {
      const answer = await api.get(`${this.#path}?task=${encodeURIComponent(this.taskId)}`, ListSchema)
      this.list = { status: 'ready', value: answer.guidance }
    } catch (error) {
      if (this.list.status !== 'ready') this.list = { status: 'error', problem: errorWords(error) }
    }
  })

  /** What sending `text` would do; nothing is stored or sent. */
  check(text: string): Promise<Guidance> {
    return api.post(this.#path, { target: { kind: 'task', taskId: this.taskId }, text, check: true }, GuidanceSchema)
  }

  /** Send `text` to the task; the answer is the stored message (queued). */
  async send(text: string): Promise<Guidance> {
    const sent = await api.post(this.#path, { target: { kind: 'task', taskId: this.taskId }, text }, GuidanceSchema)
    void this.load()
    return sent
  }

  observe(events: readonly JournalEvent[]): void {
    if (this.#cue.look(events)) void this.load()
  }
}

/** Statuses after which nothing reaches the task any more (Ratchet's `task tell` refuses them). */
const FINAL: readonly TaskStatus[] = ['accepted', 'merged', 'satisfied', 'superseded', 'rejected']

export function finished(status: TaskStatus): boolean {
  return FINAL.includes(status)
}

/**
 * Whether the task page shows the guidance panel: when there are messages, a composer, or the way to guide a
 * project whose Ratchet cannot take a message for one task. An observe-only project without messages, and a
 * finished task without any, show nothing.
 */
export function showsGuidance(messages: number, tell: ActionSpec | undefined, done: boolean): boolean {
  if (messages > 0) return true
  return !done && (tell?.available === true || tell?.unavailableReason === 'missing-capability')
}

/**
 * Where a message sent now goes (GDN-1), said before sending: to the running worker at its next step when it
 * can receive messages (`live`, from the check), else into the brief of the next try.
 */
export function destination(
  attempts: readonly AttemptSummary[],
  live: boolean | null,
): {
  kind: 'step' | 'brief'
  text: string
} {
  const running = attempts.find((attempt) => attempt.running)
  const last = Math.max(0, ...attempts.map((attempt) => attempt.n))
  if (running !== undefined && live === true)
    return { kind: 'step', text: `The worker on try ${running.n} reads it at its next step.` }
  if (running !== undefined)
    return {
      kind: 'brief',
      text: `This worker cannot read messages during attempt ${running.n}. Your guidance goes into the brief for attempt ${running.n + 1}.`,
    }
  return { kind: 'brief', text: `It goes into the brief of the next try (try ${last + 1}).` }
}
