// RR-10 (DESIGN.md section 6.4): `parallel.appendOnlyPaths`. From a previous run (1 Dec): every task appends
// a section to docs/stage-status.md. Listed in `parallel.serializePaths`, the file kept every attempt from overlapping
// the previous task's gate, review and coaching (the worker idle 2.6 h of 24). Unlisted, two overlapped tasks both
// add at the end of it and the second ends `integration-conflict`.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { appendOnlyPaths, mergeAppends, mergeTreeAppending, serializedPaths } from '../../src/append-only.mjs'
import { validateConfig } from '../../src/config.mjs'
import { gatesDown } from '../../src/vouch.mjs'
import { agent } from '../helpers/kit.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const text = (value) => Buffer.from(value)
const merge = (direction) => (base, ours, theirs) => mergeAppends({ base: text(base), ours: text(ours), theirs: text(theirs), direction })?.toString() ?? null
const applied = merge('apply')
const takenOut = merge('take-out')

test('RR-10 mergeAppends, apply: two additions to the end are kept in the order of integration', () => {
  assert.equal(applied('# s\n', '# s\na\n', '# s\nb\n'), '# s\na\nb\n', 'the tip first, then the change')
  assert.equal(applied('# s\n', '# s\na\n', '# s\nb\nb2\n'), '# s\na\nb\nb2\n')
  assert.equal(applied('', 'a\n', 'b\n'), 'a\nb\n', 'an empty file')
  // A last line that is not ended gets its line end, so two additions never share a line.
  assert.equal(applied('# s', '# s\na', '# s\nb\n'), '# s\na\nb\n')
  assert.equal(applied('# s\n', '# s\na', '# s\nb'), '# s\na\nb')
  // A file with CRLF line ends keeps them.
  assert.equal(applied('A\r\n', 'A\r\nb', 'A\r\nc\r\n'), 'A\r\nb\r\nc\r\n')
})

test('RR-10 mergeAppends, take-out: an addition is taken out from under later ones, which stay, each on its own line', () => {
  // Taking b's addition back out (theirs is the file before b) while the tip added c after it.
  assert.equal(takenOut('# s\na\nb\n', '# s\na\nb\nc\n', '# s\na\n'), '# s\na\nc\n')
  assert.equal(takenOut('# s\nb\n', '# s\nb\nc\nd\n', '# s\n'), '# s\nc\nd\n')
  assert.equal(takenOut('# s\nb', '# s\nb\nc\n', '# s'), '# s\nc\n')
  assert.equal(takenOut('A\nB', 'A\nB\nC\n', 'A\n'), 'A\nC\n', 'no empty line where B was (review of RR-10)')
  assert.equal(takenOut('A\r\nB\r\n', 'A\r\nB\r\nC\r\n', 'A\r\n'), 'A\r\nC\r\n')
})

test('RR-10 mergeAppends: anything but an addition of whole lines at the end, in the direction asked, is not merged', () => {
  for (const merged of [applied, takenOut]) {
    assert.equal(merged('# s\n', '# S\na\n', '# s\nb\n'), null, 'the tip changed what the base holds')
    assert.equal(merged('# s\nx\n', '# s\n', '# s\nx\nb\n'), null, 'the tip removed a line')
    assert.equal(merged('# s\nx\n', 'x\n# s\n', '# s\n'), null)
    assert.equal(merged('# s', '# sX', '# s\nb\n'), null, 'the tip continued the base\'s unended last line')
  }
  assert.equal(applied('# s\n', '# s\na\n', '# S\nb\n'), null, 'the change changed what the base holds')
  assert.equal(applied('# s\nx\n', '# s\nx\na\n', 'x\n'), null, 'the change removed from the start')
  // Review of RR-10: a change that cuts the end of the file off, or empties it, is no append (before: "# s\na\n", "a\n").
  assert.equal(applied('# s\nx\n', '# s\nx\na\n', '# s\n'), null, 'the change removed the last line')
  assert.equal(applied('# s\nx\n', '# s\nx\na\n', ''), null, 'the change emptied the file')
  // Taking out a change that cut a line off, or edited the middle, is no take-out of an addition (before: "# s\na\nx\n").
  assert.equal(takenOut('# s\n', '# s\na\n', '# s\nx\n'), null, 'the change taken out had removed the last line')
  assert.equal(takenOut('# s\nm\nx\n', '# s\nm\nx\na\n', '# s\nx\n'), null, 'the change taken out had added a line in the middle')
  assert.equal(takenOut('# s\n', '# s\na\n', '# s\n'), null, 'the change taken out had not changed the file')
  assert.throws(() => mergeAppends({ base: text(''), ours: text(''), theirs: text('') }), TypeError, 'a direction is required')
})

test('RR-10 a path added to parallel.appendOnlyPaths is a person\'s: it lets a change merge where it conflicted', () => {
  const config = (appendOnlyPaths) => validateConfig({ version: 1, verification: { mode: 'off' }, parallel: { appendOnlyPaths } })
  assert.deepEqual(gatesDown(config([]), config(['docs/log.md'])).map((entry) => [entry.key, entry.change]), [['parallel.appendOnlyPaths', 'gains "docs/log.md"']])
  assert.deepEqual(gatesDown(config(['docs/log.md']), config([])), [], 'taking one out is anyone\'s')
})

test('RR-10 parallel.appendOnlyPaths is a list of literal repository paths; a path listed there is not serialized on', () => {
  const config = (parallel) => validateConfig({ version: 1, verification: { mode: 'off' }, parallel })
  assert.deepEqual(config({}).parallel.appendOnlyPaths, [])
  const both = config({ serializePaths: ['docs/a.md', 'docs/log.md'], appendOnlyPaths: ['docs/log.md'] })
  assert.deepEqual(appendOnlyPaths(both), ['docs/log.md'])
  assert.deepEqual(serializedPaths(both), ['docs/a.md'])
  for (const bad of [['docs/*.md'], ['../x'], [''], 'docs/log.md']) {
    assert.throws(() => config({ appendOnlyPaths: bad }), /parallel\.appendOnlyPaths/, JSON.stringify(bad))
  }
})

/**
 * A verifier that takes a while and passes, so the next attempt overlaps it. The later a task starts the longer its
 * review takes, by more than a loaded machine delays one: the tasks are integrated in the order a, b, c.
 */
const SLOW_VERIFIER = `await sleep({ a: 300, b: 1800, c: 3300 }[TASK_ID])
out('verdict', { verdict: 'pass', counterexamples: [], ambiguities: [] })`

const FILES = { 'src/a.txt': 'broken\n', 'src/b.txt': 'broken\n', 'src/c.txt': 'broken\n', 'docs/status.md': '# status\n', 'test/keep.txt': 'kept\n' }
/** Every task fixes its own file and adds its line to the end of docs/status.md; `EDIT[id]` rewrites the heading too. */
const worker = (edit = {}) => `const edit = ${JSON.stringify(edit)}[TASK_ID] === true && ATTEMPT === 1
write('src/' + TASK_ID + '.txt', 'fixed\\n')
const before = fs.readFileSync('docs/status.md', 'utf8')
write('docs/status.md', (edit ? before.replace('# status', '# STATUS') : before) + TASK_ID + ' done\\n')`
const own = (id, priority) => ({ id, priority, scope: [`src/${id}.txt`, 'docs/status.md'], check: { cmd: `grep -qx fixed src/${id}.txt && grep -qx '${id} done' docs/status.md`, timeoutSec: 30 } })

async function overlapping({ parallel, edit = {} }) {
  const project = await startProject({
    files: FILES,
    agents: { w: worker(edit), v: (repo) => agent(repo, 'v', SLOW_VERIFIER, { frontier: true }) },
    config: { roles: { worker: ['w'], verifier: 'v' }, verification: { mode: 'required', canary: { required: false } }, parallel: { pipeline: true, inFlight: 3, ...parallel }, tick: { maxAttempts: 8 } },
  })
  for (const [i, id] of ['a', 'b', 'c'].entries()) await project.addTask(own(id, i + 1))
  assert.equal(await project.tick(), 0, project.logs.join('\n'))
  const outcomes = Object.fromEntries(['a', 'b', 'c'].map((id) => [id, project.task(id).attempts.map((attempt) => attempt.outcome)]))
  const seq = (type, id) => project.events(type, id)[0]?.seq
  return { project, outcomes, seq, status: () => project.show(project.ctx.config.integrationBranch, 'docs/status.md') }
}

test('RR-10 the incident: tasks that all add to an append-only file overlap under the pipeline, and each is integrated at its first attempt', async () => {
  // The file is still in serializePaths, as on a running project: the append-only list wins.
  const { project, outcomes, seq, status } = await overlapping({ parallel: { serializePaths: ['docs/status.md'], appendOnlyPaths: ['docs/status.md'] } })
  assert.deepEqual(outcomes, { a: ['accepted'], b: ['accepted'], c: ['accepted'] }, 'no attempt is lost to a conflict in the file')
  assert.ok(seq('attempt.start', 'b') < seq('integrate.result', 'a'), 'b started while a was still being reviewed')
  assert.ok(seq('attempt.start', 'c') < seq('integrate.result', 'b'), 'c started while b was still being reviewed')
  // Every addition is there once, in the order the tasks were integrated; each replay was gated again.
  assert.deepEqual(project.events('integrate.result').map((event) => event.taskId), ['a', 'b', 'c'])
  assert.equal(status(), '# status\na done\nb done\nc done')
  const replays = project.events('integrate.result').filter((event) => event.replayed === true).map((event) => event.taskId)
  assert.deepEqual(replays, ['b', 'c'])
  for (const id of replays) assert.equal(project.readState('evidence', id, '1', 'gate-replay.json').result, 'pass', `${id}: the merged commit passed the gate`)
})

test('RR-10 without the list the same tasks conflict (unserialized) or never overlap (serialized)', async () => {
  const unlisted = await overlapping({ parallel: {} })
  assert.equal(unlisted.outcomes.b[0], 'integration-conflict', JSON.stringify(unlisted.outcomes))
  assert.match(unlisted.project.task('b').attempts[0].feedback, /Conflicting paths: docs\/status\.md/)
  const serialized = await overlapping({ parallel: { serializePaths: ['docs/status.md'] } })
  assert.deepEqual(serialized.outcomes, { a: ['accepted'], b: ['accepted'], c: ['accepted'] })
  assert.ok(serialized.seq('attempt.start', 'b') > serialized.seq('integrate.result', 'a'), 'b waited for a to be integrated')
})

test('RR-10 a change that also rewrites what the file held is not merged: it conflicts as before, and nothing of it is integrated unseen', async () => {
  const { project, outcomes, status } = await overlapping({ parallel: { appendOnlyPaths: ['docs/status.md'] }, edit: { b: true } })
  assert.deepEqual(outcomes.a, ['accepted'])
  assert.equal(outcomes.b[0], 'integration-conflict', JSON.stringify(outcomes))
  assert.match(project.task('b').attempts[0].feedback, /Conflicting paths: docs\/status\.md/)
  assert.equal(outcomes.b.at(-1), 'accepted', 'its next attempt, built on the tip, is accepted')
  assert.match(status(), /^# status\na done\n/, 'the heading is as a left it')
})

test('RR-10 mergeTreeAppending: only the listed file is merged; another file in conflict keeps the merge a conflict, named alone', async () => {
  const project = await startProject({ files: { ...FILES, 'docs/other.md': '# other\n' }, agents: { w: '' }, config: { parallel: { appendOnlyPaths: ['docs/status.md'] } } })
  const { ctx } = project
  const commit = async (parent, files) => (await ctx.git.buildCommit({ base: parent, parents: [parent], files, message: 'test' })).commit
  const base = project.head
  const ours = await commit(base, { 'docs/status.md': '# status\nours\n', 'docs/other.md': '# other\nours\n' })
  const clean = await commit(base, { 'docs/status.md': '# status\ntheirs\n', 'src/a.txt': 'fixed\n' })
  const both = await commit(base, { 'docs/status.md': '# status\ntheirs\n', 'docs/other.md': '# other\ntheirs\n' })

  const one = await mergeTreeAppending(ctx, { base, ours, theirs: clean, direction: 'apply' })
  assert.deepEqual([one.conflict, one.appended], [false, ['docs/status.md']])
  const tree = await commit(base, {}).then(() => ctx.git.commitTree({ tree: one.tree, parents: [ours], message: 'merged' }))
  assert.equal(project.show(tree, 'docs/status.md'), '# status\nours\ntheirs')
  assert.equal(project.show(tree, 'src/a.txt'), 'fixed', 'what merged cleanly is in the tree')
  assert.equal(project.show(tree, 'docs/other.md'), '# other\nours')

  const two = await mergeTreeAppending(ctx, { base, ours, theirs: both, direction: 'apply' })
  assert.deepEqual([two.conflict, two.paths], [true, ['docs/other.md']])
  // A file deleted on one side is no append: git's conflict stands.
  const gone = (await ctx.git.buildCommit({ base, parents: [base], remove: ['docs/status.md'], message: 'test' })).commit
  const three = await mergeTreeAppending(ctx, { base, ours, theirs: gone, direction: 'apply' })
  assert.deepEqual([three.conflict, three.paths], [true, ['docs/status.md']])
  // Review of RR-10: a change that shortens the file conflicts as git says (before: merged, the line lost).
  const shorter = await commit(base, { 'docs/status.md': '' })
  const four = await mergeTreeAppending(ctx, { base, ours, theirs: shorter, direction: 'apply' })
  assert.deepEqual([four.conflict, four.paths], [true, ['docs/status.md']])
})
