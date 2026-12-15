import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { readFileSync } from 'node:fs'
import { initConfig, validateConfig } from '../../src/config.mjs'
import { approvalPolicy } from '../../src/authorization.mjs'
import { awaitsApproval } from '../../src/ledger.mjs'
import { ungatedProposals } from '../../src/planner.mjs'
import { startDiscovery, proposeDiscovery, loadDiscovery, discoveryComplete, discoveryView } from '../../src/discovery.mjs'
import { presentElement } from '../../src/discovery-runner.mjs'
import { makeRepo, ratchet } from '../helpers/kit.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'
import { BRIEF, DRAFT } from '../helpers/discovery-project.mjs'

after(cleanup)
const operator = { CODEX_TOOL_CALL_ID: 'authorization-regression' }
const ok = (r) => { assert.equal(r.code, 0, r.stdout + r.stderr); return r }

test('real CLI initiation authorizes an agent operator, preserves actor markers and journals decisions', () => {
  const repo = makeRepo({ files: { 'README.md': 'project' } })
  const initialized = JSON.parse(ok(ratchet(repo, ['init', '--json'], { env: operator })).stdout)
  assert.equal(initialized.authorization, 'project')
  const config = JSON.parse(readFileSync(repo.state('config.json'), 'utf8'))
  assert.equal(config.authorization.mode, 'project')
  assert.equal(config.plan.approval, 'contract-gate')
  assert.equal(config.testFixes.approval, 'reviewer')
  const path = repo.write('goal.txt', '# Goal\nBuild the requested product.\n')
  ok(ratchet(repo, ['goal', 'set', '--file', path, '--approve', '--by', 'agent:operator'], { env: operator }))
  ok(ratchet(repo, ['config', 'set', 'limits.maxChangedLines', '9999'], { env: operator }))
  ok(ratchet(repo, ['trust'], { env: operator }))
  assert.ok(repo.journal().some((e) => e.type === 'authorization.used' && e.command === 'goal set --approve' && e.agent === 'actor'))
  assert.equal(repo.journal().some((e) => e.type === 'vouch.refused'), false)
  assert.equal(operator.CODEX_TOOL_CALL_ID, 'authorization-regression')
})

test('human review is explicit; a later operator can migrate the project through the sealed CLI', () => {
  const repo = makeRepo({ files: { 'README.md': 'project' } })
  ok(ratchet(repo, ['init', '--authorization', 'human']))
  assert.equal(ratchet(repo, ['trust'], { env: operator }).code, 3)
  ok(ratchet(repo, ['config', 'set', 'authorization.mode', 'project'], { env: operator }))
  ok(ratchet(repo, ['trust'], { env: operator }))
  const before = readFileSync(repo.state('config.json'), 'utf8')
  ok(ratchet(repo, ['init', '--authorization', 'human']))
  assert.equal(readFileSync(repo.state('config.json'), 'utf8'), before, 're-init never silently revokes authorization')
})

test('implementation roles cannot use project delegation to approve themselves or enable it', () => {
  for (const mode of ['project', 'human']) {
    const repo = makeRepo({ files: { 'README.md': mode } })
    ok(ratchet(repo, ['init', '--authorization', mode]))
    const before = readFileSync(repo.state('config.json'), 'utf8')
    const r = ratchet(repo, ['trust', '--json'], { env: { RATCHET_ROLE: 'worker' } })
    assert.equal(JSON.parse(r.stdout).error.code, 'E_PRECONDITION_PERSON')
    if (mode === 'human') assert.equal(ratchet(repo, ['config', 'set', 'authorization.mode', 'project'], { env: { RATCHET_ROLE: 'worker' } }).code, 3)
    assert.equal(readFileSync(repo.state('config.json'), 'utf8'), before)
  }
})

test('project authorization applies to legacy human approval settings and auditor proposals', () => {
  const config = validateConfig({ ...initConfig({ authorization: 'human' }), authorization: { mode: 'project' } })
  assert.equal(approvalPolicy(config, 'plan'), 'contract-gate')
  assert.equal(approvalPolicy(config, 'testFixes'), 'reviewer')
  const task = { id: 'audit', status: 'proposed', origin: 'auditor', priority: 0, createdAt: '2026-01-01' }
  assert.equal(awaitsApproval(config, task), false)
  assert.deepEqual(ungatedProposals({ config }, [task]), [task], 'auditor work proceeds to the actual contract gate')
  assert.equal(awaitsApproval(initConfig({ authorization: 'human' }), task), true)
})

const check = (status = 'pass') => ({ adapter: 'events', requiredAssertions: ['product'], context: {}, artifacts: [], argv: [process.execPath, '-e', `for (const e of [{type:'assertion',id:'product',status:${JSON.stringify(status)}},{type:'complete',status:${JSON.stringify(status)}}]) console.log('RATCHET_CHECK '+JSON.stringify({version:1,runId:process.env.RATCHET_CHECK_RUN_ID,...e}))`] })
const draft = () => ({ ...structuredClone(DRAFT), elements: DRAFT.elements.map((e) => ({ ...e, checks: ['product-check'] })) })

test('autonomous discovery approves the specification and all dependent previews through checks', async () => {
  const p = await startProject({ goal: BRIEF, config: { authorization: { mode: 'project' }, checks: { 'product-check': check() } } })
  startDiscovery(p.ctx, BRIEF)
  proposeDiscovery(p.ctx, draft(), [{ id: 'optional', prompt: 'Optional color preference?', required: true }])
  assert.match(loadDiscovery(p.ctx).approved.confirmation, /project initiation/)
  assert.equal(loadDiscovery(p.ctx).questions[0].answer, null, 'no fabricated client answer')
  assert.equal(discoveryComplete(p.ctx), false, 'spec approval does not accept a product')
  for (const id of ['design', 'animation', 'actor', 'menu', 'product']) {
    const path = p.write('preview-' + id + '.txt', 'artifact ' + id)
    const r = await presentElement(p.ctx, id, { commit: p.rev('ratchet/integration'), artifacts: [{ path, label: id, kind: 'document' }] })
    assert.equal(r.decision, 'accepted')
    assert.equal(r.acceptedBy, 'checks')
  }
  assert.equal(discoveryComplete(p.ctx), true)
})

test('autonomous discovery refuses missing checks and keeps failing previews unaccepted', async () => {
  const p = await startProject({ goal: BRIEF, config: { authorization: { mode: 'project' }, checks: { 'product-check': check('fail') } } })
  startDiscovery(p.ctx, BRIEF)
  assert.throws(() => proposeDiscovery(p.ctx, DRAFT), /requires technical checks/)
  const unknown = draft(); unknown.elements[0].checks = ['missing']
  assert.throws(() => proposeDiscovery(p.ctx, unknown), /register structured check/)
  proposeDiscovery(p.ctx, draft())
  const path = p.write('preview.txt', 'unverified product')
  const r = await presentElement(p.ctx, 'design', { commit: p.rev('ratchet/integration'), artifacts: [{ path, label: 'design', kind: 'document' }] })
  assert.equal(r.decision, 'pending')
  assert.equal(r.technicalPassed, false)
  assert.equal(discoveryComplete(p.ctx), false)
  assert.equal(discoveryView(p.ctx).elements.find((e) => e.id === 'animation').state, 'waiting-for-dependencies')
})

test('an operator can adopt the unattended preset on a legacy human project without another permission step', () => {
  const repo = makeRepo({ files: { 'README.md': 'project' } })
  ok(ratchet(repo, ['init', '--authorization', 'human']))
  ok(ratchet(repo, ['config', 'preset', 'unattended'], { env: operator }))
  assert.equal(JSON.parse(readFileSync(repo.state('config.json'), 'utf8')).authorization.mode, 'project')
  const human = initConfig({ preset: 'unattended', authorization: 'human' })
  assert.equal(human.authorization.mode, 'human')
  assert.equal(human.testFixes.approval, 'human', 'explicit human initiation wins over the preset')
})

test('an auditor proposal must still fail its contract before autonomous admission', async () => {
  const { submitTasks } = await import('../../src/contract.mjs')
  const p = await startProject({ config: { authorization: { mode: 'project' } } })
  const { commit } = await p.ctx.git.buildCommit({ base: null, parents: [], files: { 'test/audit.check.sh': 'grep -qx fixed src/fix.txt\n' }, message: 'audit contract' })
  const task = { title: 'repair text', goal: 'make the text fixed', acceptance: ['The text is fixed'], scope: ['src/**'], contract: { commit, files: ['test/audit.check.sh'] }, check: { cmd: 'sh test/audit.check.sh', timeoutSec: 5 } }
  const [ready] = await submitTasks(p.ctx, [{ ...task, id: 'audit-fix' }], { origin: 'auditor' })
  assert.equal(ready.status, 'ready', JSON.stringify(ready))
  const [rejected] = await submitTasks(p.ctx, [{ ...task, id: 'vacuous', check: { cmd: 'true', timeoutSec: 5 } }], { origin: 'auditor' })
  assert.equal(rejected.admitted, false, 'authorization cannot make a vacuous contract valid')
})

test('the autonomous discovery runner gets the original brief and requests no human checkpoint', async () => {
  const { agent } = await import('../helpers/kit.mjs')
  const { draftDiscovery } = await import('../../src/discovery-runner.mjs')
  const p = await startProject({ goal: BRIEF,
    agents: { judge: (repo) => agent(repo, 'judge', `note('brief', prompt); out('discovery', ${JSON.stringify({ questions: [], draft: draft() })})`, { frontier: true }) },
    config: { authorization: { mode: 'project' }, roles: { worker: [], manager: 'judge' }, checks: { 'product-check': check() } },
  })
  startDiscovery(p.ctx, BRIEF)
  assert.equal((await draftDiscovery(p.ctx)).state, 'ok')
  const prompt = p.notes('judge', 'brief').join('\n')
  assert.ok(prompt.includes(BRIEF))
  assert.match(prompt, /autonomous product discovery/)
  assert.doesNotMatch(prompt, /No model may approve|Return a null draft when essential answers are missing|reviewBy defaults to client/)
  assert.ok(loadDiscovery(p.ctx).approved)
})


test('all role prompts carry project authorization even when command containment is off', async () => {
  const { withInputNote, AUTHORIZATION_NOTE, NO_INPUT_NOTE } = await import('../../src/agent-commands.mjs')
  const config = initConfig()
  const prompt = withInputNote(config, 'Assigned role and task.')
  assert.ok(prompt.includes(AUTHORIZATION_NOTE))
  assert.ok(!prompt.includes(NO_INPUT_NOTE))
  assert.equal(withInputNote(initConfig({ authorization: 'human' }), 'Human mode.'), 'Human mode.')
  const contained = withInputNote({ ...config, agentCommands: { contain: 'on' } }, 'Task.')
  assert.ok(contained.includes(AUTHORIZATION_NOTE) && contained.includes(NO_INPUT_NOTE))
})
