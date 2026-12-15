// ratchet serve (section 10.2): the progress page's state, its words, the HTTP server and the service unit.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { dirname, join } from 'node:path'
import { after, suite, test } from 'node:test'
import { createTask, transitionTask } from '../../src/ledger.mjs'
import { openEscalation } from '../../src/escalations.mjs'
import { htmlText, pageHtml, pageScriptHashes, pageText, renderBody } from '../../src/page.mjs'
import { INTERNAL_TERMS, internalTermsIn, notifyText, progressHeadline, progressReport } from '../../src/progress.mjs'
import { activityWords, hostCheck, liveWaiting, pageState, readActivity, runnerShare, startServer, streamTail, timeline } from '../../src/serve.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { installTimer, servePlan, timerText, uninstallTimer } from '../../src/timer.mjs'
import { CHECK, cleanup, makeProject } from '../helpers/unit-project.mjs'
import { RATCHET_BIN, cleanup as kitCleanup, initProject, makeRepo, personEnv } from '../helpers/kit.mjs'
import { main } from '../../src/cli.mjs'
import { openProject } from '../../src/context.mjs'

after(() => {
  cleanup()
  kitCleanup()
})
process.setMaxListeners(64)

const GOAL = `# Goal
Build a frog game.

## Success criteria
1. **Menu system**: a title screen, a pause menu with resume and quit, settings that persist.
2. **Mechanics**: a barge you can ride, turtles that dive, a shield pickup.
3. **Levels**: twelve themed levels from a data table.
`

const RUNNERS = {
  local: { preset: 'command', format: 'dsh-json', frontier: false, argv: ['true'] },
  claude: { preset: 'command', format: 'dsh-json', frontier: true, argv: ['true'] },
}

/** A process id that is certainly not alive: a child that has already exited. */
function deadPid() {
  return spawnSync(process.execPath, ['-e', '0']).pid
}

/** sha256 of every file under a directory, keyed by relative path. */
function snapshot(dir) {
  const out = {}
  const walk = (at, rel) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const name = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(join(at, entry.name), name)
      else out[name] = createHash('sha256').update(readFileSync(join(at, entry.name))).digest('hex')
    }
  }
  walk(dir, '')
  return out
}

/**
 * An attempt record as the supervisor stores it.
 * @returns {object}
 */
function attemptRecord(n, { runner = 'local', outcome, startedAt, endedAt, killReason = null }) {
  return {
    n, tier: 0, runner, base: null, contractBase: null, startedAt, endedAt, ended: 'normal', killReason,
    claimedDone: true, outcome, cause: null, commit: null, tree: null, feedback: null, evidence: null,
  }
}

/**
 * A project in the middle of a run: one task finished, one failed once and being worked on again (with a
 * live stream), one next, one tried by the frontier model; an open question, a notice, the lock held by a
 * tick, and the files the page reads.
 */
async function midRun({ activity = 'live' } = {}) {
  // humanQueue.maxAwaitingReview 0: the notice below holds in the records (FLOW.md F25.1).
  const project = await makeProject({ config: { runners: RUNNERS, roles: { worker: ['local', 'claude'] }, humanQueue: { maxAwaitingReview: 0 } } })
  const { ctx } = project
  writeFileSync(ctx.paths.goal(), GOAL)
  const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000).toISOString()
  const make = (id, title) => createTask(ctx, { id, title, goal: title, check: { cmd: CHECK, timeoutSec: 30 } }).task

  make('PAUSE1', 'Pause menu with resume and quit')
  transitionTask(ctx, 'PAUSE1', 'ready', { reason: 'test' })
  transitionTask(ctx, 'PAUSE1', 'running', { reason: 'test', lease: { lockToken: 't', attempt: 1, startedAt: at(90) } })
  ctx.journal.append('attempt.start', { taskId: 'PAUSE1', attempt: 1, tier: 0, runner: 'local', base: project.head })
  ctx.journal.append('attempt.end', { taskId: 'PAUSE1', attempt: 1, outcome: 'accepted', ended: 'normal', claimedDone: true, runner: 'local', ms: 1_200_000, toolCalls: 21, outputTokens: 9000 })
  transitionTask(ctx, 'PAUSE1', 'accepted', {
    reason: 'test',
    change: (task) => {
      task.attempts.push(attemptRecord(1, { outcome: 'accepted', startedAt: at(90), endedAt: at(70) }))
      task.accepted = { commit: project.head, tree: project.treeOf('HEAD'), base: project.head, at: at(70), receipt: 'evidence/PAUSE1/1/gate.json' }
    },
  })

  make('BARGE1', 'Barge: a rideable platform on the river')
  transitionTask(ctx, 'BARGE1', 'ready', { reason: 'test', change: (task) => task.attempts.push(attemptRecord(1, { outcome: 'gate-fail', startedAt: at(60), endedAt: at(40), killReason: 'timeout' })) })
  ctx.journal.append('attempt.end', { taskId: 'BARGE1', attempt: 1, outcome: 'gate-fail', ended: 'killed', claimedDone: false, runner: 'local', ms: 1_200_000, toolCalls: 30, outputTokens: 12000 })
  transitionTask(ctx, 'BARGE1', 'running', { reason: 'test', lease: { lockToken: 't', attempt: 2, startedAt: at(10) } })
  ctx.journal.append('attempt.start', { taskId: 'BARGE1', attempt: 2, tier: 0, runner: 'local', base: project.head })
  const stream = [
    { type: 'tool_call', callId: '1', tool: 'read', input: { file_path: 'src/barge.ts' } },
    { type: 'tool_result', callId: '1', status: 'completed', result: 'ok' },
    ...Array.from({ length: 20 }, (_, i) => ({ type: 'tool_call', callId: `b${i}`, tool: 'bash', input: { command: `npm run build -- step ${i}` } })),
    { type: 'tool_result', callId: 'b19', status: 'error', error: { reason: 'exit 1' } },
    { type: 'text', text: 'The barge needs a speed field.' },
  ]
  mkdirSync(ctx.paths.evidenceDir('BARGE1', 2), { recursive: true })
  writeFileSync(join(ctx.paths.evidenceDir('BARGE1', 2), 'worker.out'), `${stream.map((event) => JSON.stringify(event)).join('\n')}\n`)

  make('LEVELS1', 'Twelve themed levels from the data table')
  transitionTask(ctx, 'LEVELS1', 'ready', { reason: 'test' })
  transitionTask(ctx, 'LEVELS1', 'blocked', { reason: 'test' })

  make('SHIELD1', 'Shield pickup protects the frog once')
  transitionTask(ctx, 'SHIELD1', 'ready', { reason: 'test', change: (task) => task.attempts.push(attemptRecord(1, { runner: 'claude', outcome: 'verify-fail', startedAt: at(200), endedAt: at(180) })) })
  ctx.journal.append('attempt.end', { taskId: 'SHIELD1', attempt: 1, outcome: 'verify-fail', ended: 'normal', claimedDone: true, runner: 'claude', ms: 600_000, toolCalls: 10, outputTokens: 3000 })

  await openEscalation(ctx, { kind: 'task-blocked', taskId: 'LEVELS1', question: 'Should level 7 use the night palette or the fog palette?', notify: false })
  const state = loadState(ctx)
  saveState(ctx, { ...state, notices: [{ kind: 'review-queue', reason: '1 task in accepted > humanQueue.maxAwaitingReview 0', since: at(30) }], budget: { day: new Date().toISOString().slice(0, 10), frontierCalls: 3, frontierUsd: 1.5 } })

  writeFileSync(ctx.paths.lock(), JSON.stringify({ pid: process.pid, pidStartedAt: null, host: 'here', mode: 'tick', token: 'x', startedAt: at(12), heartbeatAt: at(0), children: [] }))
  const activityRecord = {
    pid: activity === 'live' ? process.pid : deadPid(),
    tick: 230,
    updatedAt: at(1),
    activities: [
      { id: 'a1', kind: 'worker', taskId: 'BARGE1', attempt: 2, runner: 'local', where: 'build server', startedAt: at(10), detail: 'second try after a timeout' },
      { id: 'a2', kind: 'verify', taskId: 'PAUSE1', attempt: 1, runner: 'claude', where: 'frontier', startedAt: at(3), detail: null },
    ],
  }
  if (activity !== 'none') writeFileSync(ctx.paths.activity(), JSON.stringify(activityRecord))

  mkdirSync(ctx.paths.waitingDir(), { recursive: true })
  writeFileSync(ctx.paths.waiting(process.pid), JSON.stringify({ pid: process.pid, pidStartedAt: null, command: 'review ack', since: at(4) }))
  const dead = deadPid()
  writeFileSync(ctx.paths.waiting(dead), JSON.stringify({ pid: dead, pidStartedAt: null, command: 'decide', since: at(9) }))
  return project
}

suite('serve: the state of the progress page (section 10.2)', () => {
  test('assembles progress, what runs now and where, waiting commands, questions, the timeline and the share', async () => {
    const { ctx } = await midRun()
    const before = snapshot(ctx.stateDir)
    const state = pageState(ctx, { metrics: { last24h: { localBusy: { ms: 3_600_000, share: 0.25 } } } })
    assert.deepEqual(snapshot(ctx.stateDir), before, 'reading the state writes nothing in the state directory')

    assert.equal(state.version, 1)
    assert.equal(state.headline.state, 'working')
    assert.match(state.headline.words, /^Working: writing code on build server \(and 1 more\)$/)
    assert.equal(state.summary.length, 3)
    assert.match(state.summary[0], /^Goal progress: 1 of 4 tasks finished \(1 available for operator review\), 1 being built, 2 planned/)
    assert.deepEqual(state.progress.areas.map((area) => area.name).sort(), ['Levels', 'Mechanics', 'Menu system'])

    assert.equal(state.now.source, 'activity')
    const [worker, review] = state.now.activities
    assert.equal(worker.words, 'writing code')
    assert.equal(worker.place, 'build server')
    assert.equal(worker.title, 'Barge: a rideable platform on the river')
    assert.equal(worker.runnerKind, 'local')
    assert.equal(worker.stream.lines.length, 15, 'the last 15 rendered lines')
    assert.equal(worker.stream.lines.at(-1), 'says: The barge needs a speed field.')
    assert.equal(worker.stream.toolCalls, 21)
    assert.equal(review.words, 'being reviewed independently')
    assert.equal(review.place, 'a cloud model')
    assert.equal(review.stream, null)
    assert.equal(state.now.lock.mode, 'tick')

    assert.deepEqual(state.waiting.map((entry) => entry.command), ['review ack'], 'only waiting processes that are alive')

    assert.equal(state.questions.length, 1)
    assert.equal(state.questions[0].command, `ratchet decide ${state.questions[0].id} "<your answer>"`)
    assert.equal(state.questions[0].taskTitle, 'Twelve themed levels from the data table')
    assert.equal(state.questions[0].about, 'A task needs operator attention')

    assert.deepEqual(state.stops.notices.map((notice) => notice.kind), ['review-queue'])
    assert.match(state.stops.notices[0].words, /finished work is available for operator review/)
    assert.equal(state.stops.paused, false)
    assert.equal(state.stops.halted, null)
    assert.equal(state.review.waiting, 1)

    const tries = state.timeline.tries
    assert.deepEqual(tries.map((entry) => [entry.taskId, entry.attempt, entry.result]), [
      ['BARGE1', 2, 'running'], ['BARGE1', 1, 'failed'], ['PAUSE1', 1, 'done'], ['SHIELD1', 1, 'failed'],
    ])
    assert.equal(tries[1].words, 'the worker ran out of time before finishing')
    assert.equal(tries[1].toolCalls, 30)
    assert.equal(tries[3].runnerKind, 'frontier')

    const day = state.share.last24h
    assert.deepEqual(day.local, { attempts: 2, toolCalls: 51, outputTokens: 21000, ms: 2_400_000, accepted: 1 })
    assert.deepEqual(day.frontier, { attempts: 1, toolCalls: 10, outputTokens: 3000, ms: 600_000, accepted: 0 })
    assert.equal(day.localShare.toolCalls, 0.836)
    assert.equal(day.localShare.accepted, 1)
    assert.equal(state.share.frontierToday.calls, 3)
    assert.equal(state.share.frontierToday.maxCalls, 40)
    assert.deepEqual(state.localBusy, { ms: 3_600_000, share: 0.25 })
    assert.equal(state.stoppedForHuman.ms, 0)
  })

  test('a stale activity file counts as absent: the running workers are shown while a tick holds the lock, else nothing', async () => {
    const { ctx } = await midRun({ activity: 'stale' })
    assert.equal(readActivity(ctx), null)
    let state = pageState(ctx)
    assert.equal(state.now.source, 'ledger')
    assert.deepEqual(state.now.activities.map((entry) => [entry.taskId, entry.words, entry.place]), [['BARGE1', 'writing code', null]])
    assert.equal(state.localBusy, null, 'localBusy only when the metrics provide it')

    rmSync(ctx.paths.lock())
    state = pageState(ctx)
    assert.equal(state.now.source, 'none')
    assert.deepEqual(state.now.activities, [])
    assert.equal(state.now.lock, null)
    assert.equal(state.headline.state, 'idle')

    writeFileSync(ctx.paths.pause(), '')
    writeFileSync(ctx.paths.halt(), JSON.stringify({ reason: 'maintenance window', at: new Date().toISOString() }))
    state = pageState(ctx)
    assert.equal(state.stops.paused, true)
    assert.deepEqual(state.stops.halted.reason, 'maintenance window')
    assert.equal(state.headline.state, 'stopped')
  })

  test('the timeline and the share keep to their window and count a late acceptance once', async () => {
    const { ctx } = await makeProject({ config: { runners: RUNNERS } })
    const now = Date.parse('2026-11-16T12:00:00Z')
    const ts = (hoursAgo) => new Date(now - hoursAgo * 3_600_000).toISOString()
    const events = [
      { type: 'attempt.end', ts: ts(30), taskId: 'A', attempt: 1, outcome: 'gate-fail', runner: 'local', toolCalls: 5, ms: 100 },
      { type: 'attempt.end', ts: ts(3), taskId: 'B', attempt: 1, outcome: 'verify-held', runner: 'claude', toolCalls: 7, ms: 200, outputTokens: 50 },
      { type: 'attempt.end', ts: ts(1), taskId: 'B', attempt: 1, outcome: 'accepted', runner: 'claude', toolCalls: 0, ms: 0, resumed: true },
    ]
    const day = runnerShare(ctx.config, events, { since: now - 24 * 3_600_000 })
    assert.deepEqual(day.local, { attempts: 0, toolCalls: 0, outputTokens: 0, ms: 0, accepted: 0 })
    assert.deepEqual(day.frontier, { attempts: 1, toolCalls: 7, outputTokens: 50, ms: 200, accepted: 1 })
    assert.equal(day.localShare.toolCalls, 0)
    const all = runnerShare(ctx.config, events, { since: null })
    assert.equal(all.local.attempts, 1)
    assert.equal(runnerShare(ctx.config, [], { since: null }).localShare.toolCalls, null)

    const tasks = [{ id: 'A', title: 'old', status: 'ready', attempts: [attemptRecord(1, { outcome: 'gate-fail', startedAt: ts(31), endedAt: ts(30) })] }]
    assert.deepEqual(timeline(ctx, { tasks, events, since: now - 24 * 3_600_000 }), [], 'a try that ended before the window is left out')
  })

  test('streamTail renders the complete lines of a stream, and nothing before it exists', async () => {
    const { root } = await makeProject()
    const file = join(root, 'worker.out')
    assert.equal(streamTail(file), null, 'no stream yet')
    writeFileSync(file, `${JSON.stringify({ type: 'text', text: 'hello' })}\n${'{"type":"text"'}`)
    assert.deepEqual(streamTail(file), { lines: ['says: hello'], toolCalls: 0, partial: false })
  })

  test('activities, notices and stops read in plain words', () => {
    assert.equal(activityWords('regression'), 'running the full test suite')
    assert.equal(activityWords('check'), "running the task's own check")
    assert.equal(activityWords('verify', 'build server'), 'being reviewed independently')
    assert.equal(activityWords('verify', 'frontier'), 'being reviewed independently')
    assert.equal(activityWords('something-new'), 'busy')
    for (const kind of ['worker', 'setup', 'check', 'regression', 'verify', 'integrate', 'baseline', 'audit', 'plan', 'split', 'sizing', 'canary', 'goal-check']) {
      assert.deepEqual(internalTermsIn(activityWords(kind, 'frontier')), [], kind)
    }
    for (const kind of ['review-queue', 'escalations', 'no-progress', 'audit', 'goal-met', 'verification', 'baseline', 'infra', 'integration-checked-out']) {
      const text = notifyText({ event: 'hold', kind, reason: 'internal reason', escalationId: 'E0007' })
      assert.deepEqual(internalTermsIn(text), [], text)
      assert.match(text, /^New work has stopped: /)
      assert.match(text, /E0007/)
    }
    for (const kind of ['review-queue', 'escalations', 'no-progress', 'goal-edited']) {
      const text = notifyText({ event: 'notice', kind })
      assert.deepEqual(internalTermsIn(text), [], text)
      assert.match(text, /nothing has stopped/)
    }
  })
})

suite('serve: plain words on the page and in the leading lines (section 10.2)', () => {
  test('the internal terms are the ones the design names', () => {
    assert.deepEqual([...INTERNAL_TERMS].sort(), ['attempt', 'baseline', 'canary', 'dispatch', 'escalation', 'gate', 'hold', 'integration', 'ledger', 'seal', 'sentinel', 'tick', 'tier'])
    assert.deepEqual(internalTermsIn('the gated tasks hold; a Tick'), ['gate', 'hold', 'tick'])
    assert.deepEqual(internalTermsIn('kept, waiting for review'), [])
  })

  test('the rendered page and the progress lines use no internal term', async () => {
    const { ctx } = await midRun()
    writeFileSync(ctx.paths.pause(), '')
    writeFileSync(ctx.paths.halt(), JSON.stringify({ reason: 'the human stopped it for the night', at: new Date().toISOString() }))
    const state = loadState(ctx)
    saveState(ctx, { ...state, holds: [{ kind: 'baseline', reason: 'baseline fail', since: new Date().toISOString() }] })
    const page = pageState(ctx, { metrics: { last24h: { localBusy: { ms: 60000, share: 0.1 } } } })
    const now = Date.parse(page.at)
    const html = renderBody(page, now)
    for (const text of [pageText(page, now), htmlText(html, { drawings: true }), htmlText(pageHtml())]) {
      assert.deepEqual(internalTermsIn(text), [], text)
    }
    const shown = pageText(page, now)
    for (const expected of ['Waiting for you', 'ratchet stopped all work', 'Paused.', 'Should level 7 use the night palette', 'Right now', 'writing code', 'build server',
      'being reviewed independently', 'Commands waiting for ratchet', 'ratchet review ack', 'Progress toward the goal', 'Menu system', 'The last 24 hours', 'Who did the work',
      'Frontier model today: 3 calls of 40', 'Estimated local model activity: 10%', 'says: The barge needs a speed field.']) {
      assert.ok(shown.includes(expected), `the page shows "${expected}"`)
    }
    const report = progressReport(ctx, { sinceHours: 24 })
    const lines = progressHeadline(report)
    assert.ok(lines.length >= 2 && lines.length <= 3)
    assert.deepEqual(internalTermsIn(lines.join('\n')), [], lines.join('\n'))
  })

  test('text from the records is escaped, and the renderer runs from its own source text as the page runs it', async () => {
    const { ctx } = await midRun()
    const page = pageState(ctx)
    page.progress.areas[0].recent.push({ id: 'X', title: '<img src=x onerror=alert(1)>', at: page.at })
    page.questions[0].question = '<script>alert("q")</script>'
    const now = Date.parse(page.at)
    const html = renderBody(page, now)
    assert.ok(!html.includes('<img src=x') && !html.includes('<script>'))
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
    // eslint-disable-next-line no-new-func
    const rebuilt = new Function(`return (${renderBody.toString()})`)()
    assert.equal(rebuilt(page, now), html, 'renderBody uses nothing outside itself')
  })
})

/**
 * One request to a local server.
 * @returns {Promise<{ status: number, headers: object, body: string }>}
 */
function get(port, path, { method = 'GET', host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { Host: host } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolvePromise({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

suite('serve: the HTTP server (section 10.2)', () => {
  test('serves the page and the state, refuses other methods, paths and hosts, and writes nothing', async () => {
    const { ctx } = await midRun()
    const before = snapshot(ctx.stateDir)
    let fail = false
    const server = await startServer({ port: 0, host: '127.0.0.1', state: async () => {
      if (fail) throw Object.assign(new Error('state.json is not valid JSON'), { code: 'E_STATE_INVALID' })
      return pageState(ctx)
    } })
    try {
      const page = await get(server.port, '/')
      assert.equal(page.status, 200)
      assert.match(page.headers['content-type'], /^text\/html/)
      assert.equal(page.headers['cache-control'], 'no-store')
      const policy = page.headers['content-security-policy']
      assert.match(policy, /default-src 'none'/)
      const script = /<script>([\s\S]*)<\/script>/.exec(page.body)[1]
      const style = /<style>([\s\S]*)<\/style>/.exec(page.body)[1]
      const sha = (text) => `sha256-${createHash('sha256').update(text).digest('base64')}`
      assert.ok(policy.includes(`'${sha(script)}'`) && policy.includes(`'${sha(style)}'`), 'the policy allows exactly the inline script and style')
      assert.deepEqual(pageScriptHashes(), { script: sha(script), style: sha(style) })
      assert.ok(!/\b(src|href)=["']?https?:/.test(page.body), 'no external resource')
      assert.ok(script.includes("fetch('/api/state'"))

      const api = await get(server.port, '/api/state?x=1')
      assert.equal(api.status, 200)
      assert.match(api.headers['content-type'], /^application\/json/)
      const state = JSON.parse(api.body)
      assert.equal(state.version, 1)
      assert.equal(state.now.activities[0].words, 'writing code')

      const post = await get(server.port, '/api/state', { method: 'POST' })
      assert.equal(post.status, 405)
      assert.equal(post.headers.allow, 'GET')
      assert.equal((await get(server.port, '/', { method: 'DELETE' })).status, 405)
      assert.equal((await get(server.port, '/nothing-here')).status, 404)
      assert.equal((await get(server.port, '/', { host: 'evil.example' })).status, 403, 'another Host header (DNS rebinding) is refused')
      assert.equal((await get(server.port, '/', { host: `localhost:${server.port}` })).status, 200)

      fail = true
      const broken = await get(server.port, '/api/state')
      assert.equal(broken.status, 500)
      assert.equal(JSON.parse(broken.body).error.code, 'E_STATE_INVALID')
    } finally {
      await server.close()
    }
    assert.deepEqual(snapshot(ctx.stateDir), before, 'serving writes nothing in the state directory')
  })

  test('a port in use is refused with a usable message', async () => {
    const first = await startServer({ port: 0, host: '127.0.0.1', state: async () => ({}) })
    try {
      await assert.rejects(startServer({ port: first.port, host: '127.0.0.1', state: async () => ({}) }), (error) => error.code === 'E_PRECONDITION_PORT' && /already in use/.test(error.message))
    } finally {
      await first.close()
    }
  })

  test('the Host check: any host on a wildcard address, else the address and the loopback names', () => {
    assert.equal(hostCheck('0.0.0.0')('phone.local:8765'), true)
    const loopback = hostCheck('127.0.0.1')
    assert.equal(loopback('127.0.0.1:8765'), true)
    assert.equal(loopback('localhost'), true)
    assert.equal(loopback('[::1]:8765'), true)
    assert.equal(loopback('attacker.example:8765'), false)
    assert.equal(loopback(undefined), false)
    assert.equal(hostCheck('192.0.2.5')('192.0.2.5:80'), true)
  })
})

suite('serve: commands waiting for the lock (section 10.2)', () => {
  test('a waiting command keeps waiting/<pid>.json while it waits and removes it when the wait ends, however it ends', async () => {
    const { acquireLock, waitForLock } = await import('../../src/lock.mjs')
    const holder = await makeProject({ config: { monitor: { pollSeconds: 30 } } })
    const file = holder.ctx.paths.waiting(process.pid)
    assert.equal(dirname(file), join(holder.ctx.stateDir, 'waiting'))
    const held = (await acquireLock(holder.ctx, { mode: 'tick' })).lock
    try {
      // A file left by a process that is gone is cleared by the next wait.
      const dead = deadPid()
      mkdirSync(holder.ctx.paths.waitingDir(), { recursive: true })
      writeFileSync(holder.ctx.paths.waiting(dead), JSON.stringify({ pid: dead, command: 'old', since: new Date().toISOString() }))

      const waiterCtx = (await makeProject()).ctx
      const waiter = { ...waiterCtx, paths: holder.ctx.paths, lock: null }
      const waiting = waitForLock(waiter, { waitSeconds: 20, command: 'review ack' })
      let seen = null
      for (let i = 0; i < 100 && seen === null; i += 1) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 20))
        seen = liveWaiting(holder.ctx)[0] ?? null
      }
      assert.equal(seen?.command, 'review ack')
      assert.equal(seen.pid, process.pid)
      const record = JSON.parse(readFileSync(file, 'utf8'))
      assert.deepEqual(Object.keys(record).sort(), ['command', 'pid', 'pidStartedAt', 'since'])
      assert.deepEqual(readdirSync(holder.ctx.paths.waitingDir()), [`${process.pid}.json`], 'the stale file is gone')
      held.release()
      const lock = await waiting
      assert.equal(statSync(file, { throwIfNoEntry: false }), undefined, 'removed once the lock is taken')
      lock.release()

      // Giving up removes it too; a tick waiting for a command keeps no such file.
      const again = (await acquireLock(holder.ctx, { mode: 'tick' })).lock
      await assert.rejects(waitForLock(waiter, { waitSeconds: 0.3, command: 'decide' }), (error) => error.code === 'E_LOCK_BUSY')
      assert.equal(statSync(file, { throwIfNoEntry: false }), undefined)
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 150)
      await assert.rejects(waitForLock(waiter, { waitSeconds: 20, command: 'decide', signal: controller.signal }))
      assert.equal(statSync(file, { throwIfNoEntry: false }), undefined, 'removed when the wait is interrupted')
      const ticking = waitForLock(waiter, { waitSeconds: 0.3, mode: 'tick' })
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
      assert.deepEqual(liveWaiting(holder.ctx), [], 'a tick is not listed as a waiting command')
      await assert.rejects(ticking)
      again.release()
    } finally {
      try {
        held.release()
      } catch {
        // released above
      }
    }
  })

  test('a waiting file whose process started at another time is not listed', async () => {
    const { ctx } = await makeProject()
    mkdirSync(ctx.paths.waitingDir(), { recursive: true })
    writeFileSync(ctx.paths.waiting(process.pid), JSON.stringify({ pid: process.pid, pidStartedAt: 'lstart:Thu Jan  1 00:00:00 1970', command: 'decide', since: new Date().toISOString() }))
    writeFileSync(join(ctx.paths.waitingDir(), 'notes.txt'), 'not a waiting file')
    assert.deepEqual(liveWaiting(ctx), [])
  })
})

suite('serve: the service that keeps the page running (section 10.2)', () => {
  const base = { repo: '/Users/me/My Game', stateDir: '/Users/me/My Game/.ratchet', port: 8765, host: '127.0.0.1', env: { PATH: '/usr/bin:/bin', HOME: '/Users/me' }, node: '/opt/node/bin/node', script: '/opt/ratchet/bin/ratchet.mjs', uid: 501 }

  test('launchd: a kept-alive agent running "ratchet serve" with the absolute node path and PATH', () => {
    const plan = servePlan({ ...base, platform: 'darwin' })
    assert.equal(plan.kind, 'launchd')
    assert.match(plan.name, /^local\.ratchet\.serve\.My-Game-[0-9a-f]{8}$/)
    assert.equal(plan.files.length, 1)
    assert.equal(plan.files[0].path, `/Users/me/Library/LaunchAgents/${plan.name}.plist`)
    const plist = plan.files[0].content
    assert.ok(plist.includes(`<string>${plan.name}</string>`))
    for (const arg of ['/opt/node/bin/node', '/opt/ratchet/bin/ratchet.mjs', 'serve', '--repo', '/Users/me/My Game', '--state', '/Users/me/My Game/.ratchet', '--port', '8765', '--host', '127.0.0.1']) {
      assert.ok(plist.includes(`    <string>${arg}</string>`), arg)
    }
    assert.match(plist, /<key>KeepAlive<\/key>\n {2}<true\/>/)
    assert.match(plist, /<key>RunAtLoad<\/key>\n {2}<true\/>/)
    assert.match(plist, /<key>PATH<\/key>\n {4}<string>\/usr\/bin:\/bin<\/string>/)
    assert.ok(!plist.includes('StartInterval'))
    const log = /<key>StandardOutPath<\/key>\n {2}<string>([^<]+)<\/string>/.exec(plist)[1]
    assert.ok(!log.startsWith(base.stateDir), 'the log is not in the state directory')
    assert.deepEqual(plan.install.map((step) => step.argv), [['launchctl', 'bootout', `gui/501/${plan.name}`], ['launchctl', 'bootstrap', 'gui/501', plan.files[0].path]])
    assert.match(timerText(plan), /"ratchet serve install" writes the file above/)
    assert.notEqual(plan.name, 'local.ratchet.tick', 'its own label, not the timer\'s')
  })

  test('systemd: a user service with Restart=always; install and uninstall write and remove it', async () => {
    const { root } = await makeProject()
    const plan = servePlan({ ...base, platform: 'linux', host: '0.0.0.0', env: { ...base.env, HOME: root } })
    assert.equal(plan.kind, 'systemd')
    const unit = plan.files[0].content
    assert.match(unit, /^Restart=always$/m)
    assert.match(unit, /^ExecStart="\/opt\/node\/bin\/node" "\/opt\/ratchet\/bin\/ratchet.mjs" "serve" "--repo" "\/Users\/me\/My Game" .* "--port" "8765" "--host" "0.0.0.0"$/m)
    assert.ok(plan.notes.some((note) => /no login/.test(note)))
    const ran = []
    const exec = async (argv) => {
      ran.push(argv)
      return { state: 'pass' }
    }
    const installed = await installTimer(plan, { exec })
    assert.equal(readFileSync(installed.files[0], 'utf8'), unit)
    assert.deepEqual(ran.at(-1), ['systemctl', '--user', 'enable', '--now', `${plan.name}.service`])
    const removed = await uninstallTimer(plan, { exec })
    assert.deepEqual(removed.removed, installed.files)
    assert.equal(statSync(installed.files[0], { throwIfNoEntry: false }), undefined)
  })

  test('a service needs a real port and a plain host', () => {
    assert.throws(() => servePlan({ ...base, platform: 'darwin', port: 0 }), (error) => error.code === 'E_USAGE_PORT')
    assert.throws(() => servePlan({ ...base, platform: 'darwin', host: 'a b' }), (error) => error.code === 'E_USAGE_HOST')
    assert.throws(() => servePlan({ ...base, platform: 'win32' }), (error) => error.code === 'E_PRECONDITION_PLATFORM')
  })
})

/** The environment a command gets here: a person's (`personEnv`), without git and ratchet variables. */
const ENV = Object.fromEntries(Object.entries(personEnv()).filter(([name]) => !name.startsWith('GIT_') && !name.startsWith('RATCHET_')))

/** Run the CLI in this process against a kit repository. */
async function cli(repo, args) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', repo.dir], { env: ENV, cwd: repo.dir, stdout: { write: (text) => { stdout += text } }, stderr: { write: (text) => { stderr += text } } })
  return { code, stdout, stderr }
}

suite('serve: the command line (sections 10.1, 10.2 and 11)', () => {
  test('serve --once prints the page as text or the state as JSON; bad arguments are refused', async () => {
    const repo = makeRepo({ files: { 'a.txt': 'a\n' } })
    initProject(repo, { goal: GOAL })
    const text = await cli(repo, ['serve', '--once'])
    assert.equal(text.code, 0, text.stderr)
    for (const expected of ['Waiting for you', 'Nothing waits for you.', 'Right now', 'Nothing is running right now.', 'Who did the work']) assert.ok(text.stdout.includes(expected), expected)
    assert.deepEqual(internalTermsIn(text.stdout), [])
    const json = await cli(repo, ['serve', '--once', '--json'])
    assert.equal(json.code, 0, json.stderr)
    const state = JSON.parse(json.stdout)
    assert.equal(state.version, 1)
    assert.equal(state.headline.state, 'idle')
    assert.deepEqual(state.waiting, [])

    for (const args of [['serve', 'bogus'], ['serve', '--port', '70000'], ['serve', '--port', 'x'], ['serve', 'print', '--once'], ['serve', '--host', 'a b'], ['serve', 'install', '--port', '0']]) {
      const refused = await cli(repo, args)
      assert.equal(refused.code, 3, `${args.join(' ')}: ${refused.stderr}`)
    }
    // The page opens the project for every request and must not undo a human's "chmod u+w".
    const config = JSON.parse(readFileSync(repo.state('config.json'), 'utf8'))
    config.limits.operatorFilesReadOnly = true
    writeFileSync(repo.state('config.json'), `${JSON.stringify(config, null, 2)}\n`)
    assert.equal((await cli(repo, ['trust'])).code, 0)
    chmodSync(repo.state('config.json'), 0o644)
    assert.equal((await cli(repo, ['serve', '--once', '--json'])).code, 0)
    assert.equal(statSync(repo.state('config.json')).mode & 0o777, 0o644, 'serve leaves the file modes alone')

    const printed = await cli(repo, ['serve', 'print', '--port', '9000'])
    assert.equal(printed.code, 0, printed.stderr)
    assert.ok(printed.stdout.includes('serve') && printed.stdout.includes('9000') && printed.stdout.includes('"ratchet serve install"'))
    assert.ok((await cli(repo, ['help'])).stdout.includes('serve print|install|uninstall'))
  })

  test('status and digest start with plain lines of goal progress; status --json is unchanged', async () => {
    const repo = makeRepo({ files: { 'a.txt': 'a\n' } })
    initProject(repo, { goal: GOAL })
    const status = await cli(repo, ['status'])
    assert.equal(status.code, 0, status.stderr)
    const lines = status.stdout.split('\n')
    assert.match(lines[0], /^Goal progress: no tasks yet; 0 finished in the last 24 h\.$/)
    assert.equal(lines[1], 'Nothing needs your decision; new work is not stopped.')
    assert.equal(lines[2], '')
    assert.match(lines[3], /^tick 0; /)
    const digest = await cli(repo, ['digest'])
    assert.equal(digest.code, 0, digest.stderr)
    assert.match(digest.stdout, /^Goal progress: /)
    assert.match(digest.stdout, /\nratchet digest, tick 0, /)
    assert.ok(digest.stdout.length <= 1501)
    const asJson = JSON.parse((await cli(repo, ['digest', '--json'])).stdout)
    assert.deepEqual(Object.keys(asJson).sort(), ['chars', 'digest'])
    assert.equal(asJson.chars, asJson.digest.length)
    const document = JSON.parse((await cli(repo, ['status', '--json'])).stdout)
    // 'lock' added with section 11.2; 'assurance' with FLOW.md F5.2.
    assert.deepEqual(Object.keys(document).sort(), ['assurance', 'attention', 'budget', 'canary', 'escalations', 'goalMet', 'halted', 'holds', 'integration', 'lock', 'notes', 'notices', 'paused', 'stoppedForHuman', 'tasks', 'tick'])
  })

  test('ratchet serve runs the page until it is stopped; a command waiting for the lock shows on it', async () => {
    const repo = makeRepo({ files: { 'a.txt': 'a\n' } })
    initProject(repo, { goal: GOAL })
    const server = spawn(process.execPath, [RATCHET_BIN, 'serve', '--port', '0', '--repo', repo.dir], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    server.stdout.on('data', (chunk) => { out += chunk })
    server.stderr.on('data', (chunk) => { out += chunk })
    const closed = new Promise((resolvePromise) => server.on('close', (code) => resolvePromise(code)))
    const holder = await openProject({ repo: repo.dir, env: ENV })
    let waiter = null
    try {
      let port = null
      for (let i = 0; i < 200 && port === null; i += 1) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 50))
        port = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(out)?.[1] ?? null
      }
      assert.ok(port !== null, `the URL is printed: ${out}`)
      assert.equal((await get(Number(port), '/')).status, 200)

      const { acquireLock } = await import('../../src/lock.mjs')
      const held = (await acquireLock(holder, { mode: 'cli' })).lock
      waiter = spawn(process.execPath, [RATCHET_BIN, 'task', 'approve', '--all', '--wait', '30', '--repo', repo.dir], { env: ENV, stdio: 'ignore' })
      const finished = new Promise((resolvePromise) => waiter.on('close', (code) => resolvePromise(code)))
      let waiting = []
      for (let i = 0; i < 200 && waiting.length === 0; i += 1) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 50))
        waiting = JSON.parse((await get(Number(port), '/api/state')).body).waiting
      }
      assert.deepEqual(waiting.map((entry) => [entry.command, entry.pid]), [['task approve', waiter.pid]])
      held.release()
      assert.equal(await finished, 0)
      assert.deepEqual(JSON.parse((await get(Number(port), '/api/state')).body).waiting, [])
    } finally {
      waiter?.kill('SIGKILL')
      server.kill('SIGTERM')
    }
    assert.equal(await closed, 5, 'interrupted by a signal: exit 5')
  })
})
