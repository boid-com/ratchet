import { execFileSync } from 'node:child_process'
import { TimelineSchema, traceCommit } from '@ratchet-ui/shared'
import * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import { createReadonlyGit } from '../src/git/readonly.ts'
import { buildWorkGraph } from '../src/review/graph.ts'
import { addChangeStats, buildTimeline, parseShortstat, type TimelineEvent } from '../src/review/timeline.ts'

const c = (n: number) => n.toString(16).padStart(40, '0')
let seq = 0
const ev = (type: string, fields: Record<string, unknown>): TimelineEvent => {
  seq += 1
  return { seq, ts: `2026-11-18T10:${String(seq).padStart(2, '0')}:00.000Z`, type, ...fields }
}

describe('integration timeline from the journal (WP E1.3, REV-1)', () => {
  seq = 0
  const events: TimelineEvent[] = [
    ev('tick.start', { tick: 1 }),
    ev('integrate.result', { taskId: 'A', attempt: 1, from: c(1), to: c(2), replayed: false }),
    ev('batch.result', { n: 1, result: 'pass', tip: c(2), measured: [{ commit: c(2), state: 'pass' }], revert: null }),
    ev('sync.result', { result: 'conflict', from: c(2), to: c(2), main: c(90) }), // not a move
    ev('sync.result', { result: 'advanced', from: c(2), to: c(3), main: c(91) }),
    ev('integrate.result', { taskId: 'B', attempt: 2, from: c(3), to: c(4), replayed: false }),
    ev('integrate.result', { taskId: 'C', attempt: 1, from: c(4), to: c(5), replayed: true }),
    ev('integrate.result', { taskId: 'C', attempt: 1, from: c(4), to: c(5), replayed: true }), // journaled twice
    // The suite fails at c(5); bisect finds B's commit; B and C are taken back out.
    ev('batch.result', {
      n: 2,
      result: 'fail',
      tip: c(5),
      green: c(3),
      culprit: 'B',
      commit: c(4),
      reverted: ['B', 'C'],
      revert: c(6),
      measured: [
        { commit: c(5), state: 'fail' },
        { commit: c(3), state: 'pass' },
        { commit: c(4), state: 'fail' },
        { commit: c(6), state: 'pass' },
      ],
    }),
    ev('integrate.result', { taskId: 'D', attempt: 1, from: c(6), to: c(7), replayed: false }),
    ev('batch.result', { n: 3, result: 'undetermined', tip: c(7), measured: [], revert: null }),
    ev('integrate.result', { taskId: 'E', attempt: 3, from: c(7), to: c(8), replayed: false }),
    ev('batch.result', { n: 4, result: 'pass', tip: c(8), measured: [], revert: null }),
    ev('integrate.result', { taskId: 'F', attempt: 1, from: c(8), to: c(9), replayed: false }),
  ]
  const tasks = [
    { id: 'A', title: 'Walk' },
    { id: 'B', title: 'Jump' },
    { id: 'E', title: 'Swim' },
  ]
  // Out of order on purpose: the journal's seq is the order.
  const timeline = buildTimeline({
    events: [...events].reverse(),
    tasks,
    tip: c(9),
    previewCounts: new Map([[c(2), 3]]),
  })
  const e = timeline.entries

  it('is a valid Timeline message', () => {
    expect(v.safeParse(TimelineSchema, timeline).success).toBe(true)
  })

  it('lists each move once, in order, with kind, task and try', () => {
    expect(e.map((x) => [x.kind, x.taskId, x.attempt, x.to])).toEqual([
      ['accept', 'A', 1, c(2)],
      ['sync', null, null, c(3)],
      ['accept', 'B', 2, c(4)],
      ['accept', 'C', 1, c(5)],
      ['revert', null, null, c(6)],
      ['accept', 'D', 1, c(7)],
      ['accept', 'E', 3, c(8)],
      ['accept', 'F', 1, c(9)],
    ])
    expect(e.map((x) => x.seq)).toEqual([...e.map((x) => x.seq)].sort((a, b) => a - b))
    expect(timeline.tip).toBe(c(9))
    expect(e[1]?.main).toBe(c(91))
    expect(e[3]?.replayed).toBe(true)
    expect(e[0]?.title).toBe('Walk')
    expect(e[3]?.title).toBeNull() // a task we do not know is shown by id
    expect(e[0]?.previews).toBe(3)
  })

  it('shows work taken back out, with the batch run, culprit and the accepts it removed', () => {
    expect(e[4]).toMatchObject({ kind: 'revert', from: c(5), batch: 2, reverted: ['B', 'C'], culprit: 'B' })
    expect(e[2]?.takenOut).toEqual({ seq: e[4]?.seq, at: e[4]?.at, batch: 2 })
    expect(e[3]?.takenOut?.batch).toBe(2)
    expect(e[0]?.takenOut).toBeNull()
  })

  it('gives each entry the suite state that covers it, saying which commit it ran on', () => {
    const suite = e.map((x) => [x.suite.state, x.suite.on])
    expect(suite).toEqual([
      ['passed', c(2)], // measured on its own commit
      ['passed', c(3)], // the sync's merge passed before the branch moved
      ['failed', c(4)], // the culprit
      ['failed', c(5)],
      ['passed', c(6)], // the revert passed
      ['passed', c(8)], // undetermined first, then passed on a later tip that contains it
      ['passed', c(8)],
      ['not-run', null],
    ])
    expect(e[0]?.suite.batch).toBe(1)
    expect(e[1]?.suite.batch).toBeNull()
  })

  it('parses git’s short statistics', () => {
    expect(parseShortstat(' 5 files changed, 102 insertions(+), 3 deletions(-)\n')).toEqual({
      files: 5,
      insertions: 102,
      deletions: 3,
    })
    expect(parseShortstat(' 1 file changed, 1 insertion(+)\n')).toEqual({ files: 1, insertions: 1, deletions: 0 })
    expect(parseShortstat('')).toEqual({ files: 0, insertions: 0, deletions: 0 })
  })

  it('adds change statistics once per range and keeps going when git cannot read one', async () => {
    const calls: string[] = []
    const git = {
      text: async (_sub: string, args: readonly string[]) => {
        calls.push(args.join(' '))
        if (args.includes(c(4))) throw new Error('bad object')
        return ' 2 files changed, 5 insertions(+), 1 deletion(-)\n'
      },
    }
    const entries = buildTimeline({ events, tip: c(9) }).entries
    const cache = new Map()
    await addChangeStats(entries, git, cache)
    await addChangeStats(entries, git, cache)
    expect(calls.length).toBe(entries.length)
    expect(entries[0]?.changed).toEqual({ files: 2, insertions: 5, deletions: 1 })
    expect(entries[2]?.changed).toBeNull()
  })
})

describe('integration timeline: test fixes, revert parents, failures that later pass (lane R pass 2, items 2–4)', () => {
  it('lists an applied test fix as a move, builds a revert on the previous move, and lets a later pass supersede a failure', () => {
    let n = 100
    const at = (k: number) => `2026-11-19T01:${String(k).padStart(2, '0')}:00.000Z`
    const e = (type: string, fields: Record<string, unknown>): TimelineEvent => {
      n += 1
      return { seq: n, ts: at(n - 100), type, ...fields }
    }
    const events = [
      e('integrate.result', { taskId: 'A', attempt: 1, from: c(1), to: c(2) }),
      e('testfix.applied', { taskId: 'B', n: 1, commit: c(3), files: ['test/b.mjs'] }),
      e('testfix.applied', { taskId: 'B', n: 2, commit: null }), // applied to nothing: not a move
      e('integrate.result', { taskId: 'B', attempt: 2, from: c(3), to: c(4) }),
      // The run measured tip c(4) and failed on it; meanwhile C was accepted.
      e('integrate.result', { taskId: 'C', attempt: 1, from: c(4), to: c(5) }),
      e('batch.result', {
        n: 7,
        result: 'fail',
        tip: c(4),
        green: c(3),
        culprit: 'B',
        commit: c(4),
        measured: [{ commit: c(4), state: 'fail' }],
        revert: null,
      }),
      // A later run passes on a tip that still holds B: B is passing now, its failure is on record.
      e('integrate.result', { taskId: 'D', attempt: 1, from: c(5), to: c(6) }),
      e('batch.result', { n: 8, result: 'pass', tip: c(6), measured: [], revert: null }),
      // A revert built after another accept landed during its run: its parent is that accept.
      e('integrate.result', { taskId: 'E', attempt: 1, from: c(6), to: c(7) }),
      e('integrate.result', { taskId: 'F', attempt: 1, from: c(7), to: c(8) }),
      e('batch.result', {
        n: 9,
        result: 'fail',
        tip: c(7),
        culprit: 'E',
        commit: c(7),
        reverted: ['E'],
        revert: c(9),
        measured: [],
      }),
    ]
    const timeline = buildTimeline({ events, tip: c(9) })
    const entries = timeline.entries
    expect(entries.map((x) => [x.kind, x.taskId, x.to])).toEqual([
      ['accept', 'A', c(2)],
      ['test-fix', 'B', c(3)],
      ['accept', 'B', c(4)],
      ['accept', 'C', c(5)],
      ['accept', 'D', c(6)],
      ['accept', 'E', c(7)],
      ['accept', 'F', c(8)],
      ['revert', null, c(9)],
    ])
    expect(entries[1]).toMatchObject({ from: c(2), fix: 1 })
    for (let i = 1; i < entries.length; i++) expect(entries[i]?.from, `entry ${i}`).toBe(entries[i - 1]?.to)
    expect(entries[2]?.suite).toMatchObject({ state: 'passed', on: c(6), batch: 8, failedBefore: { batch: 7 } })
    expect(entries[5]?.takenOut?.batch).toBe(9)
    expect(entries[5]?.suite.state).toBe('failed') // taken out: its failure stands
  })
})

describe('the suite state follows how the project runs its suite (lane R pass 3, item 3)', () => {
  let n = 200
  const e = (type: string, fields: Record<string, unknown>): TimelineEvent => {
    n += 1
    return { seq: n, ts: `2026-11-19T02:${String(n - 200).padStart(2, '0')}:00.000Z`, type, ...fields }
  }
  const events = [
    e('integrate.result', { taskId: 'A', attempt: 1, from: c(1), to: c(2) }),
    e('integrate.result', { taskId: 'B', attempt: 2, from: c(2), to: c(3) }),
    e('sync.result', { result: 'advanced', from: c(3), to: c(4), main: c(90) }),
  ]

  it('says there is no full suite when none is configured, whatever a sync did', () => {
    const { entries } = buildTimeline({ events, suite: { configured: false, schedule: 'every-attempt' } })
    expect(entries.map((x) => x.suite.state)).toEqual(['none', 'none', 'none'])
    // Without the setup known, a sync is taken as a passing run (the journal alone cannot tell).
    expect(buildTimeline({ events }).entries[0]?.suite.state).toBe('passed')
  })

  it('takes each try’s own suite run under every-attempt, and says it ran on the try’s version', () => {
    const tryRuns = new Map([
      ['A/1', { state: 'pass', on: c(52), at: '2026-11-19T02:00:30.000Z' }],
      ['B/2', { state: 'skipped', on: c(53), at: null }],
    ])
    const { entries } = buildTimeline({
      events: events.slice(0, 2),
      suite: { configured: true, schedule: 'every-attempt' },
      tryRuns,
    })
    expect(entries[0]?.suite).toEqual({
      state: 'passed',
      on: c(52),
      batch: null,
      at: '2026-11-19T02:00:30.000Z',
      failedBefore: null,
      byTry: true,
      since: null,
    })
    expect(entries[1]?.suite.state).toBe('not-run') // the receipt says the suite did not run
  })
})

describe('integration timeline on a real sandbox (WP E1.3)', () => {
  const sandbox = useSandboxes()

  it('lists the sync, both accepts and the full-suite revert, each once, matching the branch’s reflog', async () => {
    const s = await sandbox({
      config: {
        project: {
          regression: { cmd: 'node test/suite.mjs', schedule: 'batched', batch: { minutes: 0, accepted: 1 } },
        },
      },
    })
    // The human adds a full suite that a correct `mul` breaks, then syncs it into the finished-work branch.
    s.commit({
      'test/suite.mjs':
        "import { mul } from '../src/mul.mjs'\nlet product = null\ntry { product = mul(2, 2) } catch {}\nif (product === 4) { console.error('suite: mul must not be implemented yet'); process.exit(1) }\nconsole.log('suite: ok')\n",
    })
    const synced = s.json<{ result: string }>(['sync'])
    expect(synced.result).toBe('advanced')
    await s.addTask('add')
    await s.tickToEnd()
    await s.addTask('mul')
    for (let i = 0; i < 6 && !s.journal().some((x) => x.type === 'batch.result' && x.revert); i++) await s.tickToEnd()

    const tasks = s.tasks()
    const timeline = buildTimeline({
      events: s.journal() as TimelineEvent[],
      tasks,
      tip: (s.readState('state.json') as { integration: string }).integration,
    })
    await addChangeStats(timeline.entries, createReadonlyGit(s.repo))
    const shape = timeline.entries.map((x) => [x.kind, x.taskId, x.attempt])
    expect(shape).toEqual([
      ['sync', null, null],
      ['accept', 'add', 1],
      ['accept', 'mul', 1],
      ['revert', null, null],
    ])
    const [sync, add, mul, revert] = timeline.entries
    expect(revert?.reverted).toEqual(['mul'])
    expect(mul?.takenOut?.batch).toBe(revert?.batch)
    expect(add?.takenOut).toBeNull()
    expect(mul?.suite.state).toBe('failed')
    expect(revert?.suite.state).toBe('passed')
    expect(sync?.suite.state).toBe('passed')
    expect(add?.title).toBe('Implement add')
    expect(add?.changed?.files).toBeGreaterThan(0)
    // The chain is unbroken and ends at the recorded tip.
    for (let i = 1; i < timeline.entries.length; i++)
      expect(timeline.entries[i]?.from).toBe(timeline.entries[i - 1]?.to)
    expect(revert?.to).toBe(timeline.tip)
    // Same moves as git's own record of the branch (minus `init`), newest first there.
    const reflog = execFileSync('git', ['-C', s.repo, 'reflog', 'show', '--format=%H %gs', 'ratchet/integration'], {
      encoding: 'utf8',
      env: s.env,
    })
      .trim()
      .split('\n')
      .reverse()
      .slice(1)
      .map((line) => line.split(' ')[0])
    expect(timeline.entries.map((x) => x.to)).toEqual(reflog)
    // Every accepted commit still in the branch traces back through the work graph to its task and try (WP E1.4).
    const graph = buildWorkGraph({ tasks, at: new Date().toISOString() })
    expect(traceCommit(graph, add?.to ?? '')).toMatchObject({ task: { taskId: 'add' }, try: { n: 1 } })
    expect(traceCommit(graph, add?.to ?? '')?.commit.receipt).toMatch(/^evidence\/add\/1\/gate(-replay)?\.json$/)
    expect(traceCommit(graph, mul?.to ?? '')).toMatchObject({
      task: { taskId: 'mul' },
      commit: { takenOut: { batch: revert?.batch } },
    })
  }, 60_000)
})
