// FLOW.md F9.3: the owner's remarks. Recorded sealed without the lock, with what he was looking at;
// disposed of exactly once (task, guidance, ruling, no action); counted by status while they wait.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { main } from '../../src/cli.mjs'
import { addFeedback, applyDisposal, disposeFeedback, listFeedback, loadFeedback, undisposedFeedback } from '../../src/feedback.mjs'
import { readNotes } from '../../src/notes.mjs'
import { runManager } from '../../src/manager.mjs'
import { loadState } from '../../src/state.mjs'
import { agent, notes, waitFor } from '../helpers/kit.mjs'
import { cleanup, FIX, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const RATCHET_BIN = fileURLToPath(new URL('../../bin/ratchet.mjs', import.meta.url))
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('a screenshot')])

async function cli(p, args) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', p.dir], { env: p.ctx.env, cwd: p.dir, stdout: { write: (t) => { stdout += t } }, stderr: { write: (t) => { stderr += t } } })
  return { code, stdout, stderr }
}

test('F9.3 a remark records what the owner was looking at, for each kind of target', async () => {
  const p = await startProject({ agents: { w: FIX }, config: { jobs: { demo: { kind: 'preview', on: ['integration-moved'], serve: 'true', port: 18790 } } } })
  await p.addTask()
  // A preview records the commit it served: the job's current instance names it.
  const work = p.ctx.paths.jobWork('demo')
  mkdirSync(work, { recursive: true })
  writeFileSync(join(work, 'current.json'), JSON.stringify({ port: 1, pid: 1, pgid: 1, n: 3, commit: 'a'.repeat(40), build: '/nowhere' }))
  assert.equal((await addFeedback(p.ctx, { on: 'preview:demo', text: 'Clicking Try 1 scrolls to the top.' })).commit, 'a'.repeat(40))
  assert.equal((await addFeedback(p.ctx, { on: 'task:fix', text: 'Not tried yet.' })).commit, null, 'a task with no try and no acceptance')
  assert.equal((await addFeedback(p.ctx, { on: `commit:${p.head.slice(0, 10)}`, text: 'This commit.' })).commit, p.head)
  assert.equal((await addFeedback(p.ctx, { on: 'requirement:R01', text: 'The tip as a whole.' })).commit, loadState(p.ctx).integration)
  await assert.rejects(addFeedback(p.ctx, { on: 'commit:deadbeef', text: 'x' }), /not a commit of this repository/)
  await assert.rejects(addFeedback(p.ctx, { on: 'preview:nope', text: 'x' }), /no preview job/)
  await assert.rejects(addFeedback(p.ctx, { on: 'board', text: 'x' }), /--on must be/)
  await assert.rejects(addFeedback(p.ctx, { on: 'task:fix', text: '  ' }), /needs some text/)
  assert.deepEqual(listFeedback(p.ctx).map((remark) => remark.id), ['F0001', 'F0002', 'F0003', 'F0004'])
  assert.deepEqual(p.events('feedback.added').map(({ id, on }) => [id, on]), [['F0001', 'preview:demo'], ['F0002', 'task:fix'], ['F0003', `commit:${p.head.slice(0, 10)}`], ['F0004', 'requirement:R01']])
})

test('F9.3 an image is kept beside the remark and sealed with it; anything else is refused', async () => {
  const p = await startProject()
  const remark = await addFeedback(p.ctx, { on: 'requirement:R01', text: 'See the red bar.', image: PNG })
  assert.deepEqual([remark.image.type, remark.image.bytes, remark.image.file], ['png', PNG.length, 'feedback/F0001.png'])
  assert.deepEqual(readFileSync(p.ctx.paths.fromStateRel(remark.image.file)), PNG)
  assert.ok(p.ctx.integrity.covers(p.ctx.paths.feedbackImage('F0001', 'png')))
  await assert.rejects(addFeedback(p.ctx, { on: 'requirement:R01', text: 'x', image: Buffer.from('#!/bin/sh\n') }), /PNG, JPEG or WebP/)
  await assert.rejects(addFeedback(p.ctx, { on: 'requirement:R01', text: 'x', image: Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]) }), /at most 10 MB/)
})

test('F9.3 a remark changed or forged outside ratchet is an integrity violation', async () => {
  const p = await startProject()
  await addFeedback(p.ctx, { on: 'requirement:R01', text: 'original' })
  const file = p.ctx.paths.feedback('F0001')
  writeFileSync(file, readFileSync(file, 'utf8').replace('original', 'edited'))
  assert.deepEqual(p.ctx.integrity.verify({ restore: false }).violations.map(({ path, reason }) => [path, reason]), [['feedback/F0001.json', 'modified']])
  const q = await startProject()
  mkdirSync(q.ctx.paths.feedbackDir(), { recursive: true })
  writeFileSync(q.ctx.paths.feedback('F0001'), JSON.stringify({ id: 'F0001', disposition: null }))
  assert.deepEqual(q.ctx.integrity.verify({ restore: false }).violations.map(({ path, reason }) => [path, reason]), [['feedback/F0001.json', 'unsealed']])
})

test('F9.3 the owner disposes of a remark once: no action needs a reason; a task links one that exists', async () => {
  const p = await startProject({ agents: { w: FIX } })
  await p.addTask()
  for (const text of ['one', 'two']) await addFeedback(p.ctx, { on: 'requirement:R01', text })
  assert.throws(() => disposeFeedback(p.ctx, 'F0001', { as: 'no-action', by: 'owner', reason: ' ' }), /needs its reason/)
  disposeFeedback(p.ctx, 'F0001', { as: 'no-action', by: 'owner', reason: 'works as intended' })
  assert.throws(() => disposeFeedback(p.ctx, 'F0001', { as: 'no-action', by: 'owner', reason: 'again' }), /already disposed of as no-action/)
  const linked = await cli(p, ['feedback', 'dispose', 'F0002', '--as', 'task', '--task', 'fix', '--json'])
  assert.equal(linked.code, 0, linked.stderr)
  assert.deepEqual(loadFeedback(p.ctx, 'F0002').disposition.tasks, ['fix'])
  assert.deepEqual(undisposedFeedback(p.ctx), [])
  assert.deepEqual(p.events('feedback.disposed').map(({ id, as }) => [id, as]), [['F0001', 'no-action'], ['F0002', 'task']])
})

test('F9.3 status counts remarks only when there are any, and lists those that wait', async () => {
  const p = await startProject()
  assert.equal(Object.hasOwn(JSON.parse((await cli(p, ['status', '--json'])).stdout), 'feedback'), false)
  await addFeedback(p.ctx, { on: 'requirement:R01', text: 'first' })
  await addFeedback(p.ctx, { on: 'requirement:R01', text: 'second' })
  disposeFeedback(p.ctx, 'F0001', { as: 'no-action', by: 'owner', reason: 'fine' })
  assert.deepEqual(JSON.parse((await cli(p, ['status', '--json'])).stdout).feedback, { count: 2, undisposed: ['F0002'] })
  assert.match((await cli(p, ['status'])).stdout, /owner's remarks: 2, 1 waiting for a disposition \(F0002; "ratchet feedback"\)/)
})

test('F9.3 criterion 4: a scripted manager disposes of remarks in each of the four ways; one left waiting is raised after two reviews', async () => {
  const plan = {
    tasks: [{
      title: 'answer the owner', goal: 'src/answer.txt exists', acceptance: ['src/answer.txt exists'], check: { cmd: 'sh test/answer.check.sh', timeoutSec: 30 },
      contractFiles: ['test/answer.check.sh'], protected: [], scope: [], deps: [], priority: 100,
    }],
  }
  const actions = [
    { kind: 'dispose', feedback: 'F0001', as: 'task', observation: 'The page jumps.', reason: 'The product must change.', approach: 'Keep the place on interaction.' },
    { kind: 'dispose', feedback: 'F0002', as: 'guidance', taskId: 'fix', observation: 'It is about fix.', reason: 'The worker should know.', approach: 'Write exactly "fixed".' },
    { kind: 'dispose', feedback: 'F0003', as: 'ruling', observation: 'A rule.', reason: 'It holds for every page.', ruling: 'An interaction inside a page keeps the page.' },
    { kind: 'dispose', feedback: 'F0004', as: 'no-action', observation: 'Already so.', reason: 'The tip already does this.' },
  ]
  const p = await startProject({
    agents: {
      w: FIX,
      m: (repo) => agent(repo, 'm', `out('manager', ${JSON.stringify({ summary: 'Four remarks to dispose of.', actions })})`, { frontier: true }),
      p: (repo) => agent(repo, 'p', `write('test/answer.check.sh', 'test -f src/answer.txt\\n')\nout('plan', ${JSON.stringify(plan)})`),
    },
    config: { roles: { worker: ['w'], manager: 'm', planner: 'p' } },
  })
  await p.addTask()
  for (const text of ['Clicking Try 1 throws me to the top.', 'Tell fix: the word is "fixed".', "Don't reset the page on interaction.", 'The title is fine as it is.', 'An open question nobody answers.']) {
    await addFeedback(p.ctx, { on: 'requirement:R01', text })
  }
  const first = await runManager(p.ctx, { state: loadState(p.ctx), force: true })
  assert.equal(first.state, 'ok', JSON.stringify(first))
  assert.deepEqual(first.actions.map((entry) => entry.applied), [true, true, true, true], JSON.stringify(first.actions))
  const by = Object.fromEntries(listFeedback(p.ctx).map((remark) => [remark.id, remark.disposition]))
  assert.equal(by.F0001.as, 'task')
  assert.equal(by.F0001.tasks.length, 1)
  assert.equal(p.task(by.F0001.tasks[0]).title, 'answer the owner')
  assert.deepEqual([by.F0002.as, by.F0002.taskId], ['guidance', 'fix'])
  assert.equal(p.task('fix').guidance.at(-1).text, 'Write exactly "fixed".')
  assert.equal(by.F0003.as, 'ruling')
  assert.ok(by.F0003.note, 'rulings are off here: the proposal is a note to the owner')
  assert.match(readNotes(p.ctx).at(-1).text, /Proposed ruling, from the owner's remark F0003[\s\S]*An interaction inside a page keeps the page\./)
  assert.match(readNotes(p.ctx).at(-1).text, /It could not be proposed as a ruling here \(.*rulings\.scoped/, 'the note says why, in FL-7\'s words')
  assert.deepEqual([by.F0004.as, by.F0004.reason], ['no-action', 'The tip already does this.'])
  assert.equal(by.F0005, null)
  assert.equal(loadFeedback(p.ctx, 'F0005').managerRuns, 1)
  assert.match(readFileSync(join(p.ctx.paths.stateDir, 'manager', '1', 'result.json'), 'utf8'), /F0001/)

  // The second review leaves F0005 waiting too: it is raised to the owner, once.
  const notesBefore = readNotes(p.ctx).length
  await runManager(p.ctx, { state: loadState(p.ctx), force: true })
  assert.equal(loadFeedback(p.ctx, 'F0005').disposition, null)
  assert.ok(loadFeedback(p.ctx, 'F0005').raised)
  assert.equal(readNotes(p.ctx).length, notesBefore + 1)
  assert.match(readNotes(p.ctx).at(-1).text, /F0005 has waited two manager reviews/)
  await runManager(p.ctx, { state: loadState(p.ctx), force: true })
  assert.equal(readNotes(p.ctx).length, notesBefore + 1, 'raised once')
})

test('F9.3 review M1: a remark is held to what task tell accepts, at most 2,000 characters', async () => {
  const p = await startProject()
  await assert.rejects(addFeedback(p.ctx, { on: 'requirement:R01', text: `Look at ${p.dir}/src/fix.txt` }), /the remark is refused: it names the repository’s path/)
  await assert.rejects(addFeedback(p.ctx, { on: 'requirement:R01', text: `The ${p.ctx.stateDir} directory` }), /it names the state directory’s path/)
  await assert.rejects(addFeedback(p.ctx, { on: 'requirement:R01', text: 'What do the heldout tests say?' }), /it contains the word "heldout"/)
  await assert.rejects(addFeedback(p.ctx, { on: 'requirement:R01', text: 'x'.repeat(2001) }), /at most 2000 characters \(this one has 2001\)/)
  const refused = await cli(p, ['feedback', 'add', '--on', 'requirement:R01', '--text', `see ${p.dir}`])
  assert.equal(refused.code, 3, refused.stderr)
  assert.deepEqual(listFeedback(p.ctx), [], 'nothing refused is recorded')
  assert.deepEqual(p.events('feedback.added'), [])
  assert.equal((await addFeedback(p.ctx, { on: 'requirement:R01', text: 'x'.repeat(2000) })).id, 'F0001')
})

test('F9.3 review: remarks added at the same moment each keep their own image', async () => {
  const p = await startProject()
  const shots = Array.from({ length: 6 }, (_, i) => {
    const file = join(p.aux, `shot${i}.png`)
    writeFileSync(file, Buffer.concat([PNG, Buffer.from(` number ${i}`)]))
    return file
  })
  await Promise.all(shots.map((file, i) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RATCHET_BIN, 'feedback', 'add', '--on', 'requirement:R01', '--text', `shot ${i}`, '--file', file, '--repo', p.dir], { env: p.ctx.env, stdio: 'ignore' })
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`feedback add ${i} exited ${code}`))))
  })))
  const remarks = listFeedback(p.ctx)
  assert.equal(remarks.length, 6)
  for (const remark of remarks) {
    const i = Number(remark.text.split(' ')[1])
    assert.deepEqual(readFileSync(p.ctx.paths.fromStateRel(remark.image.file)), readFileSync(shots[i]), `${remark.id} keeps the image of "${remark.text}"`)
  }
  assert.equal(p.ctx.integrity.verify({ restore: false }).ok, true)
})

test('F9.3 review: a remark the owner disposes of while the planner works keeps the tasks planned for it, and the owner is told', async () => {
  const plan = {
    tasks: [{
      title: 'answer the owner', goal: 'src/answer.txt exists', acceptance: ['src/answer.txt exists'], check: { cmd: 'sh test/answer.check.sh', timeoutSec: 30 },
      contractFiles: ['test/answer.check.sh'], protected: [], scope: [], deps: [], priority: 100,
    }],
  }
  const p = await startProject({
    agents: {
      w: FIX,
      // The planner says it has started, then works long enough for the owner to dispose of the remark.
      p: (repo) => agent(repo, 'p', `note('planning', 'started')\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000)\nwrite('test/answer.check.sh', 'test -f src/answer.txt\\n')\nout('plan', ${JSON.stringify(plan)})`),
    },
    config: { roles: { worker: ['w'], planner: 'p' } },
  })
  await addFeedback(p.ctx, { on: 'requirement:R01', text: 'Clicking Try 1 throws me to the top.' })
  const pending = applyDisposal(p.ctx, { feedback: 'F0001', as: 'task', reason: 'The product must change.', approach: 'Keep the place.' }, { state: loadState(p.ctx) })
  await waitFor(() => notes(p, 'p', 'planning').length > 0)
  disposeFeedback(p.ctx, 'F0001', { as: 'no-action', by: 'owner', reason: 'I changed my mind.' })
  const result = await pending
  assert.equal(result.applied, false)
  assert.match(result.reason, /F0001 was disposed of as no-action while the planner worked; its tasks \S+ are recorded on it/)
  const remark = loadFeedback(p.ctx, 'F0001')
  assert.deepEqual([remark.disposition.as, remark.disposition.by], ['no-action', 'owner'], 'the owner\'s disposition stands')
  assert.equal(remark.lateTasks.length, 1)
  assert.equal(p.task(remark.lateTasks[0].tasks[0]).title, 'answer the owner')
  assert.match(readNotes(p.ctx).at(-1).text, /The planner admitted \S+ for the owner's remark F0001, which was disposed of as no-action while it planned/)
  assert.equal(p.ctx.integrity.verify({ restore: false }).ok, true)
})

test('F9.3 with rulings on (FL-7), a remark disposed of as a ruling is proposed as one, citing the remark', async () => {
  const p = await startProject({ config: { rulings: { scoped: true } } })
  await addFeedback(p.ctx, { on: 'requirement:R01', text: "Don't reset the page on interaction." })
  const applied = await applyDisposal(p.ctx, { feedback: 'F0001', as: 'ruling', reason: 'It holds for every page.', ruling: 'An interaction inside a page keeps the page.', about: 'keeping the page' }, { state: loadState(p.ctx) })
  assert.equal(applied.applied, true, JSON.stringify(applied))
  const disposition = loadFeedback(p.ctx, 'F0001').disposition
  assert.equal(disposition.as, 'ruling')
  const record = JSON.parse(readFileSync(p.ctx.paths.ruling(disposition.ruling), 'utf8'))
  assert.deepEqual([record.state, record.source, record.text, record.by, record.about], ['proposed', { feedback: 'F0001' }, 'An interaction inside a page keeps the page.', 'manager', 'keeping the page'])
  assert.deepEqual(readNotes(p.ctx), [], 'no note: the ruling itself waits for a person to adopt it')
})

test('F9.3 the manager sees the remarks that wait, with their images, and only then is told how to dispose of them', async () => {
  const { managerPrompt } = await import('../../src/manager.mjs')
  const p = await startProject()
  assert.doesNotMatch(managerPrompt(p.ctx, loadState(p.ctx)), /ownerRemarks|"kind":"dispose"/)
  await addFeedback(p.ctx, { on: 'requirement:R01', text: 'The bar is red.', image: PNG })
  const prompt = managerPrompt(p.ctx, loadState(p.ctx), [], null, null, [{ id: 'F0001', on: 'requirement:R01', text: 'The bar is red.', commit: null, image: '.manager-evidence-x/F0001.png' }])
  assert.match(prompt, /"ownerRemarks": \[/)
  assert.match(prompt, /"kind":"dispose","feedback":"<remark id>"/)
})

test('F9.3 ratchet feedback add, list, show; JSON; the capability', async () => {
  const p = await startProject()
  writeFileSync(join(p.aux, 'shot.png'), PNG)
  const added = await cli(p, ['feedback', 'add', '--on', 'requirement:R01', '--text', 'The bar is red.', '--file', join(p.aux, 'shot.png'), '--json'])
  assert.equal(added.code, 0, added.stderr)
  assert.deepEqual([JSON.parse(added.stdout).id, JSON.parse(added.stdout).image.type], ['F0001', 'png'])
  assert.equal(p.events('human.action').at(-1).action, 'feedback.add')
  const listed = JSON.parse((await cli(p, ['feedback', '--json'])).stdout)
  assert.deepEqual([listed.count, listed.undisposed, listed.remarks.map((remark) => remark.id)], [1, 1, ['F0001']])
  assert.equal(JSON.parse((await cli(p, ['feedback', 'show', 'F0001', '--json'])).stdout).text, 'The bar is red.')
  assert.equal((await cli(p, ['feedback', 'dispose', 'F0001', '--as', 'guidance'])).code, 3)
  assert.ok(JSON.parse((await cli(p, ['version', '--json'])).stdout).capabilities.includes('feedback'))
})
