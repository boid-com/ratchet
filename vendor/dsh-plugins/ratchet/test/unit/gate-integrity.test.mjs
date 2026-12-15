import assert from 'node:assert/strict'
import { existsSync, readFileSync, renameSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { buildContractBase } from '../../src/contract.mjs'
import { readReceipt, receiptCovers, regateReplayed, runDoneGate } from '../../src/gate.mjs'
import { integrateCandidate } from '../../src/integrate.mjs'
import { integrationRef, taskRef } from '../../src/ledger.mjs'
import { CHECK, FILES, cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

async function attempt(p, fields, edit = (dir) => p.write('src/value.txt', 'new\n', dir)) {
  const task = p.task({ id: 'fix', ...fields }, { status: 'running' })
  const { ctx, head: base } = p
  const cb = await buildContractBase(ctx, { task, base })
  assert.equal(cb.conflict, false)
  const dir = await p.workdir(cb.commit, edit, { taskId: task.id })
  const gate = await runDoneGate(ctx, { task, dir, base, contractBase: cb.commit, attempt: 1 })
  assert.deepEqual(readReceipt(ctx, gate.receiptRel), gate.receipt)
  return { task, gate, integrate: () => integrateCandidate(ctx, {
    taskId: task.id, attempt: 1, base, candidate: gate.candidate, receipt: gate.receiptRel,
  }) }
}

const check = (cmd) => ({ cmd, timeoutSec: 20 })
const change = 'chmod u+w src/value.txt && printf "alt\\n" > src/value.txt'
function rejected(gate, reason) {
  assert.equal(gate.result, reason, gate.detail)
  assert.equal(receiptCovers(gate.receipt, gate.tree), false)
}

test('a concurrent rename cannot carry an approved edit outside the task scope', async () => {
  const p = await makeProject({ files: { ...FILES, 'src/other.txt': 'another file\n' } })
  const { ctx } = p
  const counter = join(p.root, 'checked')
  const pending = await attempt(p, { scope: ['src/**'], check: check(`echo ran > '${counter}'`) })
  assert.equal(pending.gate.result, 'pass')
  renameSync(counter, counter + '.original')
  const move = await attempt(p, { id: 'move', check: check('test -f moved.txt') },
    (dir) => renameSync(join(dir, 'src/value.txt'), join(dir, 'moved.txt')))
  const first = await move.integrate()
  assert.equal(first.result, 'accepted')
  const replay = await pending.integrate()
  assert.equal(replay.result, 'integration-conflict')
  rejected(replay.gate, 'scope-violation')
  assert.equal(replay.gate.receipt.check.state, 'skipped')
  assert.equal(existsSync(counter), false)
  assert.equal(p.rev(integrationRef(ctx.config)), first.to)
  assert.equal(p.rev(taskRef('fix')), null)
  assert.equal(p.show(first.to, 'moved.txt'), 'old\n')
})

for (const [why, path, fields, config] of [
  ['protected', 'test/check.sh', {}, {}],
  ['forbidden', 'private/copy.txt', {}, { limits: { forbiddenPaths: ['private/**'] } }],
  ['outside scope', 'docs/copy.txt', { scope: ['src/**'] }, {}],
]) {
  test(`replay rejects changes before setup when ${why}`, async () => {
    const p = await makeProject({ config })
    const task = p.task({ id: 'recheck', check: check('true'), ...fields })
    const { commit } = await p.ctx.git.buildCommit({ base: p.head, parents: [p.head], files: { [path]: FILES['src/value.txt'] }, message: 'copy' })
    const gate = await regateReplayed(p.ctx, { task, attempt: 1, base: p.head, candidate: commit })
    rejected(gate, 'scope-violation')
    assert.equal(gate.receipt.check.state, 'skipped')
    assert.ok(gate.feedback.includes(path))
  })
}

test('a pinned contract file can accompany an in-scope replay only in its approved form', async () => {
  const p = await makeProject()
  const { ctx } = p
  const path = 'test/quantity.sh'
  const contract = await ctx.git.buildCommit({ base: p.head, parents: [p.head], files: { [path]: 'sh test/check.sh\n' }, message: 'contract' })
  const pending = await attempt(p, { scope: ['src/**'], contract: { commit: contract.commit, files: [path] } })
  assert.equal(pending.gate.result, 'pass')
  const tip = await ctx.git.buildCommit({ base: p.head, parents: [p.head], files: { 'README.md': 'other work' }, message: 'new tip' })
  const merged = await ctx.git.mergeTree({ base: p.head, ours: tip.commit, theirs: pending.gate.candidate })
  const candidate = await ctx.git.commitTree({ parents: [tip.commit], tree: merged.tree, message: 'replay' })
  const opts = { task: pending.task, base: tip.commit, candidate, attempt: 1 }
  assert.equal((await regateReplayed(ctx, opts)).result, 'pass')
  const drift = await ctx.git.buildCommit({ base: candidate, parents: [tip.commit], files: { [path]: 'different\n' }, message: 'changed contract' })
  rejected(await regateReplayed(ctx, { ...opts, candidate: drift.commit, attempt: 2 }), 'scope-violation')
})

for (const stage of ['setup', 'check', 'extra', 'regression', 'mode', 'remove', 'restore', 'replay']) {
  test(`tracked changes cannot produce a passing receipt (${stage})`, async () => {
    const p = await makeProject({ config: { project: {
      setup: { cmd: stage === 'setup' ? 'chmod u+w test/check.sh && echo true > test/check.sh' : '' },
      regression: { cmd: stage === 'regression' ? `if grep -q new src/value.txt; then ${change}; fi` : '' },
    } } })
    const commands = { check: change, mode: 'chmod +x src/value.txt', remove: 'rm src/value.txt',
      restore: `${change} && printf "new\\n" > src/value.txt` }
    const task = { check: check(commands[stage] ?? CHECK) }
    if (stage === 'extra') {
      task.acceptance = ['restore the count']
      task.extraChecks = [{ ...check(change), acceptance: 0, id: 'another', origin: 'human' }]
    }
    const initial = await attempt(p, task)
    const gate = stage === 'replay' ? await regateReplayed(p.ctx, {
      candidate: initial.gate.candidate, base: p.head, task: { ...initial.task, check: check(change) }, attempt: 2,
    }) : initial.gate
    rejected(gate, 'gate-fail')
    assert.equal(gate.step, 'inputs')
    assert.equal(p.ctx.integrity.verify().ok, true)
  })
}

test('checks may create untracked build outputs without changing candidate content', async () => {
  const p = await makeProject({ config: { project: { setup: { cmd: 'mkdir dist && echo build > dist/output' } } } })
  const { gate } = await attempt(p, { check: check('test -s dist/output && sh test/check.sh') })
  assert.equal(gate.result, 'pass')
  assert.ok(receiptCovers(gate.receipt, gate.tree))
})

test('replay applies the size limits to the new delta', async () => {
  const p = await makeProject({ config: { limits: { maxFileBytes: 64 } } })
  const task = p.task({ id: 'size', scope: ['src/**'], check: check('true') })
  const { commit } = await p.ctx.git.buildCommit({ base: p.head, parents: [p.head], files: { 'src/large': 'a'.repeat(65) }, message: 'replay' })
  const gate = await regateReplayed(p.ctx, { task, attempt: 1, base: p.head, candidate: commit })
  rejected(gate, 'too-large')
  assert.equal(gate.receipt.check.state, 'skipped')
})

test('a newly accepted contract protects its files on the new tip', async () => {
  const p = await makeProject()
  const { ctx } = p
  const path = 'src/approved.txt'
  const contract = await ctx.git.buildCommit({ base: p.head, parents: [p.head], files: { [path]: 'approved' }, message: 'contract' })
  const prior = await attempt(p, { id: 'other', contract: { commit: contract.commit, files: [path] } })
  const first = await prior.integrate()
  assert.equal(first.result, 'accepted')
  const task = p.task({ id: 'later', scope: ['src/**'], check: check('true') })
  const { commit } = await ctx.git.buildCommit({ base: first.to, parents: [first.to], files: { [path]: 'changed' }, message: 'replay' })
  const gate = await regateReplayed(ctx, { task, attempt: 1, base: first.to, candidate: commit })
  rejected(gate, 'scope-violation')
  assert.match(gate.feedback, /protected path/)
})

test('a tracked change during setup stops the task command, even if the scratch index ignores it', async () => {
  const p = await makeProject({ config: { project: { setup: { cmd: `git update-index --assume-unchanged src/value.txt && ${change}` } } } })
  const marker = join(p.root, 'task-ran')
  const { gate } = await attempt(p, { check: check(`echo ran > '${marker}'`) })
  assert.equal(existsSync(marker), false)
  rejected(gate, 'gate-fail')
  assert.equal(gate.step, 'inputs')
})

test('a hidden check cannot rewrite its own probe and the error keeps its filename private', async () => {
  const p = await makeProject()
  const path = 'probes/hidden-probe.sh'
  p.ctx.integrity.write(join(p.ctx.paths.heldoutCheckDir('fix', 'V1'), path), 'exit 0\n')
  const { gate } = await attempt(p, {
    acceptance: ['covered'], extraChecks: [{ ...check(`rm ${path}`), acceptance: 0, id: 'V1', origin: 'verifier' }],
  })
  rejected(gate, 'gate-fail')
  assert.equal(gate.step, 'inputs')
  assert.doesNotMatch(gate.feedback, /hidden-probe/)
})

test('the fresh copy for a flaky check also guards its inputs', async () => {
  const p = await makeProject({ config: { flaky: { mode: 'record' } } })
  const marker = join(p.root, 'first')
  const { gate } = await attempt(p, { check: check(`if test -e '${marker}'; then ${change}; else touch '${marker}'; exit 1; fi`) })
  assert.equal(gate.step, 'inputs')
  rejected(gate, 'gate-fail')
})

test('tracked links cannot be redirected between commands', async () => {
  const p = await makeProject()
  const { gate } = await attempt(p, { check: check('rm src/link && ln -s ../test/check.sh src/link') },
    (dir) => symlinkSync('value.txt', join(dir, 'src/link')))
  rejected(gate, 'gate-fail')
  assert.equal(gate.step, 'inputs')
})

test('gate inputs are read-only and each checkout has temporary writable output', async () => {
  const p = await makeProject()
  const marker = join(p.root, 'output-path')
  const cmd = `test -d "$RATCHET_ARTIFACTS" && echo "$RATCHET_ARTIFACTS" > '${marker}' && echo ok > "$RATCHET_ARTIFACTS/output" && node -e 'for (const f of ["src/value.txt","test/check.sh"]) if (require("fs").statSync(f).mode & 0o222) process.exit(1)'`
  const { gate } = await attempt(p, { check: check(cmd) })
  assert.equal(gate.result, 'pass', gate.detail)
  assert.equal(existsSync(readFileSync(marker, 'utf8').trim()), false)
})
