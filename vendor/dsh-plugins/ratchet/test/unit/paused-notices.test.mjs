/**
 * RR-1 (FLOW.md F25.1). On a running project of 28 Nov, `status --json` said `notices: [{ kind: "escalations",
 * reason: "4 escalations are open (limit 3)" }]` with `escalations: []` for hours: the four were answered with
 * `ratchet decide` while the run was paused, and a paused cycle never looked at its notices again. Now reports
 * read the conditions that come from the task and escalation records as they stand, and a paused cycle records
 * what changed (and only that).
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { main } from '../../src/cli.mjs'
import { openEscalation } from '../../src/escalations.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const FILES = { 'src/keep.txt': 'kept\n', 'test/keep.txt': 'kept\n' }
/** A worker that does any task below: its check wants src/<task id>.txt to say "fixed". */
const WORKER = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"

function project(config = {}) {
  return startProject({ files: FILES, agents: { w: WORKER }, config })
}

/** A task the worker does in one try; a cycle with one to start is not idle, so it records its conditions. */
const work = (p, id) => p.addTask({ id, check: { cmd: `grep -qx fixed src/${id}.txt`, timeoutSec: 30 } })

/** Run the CLI in this process; `--json` output parsed into `value`. */
async function cli(p, args, env = {}) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', p.dir], {
    env: cleanEnv(env),
    cwd: p.dir,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
  })
  let value
  try {
    value = JSON.parse(stdout)
  } catch {
    value = undefined
  }
  return { code, stdout, stderr, value }
}

const kinds = (list) => list.map((entry) => entry.kind)
const checkpoint = (p) => readFileSync(p.state('CHECKPOINT.md'), 'utf8')

/** Four questions about no task: more than the default limit of 3. */
async function overLimit(p) {
  const ids = []
  for (let n = 1; n <= 4; n += 1) ids.push((await openEscalation(p.ctx, { kind: 'plan', question: `question ${n}?`, notify: false })).id)
  return ids
}

describe('conditions read from the records are right while the run is paused (RR-1)', () => {
  test('questions answered while paused: status says so at once, the next paused cycle records the clearing, once', async () => {
    const p = await project()
    const ids = await overLimit(p)
    await work(p, 'a')
    assert.equal((await cli(p, ['tick'])).code, 0)
    assert.deepEqual(kinds(loadState(p.ctx).notices), ['escalations'])

    assert.equal((await cli(p, ['pause'])).code, 0)
    assert.equal((await cli(p, ['tick'])).code, 2, 'the first paused cycle reports')
    for (const id of ids) assert.equal((await cli(p, ['decide', id, 'answered'])).code, 0)

    const status = (await cli(p, ['status', '--json'])).value
    assert.deepEqual(status.escalations, [])
    assert.deepEqual(status.notices, [], 'status reads the count as it stands, before any cycle ran')
    assert.doesNotMatch((await cli(p, ['status'])).stdout, /escalations are open/)
    assert.doesNotMatch((await cli(p, ['digest'])).stdout, /Notices/)
    assert.deepEqual(kinds(loadState(p.ctx).notices), ['escalations'], "the record is the last cycle's until a cycle runs")

    // A quiet paused cycle (F17.4): it records nothing but what changed, and the checkpoint that shows it.
    const before = p.journal().length
    assert.equal((await cli(p, ['tick'])).code, 2)
    assert.deepEqual(loadState(p.ctx).notices, [])
    const written = p.journal().slice(before)
    assert.deepEqual(written.map((event) => [event.type, event.kind]), [['notice.cleared', 'escalations']])
    assert.doesNotMatch(checkpoint(p), /escalations are open/)
    assert.match(checkpoint(p), /while paused: escalations cleared/)

    const again = p.journal().length
    assert.equal((await cli(p, ['tick'])).code, 2)
    assert.equal(p.journal().length, again, 'with nothing changed, a quiet paused cycle still records nothing')
  })

  test('the hold form clears too, and a review ack while paused clears the review queue', async () => {
    const p = await project({ humanQueue: { onFull: 'hold', maxAwaitingReview: 0 } })
    await work(p, 'a')
    assert.equal((await cli(p, ['tick'])).code, 0)
    assert.equal(p.task('a').status, 'accepted')
    const ids = await overLimit(p)
    await work(p, 'b')
    assert.equal((await cli(p, ['tick'])).code, 0)
    assert.deepEqual(kinds(loadState(p.ctx).holds), ['review-queue', 'escalations'])
    assert.equal(p.task('b').status, 'ready', 'held')

    assert.equal((await cli(p, ['pause'])).code, 0)
    assert.equal((await cli(p, ['review', 'ack', 'a'])).code, 0)
    for (const id of ids.slice(0, 2)) assert.equal((await cli(p, ['decide', id, 'answered'])).code, 0)
    assert.deepEqual((await cli(p, ['status', '--json'])).value.holds, [], 'both conditions are gone')

    assert.equal((await cli(p, ['tick'])).code, 2)
    assert.deepEqual(loadState(p.ctx).holds, [])
    assert.deepEqual(p.events('hold.cleared').map((event) => event.kind), ['review-queue', 'escalations'])
  })

  test('a condition still over its limit keeps its record and shows the count as it stands', async () => {
    const p = await project({ humanQueue: { maxOpenEscalations: 1 } })
    const ids = await overLimit(p)
    await work(p, 'a')
    assert.equal((await cli(p, ['tick'])).code, 0)
    const { since } = loadState(p.ctx).notices[0]
    assert.equal((await cli(p, ['pause'])).code, 0)
    assert.equal((await cli(p, ['decide', ids[0], 'answered'])).code, 0)
    const [notice] = (await cli(p, ['status', '--json'])).value.notices
    assert.deepEqual([notice.kind, notice.reason, notice.since], ['escalations', '3 escalations are open (limit 1)', since])

    assert.equal((await cli(p, ['tick'])).code, 2)
    assert.deepEqual(loadState(p.ctx).notices.map((entry) => [entry.reason, entry.since]), [['3 escalations are open (limit 1)', since]])
    assert.equal(p.events('notice').length, 1, 'the notice was set once, not again')
  })

  test('a paused cycle sets a condition read from the records, and leaves every other kind to a running cycle', async () => {
    const p = await project()
    await work(p, 'a')
    assert.equal((await cli(p, ['tick'])).code, 0, 'also writes the approved copy of the goal')
    assert.equal((await cli(p, ['pause'])).code, 0)
    await overLimit(p)
    writeFileSync(p.ctx.paths.goal(), `${readFileSync(p.ctx.paths.goal(), 'utf8')}\nAn edit waiting for approval.\n`)
    assert.equal((await cli(p, ['tick'])).code, 2)
    assert.deepEqual(kinds(loadState(p.ctx).notices), ['escalations'], "the records' own count, set while paused")
    assert.equal((await cli(p, ['resume'])).code, 0)
    await work(p, 'b')
    assert.equal((await cli(p, ['tick'])).code, 0)
    assert.deepEqual(kinds(loadState(p.ctx).notices), ['escalations', 'goal-edited'], 'the edited goal is noticed by the next running cycle')
  })
})
