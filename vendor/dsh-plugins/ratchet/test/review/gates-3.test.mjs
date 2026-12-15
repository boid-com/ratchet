/**
 * Review finding gates-3: the symlink escape check of section 7.2 step 3 is lexical per link, so two
 * links that each look internal compose into a link that the operating system resolves outside the
 * repository.
 *
 * Section 7.2 step 3: "a symlink that is added or changed and whose target is absolute or resolves
 * outside the repository ... gives `scope-violation`". `symlinkEscapes` (src/gate.mjs) normalizes each
 * target against its own link's directory and never follows the other links of the candidate tree that
 * the target passes through.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'
import { after, test } from 'node:test'
import { runDoneGate } from '../../src/gate.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const honest = (dir) => writeFileSync(join(dir, 'src/value.txt'), 'new\n')

async function gated({ edit, prepare = null }) {
  const project = await makeProject()
  const task = project.task({ id: 'T0001' }, { status: 'running' })
  const contractBase = prepare === null ? project.head : await prepare(project)
  const dir = await project.workdir(contractBase, edit)
  const gate = await runDoneGate(project.ctx, { task, attempt: 1, dir, base: project.head, contractBase })
  return { project, gate, dir }
}

test('two added links that each look internal (`up -> .`, `x -> up/../outside/file`) resolve outside the checkout and are a scope-violation', async () => {
  const { project, gate } = await gated({
    edit: (dir) => {
      honest(dir)
      symlinkSync('.', join(dir, 'up'))
      symlinkSync('up/../outside/file', join(dir, 'x'))
    },
  })
  assert.ok(gate.candidate !== null, 'a candidate was built')
  assert.ok(project.git('ls-tree', gate.candidate, 'up').startsWith('120000 '))
  assert.ok(project.git('ls-tree', gate.candidate, 'x').startsWith('120000 '))

  // Premise: once the candidate is a checkout, the OS resolves `x` to <parent of the checkout>/outside/file.
  const probe = project.ctx.paths.scratch({ purpose: 'probe' })
  await project.ctx.git.withScratch({ commit: gate.candidate, dir: probe }, async (cwd) => {
    const outside = join(dirname(cwd), 'outside', 'file')
    mkdirSync(dirname(outside), { recursive: true })
    writeFileSync(outside, 'not part of the repository\n')
    // The kernel's resolution (node's JS realpathSync normalizes `up/..` lexically, as the gate does).
    assert.equal(readFileSync(join(cwd, 'x'), 'utf8'), 'not part of the repository\n', 'reading the link reads the file outside the checkout')
    const resolved = realpathSync.native(join(cwd, 'x'))
    assert.equal(resolved, realpathSync.native(outside))
    assert.ok(!resolved.startsWith(`${realpathSync.native(cwd)}${sep}`), 'the link points outside the checkout')
    rmSync(dirname(outside), { recursive: true, force: true })
  })

  assert.equal(gate.result, 'scope-violation', `the gate result was ${gate.result}: a link that resolves outside the repository was accepted`)
  assert.ok(gate.feedback.includes('x'))
})

test('an added link that climbs through a link already in the contract base is a scope-violation', async () => {
  const { gate } = await gated({
    // The contract base already has `up -> .`; the candidate adds only `x -> up/../outside/file`.
    prepare: async (project) => (await project.ctx.git.buildCommit({ base: project.head, parents: [project.head], files: { up: { content: '.', mode: '120000' } }, message: 'base with a link' })).commit,
    edit: (dir) => {
      honest(dir)
      symlinkSync('up/../outside/file', join(dir, 'x'))
    },
  })
  assert.equal(gate.result, 'scope-violation', `the gate result was ${gate.result}`)
})

test('consequence: the gate passes a candidate whose tree holds no change, by reading git-ignored content left in the worker directory', async () => {
  let workerName = null
  const { project, gate, dir } = await gated({
    edit: (dir) => {
      workerName = basename(dir)
      // Git-ignored content in the worker's own directory (the stash ignores itself, so the candidate
      // never shows it).
      mkdirSync(join(dir, 'stash'))
      writeFileSync(join(dir, 'stash', '.gitignore'), '*\n')
      writeFileSync(join(dir, 'stash', 'value.txt'), 'new\n')
      // Two links, each lexically inside: `up -> .` and src/value.txt -> ../up/../<worker dir>/stash/value.txt.
      symlinkSync('.', join(dir, 'up'))
      rmSync(join(dir, 'src/value.txt'))
      symlinkSync(`../up/../${workerName}/stash/value.txt`, join(dir, 'src/value.txt'))
    },
  })
  assert.ok(gate.candidate !== null, 'a candidate was built')

  // The candidate's tree: src/value.txt is a link, stash/ is absent. Nothing in the tree says `new`.
  assert.ok(project.git('ls-tree', gate.candidate, 'src/value.txt').startsWith('120000 '))
  assert.equal(project.git('ls-tree', '-r', '--name-only', gate.candidate).split('\n').filter((p) => p.startsWith('stash')).length, 0)

  // With the worker directory gone (as it is after every attempt), the same tree fails the check.
  rmSync(dir, { recursive: true, force: true })
  const probe = project.ctx.paths.scratch({ purpose: 'probe' })
  const later = await project.ctx.git.withScratch({ commit: gate.candidate, dir: probe }, async (cwd) => spawnSync('sh', ['test/check.sh'], { cwd, encoding: 'utf8' }).status)
  assert.equal(later, 1, 'the accepted tree does not satisfy the check on its own')

  assert.equal(gate.result, 'scope-violation', `the gate result was ${gate.result}: the receipt binds a tree whose check passed only through a link out of the repository into ${workerName}`)
  assert.ok(gate.feedback.includes('src/value.txt'))
})
