import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'
import { discoveryProject, approve, BRIEF, DRAFT } from '../helpers/discovery-project.mjs'
import { startDiscovery, answerDiscovery, loadDiscovery, proposeDiscovery, approveDiscovery, validateDiscoveryDraft, decideElement, discoveryView, discoveryComplete, discoveryTaskProblems, stageElementReferences, discoveryBrief } from '../../src/discovery.mjs'
import { presentElement, draftDiscovery } from '../../src/discovery-runner.mjs'
import { createTask, dispatchCandidates, loadTasks } from '../../src/ledger.mjs'
import { agent } from '../helpers/kit.mjs'
import { updateState } from '../../src/state.mjs'
import { runArgv } from '../../src/exec.mjs'

after(cleanup)
async function preview(p, id, content = id) {
  const path = p.write('preview-' + id + '.txt', content)
  return presentElement(p.ctx, id, { commit: p.rev('ratchet/integration'), artifacts: [{ path, label: 'Review ' + id, kind: 'document' }] })
}
function accept(p, id, r) {
  const e = loadDiscovery(p.ctx).approved.elements.find((e) => e.id === id)
  return decideElement(p.ctx, id, r.presentation, { accept: true, feedback: 'Reviewed and happy with this version.', criteria: e.criteria.map((_, i) => i + 1) })
}
function input(id) {
  const e = DRAFT.elements.find((e) => e.id === id)
  return { id, element: id, title: e.title, goal: e.outcome, acceptance: e.criteria, check: { cmd: 'grep -qx fixed src/fix.txt', timeoutSec: 5 } }
}
test('intake preserves answers and cannot approve missing answers or an obsolete revision', async () => {
  const p = await startProject({ goal: BRIEF }); startDiscovery(p.ctx, BRIEF)
  proposeDiscovery(p.ctx, DRAFT)
  const revision = loadDiscovery(p.ctx).draft.revision
  assert.throws(() => approveDiscovery(p.ctx, revision, 'yes'), /answers still needed/)
  answerDiscovery(p.ctx, 'outcome', 'Children and adults should enjoy the game.')
  assert.throws(() => approveDiscovery(p.ctx, revision, 'yes'), /draft changed/)
  assert.equal(loadDiscovery(p.ctx).questions[0].answer, 'Children and adults should enjoy the game.')
})
test('draft validator rejects unsupported sources, missing coverage, cycles and unreviewable elements', async () => {
  const p = await discoveryProject(), d = loadDiscovery(p.ctx)
  for (const mutate of [
    (x) => { x.requirements[0].source = 'invented client preference' },
    (x) => { x.elements[0].dependsOn = ['actor'] },
    (x) => { x.elements[0].reviewSteps = [] },
    (x) => { x.elements[0].criteria = [] },
    (x) => { x.requirements.push({ id: 'uncovered', source: 'No multiplayer.', disposition: 'required', acceptance: ['A missing requirement'] }) },
    (x) => { x.elements[0].requirements = ['no-network'] },
    (x) => { x.elements[0].scope = ['../outside'] },
    (x) => { x.finalReview = 'design' },
  ]) {
    const draft = structuredClone(DRAFT); mutate(draft)
    assert.ok(validateDiscoveryDraft(draft, d).problems.length)
  }
  assert.ok(validateDiscoveryDraft({ requirements: {}, elements: 'invalid' }, d).problems.length)
})
test('discovery IDs are strings and malformed questions leave the sealed proposal unchanged', async () => {
  const { ctx } = await discoveryProject()
  const saved = loadDiscovery(ctx)
  for (const id of [undefined, null, 12, ['element']]) {
    const draft = structuredClone(DRAFT)
    draft.requirements.push({ ...draft.requirements[0], id, disposition: 'optional' })
    draft.elements.push({ ...draft.elements[0], id, required: false })
    const { draft: result, problems } = validateDiscoveryDraft(draft, saved)
    assert.equal(result, null)
    assert.ok(problems.includes('requirement ids must be valid and unique'))
    assert.ok(problems.includes('element ids must be valid and unique'))
    assert.throws(() => proposeDiscovery(ctx, DRAFT, [{ id, required: false, prompt: 'Include this?' }]), /invalid follow-up question/)
  }
  assert.deepEqual(loadDiscovery(ctx), saved)
})

test('specification approval is separate from accepting built elements', async () => {
  const p = await discoveryProject(); approve(p)
  assert.equal(discoveryComplete(p.ctx), false)
  assert.equal(discoveryView(p.ctx).elements.find((e) => e.id === 'design').state, 'ready-to-build')
  assert.equal(discoveryView(p.ctx).elements.find((e) => e.id === 'animation').state, 'waiting-for-dependencies')
  assert.match(readFileSync(p.ctx.paths.goal(), 'utf8'), /No multiplayer/)
  assert.equal(p.ctx.integrity.verify().ok, true)
})
test('character → animation → actor gates; independent menu work continues', async () => {
  const p = await discoveryProject(); approve(p)
  for (const id of ['design', 'animation', 'actor', 'menu']) await p.addTask(input(id))
  const ready = () => dispatchCandidates(loadTasks(p.ctx), p.ctx).map((t) => t.id).sort()
  assert.deepEqual(ready(), ['design', 'menu'])
  await assert.rejects(preview(p, 'animation'), /upstream/)
  const design = await preview(p, 'design')
  assert.deepEqual(ready(), ['menu'], 'do not keep editing the element while the client reviews its preserved version')
  accept(p, 'design', design)
  assert.deepEqual(ready(), ['animation', 'menu'])
  const refs = stageElementReferences(p.ctx, p.task('animation'), join(p.aux, 'references'))
  assert.equal(readFileSync(refs[0].path, 'utf8'), 'design')
  const animation = await preview(p, 'animation'); accept(p, 'animation', animation)
  assert.deepEqual(ready(), ['actor', 'menu'])
  decideElement(p.ctx, 'design', design.presentation, { accept: false, feedback: 'Change the silhouette before proceeding.' })
  assert.deepEqual(ready(), ['design', 'menu'])
})
test('every numbered criterion and exact preview must be confirmed; changed files cannot be approved', async () => {
  const p = await discoveryProject(); approve(p)
  const r = await preview(p, 'design')
  assert.throws(() => decideElement(p.ctx, 'design', r.presentation, { accept: true, feedback: 'yes', criteria: [1] }), /every numbered/)
  assert.throws(() => decideElement(p.ctx, 'design', 'stale', { accept: true, feedback: 'yes', criteria: [1, 2] }), /stale/)
  writeFileSync(join(p.ctx.stateDir, r.artifacts[0].stored), 'tampered')
  assert.throws(() => accept(p, 'design', r), /preview changed/)
})
test('a changed element invalidates its descendants but preserves an unrelated accepted branch', async () => {
  const p = await discoveryProject(); approve(p)
  const menu = await preview(p, 'menu'); accept(p, 'menu', menu)
  const design = await preview(p, 'design'); accept(p, 'design', design)
  const animation = await preview(p, 'animation'); accept(p, 'animation', animation)
  const revised = structuredClone(DRAFT); revised.elements[0].criteria.push('The bill is wider')
  proposeDiscovery(p.ctx, revised)
  assert.equal(discoveryView(p.ctx).elements.find((e) => e.id === 'menu').state, 'accepted')
  assert.doesNotMatch(discoveryBrief(p.ctx), /The bill is wider/, 'unapproved draft instructions do not reach workers')
  approve(p)
  const states = Object.fromEntries(discoveryView(p.ctx).elements.map((e) => [e.id, e.state]))
  assert.equal(states.menu, 'accepted')
  assert.notEqual(states.design, 'accepted'); assert.notEqual(states.animation, 'accepted')
})
test('accepted previews close the final product review; duplicate acceptance is idempotent', async () => {
  const p = await discoveryProject(); approve(p)
  for (const id of ['design', 'animation', 'actor', 'menu', 'product']) {
    const r = await preview(p, id); accept(p, id, r)
    const first = loadDiscovery(p.ctx).reviews[id].approval
    accept(p, id, r)
    assert.equal(loadDiscovery(p.ctx).reviews[id].approval, first)
  }
  assert.equal(discoveryComplete(p.ctx), true)
  const revised = structuredClone(DRAFT); revised.elements.push({ ...revised.elements[0], id: 'optional', required: false })
  proposeDiscovery(p.ctx, revised)
  assert.equal(discoveryComplete(p.ctx), false, 'a pending specification revision cannot silently become a completed mission')
})
test('stale tasks cannot bypass a revised element spec', async () => {
  const p = await discoveryProject(); approve(p)
  const { task } = createTask(p.ctx, input('design'))
  const revised = structuredClone(DRAFT); revised.elements[0].outcome = 'A different, explicitly approved silhouette'
  proposeDiscovery(p.ctx, revised); approve(p)
  assert.match(discoveryTaskProblems(p.ctx, task).join(), /older specification/)
})
test('a frontier proposal can ask questions but cannot fabricate answers or client approval', async () => {
  const p = await startProject({ goal: BRIEF, agents: { judge: (repo) => agent(repo, 'judge', "out('discovery', {questions:[{id:'palette',prompt:'Which palette do you prefer?',required:true,answer:'invented'}],draft:null,approved:true})", { frontier: true }) }, config: { roles: { worker: [], manager: 'judge' } } })
  startDiscovery(p.ctx, BRIEF)
  const result = await draftDiscovery(p.ctx)
  assert.equal(result.state, 'ok')
  assert.equal(loadDiscovery(p.ctx).questions.find((q) => q.id === 'palette').answer, null)
  assert.equal(loadDiscovery(p.ctx).approved, null)
})
test('planning is engine-neutral: the same workflow accepts a SaaS onboarding element', async () => {
  const p = await startProject({ goal: 'Build an accessible signup flow.' }); startDiscovery(p.ctx, 'Build an accessible signup flow.')
  const d = loadDiscovery(p.ctx)
  const draft = { finalReview: 'signup-preview', summary: 'Review signup copy, then an interactive prototype.', requirements: [{ id: 'signup', source: 'accessible signup flow', disposition: 'required', acceptance: ['Keyboard users can complete signup'] }], elements: [{ ...DRAFT.elements[0], id: 'signup-preview', title: 'Signup prototype', requirements: ['signup'], criteria: ['Complete signup using only the keyboard'], reviewSteps: ['Open the preview and use Tab, Shift+Tab and Enter.'] }] }
  assert.deepEqual(validateDiscoveryDraft(draft, d).problems, [])
})

test('excluded requirements remain constraints; they are never converted into build authorization', async () => {
  const p = await discoveryProject(), draft = structuredClone(DRAFT)
  draft.elements[0].requirements.push('no-network')
  const result = validateDiscoveryDraft(draft, loadDiscovery(p.ctx))
  assert.deepEqual(result.problems, [])
  assert.deepEqual(result.draft.elements[0].requirements, ['hero'])
  assert.deepEqual(result.draft.elements[0].constraints, ['no-network'])
})
test('schema repair is bounded and cannot overwrite the client answers', async () => {
  const bad = structuredClone(DRAFT); bad.requirements[0].source = 'not said by the client'
  const p = await discoveryProject({ agents: { judge: (repo) => agent(repo, 'judge', `out('discovery',{questions:[],draft:bump('drafts')===1?${JSON.stringify(bad)}:${JSON.stringify(DRAFT)}})`, { frontier: true }) }, config: { roles: { worker: [], manager: 'judge' } } })
  const before = loadDiscovery(p.ctx).questions
  assert.equal((await draftDiscovery(p.ctx)).state, 'ok')
  assert.equal(p.counter('judge', 'drafts'), 2)
  assert.deepEqual(loadDiscovery(p.ctx).questions, before)
  assert.equal(loadDiscovery(p.ctx).approved, null)
})
test('a later code revision requires a fresh final review but retains upstream concept approval', async () => {
  const p = await discoveryProject(); approve(p)
  for (const id of ['design', 'animation', 'actor', 'menu', 'product']) accept(p, id, await preview(p, id))
  const old = loadDiscovery(p.ctx).reviews.product
  p.write('src/fix.txt', 'a later implementation'); const commit = p.commit('later change')
  await p.ctx.git.updateRef('refs/heads/ratchet/integration', commit, p.head)
  updateState(p.ctx, (s) => { s.integration = commit })
  assert.equal(discoveryComplete(p.ctx), false)
  const view = discoveryView(p.ctx)
  assert.equal(view.elements.find((e) => e.id === 'design').state, 'accepted')
  assert.equal(view.elements.find((e) => e.id === 'product').state, 'preview-changed')
  assert.throws(() => accept(p, 'product', old), /product changed/)
})

test('scoped client feedback reaches the next worker and can revise one branch without losing another approval', async () => {
  const p = await discoveryProject(); approve(p)
  accept(p, 'menu', await preview(p, 'menu'))
  const design = await preview(p, 'design')
  decideElement(p.ctx, 'design', design.presentation, { accept: false, feedback: 'Use a blue palette.' })
  assert.match(discoveryBrief(p.ctx), /Use a blue palette/)
  const refs = stageElementReferences(p.ctx, { element: 'design' }, join(p.aux, 'iteration'))
  assert.equal(refs[0].status, 'changes-requested')
  assert.equal(readFileSync(refs[0].path, 'utf8'), 'design')
  assert.throws(() => approve(p), /draft changed/, 'a draft made before the new feedback must not be reapproved accidentally')
  const draft = structuredClone(DRAFT)
  draft.requirements.push({ id: 'palette', source: 'Use a blue palette.', disposition: 'required', acceptance: ['Blue palette'] })
  draft.elements[0].requirements.push('palette'); draft.elements[0].criteria.push('Blue palette')
  proposeDiscovery(p.ctx, draft); approve(p)
  assert.equal(discoveryView(p.ctx).elements.find((e) => e.id === 'menu').state, 'accepted')
})

test('a dense, valid dependency graph can be fingerprinted in a bounded process', async () => {
  const program = `import {elementRevision} from ${JSON.stringify(new URL('../../src/discovery.mjs', import.meta.url).href)};
const elements=Array.from({length:28},(_,i)=>({id:'e'+i,requirements:['R'],checks:[],dependsOn:Array.from({length:i},(_,j)=>'e'+j)}));
const plan={inputHash:'inputs',summary:'A connected product',requirements:[{id:'R',source:'Build the product'}],elements};
console.log(elementRevision({config:{checks:{},project:{setup:{cmd:''}}}},{approved:plan},'e27'));`
  const result = await runArgv({ argv: [process.execPath, '--input-type=module', '-e', program], timeoutSec: 3 })
  assert.equal(result.state, 'pass', result.detail)
  assert.match(result.stdout.trim(), /^[a-f0-9]{64}$/)
})
