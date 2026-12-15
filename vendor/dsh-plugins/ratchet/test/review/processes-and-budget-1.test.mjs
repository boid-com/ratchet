/**
 * Review finding processes-and-budget-1: a planner-chosen `check.timeoutSec` has no upper bound.
 *
 * The planner is an agent (section 3) and chooses each proposed task's `check.timeoutSec` (section 7.7).
 * `structured.validatePlan` only requires a finite number above 0, `planner.taskInput` passes it through,
 * and `ledger.readCommand` sets no maximum. The supervisor then runs that check with that timeout inside
 * its own tick: the contract gate's fail-first run (section 7.1 rule 4) at plan time (tick step 13), and
 * later every re-admission, done gate and replay re-gate. Principle 8 says time limits are enforced by
 * the supervisor, "not requested in a prompt"; here the only limit on a supervisor-side command run is
 * whatever the agent asked for. The other agent-chosen timeouts are capped (SPEC-ISSUES D-6 for
 * counterexamples, D-11 for audit evidence commands); this one is not.
 *
 * Every time limit in the configuration is set to at most 15 seconds below, so a fix that caps the
 * planner's timeout at any configured limit (`plan.timeoutSec`, `tick.maxSeconds`, ...) makes these
 * tests pass.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { agent, cleanup, counter, initProject, makeRepo, ratchetAsync } from '../helpers/kit.mjs'
import { loadConfig } from '../../src/config.mjs'
import { silenceLimitSeconds } from '../../src/monitor.mjs'

after(() => cleanup())

/** The largest time limit the configuration below allows anywhere. */
const LIMIT = 15
const LIMITS = {
  limits: { attemptSeconds: 10 },
  tick: { maxSeconds: LIMIT },
  plan: { timeoutSec: 10 },
  verification: { timeoutSec: 10 },
  audit: { timeoutSec: 10 },
  goal: { timeoutSec: 10 },
  project: { protected: ['test/**'], setup: { cmd: '', timeoutSec: 10 }, regression: { cmd: '', timeoutSec: 10, format: 'exit', passCountRegex: '' } },
  monitor: { pollSeconds: 0.2, killGraceSeconds: 1, stallSeconds: 10, silenceSeconds: 10 },
}

/** A node:test file that waits for the feature to connect to its server: it never finishes on the baseline. */
const HANGING_TEST = `import { test } from 'node:test'
import { createServer } from 'node:net'
import { once } from 'node:events'
test('the client connects', async () => {
  const server = createServer().listen(0)
  await once(server, 'listening')
  await once(server, 'connection') // nothing on the baseline ever connects; the open server keeps the process alive
})
`

/** A check that fails at once on the baseline (the feature is missing). */
const FAST_FAILING_TEST = `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
test('the feature exists', () => { assert.ok(existsSync('src/feature.mjs')) })
`

function plannerBody({ file, content, timeoutSec }) {
  const task = {
    title: 'serve the feature',
    goal: 'the client connects to the server',
    acceptance: ['the client connects'],
    check: { cmd: `node --test ${file}`, timeoutSec },
    contractFiles: [file],
    protected: [],
    scope: ['src/**'],
    deps: [],
  }
  return `bump()
write(${JSON.stringify(file)}, ${JSON.stringify(content)})
out('plan', ${JSON.stringify({ tasks: [task] })})`
}

function project({ file, content, timeoutSec, auto }) {
  const repo = makeRepo({ files: { 'src/index.mjs': 'export const x = 1\n', 'test/keep.txt': 'kept\n' } })
  const notifyLog = join(repo.aux, 'notify.log')
  initProject(repo, {
    config: {
      ...LIMITS,
      roles: { worker: ['w'], planner: 'p' },
      runners: {
        w: agent(repo, 'w', "say('idle')"),
        p: agent(repo, 'p', plannerBody({ file, content, timeoutSec })),
      },
      plan: { ...LIMITS.plan, auto, autoWhenEmpty: auto /* section 7.7 */ },
      notify: { cmd: `printf '%s\\n' "$RATCHET_EVENT" >> ${JSON.stringify(notifyLog)}` },
    },
  })
  return { repo, notifyLog }
}

/**
 * This file itself runs under `node --test`, which sets NODE_TEST_CONTEXT for its children; a check
 * command `node --test ...` that inherits it reports to a parent runner and exits 0. Clear it so the
 * planned checks behave as they would under the timer.
 */
const CLEAN = { env: { NODE_TEST_CONTEXT: undefined } }

/** Wait for a child CLI to exit, up to `ms`; resolves to its result or null. */
function exitWithin(run, ms) {
  return Promise.race([run.done, new Promise((resolve) => setTimeout(() => resolve(null), ms))])
}

async function stop(run) {
  run.child.kill('SIGTERM')
  const ended = await exitWithin(run, 20_000)
  if (ended === null) run.child.kill('SIGKILL')
  return ended ?? await run.done
}

test('a planner-proposed check with timeoutSec 1e9 that hangs does not stall the supervisor tick beyond its configured limits', { timeout: 120_000 }, async () => {
  const { repo, notifyLog } = project({ file: 'test/srv.test.mjs', content: HANGING_TEST, timeoutSec: 1e9, auto: true })

  const first = ratchetAsync(repo, ['tick'], CLEAN)
  // Generous: every configured limit is at most 15 s, and a capped fail-first run is rejected as
  // check-undetermined well inside this window.
  const ended = await exitWithin(first, 45_000)

  let evidence = ''
  if (ended === null) {
    // The tick is still inside the contract gate's fail-first run. Show what the loop looks like now.
    assert.equal(counter(repo, 'p'), 1, 'the planner ran')
    const second = ratchetAsync(repo, ['tick'], CLEAN)
    const secondEnded = await exitWithin(second, 30_000)
    const journal = repo.journal()
    const busy = journal.filter((e) => e.type === 'lock.busy').length
    const alerts = journal.filter((e) => ['escalation.open', 'hold', 'halt', 'tick.error'].includes(e.type)).map((e) => e.type)
    const notified = existsSync(notifyLog) ? readFileSync(notifyLog, 'utf8').trim() : ''
    const task = repo.tasks()[0] ?? null
    evidence = [
      `the tick was still running after 45 s (step: plan, contract gate fail-first of ${task?.id ?? '?'})`,
      `stored check.timeoutSec: ${task?.check?.timeoutSec}`,
      `a second tick exited ${secondEnded?.code ?? 'not at all'} and journaled lock.busy ${busy} time(s)`,
      `alerts journaled: ${alerts.length === 0 ? 'none' : alerts.join(', ')}`,
      `notify.cmd ran for: ${notified === '' ? 'nothing' : notified}`,
    ].join('\n')
    if (secondEnded === null) await stop(second)
    await stop(first)
  }
  assert.ok(ended !== null, `the supervisor ran an agent-chosen timeout of 1e9 s inside its own tick, with every configured limit at most ${LIMIT} s\n${evidence}`)
  assert.equal(counter(repo, 'p'), 1, 'the planner ran')
  const task = repo.tasks()[0]
  assert.notEqual(task?.statusReason, 'check-passes-on-baseline', 'harness sanity: the planned check never passes on the baseline')
  assert.notEqual(task?.status, 'ready', 'a check that never finishes on the baseline is never admitted')
})

test('a planner-proposed check timeout is capped (or the task rejected) before it is stored, and it does not switch off the worker silence monitor', { timeout: 60_000 }, async () => {
  const { repo } = project({ file: 'test/feature.test.mjs', content: FAST_FAILING_TEST, timeoutSec: 1e9, auto: false })

  const run = ratchetAsync(repo, ['plan'], CLEAN)
  const ended = await exitWithin(run, 40_000)
  if (ended === null) await stop(run)
  assert.ok(ended !== null, 'ratchet plan finished')
  assert.equal(counter(repo, 'p'), 1, 'the planner ran')

  const [task] = repo.tasks()
  assert.ok(task, 'the planned task was stored')
  assert.notEqual(task.statusReason, 'check-passes-on-baseline', 'harness sanity: the planned check fails on the baseline')
  if (task.status === 'rejected') return
  // The check fails fast on the baseline, so the task is admitted with the planner's own timeout, which
  // every later re-admission, done gate and replay re-gate then runs in the supervisor's tick.
  assert.ok(task.check.timeoutSec <= LIMIT,
    `task ${task.id} (${task.status}) stored the planner's check.timeoutSec ${task.check.timeoutSec}; every configured limit is at most ${LIMIT} s`)

  const config = loadConfig(repo.state('config.json'))
  const silence = silenceLimitSeconds(config, { role: 'worker', checks: [task.check] })
  assert.ok(silence <= LIMIT + 1, `the worker's silence limit for this task is ${silence} s`)
})
