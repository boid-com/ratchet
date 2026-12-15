// Broken checks and test fixes (DESIGN.md section 7.9), end to end with scripted agents: a task whose
// protected helper makes its check impossible is caught (by the check review after identical failures,
// or by the sizer review at first dispatch), its test is fixed by the planner, gated, approved by a
// reviewer or by `decide --apply`, applied to integration, and the task is then accepted from a worker.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { initConfig } from '../../src/config.mjs'
import { loadState, saveState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

/** The protected helper, wrong: `waitState(s, ['ready', 'play'])` compares a string with a list. */
const BROKEN_UTIL = 'export function waitState(state, wanted) {\n  return state === wanted\n}\n'
/** The helper as the test fix writes it. */
const FIXED_UTIL = 'export function waitState(state, wanted) {\n  return Array.isArray(wanted) ? wanted.includes(state) : state === wanted\n}\n'
/** The task's check: the game must reach "ready" or "play". */
const MENU_CHECK = [
  "import { readFileSync } from 'node:fs'",
  "import { waitState } from './_util.mjs'",
  "const state = readFileSync('src/state.txt', 'utf8').trim()",
  "if (!waitState(state, ['ready', 'play'])) {",
  "  console.log('not ok 1 - the game reaches ready or play (state ' + state + ', after ' + Date.now() % 1000 + ' ms)')",
  '  process.exit(1)',
  '}',
  "console.log('ok 1 - the game reaches ready or play')",
  '',
].join('\n')
const FILES = {
  'src/state.txt': 'title\n',
  'tests/_util.mjs': BROKEN_UTIL,
  'tests/menu.check.mjs': MENU_CHECK,
  'tests/regress.mjs': "console.log('ok 1 - the suite runs')\n",
}
const CHECK = 'node tests/menu.check.mjs'
/** Shows the helper's mistake: it has no way to match a list of states. */
const PROBE = 'grep -q "includes(state)" tests/_util.mjs || { echo "RATCHET-VIOLATION: waitState compares with ===, so a list of states never matches; expected a match of play in [ready, play]"; exit 1; }'
const PROBLEM = { claim: 'waitState compares with ===, so a list of states never matches', files: ['tests/_util.mjs'], evidence: [{ type: 'cmd', cmd: PROBE, expect: 'fail' }] }

/** A worker that does the task the only way it can be done: the game state becomes "play". */
const WORKER = `if (prompt.includes('src/other.txt')) write('src/other.txt', 'other\\n')
else write('src/state.txt', 'play\\n')`

/**
 * The planner runner: answers a sizer review, a check review and a test fix as told.
 * @param {{ sizing?: object, review?: object, fix?: { files: Record<string, string>, listed?: string[] } }} answers
 */
const planner = ({ sizing = { verdict: 'fits' }, review = { verdict: 'broken-check', reason: 'the helper', checkProblems: [PROBLEM] }, fix = { files: { 'tests/_util.mjs': FIXED_UTIL } } } = {}) => `
if (prompt.includes('# Sizing review')) { note('sizing', prompt); out('sizing', prompt.includes(${JSON.stringify(CHECK)}) || prompt.includes('tests/own.check.mjs') ? ${JSON.stringify(sizing)} : { verdict: 'fits' }) }
else if (prompt.includes('# Check review')) { note('checkreview', prompt); out('checkreview', ${JSON.stringify(review)}) }
else if (prompt.includes('# Test fix')) {
  note('testfix', prompt)
  for (const [file, content] of Object.entries(${JSON.stringify(fix.files)})) write(file, content)
  out('testfix', { summary: 'waitState accepts a list of states', files: ${JSON.stringify(fix.listed ?? Object.keys(fix.files))} })
} else { note('other', prompt); out('plan', { tasks: [] }) }`

/** The verifier runner: reviews a test fix with the given verdict. */
const reviewer = (verdict = 'pass', findings = []) => `if (prompt.includes('# Test fix review')) { note('review', prompt); out('testfix-review', ${JSON.stringify({ verdict, findings })}) }`

async function project({ config = {}, plannerAnswers = {}, review = 'pass', findings = [], files = {}, worker = WORKER } = {}) {
  const p = await startProject({
    files: { ...FILES, ...files },
    agents: { w: worker, p: planner(plannerAnswers), v: reviewer(review, findings) },
    config: {
      project: { protected: ['tests/**'], regression: { cmd: 'node tests/regress.mjs' } },
      roles: { worker: ['w'], planner: 'p', verifier: 'v' },
      verification: { mode: 'off' },
      attempts: { perTier: 3 },
      testFixes: { approval: 'reviewer' },
      ...config,
    },
  })
  return p
}

const addMenu = (p, input = {}) => p.addTask({ id: 'menu', title: 'menu reaches play', goal: 'starting the game reaches the play state', check: { cmd: CHECK, timeoutSec: 30 }, scope: ['src/**'], ...input })

test('unattended protected repair is independently reviewed and applied without a human', async () => {
  const p = await project({
    config: { authorization: { mode: 'project' }, sizing: { review: 'first-dispatch' }, testFixes: { approval: 'human' } },
    plannerAnswers: { sizing: { verdict: 'broken-check', reason: 'the helper', checkProblems: [PROBLEM] } },
  })
  await addMenu(p)
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.task('menu').testFixes[0].status, 'applied')
  assert.equal(p.openEscalations('test-fix').length, 0)
  assert.equal(p.show('ratchet/integration', 'tests/_util.mjs'), FIXED_UTIL.trimEnd())
  assert.equal(p.prompts('v').length, 1, 'independent review is still required')
  assert.match(p.notes('v', 'review').join('\n'), /Original project goal and standing decisions/)
})

test('autonomous review rejects weakened tests without opening a human approval path', async () => {
  const p = await project({ config: { authorization: { mode: 'project' } }, review: 'weakened', findings: ['contradicts the goal'] })
  await addMenu(p)
  await p.tick()
  const fix = p.task('menu').testFixes[0]
  assert.equal(fix.status, 'failed')
  assert.equal(fix.review.verdict, 'weakened')
  assert.equal(p.show('ratchet/integration', 'tests/_util.mjs'), BROKEN_UTIL.trimEnd())
  assert.equal(p.events('testfix.result').some((e) => e.result === 'awaiting-approval'), false)
})

test('an unavailable autonomous reviewer leaves technical review due without a human question', async () => {
  const p = await project({ config: { authorization: { mode: 'project' } }, review: 'invalid' })
  await addMenu(p)
  await p.tick()
  assert.equal(p.task('menu').testFixes[0].status, 'awaiting-approval')
  assert.equal(p.openEscalations('test-fix').length, 0)
  assert.equal(p.show('ratchet/integration', 'tests/_util.mjs'), BROKEN_UTIL.trimEnd())
})

test('human test-fix approval refuses an agent applying the pending protected fix', async () => {
  const p = await project({
    config: { sizing: { review: 'first-dispatch' }, testFixes: { approval: 'human' } },
    plannerAnswers: { sizing: { verdict: 'broken-check', checkProblems: [PROBLEM] } },
  })
  await addMenu(p)
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  const [question] = p.openEscalations('test-fix')
  const snapshot = () => JSON.stringify([p.task('menu'), p.escalations(), p.rev('ratchet/integration'), p.exists('.ratchet/DECISIONS.md') ? p.read('.ratchet/DECISIONS.md') : null])
  const before = snapshot()
  for (const caller of [{ env: { RATCHET_ROLE: 'reviewer' } }, { by: 'agent:operator' }]) {
    const result = p.run(['decide', question.id, 'The changed expectation is fine.', '--apply', '--json', ...(caller.by ? ['--by', caller.by] : [])], { env: caller.env })
    assert.equal(result.code, 3, result.stderr + result.stdout)
    assert.equal(JSON.parse(result.stdout).error.code, 'E_PRECONDITION_PERSON')
    assert.equal(snapshot(), before)
  }
  const applied = p.run(['decide', question.id, 'The owner checked the helper diff.', '--apply', '--by', 'ui:owner'])
  assert.equal(applied.code, 0, applied.stderr)
  assert.equal(p.task('menu').testFixes[0].status, 'applied')
})

test('a concrete protected-test blocker is repaired in the same cycle even with queue planning disabled and capped', async () => {
  const worker = `if (ATTEMPT === 1) report({status:'blocked', blocker:'Protected helper tests/_util.mjs. rejects a list of states.', request:'Correct the helper.'})
else write('src/state.txt', 'play\\n')`
  const p = await project({ worker, config: { plan: { auto: false }, limits: { roleRetries: 1 } } })
  const state = loadState(p.ctx)
  saveState(p.ctx, { ...state, roleFailures: { ...state.roleFailures, plan: 1 } })
  await addMenu(p, { protected: ['tests/_util.mjs'] })
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.deepEqual(p.events('attempt.end', 'menu').map(({ outcome }) => outcome), ['blocked-report'])
  assert.match(p.notes('p', 'checkreview').join('\n'), /Treat its report as unverified evidence/)
  assert.equal(p.task('menu').testFixes[0].status, 'applied')
  assert.equal(p.task('menu').status, 'ready')
  assert.deepEqual(p.openEscalations(), [])
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.task('menu').status, 'accepted')
})

test('an unconfirmed blocked check stays visible without automatic retries or repeated check reviews', async () => {
  const worker = `report({status:'blocked', blocker:'Protected helper tests/_util.mjs rejects a list of states.'})`
  const review = { verdict: 'broken-check', checkProblems: [{ ...PROBLEM, evidence: [{ type: 'cmd', cmd: 'true', expect: 'fail' }] }] }
  const p = await project({ worker, plannerAnswers: { review }, config: { plan: { auto: false } } })
  await addMenu(p, { protected: ['tests/_util.mjs'] })
  await p.tick()
  await p.tick()
  assert.equal(p.task('menu').status, 'blocked')
  assert.equal(p.task('menu').testFixes, undefined)
  assert.equal(p.events('checkreview.result', 'menu').length, 1)
  assert.equal(p.events('attempt.start', 'menu').length, 1)
  assert.equal(p.openEscalations().length, 1)
})

test('an already blocked task wakes an otherwise idle tick when check review is enabled', async () => {
  const worker = `report({status:'blocked', blocker:'The protected helper tests/_util.mjs rejects a list of states.'})`
  const p = await project({ worker, config: { plan: { auto: false }, sizing: { suspectAfter: 0 } } })
  await addMenu(p, { protected: ['tests/_util.mjs'] })
  await p.tick()
  assert.equal(p.task('menu').status, 'blocked')
  assert.equal(p.events('checkreview.result', 'menu').length, 0)
  assert.equal(p.run(['config', 'set', 'sizing.suspectAfter', '2']).code, 0)
  const wake = await p.childTick()
  assert.equal(wake.code, 0, wake.stderr)
  assert.equal(p.task('menu').status, 'ready')
  assert.equal(p.task('menu').testFixes[0].status, 'applied')
  assert.equal(p.events('attempt.start', 'menu').length, 1)
})

test('7.9 identical failures: the check review finds the broken helper, the test fix is reviewed and applied, and the task is then accepted', async () => {
  const p = await project()
  await addMenu(p)
  const before = p.rev('ratchet/integration')
  assert.equal(await p.tick(), 0, p.logs.join('\n'))

  // Two attempts failed the same way; the third did not run: the check review came first.
  const ends = p.events('attempt.end', 'menu')
  assert.deepEqual(ends.map((event) => event.outcome), ['gate-fail', 'gate-fail'])
  const reviewed = p.events('checkreview.result', 'menu')
  assert.equal(reviewed.length, 1)
  assert.equal(reviewed[0].verdict, 'broken-check')
  assert.deepEqual(reviewed[0].confirmed, [PROBLEM.claim])
  assert.equal(reviewed[0].signature, 'not ok # - the game reaches ready or play (state play, after # ms)', 'digits are collapsed, so the two runs share one signature')
  const prompt = p.notes('p', 'checkreview').join('\n')
  assert.match(prompt, /failed this task's check 2 times in exactly the same way/)
  assert.match(prompt, /not ok 1 - the game reaches ready or play/, 'the last failing output is in the prompt')

  // The test fix: planner, gate, reviewer, integration.
  assert.match(p.notes('p', 'testfix').join('\n'), /waitState compares with ===[\s\S]*RATCHET-VIOLATION: waitState compares/)
  assert.match(p.notes('v', 'review').join('\n'), /# Test fix review[\s\S]*waitState accepts a list of states/)
  const task = p.task('menu')
  assert.deepEqual([task.status, task.statusReason, task.failedInTier], ['ready', 'test-fixed', 0])
  const [fix] = task.testFixes
  assert.deepEqual([fix.n, fix.by, fix.status, fix.files, fix.contractFiles, fix.contractCommit], [1, 'check-review', 'applied', ['tests/_util.mjs'], [], null])
  assert.equal(fix.review.verdict, 'pass')
  const tip = p.rev('ratchet/integration')
  assert.equal(fix.appliedTo, tip)
  assert.equal(p.git('rev-parse', `${tip}^`), before, 'the test-fix commit is a child of the tip it replaced')
  assert.equal(p.show('ratchet/integration', 'tests/_util.mjs'), FIXED_UTIL.trimEnd())
  assert.equal(p.readState('state.json').integration, tip)
  assert.equal(p.readState('state.json').integrating, null)
  const receipt = p.readState(fix.receipt)
  assert.deepEqual([receipt.result, receipt.regression.state, receipt.check.state, receipt.commit], ['pass', 'pass', 'fail', fix.commit])
  assert.deepEqual(p.events('testfix.applied', 'menu').map((event) => [event.n, event.commit, event.files]), [[1, tip, ['tests/_util.mjs']]])
  assert.deepEqual(p.openEscalations(), [], 'nobody was asked')
  // The worker never sees a test fix being made.
  assert.ok(p.prompts('w').every((entry) => !/Test fix|testfix/.test(entry.prompt)))

  // The next tick: the worker's change now passes.
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.task('menu').status, 'accepted')
  assert.equal(p.events('checkreview.result', 'menu').length, 1, 'not reviewed again')
})

test('7.9 sizer review at first dispatch: a broken check is blocked before any attempt; the human applies the fix with decide --apply', async () => {
  const p = await project({
    config: { sizing: { review: 'first-dispatch' }, testFixes: { approval: 'human' } },
    plannerAnswers: { sizing: { verdict: 'broken-check', reason: 'the helper', checkProblems: [PROBLEM] } },
  })
  await addMenu(p)
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.events('attempt.start', 'menu').length, 0, 'no attempt was spent')
  const sized = p.events('sizing.result', 'menu')
  assert.deepEqual([sized[0].verdict, sized[0].checkProblems], ['broken-check', [PROBLEM.claim]])
  assert.match(p.notes('p', 'sizing').join('\n'), /"broken-check"[\s\S]*every call the contract files make/)

  let task = p.task('menu')
  assert.deepEqual([task.status, task.statusReason, task.testFixes[0].status], ['blocked', 'check-broken', 'awaiting-approval'])
  const [asked] = p.openEscalations('test-fix')
  assert.equal(asked.taskId, 'menu')
  assert.match(asked.question, /cannot pass its check however it is done/)
  assert.match(asked.context.diff, /\+ {2}return Array.isArray\(wanted\)/)
  assert.equal(p.prompts('v').length, 0, 'no reviewer under approval "human"')
  const before = p.rev('ratchet/integration')
  assert.equal(before, p.head, 'nothing is applied before the human says so')

  const shown = p.run(['task', 'show', 'menu'])
  assert.equal(shown.code, 0, shown.stderr)
  assert.match(shown.stdout, /test fix 1 \(sizing, .*\): awaiting-approval, tests\/_util\.mjs/)
  assert.match(shown.stdout, /diff:\n[\s\S]*\+ {2}return Array\.isArray/)

  const decided = p.run(['decide', asked.id, 'the helper fix is right', '--apply'])
  assert.equal(decided.code, 0, decided.stderr + decided.stdout)
  assert.match(decided.stdout, /was applied/)
  task = p.task('menu')
  assert.deepEqual([task.status, task.statusReason, task.testFixes[0].status], ['ready', 'test-fixed', 'applied'])
  assert.equal(p.show('ratchet/integration', 'tests/_util.mjs'), FIXED_UTIL.trimEnd())
  assert.match(p.read('.ratchet/DECISIONS.md'), /test-fix, task menu, apply\)\n\nthe helper fix is right/)
  assert.deepEqual(p.openEscalations(), [])

  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.task('menu').status, 'accepted')
})

test('7.9 decide --apply after other work landed: the fix is put on the new tip and gated again there', async () => {
  const p = await project({
    config: { sizing: { review: 'first-dispatch' }, testFixes: { approval: 'human' } },
    plannerAnswers: { sizing: { verdict: 'broken-check', checkProblems: [PROBLEM] } },
  })
  await addMenu(p)
  await p.tick()
  const [asked] = p.openEscalations('test-fix')
  const fix = p.task('menu').testFixes[0]
  // Another task is accepted meanwhile; the integration tip moves.
  await p.addTask({ id: 'other', title: 'other file', goal: 'src/other.txt exists', check: { cmd: 'test -f src/other.txt', timeoutSec: 30 }, scope: ['src/**'] })
  await p.tick()
  assert.equal(p.task('other').status, 'accepted')
  const moved = p.rev('ratchet/integration')
  assert.notEqual(moved, fix.base)

  const decided = p.run(['decide', asked.id, 'apply it', '--apply'])
  assert.equal(decided.code, 0, decided.stderr + decided.stdout)
  const applied = p.task('menu').testFixes[0]
  assert.equal(applied.status, 'applied')
  assert.notEqual(applied.appliedTo, fix.commit, 'rebuilt on the moved tip')
  assert.equal(p.git('rev-parse', `${applied.appliedTo}^`), moved)
  assert.equal(p.readState(applied.receipt).replay, true)
  assert.equal(p.show('ratchet/integration', 'src/other.txt'), 'other', 'the other work is kept')
})

test('7.9 decide --apply when the helper changed on integration meanwhile: not applied, exit 4, the question stays open', async () => {
  const p = await project({
    config: { sizing: { review: 'first-dispatch' }, testFixes: { approval: 'human' } },
    plannerAnswers: { sizing: { verdict: 'broken-check', checkProblems: [PROBLEM] } },
  })
  await addMenu(p)
  await p.tick()
  const [asked] = p.openEscalations('test-fix')
  p.write('tests/_util.mjs', `${BROKEN_UTIL}// touched by the human\n`)
  p.commit('the human touches the helper')
  assert.equal(p.run(['sync']).code, 0)
  const tip = p.rev('ratchet/integration')

  const decided = p.run(['decide', asked.id, 'apply it', '--apply'])
  assert.equal(decided.code, 4, decided.stderr + decided.stdout)
  assert.match(decided.stdout, /no longer applies: tests\/_util\.mjs changed/)
  assert.equal(p.rev('ratchet/integration'), tip, 'nothing moved')
  assert.deepEqual([p.task('menu').status, p.task('menu').testFixes[0].status], ['blocked', 'failed'])
  assert.equal(p.openEscalations('test-fix')[0].id, asked.id)
  assert.equal(p.run(['decide', asked.id, 'fixed on main', '--retry']).code, 0)
  assert.equal(p.task('menu').status, 'ready')
})

test('7.9 a test fix already on integration (a supervisor that died after the ref moved) is completed, not applied twice', async () => {
  const p = await project({
    config: { sizing: { review: 'first-dispatch' }, testFixes: { approval: 'human' } },
    plannerAnswers: { sizing: { verdict: 'broken-check', checkProblems: [PROBLEM] } },
  })
  await addMenu(p)
  await p.tick()
  const [asked] = p.openEscalations('test-fix')
  const fix = p.task('menu').testFixes[0]
  // What reconciliation leaves after a crash between the ref update and the task write.
  assert.equal((await p.ctx.git.updateRef('refs/heads/ratchet/integration', fix.commit, fix.base)).ok, true)
  saveState(p.ctx, { ...loadState(p.ctx), integration: fix.commit })

  const decided = p.run(['decide', asked.id, 'apply it', '--apply'])
  assert.equal(decided.code, 0, decided.stderr + decided.stdout)
  const task = p.task('menu')
  assert.deepEqual([task.status, task.testFixes[0].status, task.testFixes[0].appliedTo], ['ready', 'applied', fix.commit])
  assert.equal(p.rev('ratchet/integration'), fix.commit, 'not advanced a second time')
})

test('7.9 a fix that makes the check pass fails its gate: the task stays blocked with a test-fix question; --retry returns it', async () => {
  const p = await project({ plannerAnswers: { fix: { files: { 'tests/menu.check.mjs': "console.log('ok')\n" } } } })
  await addMenu(p)
  await p.tick()
  const task = p.task('menu')
  assert.deepEqual([task.status, task.statusReason], ['blocked', 'check-broken'])
  const [fix] = task.testFixes
  assert.equal(fix.status, 'failed')
  assert.match(fix.detail, /check passes with the test fix/)
  assert.equal(p.prompts('v').length, 0, 'a fix that failed its gate is never reviewed')
  assert.equal(p.rev('ratchet/integration'), p.head, 'nothing landed')
  const [asked] = p.openEscalations('test-fix')
  assert.match(asked.question, /could not fix the test automatically/)
  assert.deepEqual(p.events('testfix.result', 'menu').map((event) => event.result), ['failed'])
  assert.equal(p.run(['decide', asked.id, 'I will fix the helper on main', '--apply']).code, 3, '--apply needs a fix waiting for approval')

  const retried = p.run(['decide', asked.id, 'I fixed the helper on main', '--retry'])
  assert.equal(retried.code, 0, retried.stderr)
  assert.deepEqual([p.task('menu').status, p.task('menu').testFixes[0].status], ['ready', 'failed'])
})

test('7.9 only existing protected files are taken: a fix of anything else fails', async () => {
  const p = await project({ plannerAnswers: { fix: { files: { 'src/state.txt': 'play\n', 'tests/new.mjs': 'x\n' } } } })
  await addMenu(p)
  await p.tick()
  const [fix] = p.task('menu').testFixes
  assert.equal(fix.status, 'failed')
  assert.match(fix.detail, /changed no existing protected file/)
  assert.match(fix.detail, /src\/state\.txt: is not protected/)
  assert.match(fix.detail, /tests\/new\.mjs: does not exist/)
})

test('7.9 a reviewer that finds a weakened test sends the fix to the human; an answer without --apply declines it', async () => {
  const p = await project({ review: 'weakened', findings: ['tests/_util.mjs: the comparison now accepts any list'] })
  await addMenu(p)
  await p.tick()
  let task = p.task('menu')
  assert.deepEqual([task.status, task.testFixes[0].status, task.testFixes[0].review.verdict], ['blocked', 'awaiting-approval', 'weakened'])
  const [asked] = p.openEscalations('test-fix')
  assert.match(asked.recommendation, /weakens a test/)
  assert.deepEqual(asked.context.review.findings, ['tests/_util.mjs: the comparison now accepts any list'])
  assert.equal(p.rev('ratchet/integration'), p.head)
  await p.tick()
  assert.equal(p.prompts('v').length, 1, 'not reviewed again while the question is open')

  assert.equal(p.run(['decide', asked.id, 'no, rewrite the helper by hand']).code, 0)
  task = p.task('menu')
  assert.deepEqual([task.status, task.testFixes[0].status], ['blocked', 'declined'])
})

test('7.9 a failed task whose tiers ran out on the same failure gets its check review at step 13 and leaves failed for the test fix', async () => {
  const p = await project({ config: { attempts: { perTier: 2 } } })
  await addMenu(p)
  await p.tick()
  // The task failed (one tier, two attempts), was reviewed, blocked for the fix and fixed, in one tick.
  const statuses = p.events('task.status', 'menu').map((event) => `${event.from}>${event.to} ${event.reason}`)
  assert.deepEqual(statuses.slice(-3), ['running>failed attempts-exhausted', 'failed>blocked check-broken', 'blocked>ready test-fixed'])
  const failed = p.escalations().filter((entry) => entry.kind === 'task-failed')
  assert.equal(failed.length, 1)
  assert.equal(failed[0].status, 'resolved', 'the task-failed question was replaced by the test fix')
  assert.match(failed[0].answer, /A fix for the test follows/)
  assert.deepEqual(p.openEscalations(), [])
  await p.tick()
  assert.equal(p.task('menu').status, 'accepted')
})

test('7.9 check-ok, or an unconfirmed problem, lets the task run as before; one review per signature; suspectAfter 0 turns it off', async () => {
  const p = await project({ plannerAnswers: { review: { verdict: 'check-ok', reason: 'the worker must make the state ready' } }, config: { attempts: { perTier: 4 }, tick: { maxAttempts: 4 } } })
  await addMenu(p)
  await p.tick()
  assert.deepEqual(p.events('checkreview.result', 'menu').map((event) => event.verdict), ['check-ok'])
  assert.equal(p.events('attempt.end', 'menu').length, 4, 'the attempts went on after the review')
  assert.equal(p.task('menu').testFixes, undefined)

  const unconfirmed = await project({ plannerAnswers: { review: { verdict: 'broken-check', checkProblems: [{ ...PROBLEM, evidence: [{ type: 'cmd', cmd: 'true', expect: 'fail' }] }] } }, config: { tick: { maxAttempts: 3 } } })
  await addMenu(unconfirmed)
  await unconfirmed.tick()
  const [event] = unconfirmed.events('checkreview.result', 'menu')
  assert.deepEqual([event.verdict, event.confirmed], ['broken-check', []])
  assert.equal(unconfirmed.events('attempt.end', 'menu').length, 3)

  const off = await project({ config: { sizing: { suspectAfter: 0 }, tick: { maxAttempts: 3 } } })
  await addMenu(off)
  await off.tick()
  assert.equal(off.events('checkreview.result', 'menu').length, 0)
  assert.equal(off.prompts('p').length, 0)
})

test('7.9 a fix of the task\'s own contract file replaces its contract commit and moves no branch', async () => {
  const own = {
    claim: 'tests/own.check.mjs imports the helper that cannot match a list',
    files: ['tests/own.check.mjs'],
    evidence: [{ type: 'cmd', cmd: 'grep -q _util2 tests/own.check.mjs || { echo "RATCHET-VIOLATION: tests/own.check.mjs imports the helper that cannot match a list"; exit 1; }', expect: 'fail' }],
  }
  const p = await project({
    plannerAnswers: { review: { verdict: 'broken-check', checkProblems: [own] }, fix: { files: { 'tests/own.check.mjs': MENU_CHECK.replace("'./_util.mjs'", "'./_util2.mjs'") } } },
    files: { 'tests/_util2.mjs': FIXED_UTIL },
  })
  const { commit } = await p.ctx.git.buildCommit({ base: null, parents: [], files: { 'tests/own.check.mjs': MENU_CHECK }, message: 'contract' })
  await addMenu(p, { check: { cmd: 'node tests/own.check.mjs', timeoutSec: 30 }, contract: { commit, files: ['tests/own.check.mjs'] } })
  const tip = p.rev('ratchet/integration')
  await p.tick()
  const task = p.task('menu')
  const [fix] = task.testFixes
  assert.deepEqual([fix.status, fix.files, fix.contractFiles, fix.commit], ['applied', [], ['tests/own.check.mjs'], null])
  assert.equal(task.contract.commit, fix.contractCommit)
  assert.notEqual(task.contract.commit, commit)
  assert.equal(p.rev('ratchet/contract/menu'), fix.contractCommit)
  assert.equal(p.rev('ratchet/integration'), tip, 'integration did not move')
  await p.tick()
  assert.equal(p.task('menu').status, 'accepted')
})

test('7.9 progress says in plain words that the test is being fixed', async () => {
  const p = await project({ config: { testFixes: { approval: 'human' } } })
  await addMenu(p)
  await p.tick()
  const r = p.run(['progress'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /a repair to the test is ready for the operator to review/)
})

test('migration resumes an existing human approval queue through the reviewer on the next tick', async () => {
  const p = await project({ config: { testFixes: { approval: 'human' } } })
  await addMenu(p)
  await p.tick()
  assert.equal(p.task('menu').testFixes[0].status, 'awaiting-approval')
  assert.equal(p.openEscalations('test-fix').length, 1)
  const changed = p.run(['config', 'set', 'authorization.mode', 'project'], { env: { CODEX_TOOL_CALL_ID: 'migration' } })
  assert.equal(changed.code, 0, changed.stderr)
  const tick = await p.childTick()
  assert.equal(tick.code, 0, tick.stderr)
  assert.equal(p.task('menu').testFixes[0].status, 'applied')
  assert.equal(p.openEscalations('test-fix').length, 0)
  assert.equal(p.prompts('v').length, 1)
})
