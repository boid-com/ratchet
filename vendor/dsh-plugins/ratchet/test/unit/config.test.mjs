import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULTS, RUNNER_DEFAULTS, RUNNER_FORMATS, RUNNER_PRESETS, agentTimeoutCap, boundedTimeout, hasCommand, initConfig, loadConfig, validateConfig,
} from '../../src/config.mjs'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import { trespassEnabled } from '../../src/monitor.mjs'

const created = []
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet config ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

/** The smallest configuration that validates: version, and verification switched off. */
const base = (extra = {}) => ({ version: 1, verification: { mode: 'off' }, ...extra })

/** A fake-agent runner exactly as test/helpers/kit.mjs builds one. */
const commandRunner = (extra = {}) => ({ preset: 'command', format: 'dsh-json', frontier: false, argv: ['/usr/bin/node', '/abs/agent.mjs'], ...extra })

/** Validate and return the problems of the E_CONFIG error (fails the test if validation passes). */
function problemsOf(raw) {
  try {
    validateConfig(raw)
  } catch (error) {
    assert.ok(error instanceof RatchetError, `expected a RatchetError, got ${error}`)
    assert.equal(error.code, 'E_CONFIG')
    assert.equal(exitCodeFor(error), 3)
    for (const problem of error.details.problems) {
      if (problem.path !== '') assert.ok(error.message.includes(problem.path), `the message names ${problem.path}`)
    }
    return error.details.problems
  }
  assert.fail(`expected validation to fail for ${JSON.stringify(raw)}`)
}

/** Assert that validation fails with a problem at exactly this key path. */
function rejects(raw, path, pattern) {
  const problems = problemsOf(raw)
  const hit = problems.find((p) => p.path === path)
  assert.ok(hit, `expected a problem at ${path}, got ${JSON.stringify(problems)}`)
  if (pattern) assert.match(hit.message, pattern)
  return problems
}

/** Strip // comments from JSONC without touching strings. */
function stripJsonComments(text) {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      out += ch
      if (ch === '\\') out += text[++i]
      else if (ch === '"') inString = false
    } else if (ch === '"') {
      inString = true
      out += ch
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      out += '\n'
    } else {
      out += ch
    }
  }
  return out
}

test('DEFAULTS is exactly the config block of DESIGN.md section 4', () => {
  const design = readFileSync(fileURLToPath(new URL('../../docs/DESIGN.md', import.meta.url)), 'utf8')
  const section = design.slice(design.indexOf('## 4. Configuration'))
  const block = section.slice(section.indexOf('```jsonc') + '```jsonc'.length)
  const documented = JSON.parse(stripJsonComments(block.slice(0, block.indexOf('```'))))
  assert.deepEqual(DEFAULTS, documented)
  assert.deepEqual(Object.keys(DEFAULTS), Object.keys(documented), 'same key order as the document')
})

test('DEFAULTS spot checks', () => {
  assert.equal(DEFAULTS.version, 1)
  assert.equal(DEFAULTS.mainBranch, 'main')
  assert.equal(DEFAULTS.integrationBranch, 'ratchet/integration')
  assert.equal(DEFAULTS.worktreeRoot, '')
  assert.deepEqual(DEFAULTS.shell, ['/bin/sh', '-c'])
  assert.deepEqual(DEFAULTS.roles, { worker: [], planner: null, verifier: null, auditor: null, coach: null, manager: null })
  assert.deepEqual(DEFAULTS.limits.forbiddenPaths, ['.ratchet/**'])
  assert.equal(DEFAULTS.limits.attemptSeconds, 2700)
  assert.equal(DEFAULTS.limits.maxOutputBytes, 20000000)
  assert.equal(DEFAULTS.monitor.killGraceSeconds, 10)
  assert.equal(DEFAULTS.parallel.max, 1)
  assert.equal(DEFAULTS.verification.mode, 'required')
  assert.deepEqual(DEFAULTS.verification.canary, { required: true, maxAgeHours: 24 })
  assert.deepEqual(DEFAULTS.exit.undeterminedCodes, [124, 126, 127])
  assert.deepEqual(DEFAULTS.budget.frontier, { reserveCalls: 0, reserveUsd: 0, maxCallsPerDay: 40, maxUsdPerDay: 20, assumeUsdPerCall: 0.5, assumeUsdPerMinute: 0.5 })
})

test('DEFAULTS and the validated configuration are deep-frozen', () => {
  'use strict'
  assert.ok(Object.isFrozen(DEFAULTS))
  assert.ok(Object.isFrozen(DEFAULTS.limits))
  assert.ok(Object.isFrozen(DEFAULTS.limits.forbiddenPaths))
  assert.ok(Object.isFrozen(DEFAULTS.verification.canary))

  const config = validateConfig(base({ roles: { worker: ['w'] }, runners: { w: commandRunner({ env: { A: '1' } }) }, env: { X: 'y' } }))
  const frozen = [config, config.limits, config.limits.forbiddenPaths, config.roles, config.roles.worker, config.runners,
    config.runners.w, config.runners.w.argv, config.runners.w.env, config.env, config.shell, config.verification.canary,
    config.exit.undeterminedCodes, config.budget.frontier, config.project.regression]
  for (const part of frozen) assert.ok(Object.isFrozen(part))
  assert.throws(() => { config.parallel.max = 3 }, TypeError)
  assert.throws(() => { config.roles.worker.push('x') }, TypeError)
  assert.throws(() => { config.runners.extra = {} }, TypeError)
  assert.throws(() => { config.runners.w.argv[0] = 'rm' }, TypeError)
})

test('only version is required; everything else takes its default', () => {
  const config = validateConfig(base())
  assert.deepEqual(config, { ...structuredClone(DEFAULTS), verification: { ...DEFAULTS.verification, mode: 'off' } })
  rejects({ verification: { mode: 'off' } }, 'version', /required/)
  rejects({}, 'version')
  rejects(base({ version: 2 }), 'version', /must be 1/)
  rejects(base({ version: '1' }), 'version')
  rejects(base({ version: null }), 'version')
})

test('the defaults alone do not validate: a null verifier needs verification off, and the error names both keys', () => {
  for (const raw of [{ version: 1 }, structuredClone(DEFAULTS), { version: 1, verification: { mode: 'required' } }, { version: 1, verification: { mode: 'advisory' } }, { version: 1, roles: { verifier: null } }]) {
    const problems = problemsOf(raw)
    assert.equal(problems.length, 1, JSON.stringify(problems))
    const text = `${problems[0].path}: ${problems[0].message}`
    assert.ok(text.includes('roles.verifier'), text)
    assert.ok(text.includes('verification.mode'), text)
  }
  try {
    validateConfig({ version: 1, verification: { mode: 'advisory' } })
    assert.fail('should not validate')
  } catch (error) {
    assert.ok(error.message.includes('roles.verifier') && error.message.includes('verification.mode'))
    assert.ok(error.message.includes('advisory'))
  }
})

test('a null verifier is valid with verification.mode "off"; a named verifier is valid with any mode', () => {
  assert.equal(validateConfig({ version: 1, verification: { mode: 'off' } }).roles.verifier, null)
  assert.equal(validateConfig({ version: 1, roles: { verifier: null }, verification: { mode: 'off' } }).verification.mode, 'off')
  const runners = { v: commandRunner() }
  for (const mode of ['required', 'advisory', 'off']) {
    const config = validateConfig({ version: 1, roles: { verifier: 'v' }, runners, verification: { mode } })
    assert.equal(config.verification.mode, mode)
    assert.equal(config.roles.verifier, 'v')
  }
  const byDefault = validateConfig({ version: 1, roles: { verifier: 'v' }, runners })
  assert.equal(byDefault.verification.mode, 'required')
})

test('unknown keys are errors that name the key path', () => {
  rejects(base({ colour: 'red' }), 'colour', /unknown key/)
  rejects(base({ limits: { maxChangedLinez: 5 } }), 'limits.maxChangedLinez', /unknown key/)
  rejects(base({ project: { setup: { command: 'x' } } }), 'project.setup.command', /unknown key/)
  rejects(base({ verification: { mode: 'off', canary: { maxAge: 1 } } }), 'verification.canary.maxAge', /unknown key/)
  rejects(base({ budget: { frontier: { maxCalls: 1 } } }), 'budget.frontier.maxCalls', /unknown key/)
  rejects(base({ budget: { local: {} } }), 'budget.local', /unknown key/)
  rejects(base({ __proto__: null, $schema: 'x' }), '$schema', /unknown key/)
  const many = problemsOf(base({ a: 1, tick: { b: 2 }, plan: { c: 3 } }))
  assert.deepEqual(many.map((p) => p.path).sort(), ['a', 'plan.c', 'tick.b'], 'every problem is reported at once')
})

test('the configuration must be a JSON object', () => {
  for (const raw of [null, undefined, [], 'text', 42, true]) {
    const problems = problemsOf(raw)
    assert.match(problems[0].message, /must be a JSON object/)
  }
})

test('wrong types are rejected with the key path', () => {
  rejects(base({ mainBranch: 5 }), 'mainBranch', /expected a string/)
  rejects(base({ mainBranch: '' }), 'mainBranch', /must not be empty/)
  rejects(base({ worktreeRoot: null }), 'worktreeRoot')
  rejects(base({ shell: '/bin/sh -c' }), 'shell', /expected an array/)
  rejects(base({ shell: [] }), 'shell', /at least 1 item/)
  rejects(base({ shell: ['/bin/sh', 5] }), 'shell[1]')
  rejects(base({ shell: ['', '-c'] }), 'shell[0]')
  rejects(base({ env: [] }), 'env')
  rejects(base({ env: { PORT: 3000 } }), 'env.PORT', /expected a string/)
  rejects(base({ env: { 'A=B': 'x' } }), 'env.A=B')
  rejects(base({ project: 'x' }), 'project', /expected an object/)
  rejects(base({ project: { protected: 'test/**' } }), 'project.protected', /expected an array/)
  rejects(base({ project: { setup: { cmd: 5 } } }), 'project.setup.cmd')
  rejects(base({ project: { regression: { format: 'junit' } } }), 'project.regression.format', /"exit", "count", "tap"/)
  rejects(base({ roles: { worker: 'w' } }), 'roles.worker', /expected an array/)
  rejects(base({ roles: { worker: [5] } }), 'roles.worker[0]')
  rejects(base({ roles: { planner: 5 } }), 'roles.planner')
  rejects(base({ runners: [] }), 'runners')
  rejects(base({ attempts: { retryFrom: 'scratch' } }), 'attempts.retryFrom', /"base", "previous"/)
  rejects(base({ attempts: { blockedEscalatesTierFirst: 'yes' } }), 'attempts.blockedEscalatesTierFirst', /true or false/)
  rejects(base({ limits: { onTamper: 'ignore' } }), 'limits.onTamper', /"restore", "reject"/)
  rejects(base({ limits: { maxChangedLines: '800' } }), 'limits.maxChangedLines', /expected an integer/)
  rejects(base({ limits: { maxChangedFiles: 1.5 } }), 'limits.maxChangedFiles', /expected an integer/)
  rejects(base({ verification: { mode: 'sometimes' } }), 'verification.mode', /"required", "advisory", "off"/)
  rejects(base({ verification: { mode: 'off', onUnreproduced: 'ignore' } }), 'verification.onUnreproduced')
  rejects(base({ verification: { mode: 'off', canary: { required: 1 } } }), 'verification.canary.required')
  rejects(base({ plan: { auto: 'no' } }), 'plan.auto')
  rejects(base({ plan: { approval: 'robot' } }), 'plan.approval', /"human", "contract-gate"/)
  rejects(base({ notify: { cmd: null } }), 'notify.cmd')
  rejects(base({ retention: { keepFailedWorktrees: 0 } }), 'retention.keepFailedWorktrees')
  rejects(base({ exit: { undeterminedCodes: 124 } }), 'exit.undeterminedCodes')
  rejects(base({ exit: { undeterminedCodes: [124, 'x'] } }), 'exit.undeterminedCodes[1]')
  rejects(base({ tick: null }), 'tick', /expected an object/)
})

test('ranges are enforced', () => {
  rejects(base({ attempts: { perTier: 0 } }), 'attempts.perTier', /at least 1/)
  rejects(base({ attempts: { maxRebaseRetries: -1 } }), 'attempts.maxRebaseRetries', /at least 0/)
  rejects(base({ limits: { maxChangedLines: 0 } }), 'limits.maxChangedLines')
  rejects(base({ limits: { maxFileBytes: -5 } }), 'limits.maxFileBytes')
  rejects(base({ limits: { maxOutputBytes: 0 } }), 'limits.maxOutputBytes')
  rejects(base({ limits: { outputTailChars: -1 } }), 'limits.outputTailChars')
  rejects(base({ limits: { roleRetries: 0 } }), 'limits.roleRetries')
  rejects(base({ tick: { maxAttempts: 0 } }), 'tick.maxAttempts')
  rejects(base({ verification: { mode: 'off', maxRounds: -1 } }), 'verification.maxRounds')
  rejects(base({ verification: { mode: 'off', canary: { maxAgeHours: -1 } } }), 'verification.canary.maxAgeHours')
  rejects(base({ plan: { maxTasks: 0 } }), 'plan.maxTasks')
  rejects(base({ brief: { goalMaxChars: 0 } }), 'brief.goalMaxChars')
  rejects(base({ humanQueue: { maxAwaitingReview: -1 } }), 'humanQueue.maxAwaitingReview')
  rejects(base({ progress: { noProgressFailedAttempts: 0 } }), 'progress.noProgressFailedAttempts')
  rejects(base({ budget: { frontier: { maxCallsPerDay: -1 } } }), 'budget.frontier.maxCallsPerDay')
  rejects(base({ budget: { frontier: { maxCallsPerDay: 1.5 } } }), 'budget.frontier.maxCallsPerDay')
  rejects(base({ budget: { frontier: { maxUsdPerDay: -0.01 } } }), 'budget.frontier.maxUsdPerDay')
  rejects(base({ plugin: { maxContinuations: -1 } }), 'plugin.maxContinuations')
  rejects(base({ journal: { maxBytes: 0 } }), 'journal.maxBytes')
  rejects(base({ journal: { keep: -1 } }), 'journal.keep')
  rejects(base({ checkpoint: { maxChars: 0 } }), 'checkpoint.maxChars')
  rejects(base({ retention: { evidenceDays: -1 } }), 'retention.evidenceDays')
  rejects(base({ exit: { undeterminedCodes: [0] } }), 'exit.undeterminedCodes[0]')
  rejects(base({ exit: { undeterminedCodes: [256] } }), 'exit.undeterminedCodes[0]')
  rejects(base({ exit: { undeterminedCodes: [1.5] } }), 'exit.undeterminedCodes[0]')
})

test('small and zero values that have a meaning are accepted', () => {
  const config = validateConfig(base({
    attempts: { perTier: 1, maxRebaseRetries: 0 },
    limits: { maxChangedLines: 1, maxChangedFiles: 1, maxFileBytes: 1, maxChangedBytes: 1, maxOutputBytes: 1, outputTailChars: 0, roleRetries: 1 },
    tick: { maxAttempts: 1 },
    verification: { mode: 'off', maxRounds: 0, canary: { maxAgeHours: 0 } },
    humanQueue: { maxAwaitingReview: 0, maxOpenEscalations: 0 },
    progress: { noProgressFailedAttempts: 1 },
    budget: { frontier: { maxCallsPerDay: 0, maxUsdPerDay: 0, assumeUsdPerCall: 0, assumeUsdPerMinute: 0 } },
    plugin: { maxContinuations: 0 },
    journal: { maxBytes: 1, keep: 0 },
    checkpoint: { maxChars: 1 },
    retention: { evidenceDays: 0 },
    exit: { undeterminedCodes: [] },
  }))
  assert.equal(config.limits.maxOutputBytes, 1)
  assert.deepEqual(config.exit.undeterminedCodes, [])
  assert.equal(config.budget.frontier.maxCallsPerDay, 0)
})

test('parallel.max is 1 to 3', () => {
  for (const max of [1, 2, 3]) assert.equal(validateConfig(base({ parallel: { max } })).parallel.max, max)
  rejects(base({ parallel: { max: 4 } }), 'parallel.max', /at most 3/)
  rejects(base({ parallel: { max: 0 } }), 'parallel.max', /at least 1/)
  rejects(base({ parallel: { max: 2.5 } }), 'parallel.max')
  rejects(base({ parallel: { max: '2' } }), 'parallel.max')
})

test('durations are non-negative numbers of seconds and may be fractional', () => {
  const config = validateConfig(base({
    monitor: { pollSeconds: 0.2, killGraceSeconds: 0.5, stallSeconds: 1.5, silenceSeconds: 2.25 },
    limits: { attemptSeconds: 0.75 },
    tick: { maxSeconds: 1.5 },
    project: { setup: { timeoutSec: 0.1 } },
  }))
  assert.equal(config.monitor.pollSeconds, 0.2)
  assert.equal(config.monitor.killGraceSeconds, 0.5)
  assert.equal(config.limits.attemptSeconds, 0.75)
  assert.equal(config.project.setup.timeoutSec, 0.1)

  rejects(base({ monitor: { stallSeconds: -1 } }), 'monitor.stallSeconds', /at least 0/)
  rejects(base({ monitor: { silenceSeconds: -0.5 } }), 'monitor.silenceSeconds')
  rejects(base({ monitor: { killGraceSeconds: -1 } }), 'monitor.killGraceSeconds')
  rejects(base({ monitor: { pollSeconds: -1 } }), 'monitor.pollSeconds')
  rejects(base({ limits: { attemptSeconds: -10 } }), 'limits.attemptSeconds')
  rejects(base({ monitor: { stallSeconds: '60' } }), 'monitor.stallSeconds', /expected a number/)
  rejects(base({ monitor: { stallSeconds: Infinity } }), 'monitor.stallSeconds')
  rejects(base({ monitor: { stallSeconds: NaN } }), 'monitor.stallSeconds')
})

test('0 disables the monitors and the audit intervals', () => {
  const config = validateConfig(base({
    monitor: { stallSeconds: 0, silenceSeconds: 0, identicalCallKillAt: 0, identicalErrorKillAt: 0, killGraceSeconds: 0 },
    audit: { everyTicks: 0, everyAccepted: 0 },
  }))
  assert.equal(config.monitor.stallSeconds, 0)
  assert.equal(config.monitor.silenceSeconds, 0)
  assert.equal(config.monitor.identicalCallKillAt, 0)
  assert.equal(config.monitor.identicalErrorKillAt, 0)
  assert.equal(config.audit.everyTicks, 0)
  assert.equal(config.audit.everyAccepted, 0)
  rejects(base({ monitor: { identicalCallKillAt: -1 } }), 'monitor.identicalCallKillAt')
  rejects(base({ monitor: { identicalErrorKillAt: 2.5 } }), 'monitor.identicalErrorKillAt')
  rejects(base({ audit: { everyTicks: -1 } }), 'audit.everyTicks')
  rejects(base({ audit: { everyAccepted: 0.5 } }), 'audit.everyAccepted')
})

test('monitor.trespass switches the trespass monitor (section 9.4, docs/review/trespass-notes.md): a boolean, on when absent', () => {
  assert.equal(validateConfig(base({ monitor: { trespass: false } })).monitor.trespass, false)
  assert.equal(validateConfig(base({ monitor: { trespass: true } })).monitor.trespass, true)
  // Not a key of DEFAULTS until the section 4 block shows it (DEFAULTS equals that block); absent means on.
  assert.equal(Object.hasOwn(validateConfig(base()).monitor, 'trespass'), false)
  assert.equal(trespassEnabled(validateConfig(base())), true)
  assert.equal(trespassEnabled(validateConfig(base({ monitor: { trespass: false } }))), false)
  rejects(base({ monitor: { trespass: 'yes' } }), 'monitor.trespass', /true or false/)
  rejects(base({ monitor: { trespass: 0 } }), 'monitor.trespass', /true or false/)
})

test('0 is an error for every timeoutSec, for attemptSeconds, pollSeconds and tick.maxSeconds', () => {
  rejects(base({ project: { setup: { timeoutSec: 0 } } }), 'project.setup.timeoutSec', /greater than 0/)
  rejects(base({ project: { regression: { timeoutSec: 0 } } }), 'project.regression.timeoutSec', /greater than 0/)
  rejects(base({ goal: { timeoutSec: 0 } }), 'goal.timeoutSec', /greater than 0/)
  rejects(base({ verification: { mode: 'off', timeoutSec: 0 } }), 'verification.timeoutSec', /greater than 0/)
  rejects(base({ audit: { timeoutSec: 0 } }), 'audit.timeoutSec', /greater than 0/)
  rejects(base({ plan: { timeoutSec: 0 } }), 'plan.timeoutSec', /greater than 0/)
  rejects(base({ limits: { attemptSeconds: 0 } }), 'limits.attemptSeconds', /greater than 0/)
  rejects(base({ monitor: { pollSeconds: 0 } }), 'monitor.pollSeconds', /greater than 0/)
  rejects(base({ tick: { maxSeconds: 0 } }), 'tick.maxSeconds', /greater than 0/)
})

test('globs in project.protected and limits.forbiddenPaths must be able to match something', () => {
  const config = validateConfig(base({ project: { protected: ['test/**', 'package.json', '*.lock', '**/*.snap'] }, limits: { forbiddenPaths: ['.ratchet/**', 'secrets/**'] } }))
  assert.deepEqual(config.project.protected, ['test/**', 'package.json', '*.lock', '**/*.snap'])
  assert.deepEqual(config.limits.forbiddenPaths, ['.ratchet/**', 'secrets/**'])
  rejects(base({ project: { protected: ['test/'] } }), 'project.protected[0]')
  rejects(base({ project: { protected: ['ok/**', '/abs/**'] } }), 'project.protected[1]')
  rejects(base({ project: { protected: [''] } }), 'project.protected[0]')
  rejects(base({ project: { protected: [5] } }), 'project.protected[0]')
  rejects(base({ limits: { forbiddenPaths: ['../outside/**'] } }), 'limits.forbiddenPaths[0]')
})

test('branch names: mainBranch is outside ratchet/, integrationBranch is inside it', () => {
  const config = validateConfig(base({ mainBranch: 'release/2026.11', integrationBranch: 'ratchet/next' }))
  assert.equal(config.mainBranch, 'release/2026.11')
  assert.equal(config.integrationBranch, 'ratchet/next')
  rejects(base({ integrationBranch: 'integration' }), 'integrationBranch', /ratchet\//)
  rejects(base({ integrationBranch: 'main' }), 'integrationBranch')
  rejects(base({ integrationBranch: 'ratchet/task/T0001' }), 'integrationBranch', /reserved/)
  rejects(base({ integrationBranch: 'ratchet/wip' }), 'integrationBranch', /reserved/)
  rejects(base({ integrationBranch: 'ratchet/contract/x' }), 'integrationBranch', /reserved/)
  rejects(base({ integrationBranch: 'ratchet/' }), 'integrationBranch')
  rejects(base({ mainBranch: 'ratchet/integration' }), 'mainBranch', /ratchet\//)
  for (const bad of ['-main', 'has space', 'a..b', 'a~1', 'a:b', 'a^', 'what?', 'star*', 'a[b', 'a\\b', '/lead', 'trail/', 'a//b', 'end.', 'x.lock', '.hidden', 'a/.b', '@', 'a@{b']) {
    rejects(base({ mainBranch: bad }), 'mainBranch')
  }
})

test('worktreeRoot is a string; "~" is refused because it is not expanded', () => {
  assert.equal(validateConfig(base({ worktreeRoot: '/big disk/ratchet work' })).worktreeRoot, '/big disk/ratchet work')
  assert.equal(validateConfig(base({ worktreeRoot: '' })).worktreeRoot, '')
  rejects(base({ worktreeRoot: '~/work' }), 'worktreeRoot', /not expanded/)
  rejects(base({ worktreeRoot: 5 }), 'worktreeRoot')
})

test('regression format "count" needs a passCountRegex with a capture group', () => {
  const ok = validateConfig(base({ project: { regression: { cmd: 'npm test', format: 'count', passCountRegex: '^# pass (\\d+)$' } } }))
  assert.equal(ok.project.regression.passCountRegex, '^# pass (\\d+)$')
  rejects(base({ project: { regression: { format: 'count' } } }), 'project.regression.passCountRegex', /project\.regression\.format/)
  rejects(base({ project: { regression: { format: 'count', passCountRegex: 'pass \\d+' } } }), 'project.regression.passCountRegex', /capture group/)
  rejects(base({ project: { regression: { passCountRegex: '(unclosed' } } }), 'project.regression.passCountRegex', /regular expression/)
  assert.equal(validateConfig(base({ project: { regression: { format: 'tap', passCountRegex: '' } } })).project.regression.format, 'tap')
})

test('user values are merged over the defaults: objects merge, arrays and scalars replace', () => {
  const config = validateConfig(base({
    limits: { maxChangedLines: 10, forbiddenPaths: ['secrets/**'] },
    verification: { mode: 'off', canary: { required: false } },
    monitor: { pollSeconds: 0.2 },
    shell: ['/bin/bash', '-lc'],
    env: { CI: '1' },
    exit: { undeterminedCodes: [99] },
  }))
  assert.equal(config.limits.maxChangedLines, 10)
  assert.equal(config.limits.maxChangedFiles, 40, 'sibling keys keep their defaults')
  assert.deepEqual(config.limits.forbiddenPaths, ['secrets/**'], 'an array replaces the default array')
  assert.deepEqual(config.verification.canary, { required: false, maxAgeHours: 24 })
  assert.equal(config.verification.maxRounds, 2)
  assert.equal(config.monitor.pollSeconds, 0.2)
  assert.equal(config.monitor.stallSeconds, 1200)
  assert.deepEqual(config.shell, ['/bin/bash', '-lc'])
  assert.deepEqual(config.env, { CI: '1' })
  assert.deepEqual(config.exit.undeterminedCodes, [99])
  assert.deepEqual(DEFAULTS.limits.forbiddenPaths, ['.ratchet/**'], 'the defaults are untouched')
})

test('validation does not change its input and accepts its own output', () => {
  const raw = base({ roles: { worker: ['w'] }, runners: { w: commandRunner() }, limits: { maxChangedLines: 5 } })
  const snapshot = structuredClone(raw)
  const config = validateConfig(raw)
  assert.deepEqual(raw, snapshot)
  assert.equal(Object.isFrozen(raw), false)
  assert.deepEqual(validateConfig(config), config, 'a validated configuration validates to itself')
})

test('a command runner as the test kit builds it validates, with defaults filled in', () => {
  const config = validateConfig(base({ roles: { worker: ['w'] }, runners: { w: commandRunner() } }))
  assert.deepEqual(config.runners.w, {
    preset: 'command', frontier: false, env: {}, stdin: 'prompt', format: 'dsh-json', argv: ['/usr/bin/node', '/abs/agent.mjs'],
  })
  const custom = validateConfig(base({ runners: { text: { preset: 'command', argv: ['agent', '{promptFile}', '{outDir}', '{cwd}', ''], format: 'text', stdin: 'none', frontier: true, env: { KEY: 'v' } } } }))
  assert.deepEqual(custom.runners.text, {
    preset: 'command', frontier: true, env: { KEY: 'v' }, stdin: 'none', argv: ['agent', '{promptFile}', '{outDir}', '{cwd}', ''], format: 'text',
  })
})

test('a command runner needs argv and format', () => {
  rejects(base({ runners: { w: { preset: 'command', format: 'text' } } }), 'runners.w.argv', /needs argv/)
  rejects(base({ runners: { w: { preset: 'command', argv: ['x'] } } }), 'runners.w.format', /needs format/)
  rejects(base({ runners: { w: { preset: 'command', argv: [], format: 'text' } } }), 'runners.w.argv')
  rejects(base({ runners: { w: { preset: 'command', argv: [''], format: 'text' } } }), 'runners.w.argv[0]')
  rejects(base({ runners: { w: { preset: 'command', argv: 'node agent.mjs', format: 'text' } } }), 'runners.w.argv')
  rejects(base({ runners: { w: { preset: 'command', argv: ['x', 5], format: 'text' } } }), 'runners.w.argv[1]')
  rejects(base({ runners: { w: { preset: 'command', argv: ['x'], format: 'xml' } } }), 'runners.w.format')
  rejects(base({ runners: { w: { preset: 'command', argv: ['x'], format: 'text', stdin: 'file' } } }), 'runners.w.stdin')
  rejects(base({ runners: { w: { preset: 'command', argv: ['x'], format: 'text', frontier: 'yes' } } }), 'runners.w.frontier')
  rejects(base({ runners: { w: { preset: 'command', argv: ['x'], format: 'text', env: { A: 1 } } } }), 'runners.w.env.A')
})

test('a claude runner needs model: runners are pinned, never left to a default', () => {
  rejects(base({ runners: { c: { preset: 'claude' } } }), 'runners.c.model', /needs a non-empty model/)
  rejects(base({ runners: { c: { preset: 'claude', model: '' } } }), 'runners.c.model', /needs a non-empty model/)
  rejects(base({ runners: { c: { preset: 'claude', model: 5 } } }), 'runners.c.model')
  const config = validateConfig(base({ runners: { c: { preset: 'claude', model: 'claude-sonnet-4-5', frontier: true } } }))
  assert.deepEqual(config.runners.c, {
    preset: 'claude', frontier: true, env: {}, format: 'claude-stream-json', claudeBin: 'claude', permissionMode: '',
    allowedTools: [], extraArgs: [], model: 'claude-sonnet-4-5',
  })
  const full = validateConfig(base({ runners: { c: { preset: 'claude', model: 'm', claudeBin: '/opt/claude', permissionMode: 'acceptEdits', allowedTools: ['Read', 'Edit'], extraArgs: ['--verbose'], format: 'claude-stream-json' } } }))
  assert.deepEqual(full.runners.c.allowedTools, ['Read', 'Edit'])
  assert.equal(full.runners.c.claudeBin, '/opt/claude')
  rejects(base({ runners: { c: { preset: 'claude', model: 'm', format: 'dsh-json' } } }), 'runners.c.format')
  rejects(base({ runners: { c: { preset: 'claude', model: 'm', allowedTools: 'Read' } } }), 'runners.c.allowedTools')
})

test('a dsh runner needs profile: runners are pinned, never left to a default', () => {
  rejects(base({ runners: { local: { preset: 'dsh' } } }), 'runners.local.profile', /needs a non-empty profile/)
  rejects(base({ runners: { local: { preset: 'dsh', profile: '' } } }), 'runners.local.profile', /needs a non-empty profile/)
  rejects(base({ runners: { local: { preset: 'dsh', profile: null } } }), 'runners.local.profile')
  const config = validateConfig(base({ runners: { local: { preset: 'dsh', profile: 'headless' } } }))
  assert.deepEqual(config.runners.local, {
    preset: 'dsh', frontier: false, env: {}, format: 'dsh-json',
    dshBin: '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
    patches: [], permissionMode: 'workspace-write', approvalPolicy: 'never', addDirs: [], requireCleanStart: true, followModel: null,
    profile: 'headless',
  })
  const full = validateConfig(base({ runners: { local: { preset: 'dsh', profile: 'headless', dshBin: '/opt/dsh', patches: ['/abs/overlay.yml'], permissionMode: 'read-only', approvalPolicy: 'ask', addDirs: ['/abs/extra dir'], requireCleanStart: false } } }))
  assert.deepEqual(full.runners.local.patches, ['/abs/overlay.yml'])
  assert.equal(full.runners.local.requireCleanStart, false)
  rejects(base({ runners: { local: { preset: 'dsh', profile: 'p', patches: ['relative.yml'] } } }), 'runners.local.patches[0]', /absolute/)
  rejects(base({ runners: { local: { preset: 'dsh', profile: 'p', addDirs: ['rel'] } } }), 'runners.local.addDirs[0]', /absolute/)
  rejects(base({ runners: { local: { preset: 'dsh', profile: 'p', approvalPolicy: 'always' } } }), 'runners.local.approvalPolicy')
  rejects(base({ runners: { local: { preset: 'dsh', profile: 'p', permissionMode: '' } } }), 'runners.local.permissionMode')
  rejects(base({ runners: { local: { preset: 'dsh', profile: 'p', format: 'text' } } }), 'runners.local.format')
  rejects(base({ runners: { local: { preset: 'dsh', profile: 'p', requireCleanStart: 'yes' } } }), 'runners.local.requireCleanStart')
})

test('runner definitions: preset is required and keys must belong to the preset', () => {
  rejects(base({ runners: { x: {} } }), 'runners.x.preset', /required/)
  rejects(base({ runners: { x: { preset: 'gpt' } } }), 'runners.x.preset', /"dsh", "claude", "command"/)
  rejects(base({ runners: { x: 'claude' } }), 'runners.x')
  rejects(base({ runners: { x: null } }), 'runners.x')
  rejects(base({ runners: { x: { preset: 'command', argv: ['a'], format: 'text', colour: 1 } } }), 'runners.x.colour', /unknown key/)
  rejects(base({ runners: { x: { preset: 'command', argv: ['a'], format: 'text', model: 'm' } } }), 'runners.x.model', /not valid for preset "command"/)
  rejects(base({ runners: { x: { preset: 'dsh', profile: 'p', argv: ['a'] } } }), 'runners.x.argv', /not valid for preset "dsh"/)
  rejects(base({ runners: { x: { preset: 'claude', model: 'm', profile: 'p' } } }), 'runners.x.profile', /not valid for preset "claude"/)
  rejects(base({ runners: { x: { preset: 'claude', model: 'm', stdin: 'none' } } }), 'runners.x.stdin')
  rejects(base({ runners: { 'bad name': commandRunner() } }), 'runners.bad name', /runner name/)
  rejects(base({ runners: { '': commandRunner() } }), 'runners.')
  rejects(base({ runners: { '.hidden': commandRunner() } }), 'runners..hidden')
  assert.deepEqual([...RUNNER_PRESETS], ['dsh', 'claude', 'command'])
  assert.deepEqual([...RUNNER_FORMATS], ['dsh-json', 'claude-stream-json', 'text'])
  assert.ok(Object.isFrozen(RUNNER_DEFAULTS.dsh))
  assert.equal('profile' in RUNNER_DEFAULTS.dsh, false)
  assert.equal('model' in RUNNER_DEFAULTS.claude, false)
})

test('roles must name runners that exist', () => {
  const runners = { cheap: commandRunner(), strong: commandRunner({ frontier: true }) }
  const config = validateConfig({ version: 1, roles: { worker: ['cheap', 'strong'], planner: 'strong', verifier: 'strong', auditor: 'strong' }, runners })
  assert.deepEqual(config.roles, { worker: ['cheap', 'strong'], planner: 'strong', verifier: 'strong', auditor: 'strong', coach: null, manager: null })

  rejects(base({ roles: { worker: ['ghost'] } }), 'roles.worker[0]', /not defined in runners/)
  rejects(base({ roles: { worker: ['cheap', 'ghost'] }, runners }), 'roles.worker[1]', /"ghost"/)
  rejects(base({ roles: { planner: 'ghost' }, runners }), 'roles.planner', /not defined in runners/)
  rejects(base({ roles: { auditor: 'ghost' }, runners }), 'roles.auditor', /not defined in runners/)
  rejects({ version: 1, roles: { verifier: 'ghost' }, runners }, 'roles.verifier', /not defined in runners/)
  rejects(base({ roles: { worker: ['toString'] }, runners }), 'roles.worker[0]', /not defined in runners/)
  rejects(base({ roles: { worker: [''] }, runners }), 'roles.worker[0]')
  assert.deepEqual(validateConfig(base({ roles: { worker: ['cheap', 'cheap'] }, runners })).roles.worker, ['cheap', 'cheap'], 'a ladder may repeat a runner')
  assert.deepEqual(validateConfig(base({ roles: { worker: [] } })).roles.worker, [], 'an empty ladder is valid configuration')
})

test('the test kit\'s FAST settings validate on top of the initial configuration', () => {
  const fast = {
    limits: { attemptSeconds: 60 },
    monitor: { pollSeconds: 0.2, killGraceSeconds: 1, stallSeconds: 60, silenceSeconds: 60 },
    tick: { maxSeconds: 120 },
    verification: { timeoutSec: 60, canary: { required: false } },
    audit: { timeoutSec: 60 },
    plan: { timeoutSec: 60 },
  }
  const initial = initConfig({ mainBranch: 'main' })
  const merged = {
    ...initial,
    worktreeRoot: '/tmp/aux/work',
    limits: { ...initial.limits, ...fast.limits },
    monitor: { ...initial.monitor, ...fast.monitor },
    tick: { ...initial.tick, ...fast.tick },
    verification: { ...initial.verification, ...fast.verification, canary: { ...initial.verification.canary, ...fast.verification.canary } },
    audit: { ...initial.audit, ...fast.audit },
    plan: { ...initial.plan, ...fast.plan },
    roles: { ...initial.roles, worker: ['w'] },
    runners: { w: commandRunner() },
  }
  const config = validateConfig(merged)
  assert.equal(config.verification.mode, 'off')
  assert.equal(config.monitor.pollSeconds, 0.2)
  assert.equal(config.worktreeRoot, '/tmp/aux/work')
})

test('initConfig is the file `ratchet init` writes: all defaults, the main branch, verification off', () => {
  const config = initConfig({ mainBranch: 'trunk' })
  assert.equal(config.mainBranch, 'trunk')
  assert.equal(config.verification.mode, 'off', 'written explicitly so a new project validates')
  assert.deepEqual(config, { ...structuredClone(DEFAULTS), authorization: { mode: 'project' }, plan: { ...DEFAULTS.plan, approval: 'contract-gate' }, testFixes: { ...DEFAULTS.testFixes, approval: 'reviewer' }, mainBranch: 'trunk', verification: { ...DEFAULTS.verification, mode: 'off' } })
  assert.equal(Object.isFrozen(config), false, 'a plain object, ready to be written')
  assert.equal(Object.isFrozen(config.verification), false)
  config.limits.forbiddenPaths.push('x/**')
  assert.deepEqual(DEFAULTS.limits.forbiddenPaths, ['.ratchet/**'], 'it shares nothing with DEFAULTS')

  const validated = validateConfig(JSON.parse(JSON.stringify(initConfig())))
  assert.equal(validated.mainBranch, 'main')
  assert.equal(validated.verification.mode, 'off')
  assert.equal(validated.roles.verifier, null)

  assert.throws(() => initConfig({ mainBranch: 'bad branch' }), (e) => e instanceof RatchetError && e.code === 'E_CONFIG' && exitCodeFor(e) === 3)
  assert.throws(() => initConfig({ mainBranch: '' }), (e) => e.code === 'E_CONFIG')
})

test('loadConfig reads, validates and freezes a file', () => {
  const dir = tmp()
  const file = join(dir, 'config.json')
  writeFileSync(file, JSON.stringify(base({ parallel: { max: 2 } }), null, 2))
  const config = loadConfig(file)
  assert.equal(config.parallel.max, 2)
  assert.equal(config.limits.maxChangedLines, 800)
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.parallel))

  writeFileSync(file, `﻿${JSON.stringify(base())}`)
  assert.equal(loadConfig(file).version, 1, 'a byte-order mark is tolerated')
})

test('loadConfig: a missing file, invalid JSON and invalid content are configuration errors (exit 3)', () => {
  const dir = tmp()
  const file = join(dir, 'config.json')
  assert.throws(() => loadConfig(file), (e) => e instanceof RatchetError && e.code === 'E_CONFIG_MISSING' && exitCodeFor(e) === 3 && e.message.includes(file))

  writeFileSync(file, '{ "version": 1, ')
  assert.throws(() => loadConfig(file), (e) => e instanceof RatchetError && e.code === 'E_CONFIG' && exitCodeFor(e) === 3 && e.message.includes(file) && /JSON/.test(e.message))

  writeFileSync(file, JSON.stringify(base({ parallel: { max: 9 } })))
  assert.throws(() => loadConfig(file), (e) => e.code === 'E_CONFIG' && e.message.includes('parallel.max') && e.message.includes(file) && e.details.source === file)

  writeFileSync(file, '[]')
  assert.throws(() => loadConfig(file), (e) => e.code === 'E_CONFIG' && /JSON object/.test(e.message))

  writeFileSync(file, '// a comment\n{ "version": 1 }')
  assert.throws(() => loadConfig(file), (e) => e.code === 'E_CONFIG', 'config.json is JSON, not JSONC')
})

test('hasCommand: an empty or blank cmd means the step is not configured', () => {
  assert.equal(hasCommand(''), false)
  assert.equal(hasCommand('   '), false)
  assert.equal(hasCommand('\n\t'), false)
  assert.equal(hasCommand(undefined), false)
  assert.equal(hasCommand(null), false)
  assert.equal(hasCommand('npm test'), true)
  assert.equal(hasCommand(DEFAULTS.project.setup.cmd), false)
  assert.equal(hasCommand(DEFAULTS.project.regression.cmd), false)
  assert.equal(hasCommand(DEFAULTS.goal.doneCmd), false)
})

test('agentTimeoutCap and boundedTimeout: a timeout an agent chose is bounded by that role\'s timeoutSec; a human\'s is not', () => {
  const config = validateConfig(base({ plan: { timeoutSec: 40 }, verification: { mode: 'off', timeoutSec: 50 }, audit: { timeoutSec: 60 } }))
  assert.deepEqual(['planner', 'verifier', 'auditor', 'human', undefined].map((origin) => agentTimeoutCap(config, origin)), [40, 50, 60, null, null])
  assert.equal(boundedTimeout(config, 'planner', 1e9), 40)
  assert.equal(boundedTimeout(config, 'planner', 5), 5)
  assert.equal(boundedTimeout(config, 'verifier', 51), 50)
  assert.equal(boundedTimeout(config, 'auditor', 300), 60)
  assert.equal(boundedTimeout(config, 'human', 1e9), 1e9)
  assert.deepEqual([DEFAULTS.plan.timeoutSec, DEFAULTS.verification.timeoutSec, DEFAULTS.audit.timeoutSec], [1800, 1200, 1200], 'the defaults of section 4')
})

test('NX-12: under lateFindings "defer", deferFromRound past maxRounds + 1 is refused: no such round is ever reviewed, so nothing would be deferred', () => {
  const runners = { v: commandRunner() }
  const config = (verification) => ({ version: 1, roles: { verifier: 'v' }, runners, verification })
  assert.throws(() => validateConfig(config({ lateFindings: 'defer', maxRounds: 2, deferFromRound: 4 })), (error) => error instanceof RatchetError && /verification\.deferFromRound/.test(error.message) && /at most 3/.test(error.message))
  assert.throws(() => validateConfig(config({ lateFindings: 'defer', deferFromRound: 9 })), /verification\.deferFromRound/, 'against the default maxRounds too')
  assert.equal(validateConfig(config({ lateFindings: 'defer', maxRounds: 2, deferFromRound: 3 })).verification.deferFromRound, 3, 'the last round reviewed')
  assert.equal(validateConfig(config({ lateFindings: 'block', maxRounds: 2, deferFromRound: 9 })).verification.deferFromRound, 9, 'under "block" it decides nothing')
})
