import { type CommandTarget, DIRECTIVE_KINDS, DIRECTIVE_WORDS, type DirectiveKind } from '@ratchet-ui/shared'
import type { RatchetProject } from '../ratchet/cli.ts'
import type { StateProbe } from './probe.ts'
import type { CommandRow } from './store.ts'

export type Lane = 'lock' | 'free'
type Enqueued = Pick<CommandRow, 'seq' | 'id' | 'lock' | 'targets' | 'waitingFor'>

/**
 * The store returns pending rows in ascending sequence order. A command that
 * skips the project lock must still wait behind earlier decisions on the
 * same question or task. Index those decisions as we walk the queue, keeping
 * the earliest blocker even when a command names several targets.
 */
export function nextCommand<T extends Enqueued>(
  pending: readonly T[],
  lane: Lane,
  waiting: (row: T, blocker: string) => void,
): T | null {
  if (lane === 'lock') return pending.find((row) => row.lock === 'lock') ?? null
  const first = new Map<string, T>()
  for (const row of pending) {
    let blocker: T | undefined
    for (const target of row.targets) {
      if ((target.kind !== 'task' && target.kind !== 'question') || target.id === null) continue
      const key = `${target.kind}:${target.id}`
      const earlier = first.get(key)
      if (row.lock === 'lock') {
        if (!earlier) first.set(key, row)
      } else if (earlier && (!blocker || earlier.seq < blocker.seq)) {
        blocker = earlier
      }
    }
    if (row.lock === 'lock') continue
    if (!blocker) return row
    if (row.waitingFor?.kind !== 'command' || row.waitingFor.commandId !== blocker.id) waiting(row, blocker.id)
  }
  return null
}

const isDirectiveKind = (id: string | null): id is DirectiveKind => (DIRECTIVE_KINDS as readonly unknown[]).includes(id)
/** Targets whose revision the queue compares with what the user saw before it runs a command (NOW-3). */
const STALE_KINDS: ReadonlySet<CommandTarget['kind']> = new Set(['task', 'question', 'directives', 'goal'])

/** The first target whose revision differs from what the user saw, or that is a closed question. */
export async function staleTarget(probe: StateProbe, project: RatchetProject, row: CommandRow): Promise<string | null> {
  for (const target of row.targets) {
    if (target.id === null || !STALE_KINDS.has(target.kind)) continue
    const key = `${target.kind}:${target.id}`
    const seen = row.seen[key]
    // An answer needs its question open, unless the user saw a product question answered and changes it.
    const mustBeOpen =
      target.kind === 'question' &&
      (row.action === 'question.answer' || (row.action === 'discovery.answer' && (seen ?? 'open') === 'open'))
    if (seen === undefined && !mustBeOpen) continue
    const now = await probe.revision(project, target)
    if (mustBeOpen && now !== null && now !== 'open') return `question ${target.id}`
    if (seen !== undefined && now !== seen) {
      if (target.kind === 'goal') return 'the goal'
      return target.kind === 'directives' && isDirectiveKind(target.id)
        ? `the ${DIRECTIVE_WORDS[target.id].toLowerCase()}`
        : `${target.kind} ${target.id}`
    }
  }
  return null
}
