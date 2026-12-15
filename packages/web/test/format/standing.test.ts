/**
 * RS-2: the standing's word, tone and person mark for the top bar, the project list and the tab title; where
 * a record behind a cause opens; a remedy as one line to paste. The standings are shaped as RS-1 derives
 * them for a real Ratchet run (packages/server/test/standing-sandbox.test.ts).
 */
import type { RunState, Standing } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { runPill } from '../../src/lib/format/run.ts'
import { recordHref, standingWord, stoppedBy, waitsForPerson } from '../../src/lib/format/standing.ts'
import {
  ratchetFunction,
  ratchetLineIn,
  sharedRatchetLine,
  shellLine,
  stepLine,
} from '../../src/lib/standing/command.ts'
import { documentTitle, shellProject } from '../../src/shell/project-model.ts'
import { runState } from '../fixtures/project-view.ts'

const INTEGRATION = 'refs/heads/ratchet/integration'

function standing(over: Partial<Standing> & Pick<Standing, 'kind'>): Standing {
  return {
    since: '2026-11-21T03:12:00.000Z',
    cause: { code: 'halt', detail: null, records: [] },
    remedy: [],
    actor: { who: 'person', at: null },
    said: { times: 0, lastAt: null, skippedCycles: 0 },
    ...over,
  }
}

const halted = standing({
  kind: 'halted',
  cause: {
    code: 'outside-edit',
    detail: `integrity: ${INTEGRATION}`,
    records: [{ kind: 'event', id: '41', label: 'halt', at: null }],
  },
  remedy: [
    { action: 'restore-branch', command: ['git', 'update-ref', INTEGRATION, 'a'.repeat(40)], targets: [INTEGRATION] },
    { action: 'unhalt', command: ['ratchet', 'unhalt'], targets: [] },
  ],
})
const refused = standing({ kind: 'planning-refused', cause: { code: 'plan-refused', detail: null, records: [] } })
const spent = standing({
  kind: 'budget-spent',
  cause: { code: 'budget', detail: null, records: [] },
  actor: { who: 'ratchet', at: '2026-11-22T00:00:00.000Z' },
})

const run = (over: Partial<RunState>): RunState => runState(over)

describe('the standing names the run when it stops it (RS-2)', () => {
  it('a halt names the run "Stopped" in the pill, the list and the tab', () => {
    const stopped = run({ state: 'stopped', moving: false, standing: [halted] })
    expect(stoppedBy(stopped)).toBe(halted)
    expect(runPill(stopped)).toEqual({ label: 'Stopped', tone: 'bad' })
    const project = shellProject('demo', {
      status: 'ready',
      project: { name: 'demo-site', mode: 'operate' },
      runState: stopped,
      questionsForYou: [],
      waiting: new Map(),
    } as never)
    expect(documentTitle('Now', project)).toBe('Stopped · Now · demo-site · Ratchet')
  })

  it('a refused plan does not stop the run: the run state keeps its word, the standing is still read', () => {
    const working = run({ state: 'working', agents: 2, moving: true, standing: [refused] })
    expect(stoppedBy(working)).toBeNull()
    expect(standingWord(working)).toBeNull()
    expect(runPill(working)).toMatchObject({ label: 'Working', detail: '2 agents' })
    expect(waitsForPerson(working)).toBe(true)
  })

  it('the first standing that stops all work is the one named, after one of planning only', () => {
    const both = run({ state: 'held', moving: false, standing: [refused, spent] })
    expect(stoppedBy(both)?.kind).toBe('budget-spent')
    expect(runPill(both)).toEqual({ label: 'Budget spent', tone: 'mute' })
  })

  it('Ratchet going on by itself is no wait for a person; a view from before RS-1 keeps the run state', () => {
    expect(waitsForPerson(run({ state: 'held', moving: false, standing: [spent] }))).toBe(false)
    const before = run({ state: 'stopped' })
    expect(stoppedBy(before)).toBeNull()
    expect(runPill(before)).toMatchObject({ label: 'Stopped', tone: 'bad' })
    expect(waitsForPerson(before)).toBe(false)
    expect(waitsForPerson(null)).toBe(false)
  })

  it('the tab title without a run state, and without a project', () => {
    expect(
      documentTitle('Now', { id: 'x', name: 'x', mode: null, run: null, questionsForYou: 0, commandsWaiting: 0 }),
    ).toBe('Now · x · Ratchet')
    expect(documentTitle('Projects', null)).toBe('Projects · Ratchet')
  })
})

describe('a record behind a cause opens where it lives', () => {
  it('an event at its place in Activity, a question on Now, a task, a commit; files, refs and requests as text', () => {
    expect(recordHref('demo', { kind: 'event', id: '41', label: 'halt', at: null })).toBe('/p/demo/activity?seq=41')
    expect(recordHref('demo', { kind: 'question', id: 'E0003', label: null, at: null })).toBe(
      '/p/demo/now#question-E0003',
    )
    expect(recordHref('demo', { kind: 'task', id: 'T0004', label: null, at: null })).toBe('/p/demo/tasks/T0004')
    expect(recordHref('demo', { kind: 'commit', id: 'b'.repeat(40), label: null, at: null })).toBe(
      `/p/demo/review/${'b'.repeat(40)}`,
    )
    for (const kind of ['file', 'ref', 'request', 'plan', 'audit'] as const) {
      expect(recordHref('demo', { kind, id: 'x', label: null, at: null })).toBeNull()
    }
    // A discovery question's id has a colon: the address encodes it, and decoded it names the card's id.
    const discovery = recordHref('demo', { kind: 'question', id: 'discovery:q1', label: null, at: null }) ?? ''
    expect(discovery).toBe('/p/demo/now#question-discovery%3Aq1')
    expect(decodeURIComponent(discovery.split('#')[1] ?? '')).toBe('question-discovery:q1')
    expect(recordHref('demo', { kind: 'event', id: 'not-a-seq', label: null, at: null })).toBeNull()
  })
})

describe('a remedy is one line to paste into a shell', () => {
  it('plain words stay as they are; anything else is quoted, a quote inside included', () => {
    expect(shellLine(['git', 'update-ref', INTEGRATION, 'abc123'])).toBe(`git update-ref ${INTEGRATION} abc123`)
    expect(shellLine(['ratchet', 'halt', 'stopped by hand'])).toBe("ratchet halt 'stopped by hand'")
    expect(shellLine(['ratchet', 'note', "it's fine; $HOME"])).toBe(`ratchet note 'it'\\''s fine; $HOME'`)
    // The program the server could not name is a marker to replace, shown as it is; a placeholder later in the
    // command stands for a sentence and keeps its quotes (lane G, on s1-halt-ended at 1440 px).
    expect(shellLine(["<this project's ratchet>", 'timer', 'install'])).toBe("<this project's ratchet> timer install")
    expect(shellLine(['ratchet', 'decide', 'E0001', '<what the planner should be told>'])).toBe(
      "ratchet decide E0001 '<what the planner should be told>'",
    )
  })
})

describe('RS-CMD: the project’s own Ratchet, named once, then each step in Ratchet’s words', () => {
  const line = ['node', '/opt/ratchet/bin/ratchet.mjs', '--repo', '/home/me/game']
  const steps = [
    { command: [...line, 'restore'] },
    { command: ['git', '-C', '/home/me/game', 'branch', 'keep', 'abc'] },
    { command: [...line, 'unhalt'] },
    { command: null },
  ]

  it('finds the line the steps share, and defines it as a shell function that runs each step as given', () => {
    expect(ratchetLineIn([...line, '--state', '/srv/state', 'unhalt'])).toEqual([...line, '--state', '/srv/state'])
    expect(ratchetLineIn(['git', 'status'])).toBeNull()
    expect(sharedRatchetLine(steps)).toEqual(line)
    expect(
      sharedRatchetLine([
        { command: [...line, 'unhalt'] },
        { command: ['node', '/x/ratchet.mjs', '--repo', '/y', 'x'] },
      ]),
    ).toBeNull()
    expect(ratchetFunction(line)).toBe('ratchet() { node /opt/ratchet/bin/ratchet.mjs --repo /home/me/game "$@"; }')
    expect(stepLine([...line, 'decide', 'E0001', '<answer>'], line)).toBe(`ratchet decide E0001 '<answer>'`)
    expect(stepLine(['git', '-C', '/home/me/game', 'branch', 'keep', 'abc'], line)).toBe(
      'git -C /home/me/game branch keep abc',
    )
    // Without a line the server could name, the stand-in shows as it is.
    expect(stepLine(["<this project's ratchet>", 'unhalt'], null)).toBe("<this project's ratchet> unhalt")
  })
})

describe('ruling 40: the project list row says whole what its count holds', () => {
  it('questions, held tasks and set-aside commits, in that order, each counted', async () => {
    const { waitingCountWords } = await import('@ratchet-ui/shared')
    expect(waitingCountWords({ questions: 1, heldTasks: 2, setAside: 1 })).toBe(
      '1 question, 2 held tasks and 1 set-aside commit for you',
    )
    expect(waitingCountWords({ questions: 0, heldTasks: 1, setAside: 0 })).toBe('1 held task for you')
    expect(waitingCountWords({ questions: 0, heldTasks: 0, setAside: 3 })).toBe('3 set-aside commits for you')
  })
})
