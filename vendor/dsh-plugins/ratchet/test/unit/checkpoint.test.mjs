import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { DIGEST_MAX_CHARS, checkpointDocument, clip, decisionsSize, digestDocument, fitText, flaggedWork, renderCheckpoint, renderDigest } from '../../src/checkpoint.mjs'
import { startDiscovery } from '../../src/discovery.mjs'
import { computeMetrics } from '../../src/metrics.mjs'
import { defaultState, loadState } from '../../src/state.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(() => cleanup())

const AT = '2026-11-14T12:00:00.000Z'

/** A task record with the fields the checkpoint and the digest read. */
function task(id, over = {}) {
  return { id, title: `task ${id}`, status: 'ready', priority: 100, createdAt: AT, flags: [], attempts: [], accepted: null, ...over }
}

function escalation(n, over = {}) {
  return { id: `E${String(n).padStart(4, '0')}`, kind: 'task-blocked', taskId: `T${n}`, question: `ZZ-QUESTION-${n} ${'why is this blocked? '.repeat(30)}`, recommendation: '', context: null, createdAt: AT, status: 'open', answer: null, resolvedAt: null, ...over }
}

async function project(config = {}) {
  const made = await makeProject({ config })
  const metrics = await computeMetrics(made.ctx)
  return { ...made, metrics }
}

const facts = (ctx, over = {}) => ({ tick: 7, at: AT, idle: false, paused: false, state: loadState(ctx), tasks: [], escalations: [], events: [], ...over })

describe('checkpoint: text helpers', () => {
  test('clip cuts to the limit, marks the cut and never splits a surrogate pair', () => {
    assert.equal(clip('short', 10), 'short')
    assert.equal(clip('abcdefghij', 8), 'abcde...')
    const astral = 'ab😀😀😀😀'
    const cut = clip(astral, 6)
    assert.ok(cut.length <= 6)
    assert.ok(cut.isWellFormed(), 'no lone surrogate is left')
    assert.equal(clip('anything', 3), '')
    assert.equal(clip(null, 5), '')
  })

  test('fitText returns the first rendering that fits, else a plain cut of the smallest one', () => {
    const render = (level) => 'x'.repeat(level)
    assert.equal(fitText(render, [50, 20, 5], 30), 'x'.repeat(20))
    assert.equal(fitText(render, [50, 20, 5], 100), 'x'.repeat(50))
    const forced = fitText(render, [50, 40], 10)
    assert.equal(forced.length, 10)
    assert.ok(forced.endsWith('...'))
  })

  test('flaggedWork lists self-graded tasks that are still alive and the other flags of accepted work', () => {
    const tasks = [
      task('A', { status: 'ready', flags: ['self-graded'] }),
      task('B', { status: 'superseded', flags: ['self-graded'] }),
      task('C', { status: 'accepted', flags: ['unverified', 'tamper'] }),
      task('D', { status: 'merged', flags: ['unverified'] }),
      task('E', { status: 'ready', flags: ['unverified'] }),
    ]
    assert.deepEqual(flaggedWork(tasks), [['self-graded', ['A']], ['unverified', ['C', 'D']], ['tamper', ['C']]])
    assert.deepEqual(flaggedWork([task('Z')]), [])
  })
})

describe('checkpoint: CHECKPOINT.md (sections 2, 6.1 and 10)', () => {
  test('is a present-tense summary: tick, integration tip, this tick, the human queue, holds, tasks, flags, metrics, counters', async () => {
    const { ctx, metrics, head } = await project()
    const tasks = [task('A', { status: 'accepted', flags: ['unverified'] }), task('B'), task('C', { status: 'blocked' })]
    const state = { ...loadState(ctx), holds: [{ kind: 'review-queue', reason: '6 tasks await review', since: AT }] }
    const text = checkpointDocument(ctx, facts(ctx, { state, tasks, escalations: [escalation(1)], events: ['A attempt 1 (tier 0, w): accepted; the task is accepted'], metrics }))
    assert.ok(text.startsWith('# Checkpoint\n'))
    assert.ok(text.includes(`Tick 7 at ${AT}`))
    assert.ok(text.includes(head), 'names the integration tip')
    assert.ok(text.includes('## This tick') && text.includes('A attempt 1 (tier 0, w): accepted'))
    assert.ok(text.includes('1 accepted task(s) await review') && text.includes('ratchet review list'))
    assert.ok(text.includes('E0001 (task-blocked, task T1): ZZ-QUESTION-1'))
    assert.ok(text.includes('review-queue: 6 tasks await review'))
    assert.ok(text.includes('- accepted (1): A') && text.includes('- ready (1): B') && text.includes('- blocked (1): C'))
    assert.ok(text.includes('## Flagged work') && text.includes('- unverified (1): A'))
    assert.ok(text.includes('## Metrics') && text.includes('falseDoneRate') && text.includes('churnRatio'))
    assert.ok(text.includes('## Counters') && text.includes('failed attempts since the last progress: 0'))
    assert.ok(text.endsWith('\n'))
  })

  test('proposed tasks wait for the human under plan.approval "human", not under "contract-gate"; a trespass flag on accepted work is shown', async () => {
    const tasks = [task('P1', { status: 'proposed', origin: 'planner' }), task('P2', { status: 'proposed', origin: 'planner' }), task('A', { status: 'accepted', flags: ['trespass'] })]
    const human = await project()
    const text = checkpointDocument(human.ctx, facts(human.ctx, { tasks, metrics: human.metrics }))
    assert.ok(text.includes('- 2 proposed task(s) await approval ("ratchet task approve <id>"): P1, P2'), text)
    assert.ok(text.includes('- trespass (1): A'), 'flagged work names a task one of whose runs trespassed')
    const digest = digestDocument(human.ctx, { state: loadState(human.ctx), tasks, escalations: [], metrics: human.metrics, at: AT })
    assert.ok(digest.includes('Awaiting approval (2, "ratchet task approve"): P1, P2'), digest)
    assert.ok(digest.includes('trespass 1'), digest)

    const gated = await project({ plan: { approval: 'contract-gate' } })
    const automatic = checkpointDocument(gated.ctx, facts(gated.ctx, { tasks: tasks.slice(0, 2), metrics: gated.metrics }))
    assert.ok(!automatic.includes('await approval'), 'the supervisor finishes an interrupted admission itself (7.7)')
    assert.ok(automatic.includes('Nothing waits for the human.'))
  })

  test('discovery checkpoints route product questions and operator issues separately', async () => {
    const { ctx } = await project()
    startDiscovery(ctx, 'Build an image editor')
    const text = checkpointDocument(ctx, facts(ctx, { escalations: [escalation(1)] }))
    const [client, operator] = text.split('## Operator review')
    assert.match(client, /6 decision\(s\) await client input/)
    assert.doesNotMatch(client, /ZZ-QUESTION/)
    assert.match(operator, /ZZ-QUESTION-1/)
  })

  test('an idle tick says that nothing is due', async () => {
    const { ctx, metrics } = await project()
    const text = checkpointDocument(ctx, facts(ctx, { idle: true, metrics }))
    assert.ok(text.includes('Nothing is due'))
    assert.ok(text.includes('Nothing waits for the human.'))
    assert.ok(text.includes('No hold is active.'))
    assert.ok(text.includes('There are no tasks.'))
  })

  test('says when the supervisor is halted or paused, from the state and from the sentinels', async () => {
    const { ctx, metrics } = await project()
    const halted = checkpointDocument(ctx, facts(ctx, { state: { ...loadState(ctx), halted: { reason: 'integrity: config.json', at: AT } }, metrics }))
    assert.ok(halted.includes('The supervisor is halted: integrity: config.json'))
    assert.ok(!halted.includes('is paused'))
    writeFileSync(ctx.paths.pause(), '')
    assert.ok(checkpointDocument(ctx, facts(ctx, { metrics })).includes('The supervisor is paused'))
    writeFileSync(ctx.paths.halt(), '')
    assert.ok(checkpointDocument(ctx, facts(ctx, { metrics })).includes('The supervisor is halted.'))
  })

  test('is capped at checkpoint.maxChars however much there is to say, and keeps every section heading', async () => {
    const { ctx, metrics } = await project()
    const tasks = Array.from({ length: 400 }, (_, i) => task(`TASK-${String(i).padStart(4, '0')}`, { status: i % 2 === 0 ? 'accepted' : 'ready', flags: ['unverified', 'self-graded'] }))
    const escalations = Array.from({ length: 80 }, (_, i) => escalation(i + 1))
    const events = Array.from({ length: 60 }, (_, i) => `event ${i} ${'x'.repeat(200)}`)
    const text = checkpointDocument(ctx, facts(ctx, { tasks, escalations, events, metrics }))
    assert.equal(ctx.config.checkpoint.maxChars, 8000)
    assert.ok(text.length <= 8000, `the checkpoint is ${text.length} characters`)
    for (const heading of ['# Checkpoint', '## This tick', '## Waiting for the human', '## Dispatch holds', '## Tasks', '## Flagged work', '## Metrics', '## Counters']) {
      assert.ok(text.includes(heading), `${heading} survives the cap`)
    }
    assert.ok(text.includes('200 accepted task(s) await review'))
    assert.ok(text.includes('80 escalation(s) are open'))
    assert.ok(text.endsWith('\n'), 'the cap does not cut a line in half')
  })

  test('a small cap is still respected', async () => {
    const { ctx, metrics } = await project({ checkpoint: { maxChars: 600 } })
    const tasks = Array.from({ length: 50 }, (_, i) => task(`T${i}`, { status: 'accepted' }))
    const text = checkpointDocument(ctx, facts(ctx, { tasks, escalations: [escalation(1), escalation(2)], events: ['one', 'two'], metrics }))
    assert.ok(text.length <= 600, `the checkpoint is ${text.length} characters`)
    assert.ok(text.startsWith('# Checkpoint'))
  })

  test('reports a DECISIONS.md over brief.decisionsMaxChars', async () => {
    const { ctx, metrics } = await project({ brief: { decisionsMaxChars: 50 } })
    assert.deepEqual(decisionsSize(ctx), { chars: 0, limit: 50, overLimit: false })
    ctx.integrity.write(ctx.paths.decisions(), `# Decisions\n\n${'a ruling '.repeat(20)}\n`)
    assert.equal(decisionsSize(ctx).overLimit, true)
    const text = checkpointDocument(ctx, facts(ctx, { metrics }))
    assert.ok(text.includes('DECISIONS.md is') && text.includes('consolidate'))
  })

  test('renderCheckpoint computes the metrics itself, and still renders when they cannot be computed', async () => {
    const { ctx } = await project()
    const text = await renderCheckpoint(ctx, facts(ctx))
    assert.ok(text.includes('## Metrics'))
    const warnings = []
    const broken = { ...ctx, journal: { read: () => { throw new Error('ZZ-JOURNAL-BROKEN') } }, log: (level, message) => warnings.push(`${level}: ${message}`) }
    const bare = await renderCheckpoint(broken, facts(ctx))
    assert.ok(bare.startsWith('# Checkpoint'))
    assert.ok(!bare.includes('## Metrics'))
    assert.ok(warnings.some((line) => line.startsWith('warn') && line.includes('ZZ-JOURNAL-BROKEN')))
  })
})

describe('checkpoint: the digest (section 10)', () => {
  const recently = new Date(Date.parse(AT) - 3_600_000).toISOString()

  test('names what was accepted, what waits for the human, open escalations, holds, self-graded and unverified work, and the headline metrics', async () => {
    const { ctx, metrics } = await project()
    const tasks = [
      task('A', { status: 'accepted', title: 'Add the widget', flags: ['unverified'], accepted: { commit: 'c', base: 'b', at: recently } }),
      task('B', { status: 'merged', title: 'Old work', accepted: { commit: 'c', base: 'b', at: '2026-01-01T00:00:00.000Z' } }),
      task('U', { status: 'ready', flags: ['self-graded'] }),
    ]
    const state = { ...loadState(ctx), tick: 12, holds: [{ kind: 'no-progress', reason: 'r', since: AT }] }
    const text = digestDocument(ctx, { state, tasks, escalations: [escalation(3)], metrics, at: AT })
    assert.ok(text.includes('tick 12'))
    assert.ok(text.includes('Accepted in the last 24 h (1): A "Add the widget"'))
    assert.ok(!text.includes('Old work'), 'work accepted long ago is not news')
    assert.ok(text.includes('Awaiting review (1, "ratchet review list"): A'))
    assert.ok(text.includes('Open escalations (1') && text.includes('E0003 (task-blocked, task T3): ZZ-QUESTION-3'))
    assert.ok(text.includes('Holds: no-progress'))
    assert.ok(text.includes('self-graded (1): U'))
    assert.ok(text.includes('unverified (1): A'))
    assert.ok(text.includes('Metrics (all time/last 24 h): attempts'))
    assert.ok(text.length <= DIGEST_MAX_CHARS)
  })

  test('an empty project still gets a digest, with "none" where there is nothing', async () => {
    const { ctx, metrics } = await project()
    const text = digestDocument(ctx, { state: loadState(ctx), tasks: [], escalations: [], metrics, at: AT })
    for (const line of ['Accepted in the last 24 h: none.', 'Awaiting review: none.', 'Open escalations: none.', 'Holds: none.', 'self-graded: none.', 'unverified: none.']) {
      assert.ok(text.includes(line), line)
    }
    assert.ok(text.includes('running'))
  })

  test('is at most 1,500 characters however much is waiting for the human', async () => {
    const { ctx, metrics } = await project()
    assert.equal(DIGEST_MAX_CHARS, 1500)
    const tasks = Array.from({ length: 300 }, (_, i) => task(`DIGEST-TASK-${i}`, {
      status: 'accepted',
      title: `A very long title ${'x'.repeat(200)}`,
      flags: ['self-graded', 'unverified', 'tamper'],
      accepted: { commit: 'c', base: 'b', at: recently },
    }))
    const escalations = Array.from({ length: 60 }, (_, i) => escalation(i + 1))
    const state = { ...loadState(ctx), halted: { reason: 'h'.repeat(500), at: AT }, holds: ['review-queue', 'escalations', 'no-progress', 'audit'].map((kind) => ({ kind, reason: 'r'.repeat(300), since: AT })) }
    const text = digestDocument(ctx, { state, tasks, escalations, metrics, at: AT })
    assert.ok(text.length > 0)
    assert.ok(text.length <= 1500, `the digest is ${text.length} characters`)
    assert.ok([...text].length <= 1500)
    assert.ok(text.includes('Accepted in the last 24 h (300)'))
    assert.ok(text.includes('Awaiting review (300'))
    assert.ok(text.includes('Open escalations (60'))
    assert.ok(text.includes('Holds: review-queue, escalations, no-progress, audit'))
    assert.ok(text.includes('self-graded (300)') && text.includes('unverified (300)'))
    assert.ok(text.includes('HALTED'))
    assert.ok(text.includes('Metrics'))
  })

  test('long ids and titles with astral characters are cut without breaking a character', async () => {
    const { ctx, metrics } = await project()
    const tasks = Array.from({ length: 40 }, (_, i) => task(`T${i}`, { status: 'accepted', title: '😀'.repeat(100), accepted: { commit: 'c', base: 'b', at: recently } }))
    const text = digestDocument(ctx, { state: loadState(ctx), tasks, escalations: [escalation(1, { question: '🧨'.repeat(400) })], metrics, at: AT })
    assert.ok(text.length <= 1500)
    assert.ok(text.isWellFormed())
  })

  test('says when DECISIONS.md must be consolidated', async () => {
    const { ctx, metrics } = await project({ brief: { decisionsMaxChars: 20 } })
    ctx.integrity.write(ctx.paths.decisions(), `# Decisions\n\n${'x'.repeat(100)}\n`)
    const text = digestDocument(ctx, { state: loadState(ctx), tasks: [], escalations: [], metrics, at: AT })
    assert.ok(text.includes('DECISIONS.md is') && text.includes('consolidate'))
  })

  test('renderDigest reads the project from disk', async () => {
    const { ctx } = await project()
    const text = await renderDigest(ctx)
    assert.ok(text.startsWith('ratchet digest, tick 0'))
    assert.ok(text.length <= 1500)
    const given = await renderDigest(ctx, { state: { ...defaultState({ day: '2026-11-14' }), tick: 41 }, tasks: [], escalations: [] })
    assert.ok(given.startsWith('ratchet digest, tick 41'))
  })
})
