/**
 * RR-2 (FLOW.md F25.2). On a running project of 28 Nov an operator agent ran `ratchet pause` "while this attempt
 * finishes", ran out of provider quota and never resumed: the run stood paused for more than eleven hours and
 * nothing said more than "The supervisor is paused". Now a pause records who made it, why and until when; one
 * given a time limit ends by itself; one without that lasts is a notice, said once.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { after, describe, test } from 'node:test'
import { main } from '../../src/cli.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

/** The start of every pause below; the commands run with RATCHET_FAKE_NOW some minutes after it. */
const T0 = Date.parse('2026-11-28T00:00:00.000Z')
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString()
/**
 * RATCHET_FAKE_NOW for a command at `minutes` after T0. The fake clock counts from the start of this process
 * (clock.mjs), so its time is taken off: what a command records is then T0 plus the minutes, give or take the
 * few milliseconds the command takes.
 */
const fakeNow = (minutes) => new Date(T0 + minutes * 60_000 - performance.now()).toISOString()
/** A time a command recorded, to the second. */
const second = (iso) => (typeof iso === 'string' ? iso.slice(0, 19) : iso)
/** A pause record with its times to the second. */
const seconds = (pause) => (pause === null ? null : { ...pause, at: second(pause.at), until: second(pause.until) })
/** A time in a text, as a regular expression's source: T0 plus the minutes, any milliseconds. */
const stamp = (minutes) => `${at(minutes).slice(0, 19)}\\.\\d{3}Z`
/** A regular expression from pieces of source: text is matched literally, stamp(...) as a time. */
const pattern = (strings, ...stamps) => new RegExp(strings.map((text, i) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + (stamps[i] ?? '')).join(''))

/** A project whose notify.cmd writes each event's name to a file. */
async function project(config = {}) {
  const p = await startProject({ files: { 'src/keep.txt': 'kept\n', 'test/keep.txt': 'kept\n' }, agents: { w: "write('src/w.txt', 'w\\n')" }, config: (repo) => ({ notify: { cmd: `printf '%s\\n' "$RATCHET_EVENT" >> '${join(repo.aux, 'notified')}'` }, ...config }) })
  p.notified = () => {
    const file = join(p.aux, 'notified')
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
  }
  return p
}

/** Run the CLI in this process at `minutes` after T0; `--json` output parsed into `value`. */
async function cli(p, minutes, args, env = {}) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', p.dir], {
    env: cleanEnv({ RATCHET_FAKE_NOW: fakeNow(minutes), ...env }),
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

const pauseFile = (p) => JSON.parse(readFileSync(p.state('PAUSE'), 'utf8'))
const checkpoint = (p) => readFileSync(p.state('CHECKPOINT.md'), 'utf8')

describe('a pause says who made it and why, and how long (RR-2)', () => {
  test('pause --for ends by itself at the first cycle after its time, says so, and clears no counter', async () => {
    const p = await project()
    saveState(p.ctx, { ...loadState(p.ctx), failedAttemptsSinceProgress: 2 })
    const paused = await cli(p, 0, ['pause', '--for', '30m', '--reason', 'while this attempt finishes', '--by', 'agent:operator', '--json'])
    assert.equal(paused.code, 0, paused.stderr)
    const record = { at: second(at(0)), by: 'agent:operator', reason: 'while this attempt finishes', until: second(at(30)) }
    assert.deepEqual(seconds(pauseFile(p)), record)
    assert.equal(Date.parse(pauseFile(p).until) - Date.parse(pauseFile(p).at), 30 * 60_000)
    assert.deepEqual([paused.value.paused, paused.value.changed, seconds(paused.value.pause)], [true, true, record])
    const made = p.events('human.action').at(-1)
    assert.deepEqual([made.action, made.by, made.reason, second(made.until)], ['pause', 'agent:operator', 'while this attempt finishes', record.until])

    const status = await cli(p, 10, ['status', '--json'])
    assert.deepEqual([status.value.paused, seconds(status.value.pause)], [true, record])
    assert.match((await cli(p, 10, ['status'])).stdout.split('\n')[0], pattern`paused since ${stamp(0)} (10 min) by agent:operator: while this attempt finishes; it ends by itself at ${stamp(30)}, or with "ratchet resume"`)
    assert.equal((await cli(p, 10, ['tick'])).code, 2, 'still paused before its time')
    assert.match(checkpoint(p), pattern`The supervisor is paused since ${stamp(0)} by agent:operator: while this attempt finishes. It resumes by itself at ${stamp(30)}, or with "ratchet resume".`)

    assert.equal((await cli(p, 31, ['tick'])).code, 0, 'the cycle after its time runs')
    assert.equal(existsSync(p.state('PAUSE')), false)
    const resumed = p.events('human.action').at(-1)
    assert.deepEqual([resumed.action, resumed.by, resumed.reason, seconds(resumed.pause)], ['resume', 'ratchet', 'pause-expired', record])
    assert.match(checkpoint(p), pattern`- resumed by itself: the pause by agent:operator since ${stamp(0)} (while this attempt finishes) reached its time limit at ${stamp(30)}`)
    const { value: resumedStatus } = await cli(p, 32, ['status', '--json'])
    assert.deepEqual([resumedStatus.paused, Object.hasOwn(resumedStatus, 'pause')], [false, false], 'the key is there only while paused')
    const { notes } = resumedStatus
    assert.equal(notes.newest[0].from, 'ratchet')
    assert.match(notes.newest[0].text, /^Ratchet resumed by itself: the pause by agent:operator/)
    assert.ok(p.notified().includes('pause.expired'))
    assert.equal(loadState(p.ctx).failedAttemptsSinceProgress, 2, 'nobody looked at the run: no counter is cleared')
  })

  test('an expired pause does not end while HALT stands; it ends at the first cycle after the halt', async () => {
    const p = await project()
    assert.equal((await cli(p, 0, ['pause', '--for', '1h'])).code, 0)
    assert.equal((await cli(p, 5, ['halt', 'looking at something'])).code, 0)
    assert.equal((await cli(p, 70, ['tick'])).code, 2)
    assert.ok(existsSync(p.state('PAUSE')))
    assert.equal((await cli(p, 71, ['unhalt'])).code, 0)
    assert.equal((await cli(p, 72, ['tick'])).code, 0)
    assert.equal(existsSync(p.state('PAUSE')), false)
  })

  test('an older PAUSE record never ends by itself; once it lasts past the limit it is a notice, said once', async () => {
    const p = await project()
    // What `ratchet pause` wrote before F25.2, with the journal line that explains it.
    writeFileSync(p.ctx.paths.pause(), JSON.stringify({ at: at(0), by: 'ratchet pause' }))
    p.ctx.journal.append('human.action', { action: 'pause' })
    assert.deepEqual((await cli(p, 1, ['status', '--json'])).value.pause, { at: at(0), by: null, reason: null, until: null })

    assert.equal((await cli(p, 45, ['tick'])).code, 2)
    assert.deepEqual(loadState(p.ctx).notices, [], 'not yet longer than limits.pauseNoticeMinutes (60)')
    const before = p.journal().length
    assert.equal((await cli(p, 61, ['tick'])).code, 2)
    assert.deepEqual(p.journal().slice(before).map((event) => event.type), ['notice', 'notify'], 'a quiet paused cycle (F17.4) records the notice, and only that')
    const [notice] = loadState(p.ctx).notices
    assert.equal(notice.kind, 'paused-long')
    assert.equal(notice.reason, `paused since ${at(0)} by someone ratchet has no name for (no reason given), longer than 60 min, and nobody has resumed it`)
    assert.deepEqual(p.notified(), ['notice'])
    assert.match((await cli(p, 62, ['status'])).stdout, /notices \(nothing is stopped\): paused-long/)
    const digest = (await cli(p, 62, ['digest'])).stdout
    assert.match(digest, pattern`paused since ${stamp(0)}`)
    assert.match(digest, /Notices \(nothing stopped\): paused-long/)
    assert.match(checkpoint(p), /- paused-long: paused since/)

    assert.equal((await cli(p, 600, ['tick'])).code, 2)
    assert.equal((await cli(p, 700, ['tick'])).code, 2)
    assert.ok(existsSync(p.state('PAUSE')), 'an untimed pause never ends by itself')
    assert.deepEqual(p.notified(), ['notice'], 'said once, not again every cycle')
    assert.equal(p.events('notice').length, 1)

    assert.equal((await cli(p, 701, ['resume'])).code, 0)
    assert.deepEqual((await cli(p, 701, ['status', '--json'])).value.notices, [], 'gone with the pause, at once')
    assert.equal((await cli(p, 702, ['tick'])).code, 0)
    assert.deepEqual(p.events('notice.cleared').map((event) => event.kind), ['paused-long'])
  })

  test('limits.pauseNoticeMinutes null never notices; a timed pause is never "paused long"', async () => {
    const off = await project({ limits: { pauseNoticeMinutes: null } })
    assert.equal((await cli(off, 0, ['pause'])).code, 0)
    assert.equal((await cli(off, 600, ['tick'])).code, 2)
    assert.deepEqual(loadState(off.ctx).notices, [])

    const timed = await project()
    assert.equal((await cli(timed, 0, ['pause', '--for', '3h'])).code, 0)
    assert.equal((await cli(timed, 120, ['tick'])).code, 2)
    assert.deepEqual(loadState(timed.ctx).notices, [])
  })

  test('pausing again changes the pause only with --for or --reason; bad values change nothing', async () => {
    const p = await project()
    assert.equal((await cli(p, 0, ['pause'], { DSH_SESSION_ID: 'operator-session' })).code, 0)
    assert.deepEqual(seconds(pauseFile(p)), { at: second(at(0)), by: 'agent:dsh', reason: null, until: null }, 'an agent named by its environment')

    const same = await cli(p, 5, ['pause', '--json'])
    assert.equal(same.value.changed, false)
    assert.equal((await cli(p, 5, ['pause'])).stdout.trim(), 'already paused')

    const changed = await cli(p, 10, ['pause', '--for', '2h', '--json'])
    assert.equal(changed.value.changed, true)
    assert.deepEqual(seconds(pauseFile(p)), { at: second(at(0)), by: 'human', reason: null, until: second(at(130)) }, 'the start is kept; who changed it is recorded')
    assert.equal((await cli(p, 11, ['pause', '--reason', 'waiting for the  new\nquota'])).code, 0)
    assert.deepEqual(seconds(pauseFile(p)), { at: second(at(0)), by: 'human', reason: 'waiting for the new quota', until: second(at(130)) })

    const before = readFileSync(p.state('PAUSE'), 'utf8')
    for (const args of [['--for', '0m'], ['--for', 'soon'], ['--for', '2w'], ['--reason', '  '], ['--reason', 'x'.repeat(501)]]) {
      const refused = await cli(p, 12, ['pause', ...args])
      assert.equal(refused.code, 3, args.join(' '))
      assert.equal(readFileSync(p.state('PAUSE'), 'utf8'), before, args.join(' '))
    }
  })
})
