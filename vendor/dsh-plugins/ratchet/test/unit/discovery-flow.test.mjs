import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'
import { discoveryProject, approve, BRIEF, DRAFT } from '../helpers/discovery-project.mjs'
import { loadDiscovery, startDiscovery, proposeDiscovery, approveDiscovery, decideElement, discoveryArtifact } from '../../src/discovery.mjs'
import { presentElement } from '../../src/discovery-runner.mjs'
import { loadState } from '../../src/state.mjs'
import { pageState, startServer } from '../../src/serve.mjs'
import { renderBody } from '../../src/page.mjs'
import { applyManagerAction } from '../../src/manager.mjs'
after(cleanup)

test('normal ticks do not build before client plan approval; unlocked work proceeds afterwards', async () => {
  const p = await startProject({ goal: BRIEF, agents: { w: "write('src/fix.txt','fixed\\n')" }, config: { goal: { doneCmd: 'true' } } })
  await p.addTask()
  startDiscovery(p.ctx, BRIEF)
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.events('attempt.start').length, 0)
  assert.equal(loadState(p.ctx).goalMet, null, 'a passing legacy done command cannot bypass client review')
})
test('actual tick executes only the isolated approved element, not downstream animation work', async () => {
  const p = await discoveryProject({ agents: { w: "write('src/fix.txt','fixed\\n')" } }); approve(p)
  for (const id of ['design', 'animation']) {
    const e = DRAFT.elements.find((e) => e.id === id)
    await p.addTask({ id, element: id, title: e.title, acceptance: e.criteria })
  }
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.equal(p.task('design').status, 'accepted', 'code verification can pass')
  assert.equal(p.task('animation').status, 'ready', 'client acceptance is a separate prerequisite')
  assert.deepEqual(p.events('attempt.start').map((e) => e.taskId), ['design'])
})
test('a worker cannot widen its task scope past the approved product element', async () => {
  const p = await discoveryProject({ agents: { w: "write('src/fix.txt','fixed\\n');write('unrelated.txt','scope drift')" } }); approve(p)
  await p.addTask({ id: 'design', element: 'design', acceptance: DRAFT.elements[0].criteria, scope: ['**'] })
  await p.tick()
  assert.equal(p.task('design').status, 'failed')
  assert.ok(p.task('design').attempts.every((a) => a.outcome === 'scope-violation'))
})
test('technical failures cannot be overridden by client acceptance', async () => {
  const p = await discoveryProject({ config: { checks: { smoke: { adapter: 'events', argv: [process.execPath, '-e', 'process.exit(1)'], requiredAssertions: ['ready'], artifacts: [], context: {} } } } })
  const draft = structuredClone(DRAFT); draft.elements[0].checks = ['smoke']
  proposeDiscovery(p.ctx, draft); approve(p)
  const path = p.write('preview.txt', 'real preview')
  const r = await presentElement(p.ctx, 'design', { commit: p.rev('ratchet/integration'), artifacts: [{ path, label: 'design', kind: 'document' }] })
  assert.equal(r.technicalPassed, false)
  assert.throws(() => decideElement(p.ctx, 'design', r.presentation, { accept: true, feedback: 'looks good', criteria: [1, 2] }), /technical checks failed/)
})

test('client-judged design tasks coexist with automated mission requirements without dummy mapping', async () => {
  const p = await discoveryProject({ config: {
    mission: { enforce: true, requirements: { runtime: { source: 'controllable actor', disposition: 'required', acceptance: ['Actor input works'], checks: ['runtime'], terms: [] } } },
    checks: { runtime: { adapter: 'events', argv: ['true'], requiredAssertions: ['input'], context: {}, artifacts: [] } },
  } })
  approve(p)
  const task = await p.addTask({ id: 'design', element: 'design', acceptance: DRAFT.elements[0].criteria })
  assert.equal(task.status, 'ready')
  assert.equal(task.requirements, undefined, 'subjective design approval does not invent a runtime requirement')
})

test('small implementation tasks do not need to claim the whole element or pending client judgment', async () => {
  const p = await discoveryProject(); approve(p)
  const task = await p.addTask({ id: 'draft-concept', element: 'design', acceptance: ['Produce one candidate concept for review'] })
  assert.equal(task.status, 'ready')
  const path = p.write('preview.txt', 'candidate concept')
  const r = await presentElement(p.ctx, 'design', { commit: p.rev('ratchet/integration'), artifacts: [{ path, label: 'candidate', kind: 'document' }] })
  assert.throws(() => decideElement(p.ctx, 'design', r.presentation, { accept: true, feedback: 'one task passed', criteria: [1] }), /every numbered/)
  assert.deepEqual(loadDiscovery(p.ctx).approved.elements[0].criteria, DRAFT.elements[0].criteria)
})
test('client CLI retains answers, presents the exact revision, and requires explicit confirmation', async () => {
  const p = await startProject({ goal: BRIEF })
  assert.equal(p.run(['discovery', 'start']).code, 0)
  let view = p.json(['discovery', 'show'])
  assert.equal(view.phase, 'interview')
  for (const q of view.questions) assert.equal(p.run(['discovery', 'answer', q.id, 'Use the brief; I delegate routine implementation choices.']).code, 0)
  const file = p.write('plan.json', JSON.stringify({ draft: DRAFT, questions: [] }))
  assert.equal(p.run(['discovery', 'import', file]).code, 0)
  view = p.json(['discovery', 'show'])
  assert.equal(p.run(['discovery', 'approve', '--revision', view.revision]).code, 3)
  assert.equal(p.run(['discovery', 'approve', '--revision', view.revision, '--confirm', 'I reviewed and approve these elements.']).code, 0)
  assert.equal(p.json(['discovery', 'show']).phase, 'building')
})
test('preserved preview endpoint serves only verified registered artifacts; no paths or writes', async () => {
  const p = await discoveryProject(); approve(p)
  const path = p.write('preview.txt', '<script>not executable</script>')
  const r = await presentElement(p.ctx, 'design', { commit: p.rev('ratchet/integration'), artifacts: [{ path, label: '<img onerror=bad>', kind: 'document' }] })
  const server = await startServer({ port: 0, state: async () => pageState(p.ctx), artifact: async (id, digest) => discoveryArtifact(p.ctx, id, digest) })
  try {
    const root = `http://127.0.0.1:${server.port}`, url = root + '/api/discovery/artifact/' + r.presentation + '/' + r.artifacts[0].sha256
    const response = await fetch(url)
    assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /text\/plain/)
    assert.match(response.headers.get('content-security-policy'), /sandbox/)
    assert.equal(await response.text(), '<script>not executable</script>')
    assert.equal((await fetch(url, { method: 'POST' })).status, 405)
    assert.equal((await fetch(root + '/api/discovery/artifact/' + '0'.repeat(64) + '/' + r.artifacts[0].sha256)).status, 404)
    assert.equal(discoveryArtifact(p.ctx, '../config.json', 'x'), null)
    const html = renderBody(pageState(p.ctx), Date.now())
    assert.match(html, /Acceptance checklist/); assert.match(html, /&lt;img onerror=bad&gt;/)
    writeFileSync(join(p.ctx.stateDir, r.artifacts[0].stored), 'changed')
    assert.equal((await fetch(url)).status, 404)
  } finally { await server.close() }
})

test('manager prepares a declared preview but cannot accept it or repeatedly replace a waiting version', async () => {
  const program = `const fs=require('node:fs');fs.writeFileSync('concept.txt','a real generated concept artifact');fs.writeFileSync('preview.json',JSON.stringify({artifacts:[{path:'concept.txt',label:'Concept',kind:'document'}]}));for(const e of [{type:'assertion',id:'rendered',status:'pass'},{type:'complete',status:'pass'}]) console.log('RATCHET_CHECK '+JSON.stringify({version:1,runId:process.env.RATCHET_CHECK_RUN_ID,...e}))`
  const p = await discoveryProject({ config: { checks: { render: { adapter: 'events', argv: [process.execPath, '-e', program], requiredAssertions: ['rendered'], artifacts: [], context: {} } } } })
  const draft = structuredClone(DRAFT); draft.elements[0].preview = { check: 'render', manifest: 'preview.json' }
  proposeDiscovery(p.ctx, draft); approve(p)
  const action = { kind: 'present-element', element: 'design', observation: 'The concept can be rendered independently.', reason: 'Prepare the agreed client checkpoint.' }
  const result = await applyManagerAction(p.ctx, action, { state: loadState(p.ctx) })
  assert.equal(result.applied, true)
  const review = loadDiscovery(p.ctx).reviews.design
  assert.equal(review.decision, 'pending')
  assert.equal(review.approval, null)
  assert.equal(readFileSync(join(p.ctx.stateDir, review.artifacts[0].stored), 'utf8'), 'a real generated concept artifact')
  assert.equal((await applyManagerAction(p.ctx, action, { state: loadState(p.ctx) })).applied, false)
})

test('objective reviews can be delegated explicitly, but client change requests override automatic acceptance', async () => {
  const program = `for(const e of [{type:'assertion',id:'shape',status:'pass'},{type:'complete',status:'pass'}]) console.log('RATCHET_CHECK '+JSON.stringify({version:1,runId:process.env.RATCHET_CHECK_RUN_ID,...e}))`
  const p = await discoveryProject({ config: { checks: { shape: { adapter: 'events', argv: [process.execPath, '-e', program], requiredAssertions: ['shape'], context: {}, artifacts: [] } } } })
  const draft = structuredClone(DRAFT); draft.elements[0].checks = ['shape']; draft.elements[0].reviewBy = 'checks'
  proposeDiscovery(p.ctx, draft); approve(p)
  const path = p.write('preview.txt', 'checked concept')
  const manifest = { commit: p.rev('ratchet/integration'), artifacts: [{ path, label: 'checked concept', kind: 'document' }] }
  const first = await presentElement(p.ctx, 'design', manifest)
  assert.equal(first.decision, 'accepted')
  assert.equal(first.acceptedBy, 'checks')
  decideElement(p.ctx, 'design', first.presentation, { accept: false, feedback: 'I want to review a revised version myself.' })
  const next = await presentElement(p.ctx, 'design', manifest)
  assert.equal(next.technicalPassed, true)
  assert.equal(next.decision, 'pending', 'passing tests cannot override the client’s change request')
})

test('a preview check that changes supervisor records cannot produce an approvable receipt', async () => {
  const p = await discoveryProject({ config: (repo) => ({ checks: { corrupt: {
    adapter: 'events', requiredAssertions: ['done'], artifacts: [], context: {},
    argv: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(repo.state('state.json'))},'{}');for(const e of [{type:'assertion',id:'done',status:'pass'},{type:'complete',status:'pass'}])console.log('RATCHET_CHECK '+JSON.stringify({version:1,runId:process.env.RATCHET_CHECK_RUN_ID,...e}))`],
  } } }) })
  const draft = structuredClone(DRAFT); draft.elements[0].checks = ['corrupt']
  proposeDiscovery(p.ctx, draft); approve(p)
  const path = p.write('preview.txt', 'preview')
  await assert.rejects(presentElement(p.ctx, 'design', { commit: p.rev('ratchet/integration'), artifacts: [{ path, kind: 'document', label: 'preview' }] }), (e) => e.code === 'E_INTEGRITY_VIOLATION')
  assert.equal(loadDiscovery(p.ctx).reviews.design, undefined)
})
