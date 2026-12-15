import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { agent } from '../helpers/kit.mjs'
import { validateConfig } from '../../src/config.mjs'
import { evidenceWatchPlan } from '../../src/evidence-watch.mjs'
import { sha256 } from '../../src/fsx.mjs'
import { managerPrompt, runManager } from '../../src/manager.mjs'
import { loadState } from '../../src/state.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(cleanup)

const watch = {
  id: 'jungle-audio',
  manifest: 'evidence/audio/mixes/jungle/record.json',
  sourceDependencies: ['game/**/*.gd'],
  refreshGoal: 'Recapture and verify the Jungle mix on the current integration.',
}

test('a live-style manifest detects changed, added and deleted declared sources', async () => {
  const p = await startProject({
    files: { 'game/levels/a.gd': 'one', 'game/levels/b.gd': 'two' },
    config: { evidence: { watches: [watch] } },
  })
  const recorded = p.head
  const manifest = { revision: recorded, source_files: {
    'game/levels/a.gd': sha256('one'), 'game/levels/b.gd': sha256('two'),
  } }
  p.write(watch.manifest, JSON.stringify(manifest))
  let tip = p.commit('retain evidence')
  let state = { ...loadState(p.ctx), integration: tip }
  let plan = await evidenceWatchPlan(p.ctx, state)
  assert.equal(plan.watches[0].state, 'fresh-source', JSON.stringify(plan))
  assert.equal(plan.watches[0].runtime, 'not-tracked')
  p.write('game/levels/a.gd', 'changed')
  p.write('game/levels/c.gd', 'new')
  p.git('rm', 'game/levels/b.gd')
  tip = p.commit('change source')
  state = { ...state, integration: tip }
  plan = await evidenceWatchPlan(p.ctx, state)
  assert.equal(plan.watches[0].state, 'stale-source')
  assert.deepEqual(plan.watches[0].changed, ['game/levels/a.gd', 'game/levels/b.gd', 'game/levels/c.gd'])
  assert.equal(plan.watches[0].action, 'request-refresh')
  assert.match(plan.watches[0].notice, /Recapture and verify/)
  const prompt = managerPrompt(p.ctx, state, [], null, null, [], null, plan)
  assert.match(prompt, /stale-source/)
  assert.match(prompt, /use replan to request a scoped refresh/)
  assert.match(prompt, /runtime and environment remain untracked/)
})

test('missing, malformed, unverifiable and incomplete evidence stays unknown', async () => {
  const p = await startProject({
    files: { 'game/levels/a.gd': 'one' },
    config: { evidence: { watches: [watch] } },
  })
  let state = { ...loadState(p.ctx), integration: p.head }
  assert.equal((await evidenceWatchPlan(p.ctx, state)).watches[0].state, 'unknown')
  for (const manifest of [
    '{',
    JSON.stringify({ revision: 'f'.repeat(40), source_files: {} }),
    JSON.stringify({ revision: p.head, source_files: { 'game/levels/a.gd': sha256('wrong') } }),
    JSON.stringify({ revision: p.head, source_files: {} }),
  ]) {
    p.write(watch.manifest, manifest)
    const tip = p.commit('bad evidence')
    state = { ...state, integration: tip }
    assert.equal((await evidenceWatchPlan(p.ctx, state)).watches[0].state, 'unknown')
  }
  p.write(watch.manifest, JSON.stringify({ revision: p.head, source_files: { 'game/levels/a.gd': sha256('one') } }))
  state = { ...state, integration: p.commit('valid evidence') }
  const noMatches = { ...p.ctx, config: { ...p.ctx.config, evidence: { watches: [
    { ...watch, sourceDependencies: ['missing/**'] },
  ] } } }
  const unmatched = (await evidenceWatchPlan(noMatches, state)).watches[0]
  assert.equal(unmatched.state, 'unknown')
  assert.deepEqual(unmatched.unmatched, ['missing/**'])
  assert.deepEqual(await evidenceWatchPlan({ ...p.ctx, config: { ...p.ctx.config, evidence: { watches: [] } } }, state),
    { enabled: false, watches: [] })
})

test('the real manager evaluation receives an actionable stale watch without accepting work', async () => {
  const manager = (repo) => agent(repo, 'm', "out('manager', {summary:'reviewed', actions:[]})", { frontier: true })
  const p = await startProject({
    agents: { m: manager },
    files: { 'game/levels/a.gd': 'one' },
    config: { roles: { worker: [], manager: 'm' }, evidence: { watches: [watch] } },
  })
  p.write(watch.manifest, JSON.stringify({ revision: p.head, source_files: { 'game/levels/a.gd': sha256('one') } }))
  p.write('game/levels/a.gd', 'changed')
  const tip = p.commit('change source and retain evidence')
  const state = { ...loadState(p.ctx), integration: tip }
  const result = await runManager(p.ctx, { state })
  assert.equal(result.state, 'ok')
  const prompt = readFileSync(join(p.ctx.stateDir, 'manager', '1', 'manager.prompt.md'), 'utf8')
  assert.match(prompt, /"state": "stale-source"/)
  assert.match(prompt, /"action": "request-refresh"/)
  assert.match(prompt, /Recapture and verify the Jungle mix/)
  assert.deepEqual(result.actions, [])
})

test('watch configuration rejects unsafe and incomplete declarations', () => {
  const cfg = (watches) => ({ version: 1, verification: { mode: 'off' }, evidence: { watches } })
  assert.equal(validateConfig(cfg([watch])).evidence.watches[0].id, watch.id)
  for (const invalid of [
    { ...watch, manifest: '../outside.json' },
    { ...watch, sourceDependencies: [] },
    { ...watch, sourceDependencies: ['src/**'], refreshGoal: '' },
    { ...watch, manifest: 'x'.repeat(1025) },
    { ...watch, id: 'x'.repeat(81) },
    { ...watch, sourceDependencies: Array(33).fill('src/**') },
    { ...watch, optionalSourceDependencies: Array(32).fill('optional/**') },
  ]) assert.throws(() => validateConfig(cfg([invalid])))
  assert.throws(() => validateConfig(cfg([watch, watch])), /unique/)
  assert.throws(() => validateConfig(cfg(Array(33).fill(watch))))
})

test('large manifests and long change lists are bounded', async () => {
  const files = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`game/levels/f${i}.gd`, 'one']))
  const p = await startProject({ files, config: { evidence: { watches: [watch] } } })
  const recorded = p.head
  p.write(watch.manifest, JSON.stringify({ revision: recorded,
    source_files: Object.fromEntries(Object.keys(files).map((path) => [path, sha256('one')])) }))
  for (const path of Object.keys(files)) p.write(path, 'changed')
  let tip = p.commit('many changed sources')
  let report = (await evidenceWatchPlan(p.ctx, { ...loadState(p.ctx), integration: tip })).watches[0]
  assert.equal(report.state, 'stale-source')
  assert.equal(report.changed.length, 20)
  assert.equal(report.changedCount, 25)
  assert.equal(report.pathsTruncated, true)
  p.write(watch.manifest, 'x'.repeat(1024 * 1024 + 1))
  tip = p.commit('oversized manifest')
  report = (await evidenceWatchPlan(p.ctx, { ...loadState(p.ctx), integration: tip })).watches[0]
  assert.equal(report.state, 'unknown')
  assert.match(report.reason, /too large/)
})

test('explicit root and nested source globs catch future root-level additions', async () => {
  const declaration = { ...watch, sourceDependencies: ['game/*.gd', 'game/**/*.gd'] }
  const p = await startProject({
    files: { 'game/main.gd': 'root', 'game/levels/a.gd': 'nested' },
    config: { evidence: { watches: [declaration] } },
  })
  p.write(watch.manifest, JSON.stringify({ revision: p.head, source_files: {
    'game/main.gd': sha256('root'), 'game/levels/a.gd': sha256('nested'),
  } }))
  p.write('game/new.gd', 'added later')
  const tip = p.commit('add a root source file')
  const report = (await evidenceWatchPlan(p.ctx, { ...loadState(p.ctx), integration: tip })).watches[0]
  assert.equal(report.state, 'stale-source')
  assert.deepEqual(report.changed, ['game/new.gd'])
})

test('optional source globs may be absent and detect a later addition', async () => {
  const declaration = { ...watch, sourceDependencies: ['game/*.gd', 'game/**/*.gd'],
    optionalSourceDependencies: ['game/*.json'] }
  const p = await startProject({
    files: { 'game/main.gd': 'root', 'game/levels/a.gd': 'nested' },
    config: { evidence: { watches: [declaration] } },
  })
  p.write(watch.manifest, JSON.stringify({ revision: p.head, source_files: {
    'game/main.gd': sha256('root'), 'game/levels/a.gd': sha256('nested'),
  } }))
  let tip = p.commit('retain evidence')
  let report = (await evidenceWatchPlan(p.ctx, { ...loadState(p.ctx), integration: tip })).watches[0]
  assert.equal(report.state, 'fresh-source')
  p.write('game/new.json', '{}')
  tip = p.commit('add optional source')
  report = (await evidenceWatchPlan(p.ctx, { ...loadState(p.ctx), integration: tip })).watches[0]
  assert.equal(report.state, 'stale-source')
  assert.deepEqual(report.changed, ['game/new.json'])

  const strict = { ...p.ctx, config: { ...p.ctx.config, evidence: { watches: [
    { ...declaration, sourceDependencies: [...declaration.sourceDependencies, 'missing/**'] },
  ] } } }
  report = (await evidenceWatchPlan(strict, { ...loadState(p.ctx), integration: tip })).watches[0]
  assert.equal(report.state, 'unknown', 'required unmatched patterns remain fail-closed')
  assert.deepEqual(report.unmatched, ['missing/**'])
})
