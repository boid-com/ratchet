import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { diagnosedFailureFingerprint, repeatsDiagnosis, runBatch } from '../../src/batch.mjs'
import { openEscalation, resolveEscalation } from '../../src/escalations.mjs'
import { integrationRef } from '../../src/ledger.mjs'
import { baselineKey, changeState, measureBaseline, tapFailureDiagnostics } from '../../src/regression.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

test('a failing TAP baseline persists its complete output digest', async () => {
  const project = await startProject({ config: {
    project: { protected: ['test/**'], regression: {
      cmd: "printf 'TAP version 13\\nnot ok 1 - relic collection\\n  ---\\n  duration_ms: 12.3\\n  error: missing relic\\n  ...\\n'; printf '%05000d' 0; exit 1", format: 'tap', schedule: 'batched',
    } },
  } })
  const measured = await measureBaseline(project.ctx, { commit: project.head })
  assert.equal(measured.entry.state, 'fail')
  assert.match(measured.entry.outputSha256, /^[a-f0-9]{64}$/)
  assert.match(measured.entry.failureDiagnostics, /^[a-f0-9]{64}$/)
  assert.match(measured.entry.failureExcerpt, /error: missing relic/)
  assert.doesNotMatch(measured.entry.outputTail, /missing relic/, 'the excerpt retains a failure outside the suite tail')
  assert.ok(measured.entry.failureExcerpt.length <= 4000)
  assert.equal(loadState(project.ctx).baselines[project.head].outputSha256, measured.entry.outputSha256)
  assert.equal(loadState(project.ctx).baselines[project.head].failureDiagnostics, measured.entry.failureDiagnostics)
  assert.equal(loadState(project.ctx).baselines[project.head].failureExcerpt, measured.entry.failureExcerpt)
})

test('a disabled output-tail policy also suppresses failure excerpts', async () => {
  const project = await startProject({ config: {
    limits: { outputTailChars: 0 },
    project: { protected: ['test/**'], regression: {
      cmd: "printf 'not ok 1 - relic\\n  ---\\n  error: missing relic\\n  ...\\n'; exit 1", format: 'tap', schedule: 'batched',
    } },
  } })
  const measured = await measureBaseline(project.ctx, { commit: project.head })
  assert.equal(measured.entry.failureExcerpt, undefined)
  assert.equal(measured.entry.outputTail, undefined)
  assert.match(measured.entry.failureDiagnostics, /^[a-f0-9]{64}$/)
})

test('an unresolved diagnosis is reused only for the same tree and exact failure evidence', async () => {
  const project = await startProject()
  const { ctx } = project
  const entry = {
    state: 'fail', run: 'fail', format: 'tap', key: 'suite-key',
    outputSha256: 'a'.repeat(64), failureDiagnostics: 'c'.repeat(64), failed: { 'relic collection': 1 },
  }
  const fingerprint = diagnosedFailureFingerprint(ctx.config, entry, ctx.env)
  assert.match(fingerprint, /^[a-f0-9]{64}$/)
  const before = { green: project.head, failing: { tip: 'old', diagnosis: { fingerprint, green: project.head, escalationId: 'missing' } } }
  let tree = 'tree-a'
  const mock = { ...ctx, git: {
    resolveCommit: async () => 'old',
    treeOf: async (commit) => commit === 'old' ? 'tree-a' : tree,
  } }
  const run = { ctx: mock, before, tip: 'new' }

  assert.equal(await repeatsDiagnosis(run, entry), false, 'no open diagnosis')
  const escalation = await openEscalation(ctx, {
    kind: 'infra', question: 'Investigate the failing suite', context: { hold: 'baseline' }, notify: false,
  })
  before.failing.diagnosis.escalationId = escalation.id
  assert.equal(await repeatsDiagnosis(run, entry), true)
  tree = 'tree-b'
  assert.equal(await repeatsDiagnosis(run, entry), false, 'changed source tree')
  tree = 'tree-a'
  assert.equal(await repeatsDiagnosis(run, { ...entry, failureDiagnostics: 'b'.repeat(64) }), false, 'different failure diagnostics')
  assert.equal(await repeatsDiagnosis(run, { ...entry, outputSha256: 'b'.repeat(64) }), true, 'volatile full output may differ')
  assert.equal(await repeatsDiagnosis(run, { ...entry, failed: { 'another test': 1 } }), false, 'different named failure')
  assert.equal(await repeatsDiagnosis(run, { ...entry, failureDiagnostics: undefined }), false, 'old baseline has no diagnostics')
  assert.equal(await repeatsDiagnosis(run, { ...entry, outputSha256: undefined }), false, 'raw evidence remains required')
  assert.equal(await repeatsDiagnosis(run, { ...entry, state: 'undetermined' }), false)
  assert.equal(await repeatsDiagnosis(run, { ...entry, state: 'pass', run: 'pass' }), false)
  assert.equal(await repeatsDiagnosis({ ...run, before: { ...before, failing: { ...before.failing, held: true } } }, entry), false)
  assert.equal(await repeatsDiagnosis({ ...run, before: { ...before, green: 'other' } }, entry), false)
  assert.notEqual(fingerprint, diagnosedFailureFingerprint(ctx.config, entry, { ...ctx.env, RATCHET_DIAGNOSIS_TEST: 'changed' }))
  const changed = structuredClone(ctx.config)
  changed.project.regression.retired = ['relic collection']
  assert.notEqual(fingerprint, diagnosedFailureFingerprint(changed, entry, ctx.env), 'test discovery changed')
  resolveEscalation(ctx, escalation.id, { answer: 'Fixed' })
  assert.equal(await repeatsDiagnosis(run, entry), false, 'resolved diagnosis')
})

test('a new commit with identical tree and failure evidence does not bisect an open diagnosis', async () => {
  const project = await startProject({ config: {
    project: { protected: ['test/**'], regression: { cmd: 'sh test/suite.sh', format: 'tap', schedule: 'batched' } },
  } })
  const { ctx } = project
  const old = project.head
  const tree = await ctx.git.treeOf(old)
  const tip = await ctx.git.commitTree({ tree, parents: [old], message: 'metadata only' })
  await ctx.git.updateRef(integrationRef(ctx.config), tip, old)
  const entry = {
    state: 'fail', run: 'fail', setup: 'skipped', format: 'tap', key: baselineKey(ctx.config),
    at: ctx.clock.iso(), exitCode: 1, passCount: 0, passed: {}, failed: { 'relic collection': 1 },
    outputSha256: 'a'.repeat(64), failureDiagnostics: 'c'.repeat(64), detail: 'failed',
  }
  const fingerprint = diagnosedFailureFingerprint(ctx.config, entry, ctx.env)
  const escalation = await openEscalation(ctx, {
    kind: 'infra', question: 'Investigate the failing suite', context: { hold: 'baseline' }, notify: false,
  })
  changeState(ctx, null, (state) => {
    state.integration = tip
    state.baselines = { [tip]: entry }
    state.batch = { green: null, at: null, acceptedSince: 0, runs: 1,
      failing: { tip: old, at: ctx.clock.iso(), diagnosis: { fingerprint, green: null, escalationId: escalation.id } } }
  })
  const outcome = await runBatch(ctx, { state: loadState(ctx) })
  assert.equal(outcome.result, 'fail')
  assert.deepEqual(outcome.reverted, [])
  assert.equal(project.events('batch.result').at(-1).reason, 'unchanged-failure')
  assert.equal(loadState(ctx).batch.failing.tip, tip)
  assert.equal(loadState(ctx).batch.green, null, 'a repeated failure is never promoted')
})

test('TAP failure diagnostics ignore only explicit volatile fields and reject ambiguous failures', () => {
  const tap = (duration, runId, detail) => `TAP version 13
# some unrelated successful test had a different duration
ok 1 - unrelated
  ---
  duration_ms: 123.456
  ...
not ok 2 - retain the actual Jungle gameplay mix
  ---
  duration_ms: ${duration}
  runId: '${runId}'
  type: 'test'
  failureType: 'testCodeFailure'
  error: |-
    ${detail}
  code: 'ERR_ASSERTION'
  stack: |-
    AssertionError at test/live-mix.test.mjs:42:1
  ...
1..2
# duration_ms 4000
`
  const failed = { 'retain the actual Jungle gameplay mix': 1 }
  const first = tapFailureDiagnostics(tap('100.5', '11111111-1111-4111-8111-111111111111', 'profile is missing'), failed)
  assert.match(first, /^[a-f0-9]{64}$/)
  assert.equal(tapFailureDiagnostics(tap('999.3', '11111111-1111-4111-8111-111111111111', 'profile is missing'), failed), first)
  assert.notEqual(tapFailureDiagnostics(tap('999.3', '22222222-2222-4222-8222-222222222222', 'profile is missing'), failed), first, 'run IDs may identify meaningful external state')
  assert.notEqual(tapFailureDiagnostics(tap('100.5', '11111111-1111-4111-8111-111111111111', 'stale recording'), failed), first)
  const loggedA = tap('100.5', '11111111-1111-4111-8111-111111111111', 'profile is missing').replace('not ok 2', '# audio setup: socket refused\nnot ok 2')
  const loggedB = loggedA.replace('socket refused', 'permission denied')
  assert.notEqual(tapFailureDiagnostics(loggedA, failed), tapFailureDiagnostics(loggedB, failed), 'TAP comments can contain the actual cause')
  const movedLog = loggedA.replace('# audio setup: socket refused\nnot ok 2', 'not ok 2').replace('  ...\n1..2', '  ...\n# audio setup: socket refused\n1..2')
  assert.notEqual(tapFailureDiagnostics(loggedA, failed), tapFailureDiagnostics(movedLog, failed), 'comments retain their position relative to failures')
  assert.notEqual(tapFailureDiagnostics(loggedA.replace('not ok 2 - retain the actual Jungle gameplay mix', 'not ok 2 - retain the actual Jungle gameplay mix # reason A'), failed),
    tapFailureDiagnostics(loggedA.replace('not ok 2 - retain the actual Jungle gameplay mix', 'not ok 2 - retain the actual Jungle gameplay mix # reason B'), failed), 'the failing result line is evidence')
  assert.notEqual(tapFailureDiagnostics(loggedA, failed), tapFailureDiagnostics(loggedA.replace('# duration_ms 4000', '# duration_ms 5000'), failed), 'outside-block timing-like lines are retained')
  assert.notEqual(tapFailureDiagnostics(loggedA, failed), tapFailureDiagnostics(loggedA.replace('  duration_ms: 123.456', '  duration_ms: 987.654'), failed), 'outside-block duration fields are retained')
  assert.notEqual(tapFailureDiagnostics(loggedA, failed), tapFailureDiagnostics(loggedA.replace('TAP version 13', 'TAP version 13\nplain diagnostic'), failed), 'plain output is retained')
  assert.equal(tapFailureDiagnostics(loggedA + '# ' + 'x'.repeat(2 * 1024 * 1024), failed), null, 'oversized transcript is ambiguous')
  assert.equal(tapFailureDiagnostics('not ok 1 - retain the actual Jungle gameplay mix\n', failed), null)
  assert.equal(tapFailureDiagnostics(tap('100.5', '11111111-1111-4111-8111-111111111111', 'profile is missing').replace('  ...\n1..2', '1..2'), failed), null)
  assert.equal(tapFailureDiagnostics(tap('100.5', '11111111-1111-4111-8111-111111111111', 'profile is missing'), { another: 1 }), null)
  assert.equal(tapFailureDiagnostics(tap('100.5', '11111111-1111-4111-8111-111111111111', 'profile is missing').replace('not ok 2', '  not ok 2'), failed), null)
  assert.equal(tapFailureDiagnostics(tap('100.5', '11111111-1111-4111-8111-111111111111', 'profile is missing').replace('    profile is missing\n', ''), failed), null)
  assert.equal(tapFailureDiagnostics(tap('100.5', '11111111-1111-4111-8111-111111111111', 'test failed'), failed), null)
  assert.equal(tapFailureDiagnostics(tap('100.5', '11111111-1111-4111-8111-111111111111', 'profile is missing').replace('  error: |-\n    profile is missing', '  error:'), failed), null)
  assert.equal(tapFailureDiagnostics(tap('100.5', '11111111-1111-4111-8111-111111111111', 'profile is missing').replace("  code: 'ERR_ASSERTION'", "  error: second problem\n  code: 'ERR_ASSERTION'"), failed), null)
})

test('a same-tip recheck investigates changed failure diagnostics and preserves clean promotion', async () => {
  const project = await startProject({ config: {
    project: { protected: ['test/**'], regression: { cmd: 'sh test/suite.sh', format: 'tap', schedule: 'batched', recheckBaseline: false } },
  } })
  const { ctx } = project
  const old = project.head
  project.write('src/fix.txt', 'new source\n')
  const tip = project.commit('new source')
  await ctx.git.updateRef(integrationRef(ctx.config), tip, old)
  const base = { setup: 'skipped', format: 'tap', key: baselineKey(ctx.config), detail: '', at: '2026-01-01T00:00:00.000Z' }
  const green = { ...base, state: 'pass', run: 'pass', exitCode: 0, passCount: 1, passed: { relic: 1 }, failed: {} }
  const failure = { ...base, at: '2099-01-01T00:00:00.000Z', state: 'fail', run: 'fail', exitCode: 1,
    passCount: 0, passed: {}, failed: { relic: 1 }, outputSha256: 'a'.repeat(64), failureDiagnostics: 'c'.repeat(64) }
  const fingerprint = diagnosedFailureFingerprint(ctx.config, failure, ctx.env)
  const question = await openEscalation(ctx, { kind: 'infra', question: 'Investigate the failing suite',
    context: { hold: 'baseline' }, notify: false })
  changeState(ctx, null, (state) => {
    state.integration = tip
    state.baselines = { [old]: green, [tip]: failure }
    state.batch = { green: old, at: base.at, acceptedSince: 0, runs: 1,
      failing: { tip, at: base.at, diagnosis: { fingerprint, green: old, escalationId: question.id } } }
  })
  const unchanged = await runBatch(ctx, { state: loadState(ctx) })
  assert.equal(unchanged.rechecked, true)
  assert.equal(project.events('batch.result').length, 0)

  changeState(ctx, null, (state) => {
    state.baselines[tip] = { ...failure, failureDiagnostics: 'd'.repeat(64), outputTail: 'new failure output', failureExcerpt: 'not ok - new failure' }
  })
  const changed = await runBatch(ctx, { state: loadState(ctx) })
  assert.notEqual(changed.rechecked, true)
  assert.equal(changed.result, 'fail')
  assert.equal(project.events('batch.result').length, 1, 'the changed failure receives a normal investigation')
  assert.equal(loadState(ctx).batch.green, old, 'failure is never promoted')
  const questions = project.openEscalations('infra')
  assert.equal(questions.length, 2, 'changed evidence gets its own durable question')
  const latest = questions.find((item) => item.id !== question.id)
  assert.equal(latest.context.failure.diagnostics, 'd'.repeat(64))
  assert.equal(latest.context.failure.outputSha256, failure.outputSha256)
  assert.equal(latest.context.failure.diagnosticExcerpt, 'not ok - new failure')
  assert.match(latest.context.failure.outputTail, /new failure output/)
  assert.match(latest.context.output, /new failure output/)

  changeState(ctx, null, (state) => {
    state.batch.failing.diagnosis = {
      fingerprint: diagnosedFailureFingerprint(ctx.config, { ...failure, failureDiagnostics: 'd'.repeat(64) }, ctx.env),
      green: old, escalationId: latest.id,
    }
    state.baselines[tip] = { ...failure, state: 'pass', run: 'pass', exitCode: 0,
      failureDiagnostics: 'e'.repeat(64), outputTail: 'zero-exit TAP failure' }
  })
  const zeroExit = await runBatch(ctx, { state: loadState(ctx) })
  assert.notEqual(zeroExit.rechecked, true, 'a changed TAP failure is investigated even when the process exits zero')
  assert.equal(zeroExit.result, 'fail')
  assert.equal(project.openEscalations('infra').length, 3)
  assert.equal(loadState(ctx).batch.green, old)

  changeState(ctx, null, (state) => {
    state.baselines[tip] = { ...green, at: '2099-01-01T00:00:00.000Z' }
  })
  const repaired = await runBatch(ctx, { state: loadState(ctx) })
  assert.equal(repaired.result, 'pass')
  assert.equal(loadState(ctx).batch.green, tip)
})
