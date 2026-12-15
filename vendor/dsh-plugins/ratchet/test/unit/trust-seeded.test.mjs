/**
 * NX-22 (FLOW.md F15.4; the owner's answer to question D): `trust` refuses a move of the integration branch made
 * by commits that only add protected files, test files seeded by hand for work not built yet. It names the
 * supported way instead: put the branch back with `restore`, and give the files to their task with `task contract
 * --contract-ref` (or bring tests that pass already in through the gate with `integration adopt`). A move that
 * also changes other files is accepted as before (F15.2).
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { after, describe, test } from 'node:test'
import { integrationRef } from '../../src/ledger.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const FILES = { 'src/a.txt': 'broken\n', 'test/keep.txt': 'kept\n' }
/** A test for a feature not built yet: red until src/camera.txt exists. */
const SEEDED = { 'test/seeded/camera.sh': 'test -f src/camera.txt\n' }

/** A commit made outside ratchet onto the integration branch, and state.json edited by hand to name it. */
async function handMove(p, files) {
  const ref = integrationRef(p.ctx.config)
  const parent = p.rev(ref)
  const { tree } = await p.ctx.git.buildCommit({ base: parent, parents: [parent], files, message: 'by hand' })
  const commit = execFileSync('git', ['commit-tree', tree, '-p', parent, '-m', 'by hand'], { cwd: p.dir, encoding: 'utf8' }).trim()
  p.git('update-ref', ref, commit, parent)
  const file = p.state('state.json')
  writeFileSync(file, `${JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), integration: commit }, null, 2)}\n`)
  return { parent, commit }
}

describe('trust and test files seeded by hand (NX-22)', () => {
  test('a move whose commits only add protected files: refused, with restore and task contract --contract-ref named; nothing sealed', async () => {
    const p = await startProject({ files: FILES, config: { project: { protected: ['test/**'] } } })
    const { parent, commit } = await handMove(p, SEEDED)
    const result = p.run(['trust', '--json'])
    assert.equal(result.code, 3, result.stderr)
    assert.equal(JSON.parse(result.stdout).error.code, 'E_PRECONDITION_SEEDED')
    assert.match(result.stderr, /only adds protected files \(test\/seeded\/camera\.sh\)/)
    assert.match(result.stderr, new RegExp(`"ratchet restore" \\(it puts the branch back at ${parent}\\)`))
    assert.match(result.stderr, new RegExp(`"ratchet task contract <task> --contract-ref ${commit}"`))
    assert.match(result.stderr, new RegExp(`"ratchet integration adopt ${commit}"`))
    assert.equal(p.events('integration.accepted').length, 0)
    assert.equal(p.events('human.action').filter((event) => event.action === 'trust').length, 0)
    assert.equal(p.ctx.integrity.verify({ restore: false }).ok, false, 'the hand edit is still unaccepted')
  })

  test('a move that also changes other files is accepted as before', async () => {
    const p = await startProject({ files: FILES, config: { project: { protected: ['test/**'] } } })
    const { commit } = await handMove(p, { ...SEEDED, 'docs/camera.md': 'the camera\n' })
    const result = p.run(['trust'])
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(p.events('integration.accepted').map((event) => event.to), [commit])
  })
})
