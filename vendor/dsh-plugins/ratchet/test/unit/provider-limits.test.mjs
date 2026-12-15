// FLOW.md F21: a provider that stops serving a runner (out of credits, a usage or rate limit, overloaded, an
// expired login) is recognised, the call it cost is given back, and the runner waits uncharged until its reset or
// a back-off; a fallback the owner lists serves meanwhile, a reviewer only when it is not the worker's own model,
// and the configured runner takes over again afterwards.
//
// From a previous run (23 Nov): the reviewer's account ran out of credits; each canary failed in 3.7 s,
// was charged, and was due again on the next cycle: 236 charged calls in 77 minutes until the daily cap was spent.
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { loadTask, loadTasks } from '../../src/ledger.mjs'
import { canaryDue, verificationAvailability } from '../../src/verifier.mjs'
import { loadState, updateState } from '../../src/state.mjs'
import { agent, tmp } from '../helpers/kit.mjs'
import { notified, notifyTo } from '../helpers/unit-roles.mjs'
import { FIX, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const js = JSON.stringify
const CREDITS = "You're out of usage credits. Switch to another model, or manage usage credits at https://claude.ai/settings/usage to continue."
const PASS = "out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })"
/** A reviewer whose provider is out while `marker` exists: the CLI prints its limit and exits 1, with no tool call. */
const reviewer = (marker) => `bump()\nif (fs.existsSync(${js(marker)})) { process.stderr.write(${js(`${CREDITS}\n`)}); process.exit(1) }\n${PASS}`
const frontier = (body) => (repo, name) => agent(repo, name, body, { frontier: true })

/** A worker that does the task it is given: src/<task id>.txt says fixed. */
const BOTH = "write('src/' + TASK_ID + '.txt', 'fixed\\n')"

/** Let the recorded back-off of every unavailable runner end now, as time passing would. */
function backoffEnds(p) {
  updateState(p.ctx, (current) => {
    for (const record of Object.values(current.providers ?? {})) record.until = new Date(Date.now() - 1000).toISOString()
    for (const record of Object.values(current.canaryRetry ?? {})) record.until = new Date(Date.now() - 1000).toISOString()
  })
}

async function project({ marker, log, config = {}, agents = {} }) {
  const defs = { w: FIX, v: frontier(reviewer(marker)), ...agents }
  return startProject({
    agents: Object.fromEntries(Object.entries(defs).map(([name, def]) => [name, typeof def === 'function' ? (repo) => def(repo, name) : def])),
    config: {
      roles: { worker: ['w'], verifier: 'v' },
      verification: { mode: 'required', canary: { required: false, maxAgeHours: 24 } },
      notify: { cmd: notifyTo(log) },
      ...config,
    },
  })
}

test('a reviewer out of credits: its call is given back, one notice, the review waits uncharged and resumes by itself', async () => {
  const dir = tmp('ratchet-provider-')
  const marker = join(dir, 'out-of-credits')
  const log = join(dir, 'notify.log')
  writeFileSync(marker, '')
  const p = await project({ marker, log })
  await p.addTask({ id: 'fix' })
  for (let i = 0; i < 4; i += 1) assert.equal(await p.tick(), 0, p.logs.join('\n'))

  assert.equal(p.counter('v'), 1, 'the reviewer was called once, not on every cycle')
  assert.equal(loadState(p.ctx).budget.frontierCalls, 0, 'the refused call was given back')
  assert.equal(p.events('runner.unavailable').length, 1)
  assert.equal(p.events('runner.unavailable')[0].cause, 'credits')
  assert.deepEqual(notified(log).map((entry) => entry.event).filter((event) => event.startsWith('runner.')), ['runner.unavailable'], 'one notice')
  assert.equal(loadTask(p.ctx, 'fix').status, 'gated', 'the change waits for its review')
  assert.ok(p.events('verify.result').some((event) => event.reason === 'unavailable-provider'))
  assert.ok(loadState(p.ctx).providers?.v, 'status shows the runner as unavailable')

  rmSync(marker)
  backoffEnds(p)
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(loadTask(p.ctx, 'fix').status, 'accepted', p.logs.join('\n'))
  assert.equal(p.events('runner.available').length, 1)
  assert.equal(loadState(p.ctx).providers, undefined)
})

test('with canary.required an out-of-credits canary is not run again on every cycle', async () => {
  const dir = tmp('ratchet-provider-')
  const marker = join(dir, 'out-of-credits')
  writeFileSync(marker, '')
  const p = await project({ marker, log: join(dir, 'notify.log'), config: { roles: { worker: ['w'], verifier: 'v' }, verification: { mode: 'required', canary: { required: true, maxAgeHours: 24 } } } })
  await p.addTask({ id: 'fix' })
  for (let i = 0; i < 5; i += 1) assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.ok(p.counter('v') <= 1, `the reviewer was called ${p.counter('v')} times`)
  assert.ok(p.events('canary.result').length <= 1, `${p.events('canary.result').length} canaries`)
  assert.equal(loadState(p.ctx).budget.frontierCalls, 0)
  assert.equal(canaryDue(p.ctx, { state: loadState(p.ctx), tasks: loadTasks(p.ctx), dispatching: true }), false, 'no canary while its runner is out')
})

test('a listed fallback reviews while the reviewer is out; the reviewer takes over again after its back-off', async () => {
  const dir = tmp('ratchet-provider-')
  const marker = join(dir, 'out-of-credits')
  writeFileSync(marker, '')
  const p = await project({
    marker,
    log: join(dir, 'notify.log'),
    agents: { w: BOTH, v2: frontier(PASS) },
    config: { runners: { v: { fallback: ['v2'] } } },
  })
  await p.addTask({ id: 'fix' })
  for (let i = 0; i < 3; i += 1) assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(loadTask(p.ctx, 'fix').status, 'accepted', p.logs.join('\n'))
  const reviewed = p.events('verify.result', 'fix').at(-1)
  assert.equal(reviewed.runner, 'v2', 'the fallback reviewed the change')
  assert.equal(p.events('runner.fallback').length, 1)
  assert.deepEqual([p.events('runner.fallback')[0].from, p.events('runner.fallback')[0].to], ['v', 'v2'])

  rmSync(marker)
  backoffEnds(p)
  await p.addTask({ id: 'two', check: { cmd: 'grep -qx fixed src/two.txt', timeoutSec: 30 } })
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(loadTask(p.ctx, 'two').status, 'accepted', p.logs.join('\n'))
  assert.equal(p.events('verify.result', 'two').at(-1).runner, 'v', 'the reviewer reviews again')
  assert.equal(p.events('runner.restored').length, 1, 'and its return is journaled')
})

test('a fallback reviewer that is the worker\'s own runner or model is refused: the review waits', async () => {
  const dir = tmp('ratchet-provider-')
  const marker = join(dir, 'out-of-credits')
  writeFileSync(marker, '')
  const p = await project({ marker, log: join(dir, 'notify.log'), config: { runners: { v: { fallback: ['w'] } } } })
  updateState(p.ctx, (current) => { current.providers = { v: { since: new Date().toISOString(), until: new Date(Date.now() + 3_600_000).toISOString(), cause: 'credits', message: CREDITS, role: 'verifier', failures: 1 } } })
  const asked = verificationAvailability(p.ctx, { state: loadState(p.ctx), worker: 'w' })
  assert.deepEqual([asked.available, asked.reason, asked.runner], [false, 'provider', 'v'])
  const other = verificationAvailability(p.ctx, { state: loadState(p.ctx), worker: 'someone-else' })
  assert.deepEqual([other.available, other.runner], [true, 'w'], 'another worker\'s change may be reviewed by it')
})

test('with canary.required a fallback reviewer\'s own canary must pass before its verdict counts', async () => {
  const dir = tmp('ratchet-provider-')
  const p = await project({
    marker: join(dir, 'never'),
    log: join(dir, 'notify.log'),
    agents: { v2: frontier(PASS) },
    config: { runners: { v: { fallback: ['v2'] } }, verification: { mode: 'required', canary: { required: true, maxAgeHours: 24 } } },
  })
  updateState(p.ctx, (current) => { current.providers = { v: { since: new Date().toISOString(), until: new Date(Date.now() + 3_600_000).toISOString(), cause: 'credits', message: CREDITS, role: 'verifier', failures: 1 } } })
  const asked = verificationAvailability(p.ctx, { state: loadState(p.ctx) })
  assert.deepEqual([asked.available, asked.reason, asked.runner], [false, 'canary', 'v2'])
  assert.equal(canaryDue(p.ctx, { state: loadState(p.ctx), dispatching: true }), true, 'the fallback\'s canary is due')
})

test('a worker cut off by its provider mid-run is no failed attempt; the next try runs on its fallback', async () => {
  const dir = tmp('ratchet-provider-')
  const reset = Math.floor(Date.now() / 1000) + 3600
  const CUT = `write('src/fix.txt', 'half\\n')\nprocess.stderr.write('Claude AI usage limit reached|${reset}\\n')\nprocess.exit(1)`
  const p = await project({
    marker: join(dir, 'never'),
    log: join(dir, 'notify.log'),
    agents: { w: CUT, w2: FIX },
    config: { roles: { worker: ['w'], verifier: null }, verification: { mode: 'off' }, runners: { w: { fallback: ['w2'] } } },
  })
  await p.addTask({ id: 'fix' })
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  const task = loadTask(p.ctx, 'fix')
  const [first, second] = task.attempts
  assert.deepEqual([first.outcome, first.cause, first.runner], ['infra', 'provider', 'w'], JSON.stringify(first))
  assert.equal(task.failedInTier, 0, 'no failed attempt was counted')
  assert.equal(Date.parse(loadState(p.ctx).providers.w.until), reset * 1000, 'the stated reset time is kept')
  if (second === undefined) assert.equal(await p.tick(), 0, p.logs.join('\n'))
  const done = loadTask(p.ctx, 'fix')
  assert.equal(done.status, 'accepted', p.logs.join('\n'))
  assert.equal(done.attempts.at(-1).runner, 'w2', 'the attempt records the runner that ran')
})

test('a limit is recognised only on an abnormal end, and only in the runner\'s own output when it made tool calls', async () => {
  const { providerLimit, statedReset } = await import('../../src/providers.mjs')
  const claude = { preset: 'claude' }
  const now = Date.parse('2026-11-24T10:00:00Z')
  assert.equal(providerLimit(claude, { ended: 'normal', toolCalls: 0, stderrTail: CREDITS }, now), null, 'a normal end is never a limit')
  assert.equal(providerLimit(claude, { ended: 'killed', toolCalls: 0, stderrTail: CREDITS }, now), null)
  assert.equal(providerLimit(claude, { ended: 'abnormal', toolCalls: 3, stderrTail: '', finalText: CREDITS }, now), null, 'a worker\'s own words after tool calls are not the CLI\'s message')
  assert.equal(providerLimit(claude, { ended: 'abnormal', toolCalls: 0, finalText: CREDITS }, now).cause, 'credits')
  assert.equal(providerLimit(claude, { ended: 'abnormal', toolCalls: 7, stderrTail: 'API Error: 529 {"type":"overloaded_error"}' }, now).cause, 'overload')
  assert.equal(providerLimit({ preset: 'dsh' }, { ended: 'abnormal', toolCalls: 0, stderrTail: CREDITS }, now), null, 'a DSH runner names no limit of its own')
  assert.equal(providerLimit({ preset: 'dsh', limitMessages: ['quota of the box'] }, { ended: 'abnormal', toolCalls: 0, stderrTail: 'the quota of the box is spent' }, now).cause, 'usage')
  const codex = providerLimit({ preset: 'command' }, { ended: 'abnormal', toolCalls: 0, stderrTail: "You've hit your usage limit. Upgrade to Pro, or try again at Nov 24th, 2026 6:47 PM." }, now)
  assert.equal(codex.cause, 'usage')
  assert.equal(codex.reset, Date.parse('Nov 24, 2026 6:47 PM'))
  assert.equal(statedReset('Claude AI usage limit reached|1795600000', now), 1_795_600_000_000)
  assert.equal(statedReset('try again at Jan 1st, 2031 1:00 AM', now), null, 'a reset beyond a week is not believed')
})

test('a model-named limit is a limit, and its terse stated reset is read in the machine\'s zone', async () => {
  const { providerLimit, statedReset } = await import('../../src/providers.mjs')
  // Claude Code on 1 Dec 2026, when one model's quota is out: the line names the model and a bare clock.
  const FABLE = "You've hit your Fable limit · resets Dec 5, 5am (Asia/Jakarta)"
  const now = Date.parse('2026-12-01T02:00:00Z')
  const out = providerLimit({ preset: 'claude' }, { ended: 'abnormal', toolCalls: 0, finalText: FABLE, stderrTail: '' }, now)
  assert.equal(out.cause, 'usage', 'a model limit is the provider refusing, not a broken role run')
  assert.equal(out.reset, Date.parse('Dec 5, 2026 5:00 AM'), 'the reset the CLI stated is kept, not a back-off')
  assert.equal(providerLimit({ preset: 'claude' }, { ended: 'abnormal', toolCalls: 0, finalText: 'You’ve hit your Opus limit · resets Jan 2, 9pm (Asia/Jakarta)', stderrTail: '' }, Date.parse('2026-12-28T10:00:00Z')).reset, Date.parse('Jan 2, 2027 9:00 PM'), 'a date with no year that has passed means next year')
  assert.equal(statedReset('resets Dec 5, 5am (Asia/Jakarta)', now), Date.parse('Dec 5, 2026 5:00 AM'), 'no preposition after "resets"')
  assert.equal(statedReset('resets in 2 hours', now), null, 'a duration is not a date')
})

test('a model\'s answer about rate limiting, or a test log that prints HTTP 429, is not the provider\'s', async () => {
  const { providerLimit } = await import('../../src/providers.mjs')
  const now = Date.parse('2026-11-24T10:00:00Z')
  // `claude --print` through a text-format `command` runner: stdout is the model's own answer, and tool calls are not seen.
  const answer = 'The limiter is wrong: under load the API returns 429 Too Many Requests, and a rate limit of 10/s\nis too low; when the upstream is overloaded (529) we should back off. Fix: raise the limit.'
  assert.equal(providerLimit({ preset: 'command' }, { ended: 'abnormal', toolCalls: 0, finalText: answer, stderrTail: '' }, now), null)
  assert.equal(providerLimit({ preset: 'claude' }, { ended: 'abnormal', toolCalls: 0, finalText: 'rate_limit_error is what the test expects', stderrTail: '' }, now), null)
  // Codex through `command`: stderr is its log, with the output of every command it ran.
  const log = ['[2026-11-24T10:00:01] exec npm test', 'GET /api/items -> HTTP 429 Too Many Requests', 'not ok 3 - the client backs off on 429', 'rate limit exceeded in fixture', '[2026-11-24T10:00:09] ERROR: the turn ended: command exited 1'].join('\n')
  assert.equal(providerLimit({ preset: 'command' }, { ended: 'abnormal', toolCalls: 0, stderrTail: log }, now), null)
  // A limit line above the last lines is history, not why this run stopped.
  const buried = [CREDITS, 'line 2', 'line 3', 'line 4', 'line 5', 'line 6'].join('\n')
  assert.equal(providerLimit({ preset: 'claude' }, { ended: 'abnormal', toolCalls: 0, stderrTail: buried }, now), null)
  // The CLIs' own lines still count.
  assert.equal(providerLimit({ preset: 'command' }, { ended: 'abnormal', toolCalls: 0, stderrTail: '[2026-11-24T10:00:09] ERROR: stream error: exceeded retry limit, last status: 429 Too Many Requests' }, now).cause, 'rate')
  assert.equal(providerLimit({ preset: 'claude' }, { ended: 'abnormal', toolCalls: 4, stderrTail: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"…"}}' }, now).cause, 'rate')
  assert.equal(providerLimit({ preset: 'claude' }, { ended: 'abnormal', toolCalls: 0, finalText: 'Invalid API key · Please run /login' }, now).cause, 'login')
})

test('a reviewer whose answer discusses rate limiting and exits 1 is a broken run, not a provider out', async () => {
  const dir = tmp('ratchet-provider-')
  const TALKS = "console.log('Under load the API returns 429 Too Many Requests; the rate limit is too low and the upstream is overloaded.')\nprocess.exit(1)"
  const p = await project({ marker: join(dir, 'never'), log: join(dir, 'notify.log'), agents: { v: (repo, name) => agent(repo, name, TALKS, { frontier: true, format: 'text' }) } })
  await p.addTask({ id: 'fix' })
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(loadState(p.ctx).providers, undefined, 'the runner is not taken for out')
  assert.equal(p.events('runner.unavailable').length, 0)
  assert.ok(p.events('verify.result', 'fix').some((event) => event.reason !== 'unavailable-provider'))
})

test('a runner refused four times in a row with no stated reset is put to a person once; it closes when the runner serves', async () => {
  const { noteAvailable, noteUnavailable } = await import('../../src/providers.mjs')
  const { openEscalations } = await import('../../src/escalations.mjs')
  const dir = tmp('ratchet-provider-')
  const p = await project({ marker: join(dir, 'never'), log: join(dir, 'notify.log') })
  const limit = { cause: 'credits', message: CREDITS, reset: null }
  for (let i = 0; i < 3; i += 1) await noteUnavailable(p.ctx, { runner: 'v', role: 'verifier', limit })
  assert.equal(openEscalations(p.ctx, { kind: 'infra' }).length, 0, 'not after three')
  for (let i = 0; i < 2; i += 1) await noteUnavailable(p.ctx, { runner: 'v', role: 'verifier', limit })
  const asked = openEscalations(p.ctx, { kind: 'infra' })
  assert.equal(asked.length, 1, 'once, after the fourth')
  assert.equal(asked[0].context.provider, 'v')
  assert.equal(noteAvailable(p.ctx, { runner: 'v', role: 'verifier' }), true)
  assert.equal(openEscalations(p.ctx, { kind: 'infra' }).length, 0, 'closed by ratchet when the runner served')
})

test('RR-5: Claude Code\'s "Failed to authenticate" line and Codex\'s typographic apostrophe are the providers\' own', async () => {
  const { providerLimit } = await import('../../src/providers.mjs')
  const now = Date.parse('2026-11-29T14:40:00Z')
  const login = providerLimit({ preset: 'command' }, { ended: 'abnormal', toolCalls: 0, stderrTail: '', finalText: 'Failed to authenticate: OAuth session expired and could not be refreshed' }, now)
  assert.equal(login?.cause, 'login')
  const codex = providerLimit({ preset: 'command' }, { ended: 'abnormal', toolCalls: 0, stderrTail: 'ERROR: You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 2nd, 2026 1:02 AM.' }, now)
  assert.equal(codex?.cause, 'usage')
  assert.equal(codex.reset, Date.parse('Dec 2, 2026 1:02 AM'))
  assert.equal(providerLimit({ preset: 'claude' }, { ended: 'abnormal', toolCalls: 0, finalText: 'You’re out of usage credits.' }, now)?.cause, 'credits')
})

test('F21.7: identical refusals in unknown words, three in a row on different calls, are the provider\'s; one call failing alike is not', async () => {
  const { recognizeRefusal, refusalRecords } = await import('../../src/providers.mjs')
  const dir = tmp('ratchet-provider-')
  const p = await project({ marker: join(dir, 'never'), log: join(dir, 'notify.log') })
  const refused = (n) => ({ ended: 'abnormal', toolCalls: 0, ms: 820, stderrTail: '', finalText: `Sign-in broke (code ${n}); start again` })
  const call = (subject, run) => recognizeRefusal(p.ctx, { runner: 'v', run, subject })
  assert.equal(call('verifier:a:1', refused(1)), null)
  assert.equal(call('verifier:a:1', refused(2)), null)
  assert.equal(call('verifier:a:1', refused(3)), null, 'one call failing alike three times is not enough')
  const limit = call('verifier:b:1', refused(4))
  assert.equal(limit?.cause, 'refused', 'digits aside the same line, now for a second call')
  assert.match(limit.message, /Sign-in broke \(code 4\)/)
  assert.equal(limit.reset, null)
  assert.equal(call('verifier:c:1', { ...refused(5), ms: 95_000 }), null, 'a run that took its time is not a refusal')
  assert.equal(refusalRecords(loadState(p.ctx)).v, undefined, 'and it ends the record')
  for (const [i, subject] of ['planner:p:', 'verifier:d:1'].entries()) assert.equal(call(subject, refused(i)), null)
  assert.equal(call('coach:e:1', { ...refused(9), finalText: 'Something else entirely' }), null, 'a different line starts again')
  assert.equal(refusalRecords(loadState(p.ctx)).v.count, 1)
  assert.equal(call('verifier:f:1', { ended: 'normal', toolCalls: 0, ms: 500, finalText: 'done' }), null)
  assert.equal(loadState(p.ctx).refusals, undefined, 'a served run ends it')
})

test('F21.7: a reviewer refusing in unknown words waits like one out of credits, and both changes are reviewed once it serves', async () => {
  const dir = tmp('ratchet-provider-')
  const marker = join(dir, 'signed-out')
  const log = join(dir, 'notify.log')
  writeFileSync(marker, '')
  const UNKNOWN = `bump()\nif (fs.existsSync(${js(marker)})) { process.stderr.write('Sign-in broke (code 7731); start again\\n'); process.exit(1) }\n${PASS}`
  const p = await project({ marker, log, agents: { w: BOTH, v: frontier(UNKNOWN) } })
  await p.addTask({ id: 'fix' })
  await p.addTask({ id: 'two', check: { cmd: 'grep -qx fixed src/two.txt', timeoutSec: 30 } })
  for (let i = 0; i < 6; i += 1) assert.equal(await p.tick(), 0, p.logs.join('\n'))
  const out = p.events('runner.unavailable')
  assert.equal(out.length, 1, p.logs.join('\n'))
  assert.equal(out[0].cause, 'refused')
  assert.ok(p.counter('v') <= 4, `the reviewer was called ${p.counter('v')} times`)
  const { openEscalations } = await import('../../src/escalations.mjs')
  assert.deepEqual(openEscalations(p.ctx).map((question) => question.kind), [], 'no question about the work')
  rmSync(marker)
  backoffEnds(p)
  for (let i = 0; i < 3; i += 1) assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.deepEqual(['fix', 'two'].map((id) => loadTask(p.ctx, id).status), ['accepted', 'accepted'], p.logs.join('\n'))
  assert.equal(p.events('runner.available').length, 1)
})
