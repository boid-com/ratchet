/**
 * Acceptance tests of FLOW.md F6 (FL-6): observations in the verdict, looks, ambiguities to a person, through
 * the CLI with a scripted worker and a scripted reviewer. The reviewer answers both kinds of call it gets:
 * the review (verdict.json) and the second look at one observation (confirm.json).
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { agent, cleanup, initProject, makeRepo, prompts, notes } from '../helpers/kit.mjs'

after(() => cleanup())

const js = JSON.stringify
const NODE = js(process.execPath)
/** A 1 x 1 PNG. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const FILES = {
  'src/mask.mjs': "export function mask() { throw new Error('not implemented') }\n",
  'test/mask.check.mjs': "import assert from 'node:assert/strict'\nimport { mask } from '../src/mask.mjs'\nassert.equal(mask('ab'), '**')\n",
  // The task's look: one image and one file that is not an image (left out).
  'look.mjs': `import fs from 'node:fs'\nimport { join } from 'node:path'\nfs.writeFileSync(join(process.env.RATCHET_LOOK_DIR, 'wide.png'), Buffer.from(${js(PNG)}, 'base64'))\nfs.writeFileSync(join(process.env.RATCHET_LOOK_DIR, 'notes.txt'), 'not an image')\n`,
}
const ACCEPTANCE = ["mask('ab') returns '**'", 'mask keeps the length of its input']
const CHECK = `${NODE} test/mask.check.mjs`
const GOOD = "export function mask(s) { return '*'.repeat(s.length) }\n"
/** Passes the check; wrong for the empty string. */
const NO_EMPTY = "export function mask(s) { if (s === '') return '*'; return '*'.repeat(s.length) }\n"

const SLOW = {
  title: 'Masking is slow',
  statement: 'Masking 128 KB of dashes takes almost a second; the owner waits for it on every page.',
  severity: 'high',
  evidence: { kind: 'measurement', cmd: 'node bench.mjs', timeoutSec: 30, files: { 'bench.mjs': "console.log('RATCHET-MEASURE: 900 ms')\n" }, limit: 500, worse: 'above', unit: 'ms' },
}
const READING = { title: 'No input check', statement: 'mask() trusts its input: a number makes it throw.', severity: 'high', evidence: { kind: 'reading', path: 'src/mask.mjs', from: 1, to: 1 } }
const LOOKED = { title: 'Label cut off', statement: 'The heading is cut off at the right edge.', severity: 'high', evidence: { kind: 'look', image: 'wide.png', region: 'the heading' } }
const EMPTY_PROBE = {
  title: 'empty input', acceptance: 1, cmd: `${NODE} probe-empty.mjs`, timeoutSec: 30,
  files: { 'probe-empty.mjs': "import { mask } from './src/mask.mjs'\nconst got = mask('')\nif (got !== '') {\n  console.log('RATCHET-VIOLATION: input mask(\"\"); expected \"\"; observed ' + JSON.stringify(got))\n  process.exitCode = 1\n}\n" },
}
const pass = (extra = {}) => ({ verdict: 'pass', counterexamples: [], ambiguities: [], ...extra })

/** A worker that writes the n-th implementation on its n-th run. */
const workerOf = (implementations) => `const n = bump()\nwrite('src/mask.mjs', (${js(implementations)})[Math.min(n, ${implementations.length}) - 1])`
/**
 * A reviewer that gives its n-th verdict on its n-th review, answers a second look with `confirm`, and notes
 * every image path it was given and whether the file was there while it ran.
 */
const reviewerOf = (verdicts, confirm) => String.raw`
const shown = [...prompt.matchAll(/^(?:- |The image: )(\/\S+\.png)$/gm)].map((m) => m[1])
note('images', JSON.stringify(shown.map((p) => [p, fs.existsSync(p)])))
if (prompt.includes('# A second look')) out('confirm', ${js(confirm ?? { agrees: false, reason: 'not asked' })})
else { const n = bump(); out('verdict', (${js(verdicts)})[Math.min(n, ${verdicts.length}) - 1]) }`

function project({ implementations = [GOOD], verdicts, confirm = null, verification = {}, vision = false, look = false, lookScript = FILES['look.mjs'] }) {
  const repo = makeRepo({ files: { ...FILES, 'look.mjs': lookScript } })
  initProject(repo, {
    config: {
      roles: { worker: ['w'], verifier: 'v' },
      runners: { w: agent(repo, 'w', workerOf(implementations)), v: { ...agent(repo, 'v', reviewerOf(verdicts, confirm), { frontier: true }), ...(vision ? { vision: true } : {}) } },
      project: { protected: ['test/**', 'look.mjs'] },
      verification: { mode: 'required', maxRounds: 2, ...verification },
      attempts: { retryFrom: 'previous' },
      budget: { frontier: { maxCallsPerDay: 100, maxUsdPerDay: 100 } },
      tick: { maxAttempts: 6 },
    },
  })
  const added = repo.run([
    'task', 'add', '--id', 'MASK', '--title', 'Implement mask', '--goal', 'mask(s) returns a string of asterisks as long as s', '--check', CHECK,
    ...ACCEPTANCE.flatMap((s) => ['--accept', s]), '--scope', 'src/**', ...(look ? ['--look', `${process.execPath} look.mjs`, '--look-timeout', '60'] : []),
  ])
  assert.equal(added.code, 0, added.stdout + added.stderr)
  return repo
}
const verifies = (repo) => repo.journal().filter((event) => event.type === 'verify.result')
const verifyJson = (repo, taskId, attempt) => JSON.parse(readFileSync(repo.state('evidence', taskId, String(attempt), 'verify.json'), 'utf8'))
const briefOf = (repo, taskId, attempt) => prompts(repo, 'w').find((entry) => entry.task === taskId && entry.attempt === attempt)?.prompt ?? ''

test('1, 2 (block-on-high): a reproduced high measurement fails the try; the next brief has the statement and the supervisor\'s number', () => {
  const repo = project({ implementations: [GOOD, GOOD], verdicts: [pass({ observations: [SLOW] }), pass()], verification: { observations: 'block-on-high' } })
  repo.run(['tick'])
  const task = repo.task('MASK')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome), ['verify-fail', 'accepted'])
  assert.deepEqual(verifies(repo).map((event) => [event.decision, event.observations, event.held]), [['observation', 1, 1], ['verified', 0, 0]])
  const [observed] = verifyJson(repo, 'MASK', 1).observations
  assert.deepEqual([observed.state, observed.measured, observed.consequence], ['reproduced', 900, 'failed'])
  assert.ok(existsSync(repo.state('evidence', 'MASK', '1', 'observation-1.out')), 'the supervisor\'s own run is kept')
  const brief = briefOf(repo, 'MASK', 2)
  assert.match(brief, /an independent review observed a problem/)
  assert.match(brief, /Masking 128 KB of dashes takes almost a second/)
  assert.match(brief, /printed RATCHET-MEASURE: 900 ms \(the reviewer's limit: 500 ms, worse above it\)/)
  assert.deepEqual(task.extraChecks, [], 'an observation never becomes a hidden check')
})

test('2 (advise): the same observation changes nothing; it is recorded', () => {
  const repo = project({ verdicts: [pass({ observations: [SLOW] })], verification: { observations: 'advise' } })
  repo.run(['tick'])
  assert.deepEqual(repo.task('MASK').attempts.map((attempt) => attempt.outcome), ['accepted'])
  assert.deepEqual(verifies(repo).map((event) => [event.decision, event.held]), [['verified', 1]])
  const [observed] = verifyJson(repo, 'MASK', 1).observations
  assert.deepEqual([observed.state, observed.measured, observed.consequence], ['reproduced', 900, 'advice'])
})

test('1 (advise): with a reproduced counterexample, the next brief has the violation and, after it, what the reviewer observed', () => {
  const repo = project({
    implementations: [NO_EMPTY, GOOD],
    verdicts: [{ verdict: 'fail', counterexamples: [EMPTY_PROBE], ambiguities: [], observations: [SLOW] }, pass()],
    verification: { observations: 'advise' },
  })
  repo.run(['tick'])
  assert.deepEqual(repo.task('MASK').attempts.map((attempt) => attempt.outcome), ['verify-fail', 'accepted'])
  const brief = briefOf(repo, 'MASK', 2)
  assert.match(brief, /RATCHET-VIOLATION: input mask\(""\)/)
  assert.match(brief, /The reviewer also observed \(not a hidden check/)
  assert.match(brief, /printed RATCHET-MEASURE: 900 ms/)
  assert.ok(brief.indexOf('RATCHET-VIOLATION') < brief.indexOf('The reviewer also observed'))
})

test('a hidden check never reaches the worker through an observation: its command, files and name are not shown', () => {
  // The reviewer measures with the very probe it made a counterexample of, names it, and copies its content
  // under another name: none of it may reach the next brief, as for the counterexample itself.
  const same = { title: 'probe-empty.mjs is slow', statement: 'Running probe-empty.mjs shows the empty case is slow.', severity: 'low', evidence: { kind: 'measurement', cmd: EMPTY_PROBE.cmd, timeoutSec: 30, files: EMPTY_PROBE.files } }
  const copied = { title: 'empty case', statement: 'The empty case is slow.', severity: 'low', evidence: { kind: 'measurement', cmd: `${NODE} other.mjs`, timeoutSec: 30, files: { 'other.mjs': EMPTY_PROBE.files['probe-empty.mjs'] } } }
  const repo = project({
    implementations: [NO_EMPTY, GOOD], verdicts: [{ verdict: 'fail', counterexamples: [EMPTY_PROBE], ambiguities: [], observations: [same, copied] }, pass()],
    verification: { observations: 'advise' },
  })
  repo.run(['tick'])
  const brief = briefOf(repo, 'MASK', 2)
  assert.match(brief, /RATCHET-VIOLATION: input mask\(""\)/)
  assert.match(brief, /uses a file of a hidden check \(not shown\)/)
  assert.doesNotMatch(brief, /probe-empty|other\.mjs/)
  assert.doesNotMatch(brief, /const got = mask/, 'the probe\'s content is not shown under any name')
})

test('2 (block-on-high): a high reading fails the try only when a second reviewer agrees', () => {
  for (const agrees of [true, false]) {
    const repo = project({ implementations: [GOOD, GOOD], verdicts: [pass({ observations: [READING] }), pass()], confirm: { agrees, reason: 'checked' }, verification: { observations: 'block-on-high' } })
    repo.run(['tick'])
    const outcomes = repo.task('MASK').attempts.map((attempt) => attempt.outcome)
    assert.deepEqual(outcomes, agrees ? ['verify-fail', 'accepted'] : ['accepted'], `agrees: ${agrees}`)
    const [observed] = verifyJson(repo, 'MASK', 1).observations
    assert.deepEqual([observed.state, observed.confirmed], ['quoted', agrees])
    assert.equal(observed.quote, GOOD.trimEnd(), 'the supervisor quotes the candidate itself')
    // The second reviewer saw the statement and the quoted lines, not the task or the diff.
    const second = prompts(repo, 'v').find((entry) => entry.prompt.includes('# A second look')).prompt
    assert.match(second, /mask\(\) trusts its input/)
    assert.match(second, /Lines 1 to 1 of src\/mask\.mjs/)
    assert.doesNotMatch(second, /Acceptance statements|The diff/)
  }
})

test('2: the second reviewer is shown the statement and the evidence only, never a hidden check of the task', () => {
  // Round 1 adds a hidden check (V1); round 2 observes a reading, which a second reviewer is asked about.
  const repo = project({
    implementations: [NO_EMPTY, GOOD], verdicts: [{ verdict: 'fail', counterexamples: [EMPTY_PROBE], ambiguities: [] }, pass({ observations: [READING] })],
    confirm: { agrees: false, reason: 'no' }, verification: { observations: 'block-on-high' },
  })
  repo.run(['tick'])
  assert.deepEqual(repo.task('MASK').extraChecks.map((extra) => extra.id), ['V1'])
  const second = prompts(repo, 'v').find((entry) => entry.prompt.includes('# A second look'))?.prompt ?? ''
  assert.match(second, /mask\(\) trusts its input/)
  assert.doesNotMatch(second, /probe-empty|RATCHET-VIOLATION|V1|heldout|extra check/i)
})

test('3: from deferFromRound on, a holding observation becomes a follow-up task and the try is judged without it', () => {
  const repo = project({ verdicts: [pass({ observations: [SLOW] })], verification: { observations: 'block-on-high', deferFromRound: 1 } })
  repo.run(['tick'])
  const task = repo.task('MASK')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome), ['accepted'])
  assert.ok(task.flags.includes('deferred'))
  const [event] = verifies(repo)
  assert.equal(event.decision, 'deferred')
  const followUp = repo.tasks().find((other) => other.origin === 'verifier')
  assert.ok(followUp, 'a follow-up task exists')
  assert.deepEqual([followUp.finding.kind, followUp.deps, followUp.extraChecks], ['observation', ['MASK'], []])
  assert.match(followUp.finding.key, /^observation:MASK:[0-9a-f]{12}$/)
  assert.match(followUp.goal, /Masking 128 KB of dashes takes almost a second/)
  assert.match(followUp.goal, /RATCHET-MEASURE: 900 ms/)
  assert.deepEqual(event.followUps, [followUp.id])
  assert.equal(verifyJson(repo, 'MASK', 1).observations[0].followUp, followUp.id)
  assert.deepEqual(repo.journal().filter((e) => e.type === 'task.deferred').map((e) => [e.taskId, e.followUp, e.observation]), [['MASK', followUp.id, true]])
})

test('3: the bound of Q10 holds for observations: beyond maxDeferred one holds the candidate back as under block, and is not dropped', () => {
  const repo = project({ verdicts: [pass({ observations: [SLOW] }), pass()], verification: { observations: 'block-on-high', deferFromRound: 1, maxDeferred: 0 } })
  repo.run(['tick'])
  assert.deepEqual(repo.tasks().filter((other) => other.origin === 'verifier'), [])
  const [event] = verifies(repo)
  assert.deepEqual([event.decision, event.heldBack, event.followUps, event.dropped], ['observation', 'max-deferred', undefined, undefined])
  assert.equal(repo.task('MASK').attempts[0].outcome, 'verify-fail', 'not integrated with the observation')
  assert.equal(verifyJson(repo, 'MASK', 1).observations[0].consequence, 'failed')
})

test('4: a look makes its images in the try\'s evidence; a reviewer without vision is not shown them and nothing fails', () => {
  const repo = project({ verdicts: [pass()], look: true })
  repo.run(['tick'])
  const task = repo.task('MASK')
  assert.equal(task.status, 'accepted')
  assert.deepEqual(task.look, { cmd: `${process.execPath} look.mjs`, timeoutSec: 60 })
  const [attempt] = task.attempts
  assert.deepEqual([attempt.look.state, attempt.look.looked, attempt.look.images.map((image) => image.name)], ['ok', false, ['wide.png']])
  assert.ok(existsSync(repo.state('evidence', 'MASK', '1', 'look', 'wide.png')))
  assert.ok(!existsSync(repo.state('evidence', 'MASK', '1', 'look', 'notes.txt')), 'what is not an image or a clip is left out')
  assert.equal(JSON.parse(readFileSync(repo.state('evidence', 'MASK', '1', 'look', 'look.json'), 'utf8')).skipped, 1)
  assert.ok(task.flags.includes('not-looked-at'))
  assert.deepEqual(notes(repo, 'v', 'images').map((line) => JSON.parse(line)), [[]], 'no image was given to it')
  const shown = repo.json(['task', 'show', 'MASK'])
  assert.deepEqual(shown.attempts[0].look.images.map((image) => image.name), ['wide.png'])
  assert.match(repo.run(['task', 'show', 'MASK']).stdout, /try 1 look \(ok\): wide\.png; not looked at/)
  assert.deepEqual(repo.journal().filter((e) => e.type === 'look.result').map((e) => [e.taskId, e.attempt, e.state, e.images]), [['MASK', 1, 'ok', 1]])
})

test('4: a reviewer with vision is shown the images; a look observation it confirms holds', () => {
  const repo = project({
    implementations: [GOOD, GOOD], verdicts: [pass({ observations: [LOOKED] }), pass()], confirm: { agrees: true, reason: 'cut' },
    verification: { observations: 'block-on-high' }, vision: true, look: true,
  })
  repo.run(['tick'])
  const task = repo.task('MASK')
  assert.deepEqual(task.attempts.map((attempt) => attempt.outcome), ['verify-fail', 'accepted'])
  assert.equal(task.attempts[0].look.looked, true)
  assert.ok(!task.flags.includes('not-looked-at'))
  const review = prompts(repo, 'v')[0].prompt
  assert.match(review, /## How it looks[\s\S]*wide\.png[\s\S]*ten seconds/)
  // The review and the second look were each given the image, and it was there while they ran.
  const images = notes(repo, 'v', 'images').map((line) => JSON.parse(line))
  assert.ok(images[0].length === 1 && images[0][0][0].endsWith('/look/wide.png') && images[0][0][1] === true)
  assert.ok(images[1].length === 1 && images[1][0][1] === true)
  const [observed] = verifyJson(repo, 'MASK', 1).observations
  assert.deepEqual([observed.state, observed.confirmed, observed.consequence], ['seen', true, 'failed'])
  assert.match(briefOf(repo, 'MASK', 2), /Seen in the screenshot wide\.png: the heading/)
})

test('4: a look that makes no image leaves the task not looked at; a look that locks its directory stops nothing', () => {
  const none = project({ verdicts: [pass()], look: true, lookScript: '// this look makes nothing\n' })
  none.run(['tick'])
  const task = none.task('MASK')
  assert.equal(task.status, 'accepted')
  assert.deepEqual([task.attempts[0].look.state, task.attempts[0].look.images], ['ok', []])
  assert.ok(task.flags.includes('not-looked-at'), 'the task asked for a look and none was seen')
  const locked = project({ verdicts: [pass()], look: true, vision: true, lookScript: `${FILES['look.mjs']}fs.chmodSync(process.env.RATCHET_LOOK_DIR, 0o000)\n` })
  const ticked = locked.run(['tick'])
  assert.equal(ticked.code, 0, ticked.stdout + ticked.stderr)
  assert.equal(locked.task('MASK').status, 'accepted')
  assert.deepEqual(locked.task('MASK').attempts[0].look.images.map((image) => image.name), ['wide.png'], 'the supervisor owns the directory and reads it')
})

test('4 with FL-5: a task accepted without its look seen stays checked; with it seen, reviewed', () => {
  const unseen = project({ verdicts: [pass()], look: true })
  unseen.run(['tick'])
  assert.equal(unseen.task('MASK').status, 'accepted')
  assert.equal(unseen.json(['task', 'show', 'MASK']).assurance.level, 'checked', 'not-looked-at keeps it from reviewed')
  const seen = project({ verdicts: [pass()], look: true, vision: true })
  seen.run(['tick'])
  assert.equal(seen.task('MASK').status, 'accepted')
  assert.equal(seen.json(['task', 'show', 'MASK']).assurance.level, 'reviewed')
})

test('5: an ambiguity becomes a question on the task and in status; it holds nothing back; deciding it records a ruling', () => {
  const doubt = 'Should mask keep spaces as spaces?'
  const repo = project({ verdicts: [pass({ ambiguities: [doubt] })], verification: { ambiguities: 'ask' } })
  repo.run(['tick'])
  assert.equal(repo.task('MASK').status, 'accepted', 'the question holds nothing back')
  const [asked] = repo.escalations()
  assert.deepEqual([asked.kind, asked.taskId, asked.question, asked.status], ['ambiguity', 'MASK', doubt, 'open'])
  assert.ok(repo.status().escalations.includes(asked.id))
  assert.match(repo.run(['task', 'show', 'MASK']).stdout, new RegExp(`open escalation ${asked.id} \\(ambiguity\\): Should mask keep spaces`))
  const decided = repo.run(['decide', asked.id, 'Yes: spaces stay spaces.'])
  assert.equal(decided.code, 0, decided.stdout + decided.stderr)
  assert.match(readFileSync(repo.state('DECISIONS.md'), 'utf8'), new RegExp(`${asked.id} \\(ambiguity, task MASK\\)\\n\\nYes: spaces stay spaces\\.`))
})

test('5 with FL-7: with rulings on, the answer to the reviewer\'s doubt is a ruling scoped to its task', () => {
  const doubt = 'Should mask keep spaces as spaces?'
  const repo = project({ verdicts: [pass({ ambiguities: [doubt] })], verification: { ambiguities: 'ask' } })
  const on = repo.run(['config', 'set', 'rulings.scoped', 'true'])
  assert.equal(on.code, 0, on.stdout + on.stderr)
  const other = repo.run(['task', 'add', '--id', 'OTHER', '--title', 'Another task', '--goal', 'mask is documented', '--check', `${NODE} -e "process.exit(1)"`, '--scope', 'docs/**'])
  assert.equal(other.code, 0, other.stdout + other.stderr)
  repo.run(['tick'])
  const [asked] = repo.escalations().filter((escalation) => escalation.kind === 'ambiguity')
  assert.equal(asked.taskId, 'MASK')
  const decided = repo.run(['decide', asked.id, 'Yes: spaces stay spaces.'])
  assert.equal(decided.code, 0, decided.stdout + decided.stderr)
  const forMask = repo.json(['ruling', 'list', '--for-task', 'MASK'])
  const [ruling] = forMask.rulings
  assert.deepEqual([ruling.text, ruling.scope.tasks, ruling.source.escalation, ruling.inScope], ['Yes: spaces stay spaces.', ['MASK'], asked.id, true])
  const forOther = repo.json(['ruling', 'list', '--for-task', 'OTHER'])
  assert.equal(forOther.rulings[0].inScope, false, 'another task is not told it in full')
  assert.ok(forOther.brief.named.includes(ruling.n), 'it is named to the other task in one line')
})

test('5: the same doubt is asked once while its question is open', () => {
  const doubt = 'Should mask keep spaces as spaces?'
  const repo = project({ implementations: [NO_EMPTY, GOOD], verdicts: [{ verdict: 'fail', counterexamples: [EMPTY_PROBE], ambiguities: [doubt, doubt] }, pass({ ambiguities: [doubt] })], verification: { ambiguities: 'ask' } })
  repo.run(['tick'])
  assert.deepEqual(repo.escalations().filter((e) => e.kind === 'ambiguity').map((e) => e.question), [doubt])
})

test('6: with observations off (the default) a verdict that has them is read as before, and the prompt does not ask', () => {
  const repo = project({ verdicts: [pass({ observations: [SLOW], ambiguities: ['a doubt'] })] })
  repo.run(['tick'])
  assert.deepEqual(repo.task('MASK').attempts.map((attempt) => attempt.outcome), ['accepted'])
  const json = verifyJson(repo, 'MASK', 1)
  // verify.json has exactly the keys, in the order, it had before FL-6.
  assert.deepEqual(Object.keys(json), [
    'taskId', 'attempt', 'candidate', 'runner', 'at', 'decision', 'reason', 'detail', 'verdict', 'source', 'problems', 'counterexamples',
    'ambiguities', 'reproduced', 'invalid', 'notReproduced', 'undetermined', 'extraChecks', 'undeterminedInARow', 'run',
  ])
  assert.equal(Object.hasOwn(json, 'observations'), false)
  assert.equal(Object.hasOwn(verifies(repo)[0], 'observations'), false)
  assert.ok(!existsSync(repo.state('evidence', 'MASK', '1', 'observation-1.out')), 'nothing was run for it')
  assert.doesNotMatch(prompts(repo, 'v')[0].prompt, /observations|RATCHET-MEASURE/)
  assert.deepEqual(repo.escalations(), [], 'ambiguities are kept, not asked, by default')
  assert.deepEqual(json.ambiguities, ['a doubt'])
})
