/**
 * Wake-ups (stage 1b) with the delivery faked: what each event says, once per event, the back-off that keeps a
 * night of skipped cycles from becoming a flood (`var/night/flow/fl17-evidence.md`: 4,395 of them in one night),
 * the first poll that only takes note, a session that is not live, and delivery by `inject` or `followup` into the
 * registered operator session through a stand-in agent registry. No DSH, no model.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { createBridge, readConfig } from '../lib.js'
import {
  composeNotice,
  createWakeups,
  deliverTo,
  journalCandidate,
  NOTICE_SOURCE,
  noticeMessage,
  questionCandidate,
  startWakeups,
} from '../wakeups.js'
import { standIn } from './stand-in.mjs'

const MIN = 60_000
const HOUR = 60 * MIN
const T0 = Date.UTC(2026, 10, 20, 17, 30, 0)
const iso = (ms) => new Date(ms).toISOString()

/** Ratchet's internal terms, read from the shared words so that the list has one home. */
const INTERNAL_TERMS = JSON.parse(
  `[${/export const INTERNAL_TERMS = \[([\s\S]*?)\] as const/.exec(readFileSync(new URL('../../../../packages/shared/src/words.ts', import.meta.url), 'utf8'))[1].replace(/'/g, '"').replace(/,\s*$/, '')}]`,
)
const internalTermsIn = (text) => INTERNAL_TERMS.filter((term) => new RegExp(`\\b${term}`).test(text.toLowerCase()))

describe('what each event says', () => {
  test('a stop, a stop that lasts, a stall, a refused plan and a question, in plain words', () => {
    const now = T0 + 7 * HOUR + 18 * MIN
    const said = [
      journalCandidate({ seq: 5766, type: 'halt', reason: 'integrity: state.json' }, now),
      journalCandidate({ seq: 9000, type: 'halt.reported', reason: 'integrity: state.json', since: iso(T0) }, now),
      journalCandidate({ seq: 9001, type: 'run.stalled', since: iso(now - 40 * MIN), ready: 18, holds: [] }, now),
      journalCandidate({ seq: 9002, type: 'plan.refused', n: 12, count: 4, roots: ['T0201', 'T0202'], dependents: [] }, now),
      questionCandidate({ id: 'E0077', kind: 'task-blocked', summary: 'A task needs your decision on its camera test.' }),
    ]
    assert.deepEqual(
      said.map((candidate) => [candidate.key, candidate.summary, candidate.line]),
      [
        ['seq:5766', 'All work was stopped', 'All work was stopped, and nothing runs until someone restarts the run. Reason given: "integrity: state.json".'],
        ['seq:9000', 'All work has been stopped for 7 h 18 min', 'All work is still stopped, for 7 h 18 min now. Reason given: "integrity: state.json".'],
        ['seq:9001', 'Nothing has moved for 40 min', 'Nothing has moved for 40 min while 18 tasks are ready.'],
        [
          'seq:9002',
          'A new plan was refused',
          "The planner's new plan was refused: 4 of its tasks could not be admitted, because their checks could not be used (T0201, T0202).",
        ],
        ['question:E0077', 'A question for you (E0077)', 'A question for you, E0077: A task needs your decision on its camera test.'],
      ],
    )
    for (const candidate of said) {
      const own = candidate.line.replace(/ Reason given: ".*"\./, '')
      assert.deepEqual(internalTermsIn(`${candidate.summary} ${own}`), [], candidate.line)
    }
  })

  test('the events that wake nobody, and a refused plan’s question (its plan.refused event says it), are left out', () => {
    for (const type of ['tick.start', 'tick.skipped', 'unhalt', 'attempt.end', 'escalation.open']) {
      assert.equal(journalCandidate({ seq: 1, type }, T0), null, type)
    }
    assert.equal(questionCandidate({ id: 'E1', kind: 'plan-refused', summary: 'x' }), null)
  })

  test('a notice: a short summary for the collapsed row, at most five lines and a count, and how to act', () => {
    const lines = Array.from({ length: 7 }, (_, n) => ({ key: `k${n}`, summary: `Thing ${n}`, line: `Line ${n}.` }))
    const notice = composeNotice({ candidates: lines, dropped: 3 }, { id: 'p1', name: 'platformer' })
    assert.equal(notice.summary, 'Ratchet, platformer: Thing 0 (and 9 more)')
    assert.deepEqual(notice.text.split('\n'), [
      'Ratchet, platformer:',
      '- Line 0.',
      '- Line 1.',
      '- Line 2.',
      '- Line 3.',
      '- Line 4.',
      '- and 5 more',
      'The ratchet_status tool says where the run stands. Change the run only with ratchet commands: do not edit files under .ratchet/ or move ratchet/* branches by hand.',
    ])
    const message = noticeMessage(notice)
    assert.equal(message.role, 'user')
    assert.deepEqual(message.source, { kind: NOTICE_SOURCE, form: 'notice', summary: notice.summary })
    assert.deepEqual(message.content, [{ type: 'text', text: notice.text }])
    assert.match(message.id, /^[0-9a-f-]{36}$/)
  })
})

describe('once per event, and never a flood', () => {
  const candidate = (key, topic, replaces) => ({ key, topic, ...(replaces === undefined ? {} : { replaces }), summary: key, line: key })
  const keys = (batch) => batch.candidates.map((c) => c.key)

  test('the first notice goes at once; two notices are 15 min apart, and what comes between is coalesced', () => {
    const core = createWakeups({ quietMs: 15 * MIN })
    core.offer([candidate('halt', 'stopped')])
    let batch = core.take(T0)
    assert.deepEqual(keys(batch), ['halt'])
    core.sent(batch, T0)
    core.offer([candidate('q1', 'question:1'), candidate('halt', 'stopped')])
    assert.equal(core.take(T0 + 14 * MIN), null, 'inside the gap')
    core.offer([candidate('q2', 'question:2')])
    batch = core.take(T0 + 15 * MIN)
    assert.deepEqual(keys(batch), ['q1', 'q2'], 'coalesced; "halt" is never offered twice')
    core.sent(batch, T0 + 15 * MIN)
  })

  test('a lasting condition is said again after its own window, which doubles to 4 h; a newer report replaces the older', () => {
    const core = createWakeups({ quietMs: 15 * MIN })
    let at = T0
    const said = []
    for (let report = 0; report <= 24; report += 1) {
      at = T0 + report * 30 * MIN
      core.offer([candidate(`report-${report}`, 'stopped', 'halt.reported')])
      const batch = core.take(at)
      if (batch === null) continue
      core.sent(batch, at)
      said.push([(at - T0) / MIN, keys(batch)])
    }
    assert.deepEqual(said, [
      [0, ['report-0']],
      [30, ['report-1']],
      [60, ['report-2']],
      [120, ['report-4']],
      [240, ['report-8']],
      [480, ['report-16']],
      [720, ['report-24']],
    ])
    assert.equal(core.windowOf('stopped'), 240 * MIN)
  })

  test('the journal showing the condition cleared starts the window again and drops its stale news', () => {
    const core = createWakeups({ quietMs: 15 * MIN })
    for (const [n, at] of [0, 15, 45].entries()) {
      core.offer([candidate(`r${n}`, 'stalled', 'run.stalled')])
      core.sent(core.take(T0 + at * MIN), T0 + at * MIN)
    }
    assert.equal(core.windowOf('stalled'), 120 * MIN)
    core.offer([candidate('r3', 'stalled', 'run.stalled')])
    core.clear('attempt.start')
    assert.equal(core.windowOf('stalled'), 15 * MIN)
    assert.equal(core.take(T0 + 5 * HOUR), null, 'the stall that was waiting is over')
    core.offer([candidate('r4', 'stalled', 'run.stalled')])
    assert.deepEqual(keys(core.take(T0 + 5 * HOUR)), ['r4'], 'a new stall is said at once')
  })

  test('a batch that could not be delivered waits, in its order, and spends no window', () => {
    const core = createWakeups({ quietMs: 15 * MIN })
    core.offer([candidate('a', 'stopped'), candidate('b', 'question:b')])
    core.putBack(core.take(T0))
    core.offer([candidate('c', 'question:c')])
    assert.deepEqual(keys(core.take(T0 + MIN)), ['a', 'b', 'c'])
  })
})

/** A runner on a stand-in server with a hand-moved clock and the delivery recorded. */
async function runner({ outcome = () => 'delivered' } = {}) {
  const { url, state } = await standIn()
  const config = readConfig({ uiUrl: url, operatorSession: 's-op', wakeups: { quietMs: 15 * MIN } })
  const delivered = []
  const logs = []
  const clock = { now: T0 }
  const wakeups = startWakeups({
    bridge: createBridge(config),
    config,
    deliver: (notice) => {
      const result = outcome(notice)
      if (result === 'delivered') delivered.push({ at: clock.now, ...notice })
      return result
    },
    log: (message) => logs.push(message),
    now: () => clock.now,
    schedule: () => null,
    cancel: () => {},
  })
  await wakeups.poll()
  return { state, delivered, logs, clock, wakeups }
}

describe('the runner: following the journal and the questions', () => {
  test('the first poll only takes note: what was there before the plugin started is not news', async () => {
    const { state, delivered, wakeups } = await runner()
    state.forYou = [{ id: 'E1', kind: 'task-blocked', summary: 'Old question.' }]
    // seq 100 was the journal's end at the first poll; these come after it.
    state.events = [{ seq: 101, type: 'halt', reason: 'integrity: state.json' }]
    await wakeups.poll()
    assert.equal(delivered.length, 1)
    assert.match(delivered[0].text, /All work was stopped/)
    assert.match(delivered[0].text, /A question for you, E1/)
    wakeups.stop()
  })

  test('a night like 20 November: thousands of skipped cycles and a stop reported every half hour make seven notices', async () => {
    const { state, delivered, clock, wakeups } = await runner()
    let seq = 100
    state.events.push({ seq: ++seq, type: 'halt', reason: 'integrity: state.json' })
    const start = clock.now
    // 12 hours, one poll every 30 s; a cycle every 6 s writes tick.start and tick.skipped; a report every 30 min.
    for (let at = start; at <= start + 12 * HOUR; at += 30_000) {
      clock.now = at
      for (let cycle = 0; cycle < 5; cycle += 1) {
        state.events.push({ seq: ++seq, type: 'tick.start' }, { seq: ++seq, type: 'tick.skipped', reason: 'halt' })
      }
      if ((at - start) % (30 * MIN) === 0 && at > start) {
        state.events.push({ seq: ++seq, type: 'halt.reported', reason: 'integrity: state.json', since: iso(start) })
      }
      await wakeups.poll()
    }
    assert.ok(seq > 14_000, `${seq - 100} journal lines read`)
    assert.deepEqual(
      delivered.map((notice) => (notice.at - start) / MIN),
      [0, 30, 60, 120, 240, 480, 720],
    )
    assert.match(delivered[0].summary, /All work was stopped/)
    assert.equal(delivered.at(-1).summary, 'Ratchet, demo-lib: All work has been stopped for 12 h')
    assert.ok(delivered.every((notice) => !/tick|skipped/.test(notice.text)))

    // The run goes on: the next stop is news at once.
    state.events.push({ seq: ++seq, type: 'unhalt' }, { seq: ++seq, type: 'halt', reason: 'integrity: tasks/T0140.json' })
    clock.now += 20 * MIN
    await wakeups.poll()
    assert.match(delivered.at(-1).text, /tasks\/T0140\.json/)
    wakeups.stop()
  })

  test('a session that is not live gets the notice once it is; a failed read is logged once', async () => {
    let live = false
    const { state, delivered, logs, wakeups } = await runner({ outcome: () => (live ? 'delivered' : 'not-live') })
    state.events = [{ seq: 101, type: 'run.stalled', since: iso(T0 - 40 * MIN), ready: 3, holds: [] }]
    await wakeups.poll()
    await wakeups.poll()
    assert.equal(delivered.length, 0)
    live = true
    await wakeups.poll()
    assert.equal(delivered.length, 1)
    assert.match(delivered[0].text, /Nothing has moved for 40 min while 3 tasks are ready/)
    wakeups.stop()

    const broken = startWakeups({
      bridge: createBridge(readConfig({ uiUrl: 'http://127.0.0.1:1' })),
      config: readConfig({ uiUrl: 'http://127.0.0.1:1', operatorSession: 's', wakeups: true }),
      deliver: () => 'delivered',
      log: (message) => logs.push(message),
      schedule: () => null,
      cancel: () => {},
    })
    await broken.poll()
    await broken.poll()
    assert.deepEqual(logs, ['wake-ups: the Ratchet UI server cannot be reached'])
  })
})

describe('delivery into the registered operator session', () => {
  /** A stand-in for the host's agent registry. */
  function agents(...ids) {
    const calls = []
    const registry = new Map(
      ids.map((id) => [
        id,
        { inject: (message) => calls.push(['inject', id, message]), followup: (message) => calls.push(['followup', id, message]) },
      ]),
    )
    return { calls, get: (id) => registry.get(id) }
  }
  const notice = { summary: 'Ratchet, p: All work was stopped', text: 'Ratchet, p:\n- All work was stopped.' }

  test('inject adds the notice without starting a turn; followup starts one; only the registered session gets it', () => {
    const host = agents('s-op', 's-other')
    assert.equal(deliverTo(host, 's-op', 'inject')(notice), 'delivered')
    assert.equal(deliverTo(host, 's-op', 'followup')(notice), 'delivered')
    assert.deepEqual(
      host.calls.map(([how, id, message]) => [how, id, message.source.summary]),
      [
        ['inject', 's-op', notice.summary],
        ['followup', 's-op', notice.summary],
      ],
    )
  })

  test('a session that is not live is said so, and nothing is resumed', () => {
    const host = agents('s-other')
    assert.equal(deliverTo(host, 's-op', 'inject')(notice), 'not-live')
    assert.deepEqual(host.calls, [])
  })
})
