// RR-11 (DESIGN.md section 6.3 step 2, section 6.5): a retry keeps the previous attempt's changes when the integration
// tip moved in between, and the brief and the coach are told which start the worker really gets. From the live
// platformer run (1 Dec, T0300 attempts 15 and 18): with `attempts.retryFrom: "previous"` the previous candidate was
// the start only while no other task had been integrated since; otherwise the worker began at the contract base. A task
// one fix away from done was rebuilt from nothing twice, while the coach (asked for "previous" and answering it) and the
// operator's ruling both said its files were there.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { EARLIER_FEEDBACK, FEEDBACK_DISCARDED, FEEDBACK_PRESENT, FEEDBACK_REPLAYED, PREVIOUS_CHANGES_HEADING, renderBrief, startSentence, taskView } from '../../src/brief.mjs'
import { coachPrompt, coachStart } from '../../src/coach.mjs'
import { agent } from '../helpers/kit.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const FILES = { 'src/a.txt': 'broken\n', 'src/b.txt': 'broken\n', 'src/shared.txt': 'one\n', 'docs/status.md': '# status\n', 'test/keep.txt': 'kept\n' }
const CHECK_A = "grep -qx fixed src/a.txt && grep -qx 'part one' src/part.txt"

/**
 * Task `a` needs two files. Its first attempt writes one of them (`src/part.txt`), adds its line to docs/status.md and,
 * with `clash`, edits src/shared.txt; its check fails. A later attempt notes what it finds in its directory, makes the
 * part again only if it is not there ("rebuilt"), and finishes. Task `b` fixes its own file, adds its line to
 * docs/status.md and, with `clash`, edits the same line of src/shared.txt.
 */
const worker = ({ clash = false } = {}) => `const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)
const log = () => write('docs/status.md', read('docs/status.md') + TASK_ID + ' attempt ' + ATTEMPT + '\\n')
if (TASK_ID === 'b') {
  write('src/b.txt', 'fixed\\n')
  ${clash ? "write('src/shared.txt', 'two, says b\\n')" : ''}
  log()
} else if (ATTEMPT === 1) {
  write('src/part.txt', 'part one\\n')
  ${clash ? "write('src/shared.txt', 'two, says a\\n')" : ''}
  log()
} else {
  note('seen', JSON.stringify({ attempt: ATTEMPT, part: read('src/part.txt'), b: read('src/b.txt'), status: read('docs/status.md'), prompt }))
  if (read('src/part.txt') === null) write('src/part.txt', 'rebuilt\\n')
  if (!read('docs/status.md').includes('a attempt')) log()
  write('src/a.txt', 'fixed\\n')
}`

/** A coach that notes its prompt and what its directory holds, and says to continue from the previous attempt. */
const COACH = `const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)
note('coach', JSON.stringify({ attempt: ATTEMPT, part: read('src/part.txt'), b: read('src/b.txt'), prompt }))
out('coach', { diagnosis: 'src/a.txt is still broken', approach: 'write fixed into src/a.txt', files: ['src/a.txt'], startFrom: 'previous' })`

/**
 * `a` fails its first attempt; `b` is then accepted, so the tip has moved when `a` is tried again.
 * @returns {Promise<{ project: object, seen: object, coached: object | null, second: object }>}
 */
async function retryOnMovedTip({ config = {}, clash = false, coach = false } = {}) {
  const project = await startProject({
    files: FILES,
    agents: { w: worker({ clash }), ...(coach ? { c: (repo) => agent(repo, 'c', COACH, { frontier: true }) } : {}) },
    config: { roles: { worker: ['w'], ...(coach ? { coach: 'c' } : {}) }, attempts: { perTier: 3 }, tick: { maxAttempts: 1 }, ...config },
  })
  await project.addTask({ id: 'a', priority: 5, check: { cmd: CHECK_A, timeoutSec: 30 } })
  assert.equal(await project.tick(), 0, project.logs.join('\n'))
  assert.deepEqual(project.task('a').attempts.map((attempt) => attempt.outcome), ['gate-fail'])
  await project.addTask({ id: 'b', priority: 1, check: { cmd: 'grep -qx fixed src/b.txt', timeoutSec: 30 } })
  assert.equal(await project.tick(), 0, project.logs.join('\n'))
  assert.equal(project.task('b').status, 'accepted')
  assert.equal(await project.tick(), 0, project.logs.join('\n'))
  const [seen] = project.notes('w', 'seen').map((line) => JSON.parse(line))
  const [coached = null] = coach ? project.notes('c', 'coach').map((line) => JSON.parse(line)) : []
  return { project, seen, coached, second: project.task('a').attempts[1] }
}

test('RR-11 the incident: with retryFrom "previous", a retry after other work was accepted starts from its own changes on top of that work', async () => {
  const { project, seen, second } = await retryOnMovedTip({ config: { attempts: { perTier: 3, retryFrom: 'previous' }, parallel: { appendOnlyPaths: ['docs/status.md'] } } })
  assert.equal(seen.part, 'part one\n', 'before RR-11: null, and the worker made the file again')
  assert.equal(seen.b, 'fixed\n', "the directory is on the new tip: b's work is in it")
  assert.equal(seen.status, '# status\nb attempt 1\na attempt 1\n', "the status file holds b's line and the previous attempt's, each once")
  assert.ok(seen.prompt.includes(FEEDBACK_REPLAYED), 'the brief says the changes are there, on top of the work accepted since')
  assert.ok(!seen.prompt.includes(FEEDBACK_DISCARDED))
  assert.deepEqual(second.start, { from: 'previous', attempt: 1, replayed: true }, 'the attempt records the start it got')
  // The candidate is measured against the new contract base and gated in full, as any attempt's.
  assert.deepEqual([second.outcome, second.base], ['accepted', project.task('b').accepted.commit])
  assert.equal(project.show(project.ctx.config.integrationBranch, 'src/part.txt'), 'part one')
  assert.equal(project.readState('evidence', 'a', '2', 'gate.json').result, 'pass')
})

test('RR-11 changes that do not apply on the work accepted since are not carried, and the brief says so instead of "discarded"', async () => {
  const { seen, second } = await retryOnMovedTip({ config: { attempts: { perTier: 3, retryFrom: 'previous' }, parallel: { appendOnlyPaths: ['docs/status.md'] } }, clash: true })
  assert.equal(seen.part, null, 'the directory starts from the contract base')
  assert.equal(seen.status, '# status\nb attempt 1\n')
  assert.match(seen.prompt, /The previous attempt's changes are not in this working directory: the project changed since, and they do not apply on top of what it is now \(they conflict in src\/shared\.txt\)\. It starts again from the task's starting point, whatever any advice or guidance in this brief says is already there: make the whole change again\./)
  assert.ok(!seen.prompt.includes(FEEDBACK_PRESENT) && !seen.prompt.includes(FEEDBACK_REPLAYED) && !seen.prompt.includes(FEEDBACK_DISCARDED))
  assert.deepEqual(second.start, { from: 'contract-base', lost: 'conflict', paths: ['src/shared.txt'] })
})

test('RR-11 without the append-only list the shared status file alone loses the changes, as on a running project', async () => {
  const { seen, second } = await retryOnMovedTip({ config: { attempts: { perTier: 3, retryFrom: 'previous' } } })
  assert.equal(seen.part, null)
  assert.deepEqual(second.start, { from: 'contract-base', lost: 'conflict', paths: ['docs/status.md'] })
})

test('RR-11 retryFrom "base" is unchanged: a retry starts from the contract base and its brief says discarded', async () => {
  const { seen, second } = await retryOnMovedTip()
  assert.equal(seen.part, null)
  assert.ok(seen.prompt.includes(FEEDBACK_DISCARDED))
  assert.equal(second.start, undefined)
})

test('RR-11 the coach reads the changes as the worker can get them, and its "previous" is kept when the tip moved', async () => {
  const { project, seen, coached, second } = await retryOnMovedTip({ coach: true, config: { parallel: { appendOnlyPaths: ['docs/status.md'] } } })
  assert.deepEqual([coached.part, coached.b], ['part one\n', 'fixed\n'], "the coach's directory holds the previous changes on the new tip")
  assert.match(coached.prompt, /The project changed since that attempt: the changes are shown here applied on top of what it is now, as the worker can get them\./)
  assert.match(coached.prompt, /- "startFrom": "previous" when the last attempt's changes are mostly right[^\n]*The project changed since that attempt; its changes apply on top of what it is now, and that is how the worker gets them\./)
  assert.equal(seen.part, 'part one\n', 'before RR-11: null, though the coach said "previous"')
  assert.ok(seen.prompt.includes(FEEDBACK_REPLAYED))
  assert.deepEqual(second.start, { from: 'previous', attempt: 1, replayed: true })
  assert.equal(project.task('a').status, 'accepted')
})

test('RR-11 the coach is told when the changes cannot be carried: whatever it answers, the worker starts without them', async () => {
  const { seen, coached, second } = await retryOnMovedTip({ coach: true, clash: true, config: { parallel: { appendOnlyPaths: ['docs/status.md'] } } })
  assert.deepEqual([coached.part, coached.b], ['part one\n', 'broken\n'], 'the coach still reads what the last attempt did, as that attempt saw the project')
  assert.match(coached.prompt, /It is the project as that attempt saw it: what changed since is not in it\./)
  assert.match(coached.prompt, /- "startFrom": the project changed since, and the last attempt's changes do not apply on top of what it is now \(they conflict in src\/shared\.txt\)\. Whatever you answer, the next attempt starts from the project without them: nothing an earlier attempt wrote will be in the worker's directory\./)
  assert.ok(!coached.prompt.includes('"previous" when the last attempt'), 'the choice it does not have is not offered')
  assert.equal(seen.part, null)
  assert.match(seen.prompt, /The previous attempt's changes are not in this working directory/)
  assert.deepEqual(second.start, { from: 'contract-base', lost: 'conflict', paths: ['src/shared.txt'] })
})

test('RR-11 review: an attempt that left no candidate does not hide the changes of the one before it', async () => {
  // Attempt 1 writes the part and fails its check; attempt 2 (from attempt 1's files) leaves a file over
  // limits.maxFileBytes, so the gate takes nothing (too-large, no candidate). Before: attempt 3 started from nothing.
  const project = await startProject({
    files: FILES,
    agents: {
      w: `const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)
if (ATTEMPT === 1) write('src/part.txt', 'part one\\n')
else if (ATTEMPT === 2) write('src/huge.txt', 'x'.repeat(5000))
else {
  note('seen', JSON.stringify({ part: read('src/part.txt'), huge: read('src/huge.txt') !== null, prompt }))
  write('src/a.txt', 'fixed\\n')
}`,
    },
    config: { attempts: { perTier: 4, retryFrom: 'previous' }, limits: { maxFileBytes: 1000 }, tick: { maxAttempts: 3 } },
  })
  await project.addTask({ id: 'a', check: { cmd: CHECK_A, timeoutSec: 30 } })
  assert.equal(await project.tick(), 0, project.logs.join('\n'))
  const task = project.task('a')
  assert.deepEqual(task.attempts.map((attempt) => [attempt.outcome, attempt.commit === null]), [['gate-fail', false], ['too-large', true], ['accepted', false]])
  const [seen] = project.notes('w', 'seen').map((line) => JSON.parse(line))
  assert.deepEqual([seen.part, seen.huge], ['part one\n', false], "attempt 1's files, without attempt 2's")
  assert.deepEqual(task.attempts[2].start, { from: 'previous', attempt: 1 })
  // The brief says whose changes they are, and gives the last attempt's feedback, then why those changes failed.
  assert.match(seen.prompt, /The changes of an earlier attempt \(the attempts after it left none\) are present in this working directory: continue from them, or undo what was wrong\.\n\ntoo-large:/)
  const after = seen.prompt.slice(seen.prompt.indexOf(EARLIER_FEEDBACK))
  assert.ok(seen.prompt.indexOf('too-large:') < seen.prompt.indexOf(EARLIER_FEEDBACK), 'the last attempt\'s feedback first')
  assert.match(after, /^The earlier attempt whose changes are in this working directory ended so:\n\nThe check `grep -qx fixed src\/a\.txt && grep -qx 'part one' src\/part\.txt` did not pass/)
})

test('RR-11 the sentences: which start, in the brief and in the coach\'s prompt', () => {
  assert.equal(startSentence({ present: true }), FEEDBACK_PRESENT)
  assert.equal(startSentence({ present: true, replayed: true }), FEEDBACK_REPLAYED)
  assert.equal(startSentence({ present: false }), FEEDBACK_DISCARDED)
  assert.match(startSentence({ present: false, lost: { why: 'gone', paths: [] } }), /are not in this working directory: they could not be carried over\./)
  assert.equal(startSentence({ present: true, replayed: true, earlier: true }), FEEDBACK_REPLAYED.replace("The previous attempt's changes are", 'The changes of an earlier attempt (the attempts after it left none) are'))
  assert.match(startSentence({ present: false, earlier: true, lost: { why: 'conflict', paths: ['x'] } }), /^The changes of an earlier attempt \(the attempts after it left none\) are not in this working directory: the project changed since/)
  const many = startSentence({ present: false, lost: { why: 'conflict', paths: Array.from({ length: 11 }, (_, i) => `f${i}.txt`) } })
  assert.match(many, /\(they conflict in f0\.txt, f1\.txt, f2\.txt, f3\.txt, f4\.txt, f5\.txt, f6\.txt, f7\.txt and 3 more\)/)

  // Without feedback the start is still said when the changes are there, or were wanted and are not.
  const view = taskView({ id: 'T1', title: 't', goal: 'g', acceptance: [], check: { cmd: 'true', timeoutSec: 30 }, extraChecks: [], protected: [], scope: [], contract: { commit: null, files: [] } })
  const brief = (feedback) => renderBrief({ goal: '# Goal', decisions: '', task: view, commands: { setup: '', regression: '' }, feedback })
  assert.ok(brief({ present: true, replayed: true, text: '', said: true }).includes(`## ${PREVIOUS_CHANGES_HEADING}\n\n${FEEDBACK_REPLAYED}`))
  assert.ok(!brief({ present: false, text: '', said: false }).includes(PREVIOUS_CHANGES_HEADING), 'nothing is said about a start nobody asked to change')
  assert.ok(!brief(null).includes(PREVIOUS_CHANGES_HEADING))

  const task = { id: 'T1', title: 't', goal: 'g', acceptance: [], check: { cmd: 'true' }, contract: { files: [] }, scope: [] }
  const prompt = (start) => coachPrompt({ goal: '# Goal', decisions: '', task, outcome: 'gate-fail', feedback: '', diff: '', diffTruncated: false, budget: '', onPrevious: true, start })
  const plain = prompt(undefined)
  assert.equal(prompt(coachStart({ carried: true, commit: 'x', replayed: false }, false)), plain, 'on the same tip the prompt is as it was')
  assert.match(prompt(coachStart({ carried: true, commit: 'x', replayed: false }, true)), /this run continues from the last attempt's changes whenever they can be carried over, and they can: the worker's directory will hold them whatever you answer\./)
  assert.match(prompt(coachStart({ carried: false, why: 'none' }, true)), /the last attempt left no changes to continue from/)
  assert.deepEqual(coachStart({ carried: false, why: 'conflict', paths: ['a'] }, false), { carry: 'conflict', paths: ['a'], always: false, earlier: false })
  // Review of RR-11: a change git could not apply is not said to conflict, and a candidate that is gone is not "no changes".
  const gone = prompt(coachStart({ carried: false, why: 'gone' }, false))
  assert.match(gone, /- "startFrom": the last attempt's changes cannot be carried over\. Whatever you answer, the next attempt starts from the project without them/)
  assert.ok(!gone.includes('do not apply') && !gone.includes('left no changes'))
  const lostEarlier = prompt(coachStart({ carried: false, why: 'conflict', paths: ['x'], attempt: 1 }, false, 2))
  assert.match(lostEarlier, /- "startFrom": the project changed since, and an earlier attempt's changes \(the last attempt left none\) do not apply/)
  assert.ok(!lostEarlier.includes('with an earlier attempt\'s changes applied'), 'the directory is not said to hold changes it does not hold')
  const earlier = prompt(coachStart({ carried: true, commit: 'x', replayed: false, attempt: 1 }, true, 2))
  assert.match(earlier, /This directory holds the project with an earlier attempt's changes applied \(the last attempt left none\)/)
  assert.match(earlier, /this run continues from an earlier attempt's changes \(the last attempt left none\) whenever they can be carried over/)
})
