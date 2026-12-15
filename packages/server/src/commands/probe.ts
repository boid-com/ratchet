/**
 * What the queue must know about a project's current state before it runs a command:
 *
 * - the revision of a target, to refuse a command whose target changed after the user saw it (NOW-3);
 * - the explicit ids an `{ all: true }` action means at the moment it is queued (ruling 23).
 *
 * The default implementation asks Ratchet's read-only commands; the live index (lane A) can provide a faster
 * one with the same meaning. Revisions: a task's `updatedAt`, a question's `status` (`open` or `resolved`),
 * for Ratchet's own decisions (`discovery:<id>`, ruling 14): `open` or `answered` for a product question, the
 * draft's revision for `discovery:plan`, the preview's hash for an element; and for the standing decisions and
 * the lessons (`directives:<kind>`), the file's `directiveRevision`, read from the file itself (read only):
 * releases before CORE-2 have no `decisions show`.
 */
import { readFile } from 'node:fs/promises'
import type { ActionName, CommandTarget } from '@ratchet-ui/shared'
import type { RatchetCli, RatchetProject } from '../ratchet/cli.ts'
import { stateLayout } from '../ratchet/paths.ts'
import { directiveRevision } from '../ratchet/revision.ts'

export interface StateProbe {
  /** The current revision of a task or question; null when it does not exist or cannot be read. */
  revision(project: RatchetProject, target: CommandTarget): Promise<string | null>
  /** The ids an `{ all: true }` form of `action` stands for now. */
  resolveAll(project: RatchetProject, action: ActionName): Promise<string[]>
  /**
   * The journal event that recorded the change made by request `id` (CORE-1 `--request`), null when the
   * journal has none, or `unknown` when the journal cannot be read this way (no CORE-7 `journal` command).
   */
  findRequest(project: RatchetProject, id: string): Promise<Record<string, unknown> | null | 'unknown'>
  /**
   * The record of request `id` in Ratchet's inbox (FL-1, `ratchet command show`, no lock); null when Ratchet has
   * none (it was never queued there).
   */
  request(project: RatchetProject, id: string): Promise<InboxRequest | null>
}

/** A request in Ratchet's inbox as `ratchet command show --json` gives it (FLOW.md F1.5), the fields used here. */
export interface InboxRequest {
  /** `interrupted`: its application was cut short (a crash, or the command ended halted): it may be partly applied. */
  state: 'queued' | 'deferred' | 'applying' | 'applied' | 'refused' | 'interrupted'
  reason: string | null
  queuedAt: string | null
  /** Once settled: the command's own exit code and output. */
  outcome: { code: number; stdout: string; stderr: string } | null
}

/**
 * Journal events about a request's life in Ratchet's inbox (FL-1) that name it without saying the command made its
 * change: queued and deferred say nothing yet, refused says it did not.
 */
const NOT_A_CHANGE = new Set(['command.queued', 'command.deferred', 'command.refused'])
const INBOX_STATES = new Set(['queued', 'deferred', 'applying', 'applied', 'refused', 'interrupted'])

const record = (document: unknown): Record<string, unknown> =>
  document !== null && typeof document === 'object' ? (document as Record<string, unknown>) : {}

/** A file's bytes, or null when it does not exist. */
async function readOrNull(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** The prefix Ratchet gives the ids of its own decisions for the user (`attention.userDecisions`). */
const DECISION = 'discovery:'

/** The revision of one of Ratchet's own decisions in `discovery show --json`; null when there is none. */
export function decisionRevision(view: unknown, id: string): string | null {
  const { revision, questions, elements } = record(view)
  if (id === 'plan') return typeof revision === 'string' ? revision : null
  const named = (list: unknown) => (Array.isArray(list) ? list.map(record).find((item) => item.id === id) : undefined)
  const question = named(questions)
  if (question !== undefined) return question.answer ? 'answered' : 'open'
  const presentation = named(elements)?.presentation
  return typeof presentation === 'string' ? presentation : null
}

const ids = (document: unknown): string[] => {
  const list = record(document).tasks
  return Array.isArray(list) ? list.map((item) => String(record(item).id)).filter((id) => id !== 'undefined') : []
}

export function cliProbe(cli: (project: RatchetProject) => RatchetCli): StateProbe {
  return {
    async revision(project, target) {
      if (target.id === null) return null
      if (target.kind === 'task') {
        const run = await cli(project).run(project, { command: ['task', 'show'], positionals: [target.id] })
        const updatedAt = record(run.document).updatedAt
        return run.outcome === 'ok' && typeof updatedAt === 'string' ? updatedAt : null
      }
      if (target.kind === 'question' && target.id.startsWith(DECISION)) {
        const run = await cli(project).run(project, { command: ['discovery', 'show'] })
        return run.outcome === 'ok' ? decisionRevision(run.document, target.id.slice(DECISION.length)) : null
      }
      if (target.kind === 'question') {
        const run = await cli(project).run(project, { command: ['escalations'], positionals: [target.id] })
        const status = record(run.document).status
        return run.outcome === 'ok' && typeof status === 'string' ? status : null
      }
      if (target.kind === 'directives' && (target.id === 'decisions' || target.id === 'lessons')) {
        return directiveRevision(await readOrNull(stateLayout(project.stateDir)[target.id]))
      }
      if (target.kind === 'goal') return directiveRevision(await readOrNull(stateLayout(project.stateDir).goal))
      return null
    },
    async resolveAll(project, action) {
      if (action === 'task.approve') {
        const run = await cli(project).run(project, { command: ['task', 'list'], options: { status: ['proposed'] } })
        return ids(run.document)
      }
      if (action === 'review.acknowledge') {
        const run = await cli(project).run(project, { command: ['review', 'list'] })
        return ids(run.document)
      }
      throw new TypeError(`${action} has no "all" form`)
    },
    async findRequest(project, id) {
      let since = 0
      for (;;) {
        const run = await cli(project).run(project, { command: ['journal'], options: { since, limit: 5000 } })
        const page = record(run.document)
        if (run.outcome !== 'ok' || !Array.isArray(page.events)) return 'unknown'
        const found = (page.events as unknown[])
          .map(record)
          .find((event) => event.request === id && !NOT_A_CHANGE.has(String(event.type)))
        if (found !== undefined) return found
        if (typeof page.next !== 'number') return null
        since = page.next
      }
    },
    async request(project, id) {
      const run = await cli(project).run(project, { command: ['command', 'show'], positionals: [id] })
      const found = record(run.document)
      if (run.outcome !== 'ok' || typeof found.state !== 'string' || !INBOX_STATES.has(found.state)) return null
      const outcome = record(found.outcome)
      return {
        state: found.state as InboxRequest['state'],
        reason: typeof found.reason === 'string' ? found.reason : null,
        queuedAt: typeof found.queuedAt === 'string' ? found.queuedAt : null,
        outcome:
          typeof outcome.code === 'number'
            ? { code: outcome.code, stdout: String(outcome.stdout ?? ''), stderr: String(outcome.stderr ?? '') }
            : null,
      }
    },
  }
}
