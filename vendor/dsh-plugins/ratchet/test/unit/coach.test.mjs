// Section 6.5 (coaching a retry) and section 6.3 step 3 (reused re-admission).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { after, test } from 'node:test'
import { FEEDBACK_PRESENT } from '../../src/brief.mjs'
import { adviceSection, coachDue, coachPrompt } from '../../src/coach.mjs'
import { readmissionKey, reusableReadmission } from '../../src/attempt.mjs'
import { agent } from '../helpers/kit.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const EXIT_OK = 0
const FILES = { 'src/fix.txt': 'broken\n', 'test/keep.txt': 'kept\n' }
const CHECK = 'grep -qx fixed src/fix.txt'

/**
 * A worker that gets the task wrong unless its brief carries the coach's advice, and notes what it saw:
 * whether the advice was there, and whether the previous attempt's file was present.
 */
const WORKER = `const advised = prompt.includes('## Advice for this attempt')
note('seen', JSON.stringify({ attempt: ATTEMPT, advised, present: fs.existsSync('src/note.txt'), continued: prompt.includes(${JSON.stringify(FEEDBACK_PRESENT)}) }))
write('src/note.txt', 'attempt ' + ATTEMPT + '\\n')
write('src/fix.txt', advised ? 'fixed\\n' : 'almost\\n')`

/** A coach that diagnoses and says to continue from the previous candidate. */
const COACH = `note('coach', JSON.stringify({ task: TASK_ID, attempt: ATTEMPT, sawFeedback: prompt.includes('almost') || prompt.includes('CHECK') || prompt.includes('grep'), sawDiff: prompt.includes('src/fix.txt') }))
out('coach', { diagnosis: 'src/fix.txt says almost; the check wants the word fixed', approach: 'write the line fixed into src/fix.txt', files: ['src/fix.txt'], startFrom: 'previous' })`

test('6.5 coaching: after a failed attempt the coach advises, the next attempt continues from the previous candidate and is accepted', async () => {
  const project = await startProject({
    files: FILES,
    agents: { w: WORKER, c: (repo) => agent(repo, 'c', COACH, { frontier: true }) },
    config: { roles: { worker: ['w'], coach: 'c' }, attempts: { perTier: 3 } },
  })
  await project.addTask({ check: { cmd: CHECK, timeoutSec: 30 } })
  assert.equal(await project.tick(), EXIT_OK, project.logs.join('\n'))
  const task = project.task('fix')
  assert.equal(task.status, 'accepted', JSON.stringify(task.attempts.map((a) => a.outcome)))
  assert.deepEqual(task.attempts.map((a) => a.outcome), ['gate-fail', 'accepted'])
  assert.equal(task.attempts[0].coaching, undefined, 'the first attempt is not coached')

  const seen = project.notes('w', 'seen').map((line) => JSON.parse(line))
  assert.deepEqual(seen.map((s) => s.advised), [false, true], 'the advice reached the second brief only')
  assert.equal(seen[1].present, true, "the second attempt started from the first one's changes")
  assert.equal(seen[1].continued, true, 'and its brief says so')
  const coached = project.notes('c', 'coach').map((line) => JSON.parse(line))
  assert.equal(coached.length, 1)
  assert.equal(coached[0].sawDiff, true, 'the coach was shown the previous diff')
  const results = project.events('coach.result')
  assert.deepEqual(results.map((e) => [e.taskId, e.attempt, e.result, e.startFrom]), [['fix', 2, 'ok', 'previous']])
  assert.ok(existsSync(project.state('evidence', 'fix', '2', 'coach.json')))
})

test('6.5 coaching: no coach configured, no advice; coach.maxPerTask caps the coachings', async () => {
  const plain = await startProject({ files: FILES, agents: { w: WORKER }, config: { attempts: { perTier: 2 } } })
  await plain.addTask({ check: { cmd: CHECK, timeoutSec: 30 } })
  assert.equal(await plain.tick(), EXIT_OK)
  assert.deepEqual(plain.task('fix').attempts.map((a) => a.outcome), ['gate-fail', 'gate-fail'])
  assert.deepEqual(plain.events('coach.result'), [])

  const capped = await startProject({
    files: FILES,
    // A worker that fails whatever the advice says, so that only the cap ends the coaching.
    agents: { w: "write('src/fix.txt', 'almost ' + ATTEMPT + '\\n')", c: (repo) => agent(repo, 'c', COACH, { frontier: true }) },
    config: { roles: { worker: ['w'], coach: 'c' }, coach: { maxPerTask: 1 }, attempts: { perTier: 4 }, tick: { maxAttempts: 4 } },
  })
  await capped.addTask({ check: { cmd: CHECK, timeoutSec: 30 } })
  assert.equal(await capped.tick(), EXIT_OK)
  assert.equal(capped.task('fix').attempts.length, 4)
  assert.equal(capped.events('coach.result').length, 1, 'one coaching at most')
  assert.deepEqual(capped.task('fix').attempts[1].coaching, { runner: 'c', startFrom: 'previous', files: ['src/fix.txt'] }, 'a coached attempt records it')
  assert.equal(coachDue(capped.ctx, capped.task('fix')), false)
})

test('6.5 coachDue: only after a counted failure or a verify-fail; never after a trespass, an infra or an acceptance', async () => {
  const project = await startProject({ files: FILES, agents: { w: '', c: '' }, config: { roles: { worker: ['w'], coach: 'c' } } })
  const task = (outcome) => ({ id: 'x', attempts: [{ n: 1, outcome, startedAt: '2026-11-16T00:00:00.000Z' }] })
  assert.equal(coachDue(project.ctx, task('gate-fail')), true)
  assert.equal(coachDue(project.ctx, task('verify-fail')), true)
  assert.equal(coachDue(project.ctx, task('no-change')), true)
  assert.equal(coachDue(project.ctx, task('trespass')), false)
  assert.equal(coachDue(project.ctx, task('infra')), false)
  assert.equal(coachDue(project.ctx, task('accepted')), false)
  assert.equal(coachDue(project.ctx, { id: 'x', attempts: [] }), false)
})

test('6.5 the coach prompt and the advice section', () => {
  const text = coachPrompt({
    goal: '# Goal', decisions: '', outcome: 'gate-fail', feedback: 'expected 22, got 21.6', diff: '+ period: 21.6', diffTruncated: true, budget: '', onPrevious: true,
    task: { id: 'T1', title: 'level timing', goal: 'periods at least 22', acceptance: ['period >= 22'], check: { cmd: 'npm run t' }, contract: { files: ['t/a.spec.ts'] }, scope: ['src/**'] },
  })
  for (const part of ['expected 22, got 21.6', '+ period: 21.6', 'cut short', 'coach.json', 'startFrom', 't/a.spec.ts', 'src/**']) assert.ok(text.includes(part), part)
  const section = adviceSection({ diagnosis: 'one value is low', approach: 'raise it', files: ['src/levels.ts'] })
  assert.match(section, /^## Advice for this attempt/)
  assert.match(section, /the check still decides/)
  assert.match(section, /src\/levels\.ts/)
})

test('6.3 step 3 reused re-admission: a retry on the same contract base does not run the checks again', async () => {
  const project = await startProject({ files: FILES, agents: { w: "write('src/fix.txt', 'almost\\n')" }, config: { attempts: { perTier: 3 }, tick: { maxAttempts: 3 } } })
  await project.addTask({ check: { cmd: CHECK, timeoutSec: 30 } })
  assert.equal(await project.tick(), EXIT_OK)
  const task = project.task('fix')
  assert.equal(task.attempts.length, 3)
  assert.ok(existsSync(project.state('evidence', 'fix', '1', 'readmit.json')), 'attempt 1 re-admitted')
  assert.ok(!existsSync(project.state('evidence', 'fix', '2', 'readmit.json')), 'attempt 2 reused it')
  assert.ok(!existsSync(project.state('evidence', 'fix', '3', 'readmit.json')), 'attempt 3 reused it')
  assert.deepEqual(project.events('readmit.reused').map((e) => [e.attempt, e.from]), [[2, 1], [3, 1]])
  assert.match(project.prompts('w').at(-1).prompt, /grep -qx fixed src\/fix\.txt/, 'the reproduction still reaches the brief')
  assert.equal(task.attempts[2].readmission.from, 1)
})

test('6.3 step 3 reused re-admission: off with attempts.reuseReadmission false, and never across a changed tree', async () => {
  const off = await startProject({ files: FILES, agents: { w: "write('src/fix.txt', 'almost\\n')" }, config: { attempts: { perTier: 2, reuseReadmission: false } } })
  await off.addTask({ check: { cmd: CHECK, timeoutSec: 30 } })
  assert.equal(await off.tick(), EXIT_OK)
  assert.deepEqual(off.events('readmit.reused'), [])
  const record = { n: 1, readmission: { tree: 'a'.repeat(40), key: 'k', from: 1, reference: { setup: 'skipped', check: 'fail', extraChecks: {} }, reproduction: { origin: 'task', tail: 'x' } } }
  assert.equal(reusableReadmission({ attempts: [record] }, { tree: 'b'.repeat(40), key: 'k' }), null, 'another tree')
  assert.equal(reusableReadmission({ attempts: [record] }, { tree: 'a'.repeat(40), key: 'other' }), null, 'other checks')
  assert.equal(reusableReadmission({ attempts: [{ ...record, readmission: { ...record.readmission, reproduction: { origin: 'verifier' } } }] }, { tree: 'a'.repeat(40), key: 'k' }), null, 'never a held-out reproduction')
  assert.equal(reusableReadmission({ attempts: [record] }, { tree: 'a'.repeat(40), key: 'k' }).from, 1)
})

test('readmission reuse binds the same commands to their execution and disclosure policy', () => {
  const definition = {
    project: { setup: { cmd: 'prepare', timeoutSec: 10 }, protected: ['checks/**'] },
    limits: { outputTailChars: 200 },
    shell: '/bin/sh',
    env: { MODE: 'normal' },
    verification: { timeoutSec: 90 },
  }
  const task = {
    origin: 'human', check: { cmd: 'run checks', timeoutSec: 20 },
    extraChecks: [{ id: 'extra', origin: 'human', cmd: 'another check', timeoutSec: 30 }],
  }
  const key = readmissionKey({ config: definition }, task)
  assert.equal(readmissionKey({ config: structuredClone(definition) }, structuredClone(task)), key)
  for (const change of [
    { limits: { outputTailChars: 0 } },
    { env: { MODE: 'different' } },
    { project: { ...definition.project, protected: ['another/**'] } },
    { verification: { timeoutSec: 15 } },
  ]) {
    assert.notEqual(readmissionKey({ config: { ...definition, ...change } }, task), key)
  }
  const modified = structuredClone(task)
  modified.extraChecks[0].origin = 'verifier'
  assert.notEqual(readmissionKey({ config: definition }, modified), key)
  assert.equal(reusableReadmission({ attempts: [{ readmission: { key, tree: 't', reference: {} } }] }, { key, tree: 't' }), null)
})
