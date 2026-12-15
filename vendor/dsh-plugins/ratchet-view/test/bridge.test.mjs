/**
 * The Host half's bridge against a stand-in Ratchet UI server on loopback (`stand-in.mjs`): the configuration's
 * loopback rule and its stage 1b settings (all off by default), the read-only token and the login token, which never
 * leave the Host half, the summary route and its failures, and the stream route's pushes. The DSH side (the routes
 * on a real host, the page) is the spike's Playwright test (`test/live/ratchet-view.spec.ts`, ruling 37).
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { BridgeError, createBridge, createRunFacts, readConfig, sessionsRoute, streamRoute, summarize, summaryRoute } from '../lib.js'
import { standIn } from './stand-in.mjs'

const TOKEN = 'ui-token-0123456789'
const READ_TOKEN = 'read-token-9876543210'

describe('readConfig: the bridge talks only to loopback', () => {
  test('an http address on loopback is kept as its origin; anything else is refused with a reason', () => {
    assert.equal(readConfig({ uiUrl: 'http://127.0.0.1:4100/' }).uiUrl, 'http://127.0.0.1:4100')
    assert.equal(readConfig({ uiUrl: 'http://localhost:4100' }).uiUrl, 'http://localhost:4100')
    for (const uiUrl of ['http://192.0.2.15:4100', 'https://127.0.0.1:4100', 'http://example.com', 'not a url', '']) {
      const config = readConfig({ uiUrl })
      assert.equal(config.uiUrl, null, uiUrl)
      assert.match(config.problem, /uiUrl|configured/)
    }
    assert.equal(readConfig(undefined).problem, 'no Ratchet UI server is configured (uiUrl)')
  })

  test('every stage 1b feature is off unless its setting is on; wake-ups and the guard need the operator session', () => {
    const off = readConfig({ uiUrl: 'http://127.0.0.1:4100' })
    assert.deepEqual(
      [off.statusTools, off.statusCommand, off.statusSkill, off.wakeups.enabled, off.guard, off.notes],
      [false, false, false, false, false, []],
    )
    const on = readConfig({
      uiUrl: 'http://127.0.0.1:4100',
      operatorSession: 's-1',
      statusTools: true,
      statusCommand: true,
      statusSkill: true,
      wakeups: { delivery: 'followup', quietMs: 60_000 },
      guard: true,
    })
    assert.deepEqual([on.statusTools, on.statusCommand, on.statusSkill, on.guard], [true, true, true, true])
    assert.deepEqual(on.wakeups, { enabled: true, delivery: 'followup', pollMs: 30_000, quietMs: 60_000 })
    assert.deepEqual(readConfig({ wakeups: true, operatorSession: 's-1' }).wakeups.delivery, 'inject')
    // At least a minute between notices: with followup each one is a model turn.
    assert.equal(readConfig({ wakeups: { quietMs: 1000 }, operatorSession: 's-1' }).wakeups.quietMs, 15 * 60_000)
    const orphan = readConfig({ uiUrl: 'http://127.0.0.1:4100', wakeups: true, guard: true, statusSkill: true })
    assert.deepEqual([orphan.wakeups.enabled, orphan.guard, orphan.statusSkill], [false, false, false])
    assert.deepEqual(orphan.notes, [
      'statusSkill needs statusTools; the skill is off',
      'wakeups need operatorSession; they are off',
      'the guard needs operatorSession; it is off',
    ])
  })
})

describe('the read-only token', () => {
  test('goes on every read as a bearer header, with no login and no cookie, and nowhere else', async () => {
    const { url, state } = await standIn({ readToken: READ_TOKEN })
    const route = summaryRoute(createBridge(readConfig({ uiUrl: url, readToken: READ_TOKEN, token: TOKEN })))
    const response = await route(new Request('http://dsh/api/ratchet-view/summary'))
    assert.equal(response.status, 200)
    assert.ok(!(await response.text()).includes(READ_TOKEN))
    assert.equal(state.logins, 0)
    assert.ok(state.seen.length > 0 && state.seen.every((entry) => entry.authorization === `Bearer ${READ_TOKEN}` && entry.cookie === null))
  })

  test('a server that does not take it says so plainly', async () => {
    const { url } = await standIn({ readToken: 'another' })
    const response = await summaryRoute(createBridge(readConfig({ uiUrl: url, readToken: READ_TOKEN })))(new Request('http://dsh/x'))
    assert.deepEqual(await response.json(), {
      error: 'the Ratchet UI server does not take the read-only token (is it started with --read-token?)',
    })
  })
})

describe('the summary route', () => {
  test('counts one project’s tasks from the UI server’s status route', async () => {
    const { url } = await standIn()
    const response = await summaryRoute(createBridge(readConfig({ uiUrl: url })))(new Request('http://dsh/api/ratchet-view/summary'))
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).summary, {
      project: { id: 'p1', name: 'demo-lib' },
      rev: 1,
      tasks: 3,
      accepted: 1,
      running: 1,
    })
  })

  test('with a token, the Host half logs in once on the first 401, keeps the cookie, and never shows the token', async () => {
    const { url, state } = await standIn({ token: TOKEN })
    const route = summaryRoute(createBridge(readConfig({ uiUrl: url, token: TOKEN })))
    const first = await route(new Request('http://dsh/api/ratchet-view/summary'))
    const second = await route(new Request('http://dsh/api/ratchet-view/summary'))
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.equal(state.logins, 1, 'one login, then the cookie')
    assert.ok(!(await second.text()).includes(TOKEN))
  })

  test('without a token, a server that asks for a login gets a plain message; an unreachable one too; nothing throws', async () => {
    const { url } = await standIn({ token: TOKEN })
    const refused = await summaryRoute(createBridge(readConfig({ uiUrl: url })))(new Request('http://dsh/x'))
    assert.equal(refused.status, 502)
    assert.deepEqual(await refused.json(), { error: 'the Ratchet UI server asks for a login and no token is configured' })
    const wrongToken = await summaryRoute(createBridge(readConfig({ uiUrl: url, token: 'wrong' })))(new Request('http://dsh/x'))
    assert.deepEqual(await wrongToken.json(), { error: 'the Ratchet UI server refused the token' })
    const gone = await summaryRoute(createBridge(readConfig({ uiUrl: 'http://127.0.0.1:1' })))(new Request('http://dsh/x'))
    assert.deepEqual(await gone.json(), { error: 'the Ratchet UI server cannot be reached' })
    const none = await summaryRoute(createBridge(readConfig({})))(new Request('http://dsh/x'))
    assert.deepEqual(await none.json(), { error: 'no Ratchet UI server is configured (uiUrl)' })
  })

  test('a project the request names that the server does not watch is said so', async () => {
    const { url } = await standIn()
    await assert.rejects(summarize(createBridge(readConfig({ uiUrl: url })), 'p9'), (error) => error instanceof BridgeError && error.message === 'no such project')
  })
})

describe('the sessions route: what the host’s session-query service knows', () => {
  test('ids, working directories and store flags; a host without the service, or a failing one, gets a message', async () => {
    const records = [{ header: { id: 'session-1', cwd: '/w/add.a1.worker' }, live: false, persisted: true }]
    const listed = await sessionsRoute(() => ({ listSessions: async () => records }))(new Request('http://dsh/x'))
    assert.deepEqual(await listed.json(), { sessions: [{ id: 'session-1', cwd: '/w/add.a1.worker', live: false, persisted: true }] })
    const none = await sessionsRoute(() => undefined)(new Request('http://dsh/x'))
    assert.deepEqual([none.status, await none.json()], [502, { error: 'this DSH host has no session-query service' }])
    const failing = await sessionsRoute(() => ({ listSessions: async () => Promise.reject(new Error('/secret/path')) }))(new Request('http://dsh/x'))
    assert.deepEqual(await failing.json(), { error: 'the sessions could not be listed' })
  })
})

describe('the stream route: the Host pushes to the page', () => {
  test('one line at once, one more when the revision changes, none while it does not, and it ends with the browser', async () => {
    const { url, state } = await standIn()
    const controller = new AbortController()
    const response = await streamRoute(createBridge(readConfig({ uiUrl: url })), { pollMs: 50 })(
      new Request('http://dsh/api/ratchet-view/stream', { signal: controller.signal }),
    )
    assert.equal(response.headers.get('content-type'), 'application/x-ndjson; charset=utf-8')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const lines = []
    const readLine = async () => {
      while (true) {
        const { value } = await reader.read()
        lines.push(...decoder.decode(value).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line)))
        if (lines.length > 0) return lines.shift()
      }
    }
    assert.equal((await readLine()).summary.tasks, 3)
    // Several polls without a change send nothing; then a new task is pushed.
    await new Promise((resolve) => setTimeout(resolve, 200))
    state.tasks = [...state.tasks, { status: 'ready' }]
    state.rev = 2
    const next = await readLine()
    assert.deepEqual([next.summary.tasks, next.summary.rev], [4, 2])
    const polls = state.seen.filter((entry) => entry.url === '/api/projects/p1/status').length
    assert.ok(polls >= 4, `it kept polling (${polls})`)
    controller.abort()
    const ended = await reader.read()
    assert.equal(ended.done, true)
  })
})

describe('the run’s facts for the guard', () => {
  test('come from the status route, are read at most every maxAgeMs, and are what was known last when a read fails or is late', async () => {
    const { url, state } = await standIn()
    const config = readConfig({ uiUrl: url })
    let clock = 0
    const facts = createRunFacts(createBridge(config), config, { maxAgeMs: 1000, timeoutMs: 100, now: () => clock })
    assert.deepEqual(await facts(), {
      repo: '/tmp/demo-lib',
      halted: null,
      integration: 'abc1234',
      sealedIntegration: 'abc1234',
      capabilities: ['task.priority'],
      ratchet: { argv: ['node', '/r/bin/ratchet.mjs', '--repo', '/tmp/demo-lib'], line: 'node /r/bin/ratchet.mjs --repo /tmp/demo-lib' },
    })
    const line = state.run.ratchet
    state.run = { ...state.run, ratchet: { line: 'half', argv: 'not a list' } }
    clock = 1500
    assert.equal((await facts()).ratchet, null, 'a half-given line is no line')
    state.run = { ...state.run, ratchet: line, halted: { reason: 'integrity: refs/heads/ratchet/integration', at: null } }
    assert.equal((await facts()).halted, null, 'cached')
    clock = 3000
    assert.deepEqual((await facts()).halted, { reason: 'integrity: refs/heads/ratchet/integration' })
    // The halt's time goes through when the route gives one: it names the branch that keeps the hand commits.
    state.run = { ...state.run, halted: { reason: 'integrity: refs/heads/ratchet/integration', at: '2026-11-20T15:46:45.120Z' } }
    clock = 4000
    assert.deepEqual((await facts()).halted, { reason: 'integrity: refs/heads/ratchet/integration', at: '2026-11-20T15:46:45.120Z' })
    clock = 5000
    state.delayMs = 500
    assert.deepEqual((await facts()).halted, { reason: 'integrity: refs/heads/ratchet/integration', at: '2026-11-20T15:46:45.120Z' }, 'late: the last known')
    state.delayMs = 0
    const none = createRunFacts(createBridge(readConfig({ uiUrl: 'http://127.0.0.1:1' })), config)
    assert.deepEqual(await none(), { repo: null, halted: null, integration: null, sealedIntegration: null, capabilities: null, ratchet: null })
  })
})
