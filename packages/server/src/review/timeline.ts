/**
 * The integration timeline (PRODUCT REV-1, ARCHITECTURE §15): one entry per move of the finished-work
 * branch, taken from the journal's hops, never from walking git history (a first-parent walk misses
 * accepted commits behind sync merges).
 *
 * Hops: `integrate.result` (a task's work joined), `sync.result` with `result: "advanced"` (main merged
 * in), `batch.result` carrying `revert` (a full-suite run took work back out), and `integration.accepted`
 * (work no task made taken as it is, by `ratchet trust`; a sync's fast-forward journals one too, and is the
 * sync's entry). The suite state of each entry is the first full-suite evidence that covers it, preferring a
 * run on its own commit (`batch.result.measured`), then a later run whose tip still contains it; a failure
 * keeps the first version the run found failing (`batch.result.commit`), so a task is not read as the cause
 * of a failure that came with earlier work.
 */
import type { IntegrationEntry, SuiteState, Timeline } from '@ratchet-ui/shared'
import type { ReadonlyGit } from '../git/readonly.ts'

/** A journal event as read from `journal.jsonl` (fields beyond these are ignored). */
export interface TimelineEvent {
  seq: number
  ts: string
  type: string
  [field: string]: unknown
}

export interface TimelineTask {
  id: string
  title?: string
}

export interface TimelineInput {
  /** Journal events, any order; only the hop and suite events are used. */
  events: readonly TimelineEvent[]
  tasks?: readonly TimelineTask[]
  /** `state.json` → `integration`. */
  tip?: string | null
  /** Previews bound to each commit. */
  previewCounts?: ReadonlyMap<string, number>
  /** The project's full test suite (`project.regression`). Unknown: judged from the journal alone. */
  suite?: SuiteSetup
  /** For `every-attempt`: the suite step of each try's gate receipt, by `task/attempt`. */
  tryRuns?: ReadonlyMap<string, TryRun>
}

export interface SuiteSetup {
  /** `project.regression.cmd` is set: there is a full test suite. */
  configured: boolean
  /** `project.regression.schedule`: inside every try's check, or in batches on the finished work. */
  schedule: 'every-attempt' | 'batched'
}

/** The `regression` step of a try's gate receipt (`evidence/<task>/<n>/gate.json`). */
export interface TryRun {
  /** `pass`, `fail`, `skipped`, `deferred` or another step state. */
  state: string
  /** The try's version the gate ran on (`candidate`). */
  on: string | null
  at: string | null
}

const NOT_RUN: IntegrationEntry['suite'] = {
  state: 'not-run',
  on: null,
  batch: null,
  at: null,
  failedBefore: null,
  byTry: false,
  since: null,
}

const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
const commit = (value: unknown): string | null => (typeof value === 'string' && COMMIT_ID.test(value) ? value : null)
const integer = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/** Turn the journal's hop events into entries, oldest first, each hop once. */
function hops(events: readonly TimelineEvent[], titles: ReadonlyMap<string, string>): IntegrationEntry[] {
  const entries: IntegrationEntry[] = []
  const seen = new Set<string>()
  const base = (
    event: TimelineEvent,
    kind: IntegrationEntry['kind'],
    from: string | null,
    to: string,
  ): IntegrationEntry => ({
    seq: event.seq,
    at: event.ts,
    kind,
    from,
    to,
    taskId: null,
    attempt: null,
    title: null,
    replayed: false,
    main: null,
    batch: null,
    reverted: [],
    culprit: null,
    takenOut: null,
    suite: NOT_RUN,
    fix: null,
    outside: null,
    changed: null,
    previews: 0,
  })
  /** The branch as the previous move left it: a revert and a test fix are built on it. */
  const previous = () => entries.at(-1)?.to ?? null
  for (const event of events) {
    let entry: IntegrationEntry | null = null
    if (event.type === 'integrate.result') {
      const to = commit(event.to)
      if (!to) continue
      const taskId = text(event.taskId)
      const attempt = integer(event.attempt)
      entry = {
        ...base(event, 'accept', commit(event.from), to),
        taskId,
        attempt: attempt !== null && attempt >= 1 ? attempt : null,
        title: taskId === null ? null : (titles.get(taskId) ?? null),
        replayed: event.replayed === true,
      }
    } else if (event.type === 'sync.result' && event.result === 'advanced') {
      const to = commit(event.to)
      if (!to) continue
      entry = { ...base(event, 'sync', commit(event.from), to), main: commit(event.main) }
    } else if (event.type === 'testfix.applied') {
      // A repaired test moves the branch too (`testfix.mjs`); `commit: null` means it moved nothing.
      const to = commit(event.commit)
      if (!to) continue
      const fix = integer(event.n)
      entry = { ...base(event, 'test-fix', previous(), to), taskId: text(event.taskId), fix }
    } else if (event.type === 'integration.accepted') {
      const to = commit(event.to)
      if (!to) continue
      const commits = Array.isArray(event.commits) ? event.commits.map(commit).filter((c) => c !== null) : []
      entry = {
        ...base(event, 'outside', commit(event.from), to),
        outside: {
          by: text(event.by) ?? 'unknown',
          commits: (commits.length > 0 ? commits : [to]).map((c) => ({ commit: c, subject: null, author: null })),
        },
      }
    } else if (event.type === 'batch.result' && commit(event.revert)) {
      const to = commit(event.revert) as string
      // The revert is built on the branch as it was when the run ended, which can be past the run's tip
      // (work accepted meanwhile): its parent is the previous move, not `tip`.
      entry = {
        ...base(event, 'revert', previous() ?? commit(event.tip), to),
        batch: integer(event.n),
        reverted: Array.isArray(event.reverted)
          ? event.reverted.filter((id): id is string => typeof id === 'string')
          : [],
        culprit: text(event.culprit),
      }
    }
    if (!entry) continue
    const key = `${entry.kind}:${entry.from}:${entry.to}`
    if (seen.has(key)) continue // a reconciled hop journaled twice
    seen.add(key)
    entries.push(entry)
  }
  // A sync's fast-forward journals `integration.accepted` beside its `sync.result`: that move is the sync's.
  const synced = new Set(entries.filter((e) => e.kind === 'sync').map((e) => `${e.from}:${e.to}`))
  return entries.filter((e) => e.kind !== 'outside' || !synced.has(`${e.from}:${e.to}`))
}

/** Mark accepts later taken back out by a revert: the latest accept of each reverted task before it. */
function markTakenOut(entries: IntegrationEntry[]): void {
  for (const [index, revert] of entries.entries()) {
    if (revert.kind !== 'revert') continue
    for (const taskId of revert.reverted) {
      for (let i = index - 1; i >= 0; i--) {
        const entry = entries[i] as IntegrationEntry
        if (entry.kind === 'accept' && entry.taskId === taskId && entry.takenOut === null) {
          entry.takenOut = { seq: revert.seq, at: revert.at, batch: revert.batch }
          break
        }
      }
    }
  }
}

/**
 * Suite state per entry. Evidence, in journal order: a batch run's measured commits (exact), its tip
 * (pass or undetermined covers everything up to the tip that is still in; fail covers from the culprit's
 * commit to the tip), a sync (its merge passed the suite before the branch moved) and a revert (its
 * result passed). The first evidence covering an entry decides it; a run on the entry's own commit wins;
 * a later pass with the work still in turns a failure into a pass and keeps the failure as `failedBefore`.
 */
function assignSuite(entries: IntegrationEntry[], events: readonly TimelineEvent[]): void {
  const index = new Map<string, number>()
  entries.forEach((entry, i) => {
    index.set(entry.to, i)
  })
  // Each commit work no task made brought is a version a run can name (a bisect lands on exactly one).
  entries.forEach((entry, i) => {
    for (const { commit: c } of entry.outside?.commits ?? []) if (!index.has(c)) index.set(c, i)
  })
  // An undetermined run decides nothing for good: later evidence may still pass or fail the entry.
  const exact = new Set<number>()
  const decide = (
    i: number,
    state: SuiteState,
    on: string,
    batch: number | null,
    at: string,
    direct: boolean,
    since: string | null = null,
  ) => {
    const entry = entries[i] as IntegrationEntry
    const current = entry.suite
    if (state === 'passed' && current.state === 'failed') {
      // A later run passed with this work still in: it is passing now; the failure stays on record.
      if (direct) exact.add(i)
      entry.suite = {
        state,
        on,
        batch,
        at,
        failedBefore: { batch: current.batch, at: current.at },
        byTry: false,
        since: null,
      }
      return
    }
    const final = current.state === 'passed' || current.state === 'failed'
    if (final && (exact.has(i) || !direct)) return
    if (!direct && exact.has(i) && state === 'undetermined') return
    if (direct) exact.add(i)
    entry.suite = {
      state,
      on,
      batch,
      at,
      failedBefore: current.failedBefore,
      byTry: false,
      since: state === 'failed' ? since : null,
    }
  }
  const upTo = (last: number, state: SuiteState, on: string, batch: number | null, at: string) => {
    for (let i = 0; i <= last; i++) {
      if ((entries[i] as IntegrationEntry).takenOut === null) decide(i, state, on, batch, at, false)
    }
  }
  for (const event of events) {
    if (event.type === 'sync.result' && event.result === 'advanced') {
      const to = commit(event.to)
      const i = to === null ? undefined : index.get(to)
      if (i !== undefined && to !== null) {
        decide(i, 'passed', to, null, event.ts, true)
        upTo(i, 'passed', to, null, event.ts)
      }
      continue
    }
    if (event.type !== 'batch.result') continue
    const n = integer(event.n)
    // The first version a failing run found failing: the cause it names, a task's work or not (`reason`).
    const firstFailing = event.result === 'fail' ? commit(event.commit) : null
    const measured = Array.isArray(event.measured) ? event.measured : []
    for (const m of measured) {
      if (m === null || typeof m !== 'object') continue
      const sha = commit((m as Record<string, unknown>).commit)
      const raw = (m as Record<string, unknown>).state
      const i = sha === null ? undefined : index.get(sha)
      if (i === undefined || sha === null) continue
      const state: SuiteState = raw === 'pass' ? 'passed' : raw === 'fail' ? 'failed' : 'undetermined'
      decide(i, state, sha, n, event.ts, true, firstFailing)
    }
    const tip = commit(event.tip)
    const t = tip === null ? undefined : index.get(tip)
    if (t !== undefined && tip !== null) {
      if (event.result === 'pass') upTo(t, 'passed', tip, n, event.ts)
      else if (event.result === 'undetermined') upTo(t, 'undetermined', tip, n, event.ts)
      else if (event.result === 'fail') {
        // Everything from the culprit's commit to the tip contains the failure; before it, the last green
        // tip passed. Without a known culprit, everything after the last green tip is suspect.
        const culprit = commit(event.commit)
        const green = commit(event.green)
        const c = culprit === null ? undefined : index.get(culprit)
        const g = green === null ? undefined : index.get(green)
        if (g !== undefined && green !== null) upTo(g, 'passed', green, n, event.ts)
        const first = c ?? (g === undefined ? 0 : g + 1)
        for (let i = first; i <= t; i++) decide(i, 'failed', tip, n, event.ts, false, firstFailing)
      }
    }
    // A run that took work back out ends on a version that passed: everything still in up to it passes.
    const revert = commit(event.revert)
    const r = revert === null ? undefined : index.get(revert)
    if (r !== undefined && revert !== null) {
      decide(r, 'passed', revert, n, event.ts, true)
      upTo(r, 'passed', revert, n, event.ts)
    }
  }
}

/**
 * Under `every-attempt` the suite ran inside each try's check, on the try's version, before the work
 * joined: an accepted try's receipt says how it went. Runs on the branch itself may still refine it.
 */
function fromTries(entries: IntegrationEntry[], runs: ReadonlyMap<string, TryRun>): void {
  for (const entry of entries) {
    if (entry.kind !== 'accept' || entry.taskId === null || entry.attempt === null) continue
    const run = runs.get(`${entry.taskId}/${entry.attempt}`)
    if (!run || (run.state !== 'pass' && run.state !== 'fail')) continue
    entry.suite = {
      state: run.state === 'pass' ? 'passed' : 'failed',
      on: commit(run.on),
      batch: null,
      at: run.at,
      failedBefore: null,
      byTry: true,
      since: null,
    }
  }
}

export function buildTimeline(input: TimelineInput): Timeline {
  const ordered = [...input.events].filter((e) => Number.isInteger(e.seq)).sort((a, b) => a.seq - b.seq)
  const titles = new Map<string, string>()
  for (const task of input.tasks ?? []) if (typeof task.title === 'string') titles.set(task.id, task.title)
  const entries = hops(ordered, titles)
  markTakenOut(entries)
  const setup = input.suite
  if (setup && !setup.configured) {
    // No full suite: nothing ran on any version, and a sync or anything else proves nothing about one.
    for (const entry of entries) entry.suite = { ...NOT_RUN, state: 'none' }
  } else {
    if (setup?.schedule === 'every-attempt') fromTries(entries, input.tryRuns ?? new Map())
    assignSuite(entries, ordered)
  }
  if (input.previewCounts) for (const entry of entries) entry.previews = input.previewCounts.get(entry.to) ?? 0
  return { entries, tip: commit(input.tip) }
}

/**
 * Fill the subject and author of each commit work no task made brought (`outside` entries) from read-only git,
 * once per commit for the life of the cache. A commit git cannot read keeps null: not known.
 */
export async function describeOutside(
  entries: IntegrationEntry[],
  git: Pick<ReadonlyGit, 'text'>,
  cache: Map<string, { subject: string | null; author: string | null }> = new Map(),
): Promise<void> {
  for (const entry of entries) {
    for (const item of entry.outside?.commits ?? []) {
      if (!cache.has(item.commit)) {
        const line = await git.text('log', ['-1', '--format=%s%x00%an', item.commit, '--']).catch(() => null)
        const [subject, author] = line === null ? [] : line.trimEnd().split('\0')
        cache.set(item.commit, { subject: subject || null, author: author || null })
      }
      Object.assign(item, cache.get(item.commit))
    }
  }
}

/** Parse `git diff --shortstat`: " 5 files changed, 102 insertions(+), 3 deletions(-)" (parts may be absent). */
export function parseShortstat(output: string): { files: number; insertions: number; deletions: number } {
  const number = (pattern: RegExp) => Number(pattern.exec(output)?.[1] ?? 0)
  return {
    files: number(/(\d+) files? changed/),
    insertions: number(/(\d+) insertions?\(\+\)/),
    deletions: number(/(\d+) deletions?\(-\)/),
  }
}

/**
 * Fill each entry's `changed` from read-only git. Commits never change, so results are cached by range
 * for the life of the cache object. An entry whose commits git cannot read keeps `changed: null`.
 */
export async function addChangeStats(
  entries: IntegrationEntry[],
  git: Pick<ReadonlyGit, 'text'>,
  cache: Map<string, IntegrationEntry['changed']> = new Map(),
): Promise<void> {
  for (const entry of entries) {
    if (entry.from === null) continue
    const key = `${entry.from}..${entry.to}`
    if (!cache.has(key)) {
      try {
        cache.set(key, parseShortstat(await git.text('diff', ['--shortstat', entry.from, entry.to])))
      } catch {
        cache.set(key, null)
      }
    }
    entry.changed = cache.get(key) ?? null
  }
}
