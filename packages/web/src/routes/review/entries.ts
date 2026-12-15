/**
 * The review timeline in words (REV-1, REV-4, REV-7): what each move of the finished-work branch added,
 * the state of the full suite on it, which tasks an acknowledgement from an entry covers, and the tasks
 * between two entries.
 */
import type { IntegrationEntry, SuiteState, TaskNode, WorkGraph } from '@ratchet-ui/shared'
import { showTaskId } from '../../lib/format/task-id.ts'
import type { Tone } from '../../lib/ui/tone.ts'

export interface EntryWords {
  /** What was added, in the task's words. */
  title: string
  /** Who and how: "T0070, try 1", "Your main branch, merged in", … */
  detail: string
  glyph: string
}

const short = (sha: string | null) => (sha ? sha.slice(0, 8) : '')

export function taskTitles(graph: WorkGraph | null): Map<string, TaskNode> {
  const map = new Map<string, TaskNode>()
  for (const node of graph?.nodes ?? []) if (node.kind === 'task') map.set(node.taskId, node)
  return map
}

export function entryWords(entry: IntegrationEntry, tasks: ReadonlyMap<string, TaskNode>): EntryWords {
  switch (entry.kind) {
    case 'accept': {
      const title = entry.title ?? tasks.get(entry.taskId ?? '')?.title ?? entry.taskId ?? 'A task'
      const replay = entry.replayed ? ', fitted onto newer work' : ''
      return {
        title,
        detail:
          entry.taskId && !showTaskId(entry.taskId, title)
            ? `${entry.attempt ? `Try ${entry.attempt}` : 'Accepted'}${replay}`
            : `${entry.taskId ?? 'task'}${entry.attempt ? `, try ${entry.attempt}` : ''}${replay}`,
        glyph: '◆',
      }
    }
    case 'sync':
      return { title: 'Your main branch, merged in', detail: `main at ${short(entry.main)}`, glyph: '⇄' }
    case 'test-fix':
      return {
        title: `Tests of ${entry.taskId ?? 'a task'} repaired`,
        detail: `an approved repair of its protected tests${entry.fix !== null ? ` (fix ${entry.fix})` : ''}`,
        glyph: '✎',
      }
    case 'revert': {
      const list = entry.reverted.join(', ') || 'work'
      return {
        title: `Taken back out: ${list}`,
        detail: `the full suite failed${entry.batch !== null ? ` (run ${entry.batch})` : ''}${entry.culprit ? `; it started failing with ${entry.culprit}` : ''}`,
        glyph: '↺',
      }
    }
    case 'outside':
      return { title: outsideTitle(entry), detail: `no task made · ${takenBy(entry)}, unchecked`, glyph: '⚠' }
  }
}

/** Work no task made, by what it is: its one commit's subject, or how many commits. */
function outsideTitle(entry: IntegrationEntry): string {
  const commits = entry.outside?.commits ?? []
  const [only] = commits
  if (commits.length === 1 && only) return only.subject ?? `Commit ${short(only.commit)}`
  return `${commits.length} commits no task made`
}

/** How work no task made came onto the branch: `ratchet trust` took it as it was. */
function takenBy(entry: IntegrationEntry): string {
  const by = entry.outside?.by ?? 'unknown'
  return by === 'trust' ? 'taken as it is by ratchet trust' : `taken as it is (${by})`
}

/**
 * The version a failing suite run found failing first (`suite.since`), when it is an earlier one than `entry`:
 * the entry that brought it, and that version in words. Null when the run named none, or named this one.
 */
export function failingSince(
  entry: IntegrationEntry,
  entries: readonly IntegrationEntry[],
): { entry: IntegrationEntry | null; commit: string; words: string } | null {
  const since = entry.suite.state === 'failed' ? entry.suite.since : null
  if (since === null || since === entry.to) return null
  const source = entries.find((e) => e.to === since || (e.outside?.commits.some((c) => c.commit === since) ?? false))
  if (source === undefined) return { entry: null, commit: since, words: short(since) }
  if (source.kind === 'outside') {
    const one = source.outside?.commits.find((c) => c.commit === since)
    const what = one?.subject ? `: “${one.subject}”` : ''
    return { entry: source, commit: since, words: `${short(since)}, work no task made${what}` }
  }
  const who = source.kind === 'accept' && source.taskId ? `, ${source.taskId}` : ''
  return { entry: source, commit: since, words: `${short(since)}${who}` }
}

/** Since which version a failure holds, as a sentence to follow "The full test suite failed." */
function failedSince(entry: IntegrationEntry, entries: readonly IntegrationEntry[]): string {
  if (entry.suite.state !== 'failed' || entry.suite.since === null) return ''
  if (entry.suite.since === entry.to) return ' It is the first version that fails.'
  const earlier = failingSince(entry, entries)
  return earlier ? ` It fails since an earlier version, ${earlier.words}, which this one contains.` : ''
}

export interface SuiteWords {
  tone: Tone
  label: string
  words: string
}

/**
 * The suite state of an entry in words, saying when it ran on a later version rather than this one, and, for a
 * failure, since which version it fails when that is an earlier one (`entries`: the timeline it is on).
 */
export function suiteWords(entry: IntegrationEntry, entries: readonly IntegrationEntry[] = []): SuiteWords {
  const later = !entry.suite.byTry && entry.suite.on !== null && entry.suite.on !== entry.to
  const where = entry.suite.byTry
    ? ' in its try’s own check, before the work joined'
    : later
      ? ` on a later version (${short(entry.suite.on)})`
      : ''
  const table: Record<SuiteState, SuiteWords> = {
    passed: {
      tone: 'ok',
      label: 'Suite passed',
      words: `The full test suite passed${where}.${
        entry.suite.failedBefore
          ? ` It had failed${entry.suite.failedBefore.batch !== null ? ` in run ${entry.suite.failedBefore.batch}` : ''} before that.`
          : ''
      }`,
    },
    failed: {
      tone: 'bad',
      label: 'Suite failed',
      words: `The full test suite failed${where}.${failedSince(entry, entries)}`,
    },
    'not-run': {
      tone: 'wait',
      label: 'Suite not run yet',
      words: 'The full test suite has not run on this version yet.',
    },
    undetermined: {
      tone: 'warn',
      label: 'Suite unclear',
      words: `The full test suite could not be run to a result${where}.`,
    },
    none: {
      tone: 'mute',
      label: 'No full suite',
      words: 'This project has no full test suite: only each task’s own check ran.',
    },
  }
  return table[entry.suite.state]
}

/** The suite state of an acknowledged task, in a few words. */
export const SUITE_SHORT: Readonly<Record<SuiteState, string>> = {
  passed: 'suite passed',
  failed: 'suite failed',
  'not-run': 'suite not run yet',
  undetermined: 'suite unclear',
  none: 'no full suite',
}

export interface AckTarget {
  taskId: string
  title: string
  suite: SuiteState
  suiteOn: string | null
}

/**
 * What acknowledging from entry `index` covers (REV-7): the tasks finished up to this version that still
 * wait for a look (status `accepted`) and were not taken back out, each with the suite state of its entry.
 */
export function ackTargets(
  entries: readonly IntegrationEntry[],
  index: number,
  tasks: ReadonlyMap<string, TaskNode>,
): AckTarget[] {
  const out: AckTarget[] = []
  const seen = new Set<string>()
  for (let i = Math.min(index, entries.length - 1); i >= 0; i--) {
    const entry = entries[i] as IntegrationEntry
    if (entry.kind !== 'accept' || entry.taskId === null || entry.takenOut !== null || seen.has(entry.taskId)) continue
    seen.add(entry.taskId)
    const task = tasks.get(entry.taskId)
    if (task?.status !== 'accepted') continue
    out.push({ taskId: entry.taskId, title: task.title, suite: entry.suite.state, suiteOn: entry.suite.on })
  }
  return out.reverse()
}

/** The entries strictly after `a` and up to `b` (in either order): what changed between two versions. */
export function entriesBetween(entries: readonly IntegrationEntry[], a: number, b: number): IntegrationEntry[] {
  const [from, to] = a <= b ? [a, b] : [b, a]
  return entries.slice(from + 1, to + 1)
}
