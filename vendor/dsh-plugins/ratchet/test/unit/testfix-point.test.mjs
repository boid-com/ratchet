// FLOW.md F15.1 with section 7.9: a test fix is ratchet's own commit on the integration branch. The batched
// suite treats it as a known point: a red run whose range spans it reverts the culprit as before, and a test fix
// that is itself the first failing version is named as such and never taken out as work no task made.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { batchOf, foreignCommits, knownTips } from '../../src/batch.mjs'
import { loadState } from '../../src/state.mjs'
import { tmp } from '../helpers/kit.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const BROKEN_UTIL = 'export function waitState(state, wanted) {\n  return state === wanted\n}\n'
const FIXED_UTIL = 'export function waitState(state, wanted) {\n  return Array.isArray(wanted) ? wanted.includes(state) : state === wanted\n}\n'
const MENU_CHECK = [
  "import { readFileSync } from 'node:fs'",
  "import { waitState } from './_util.mjs'",
  "const state = readFileSync('src/state.txt', 'utf8').trim()",
  "if (!waitState(state, ['ready', 'play'])) {",
  "  console.log('not ok 1 - the game reaches ready or play (state ' + state + ')')",
  '  process.exit(1)',
  '}',
  "console.log('ok 1 - the game reaches ready or play')",
  '',
].join('\n')
/** The full suite fails once src/state.txt says "play": the task that writes it is the culprit. */
const SUITE_STATE = "import { readFileSync } from 'node:fs'\nif (readFileSync('src/state.txt', 'utf8').trim() === 'play') { console.log('not ok 1 - the title screen stays'); process.exit(1) }\nconsole.log('ok 1 - the title screen stays')\n"
/**
 * The full suite fails on the repaired helper once `flag` exists outside the repository. The test fix's own gate
 * runs before the flag is made, so the fix is applied; the batched run after it then finds the fix itself the first
 * failing version, and the last green version still passes (so the cause is no change of environment).
 */
const suiteHelper = (flag) => `import { existsSync, readFileSync } from 'node:fs'\nif (existsSync(${JSON.stringify(flag)}) && readFileSync('tests/_util.mjs', 'utf8').includes('includes(state)')) { console.log('not ok 1 - the helper stays strict'); process.exit(1) }\nconsole.log('ok 1 - the helper stays strict')\n`
const CHECK = 'node tests/menu.check.mjs'
const PROBE = 'grep -q "includes(state)" tests/_util.mjs || { echo "RATCHET-VIOLATION: waitState compares with ===, so a list of states never matches; expected a match of play in [ready, play]"; exit 1; }'
const PROBLEM = { claim: 'waitState compares with ===, so a list of states never matches', files: ['tests/_util.mjs'], evidence: [{ type: 'cmd', cmd: PROBE, expect: 'fail' }] }
/** Try 1 reports the protected helper as the blocker; later tries do the task. */
const WORKER = `if (ATTEMPT === 1) report({status:'blocked', blocker:'Protected helper tests/_util.mjs rejects a list of states.', request:'Correct the helper.'})
else write('src/state.txt', 'play\\n')`
const PLANNER = `
if (prompt.includes('# Sizing review')) out('sizing', { verdict: 'fits' })
else if (prompt.includes('# Check review')) out('checkreview', ${JSON.stringify({ verdict: 'broken-check', reason: 'the helper', checkProblems: [PROBLEM] })})
else if (prompt.includes('# Test fix')) { write('tests/_util.mjs', ${JSON.stringify(FIXED_UTIL)}); out('testfix', { summary: 'waitState accepts a list of states', files: ['tests/_util.mjs'] }) }
else out('plan', { tasks: [] })`
const REVIEWER = "if (prompt.includes('# Test fix review')) out('testfix-review', { verdict: 'pass', findings: [] })"

/** A batched project whose task `menu` gets a reviewed test fix (tick 2) and is then done (tick 3). */
async function project(suite, { onForeign = 'hold', afterFix = () => {} } = {}) {
  const p = await startProject({
    files: { 'src/state.txt': 'title\n', 'tests/_util.mjs': BROKEN_UTIL, 'tests/menu.check.mjs': MENU_CHECK, 'tests/regress.mjs': suite },
    agents: { w: WORKER, p: PLANNER, v: REVIEWER },
    config: {
      project: { protected: ['tests/**'], regression: { cmd: 'node tests/regress.mjs', schedule: 'batched', batch: { minutes: 60, accepted: 1 }, onForeign } },
      roles: { worker: ['w'], planner: 'p', verifier: 'v' },
      verification: { mode: 'off' },
      attempts: { perTier: 3 },
      testFixes: { approval: 'reviewer' },
      plan: { auto: false },
    },
  })
  const tip = () => p.rev(p.ctx.config.integrationBranch)
  // Tick 1, idle: the first batched run makes the initial tip green.
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  const green = batchOf(loadState(p.ctx)).green
  // Tick 2: try 1 reports the helper; the check review and the reviewed test fix follow; integration moves to it.
  await p.addTask({ id: 'menu', title: 'menu reaches play', goal: 'starting the game reaches the play state', check: { cmd: CHECK, timeoutSec: 30 }, scope: ['src/**'], protected: ['tests/_util.mjs'] })
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.task('menu').testFixes?.[0]?.status, 'applied', p.logs.join('\n'))
  const testFix = tip()
  assert.match(p.git('log', '-1', '--format=%s', testFix), /^ratchet: test fix 1 of menu/)
  afterFix()
  // Tick 3: the task is done on top of the fix; the batched suite then runs and fails.
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  return { p, tip, green, testFix }
}

test('a red batch whose range spans a test fix reverts its culprit; the test fix stays, and nothing is foreign', async () => {
  const { p, tip, green, testFix } = await project(SUITE_STATE)
  const known = knownTips(p.ctx)
  assert.ok(known.others.has(testFix), 'the test fix is a point ratchet knows')
  assert.deepEqual(await foreignCommits(p.ctx, { from: green, to: testFix, known }), [], 'ratchet\'s own test fix is not work no task made')

  const last = p.events('batch.result').at(-1)
  assert.deepEqual([last.result, last.culprit, last.reverted, last.reason ?? null], ['fail', 'menu', ['menu'], null], JSON.stringify(last))
  assert.equal(last.foreign, undefined)
  assert.equal(p.git('merge-base', '--is-ancestor', testFix, tip()), '', 'the test fix is still on the integration branch')
  assert.deepEqual(loadState(p.ctx).holds.filter((hold) => hold.kind === 'baseline'), [], 'no baseline hold: the line is green again')
  assert.deepEqual(p.openEscalations().filter((entry) => entry.context?.reason === 'foreign'), [])
})

test('a test fix that is itself the first failing version is named, and never taken out as work no task made', async () => {
  const flag = join(tmp('ratchet-testfix-flag-'), 'red')
  const { p, tip, testFix } = await project(suiteHelper(flag), { onForeign: 'set-aside', afterFix: () => writeFileSync(flag, '') })
  const last = p.events('batch.result').at(-1)
  assert.deepEqual([last.result, last.commit, last.reverted, last.reason], ['fail', testFix, [], 'no-task'], JSON.stringify(last))
  assert.match(last.summary, /test fix/, 'the owner is told the cause is ratchet\'s own test fix')
  assert.equal(p.git('merge-base', '--is-ancestor', testFix, tip()), '', 'the test fix was not taken out')
  assert.deepEqual(await p.ctx.git.listRefs('refs/heads/ratchet/foreign/'), [], 'nothing was set aside')
})
