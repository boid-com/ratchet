/**
 * FL-3, the planner plans for width (FLOW.md F3.5): its prompt shows the areas, their queues and how many tries
 * can run at once; each planned task keeps its area; without areas it is asked to propose them, and the
 * supervisor validates and writes the proposal.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { loadAreas, setAreas } from '../../src/areas.mjs'
import { plannerPrompt } from '../../src/brief.mjs'
import { loadTasks } from '../../src/ledger.mjs'
import { runPlan } from '../../src/planner.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'
import { agentLab, cleanupLabs } from '../helpers/unit-roles.mjs'

after(() => {
  cleanup()
  cleanupLabs()
})

const js = JSON.stringify
const planned = (name, over = {}) => ({
  title: `add ${name}`, goal: `src/${name}.txt exists`, acceptance: [`src/${name}.txt exists`],
  check: { cmd: `sh test/${name}.check.sh`, timeoutSec: 30 }, contractFiles: [`test/${name}.check.sh`],
  protected: [], scope: [], deps: [], priority: 100, ...over,
})
const contract = (name) => ({ [`test/${name}.check.sh`]: `test -f src/${name}.txt\n` })
const body = ({ files, plan }) => `
for (const [rel, content] of Object.entries(${js(files)})) write(rel, content)
out('plan', ${js(plan)})`

async function planProject(plan, files, config = {}) {
  const lab = agentLab()
  const project = await makeProject({
    config: { roles: { planner: 'p' }, runners: { p: lab.define('p', body({ files, plan })) }, monitor: { pollSeconds: 0.05, killGraceSeconds: 1 }, ...config },
  })
  return { project, ctx: project.ctx }
}

const AREAS = { areas: [{ name: 'a', paths: ['src/a/**'], note: 'the first part' }, { name: 'b', paths: ['src/b/**'] }], shared: ['package.json'] }

test('the prompt: with areas it shows them, their queues and the width; without areas it asks for them; with areas off it says nothing', () => {
  const base = { goal: 'g', decisions: '', taskTable: '(none)', maxTasks: 4 }
  const record = { ...AREAS, areas: AREAS.areas.map((area) => ({ note: '', ...area })), revision: 1 }
  const shown = plannerPrompt({ ...base, areas: { record, width: 2, queues: { a: '1 open, 1 ready', b: 'nothing queued' } } })
  assert.match(shown, /## Areas\n\nThe repository is cut into areas\. Up to 2 workers run at once, one per area/)
  assert.match(shown, /- a: src\/a\/\*\* \(the first part\); 1 open, 1 ready/)
  assert.match(shown, /- b: src\/b\/\*\*; nothing queued/)
  assert.match(shown, /"area": "lib"/)
  const asked = plannerPrompt({ ...base, areas: { record: null, width: 3, queues: {} } })
  assert.match(asked, /The project has no areas yet\. Propose them/)
  assert.match(asked, /"areas": \[ \{ "name": "lib"/)
  const off = plannerPrompt(base)
  assert.ok(!off.includes('## Areas') && !off.includes('"area"'), 'with areas off the prompt is as before')
})

test('a planned task keeps its area; the planner prompt of the run shows the areas', async () => {
  const { project, ctx } = await planProject({ tasks: [planned('one', { area: 'a', scope: ['src/a/**'] }), planned('two', { area: 'b' })] }, { ...contract('one'), ...contract('two') }, { areas: { enforce: 'on' }, parallel: { max: 2 } })
  setAreas(ctx, AREAS, { by: 'human' })
  const result = await runPlan(ctx)
  assert.equal(result.result, 'admitted', result.detail)
  const tasks = loadTasks(ctx)
  assert.deepEqual(tasks.map((task) => [task.title, task.area, task.scope]), [['add one', 'a', ['src/a/**']], ['add two', 'b', ['src/b/**']]])
  const prompt = readFileSync(join(ctx.stateDir, 'plans', '1', 'planner.prompt.md'), 'utf8')
  assert.match(prompt, /Up to 2 workers run at once/)
  assert.equal(project.journal('task.area').length, 2)
})

test('without areas the planner proposes them; the supervisor validates and writes a good proposal and refuses a bad one', async () => {
  const good = await planProject({ ...AREAS, tasks: [planned('one', { area: 'a' })] }, contract('one'), { areas: { enforce: 'on' } })
  const result = await runPlan(good.ctx)
  assert.equal(result.result, 'admitted', result.detail)
  assert.deepEqual(loadAreas(good.ctx).areas.map((area) => area.name), ['a', 'b'])
  assert.equal(loadAreas(good.ctx).by, 'planner')
  assert.deepEqual(good.project.journal('area.changed').map((event) => event.by), ['planner'])
  assert.equal(loadTasks(good.ctx)[0].area, 'a')

  const bad = await planProject({ areas: [{ name: 'a', paths: ['src/**'] }, { name: 'b', paths: ['src/b/**'] }], tasks: [planned('one', { area: 'a' })] }, contract('one'), { areas: { enforce: 'on' } })
  await runPlan(bad.ctx)
  assert.equal(loadAreas(bad.ctx), null, 'overlapping areas are not written')
  const record = JSON.parse(readFileSync(join(bad.ctx.stateDir, 'plans', '1', 'result.json'), 'utf8'))
  assert.equal(record.areas.written, false)
  assert.match(record.areas.problems[0].message, /overlaps area "a"/)
  assert.equal(loadTasks(bad.ctx)[0].status, 'rejected', 'its task names an area that does not exist, under on')
})
