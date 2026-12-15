/**
 * FL-3, areas (FLOW.md F3): the record, the area of a path, admission of a task's area, the commands. Dispatch
 * by area has its own tests (`areas-dispatch.test.mjs`). The brief's acceptance criteria are marked
 * "criterion n".
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { SHARED, admitArea, areaOfPath, areaOfScope, areaOfTask, areasProblems, loadAreas, setAreas } from '../../src/areas.mjs'
import { CAPABILITIES, main } from '../../src/cli.mjs'
import { createTask } from '../../src/ledger.mjs'
import { makeRepo, tmp } from '../helpers/kit.mjs'
import { cleanEnv, cleanup, makeProject } from '../helpers/unit-project.mjs'

after(() => cleanup())

const THREE = {
  areas: [
    { name: 'lib', paths: ['src/lib/**', 'test/lib/**'], note: 'the library' },
    { name: 'cli', paths: ['src/cli/**'] },
    { name: 'site', paths: ['site/**'], note: 'the docs site' },
  ],
  shared: ['package.json', 'README.md'],
}
const record = { ...THREE, areas: THREE.areas.map((area) => ({ note: '', ...area })), revision: 1, at: '2026-11-20T00:00:00.000Z', by: 'human' }

test('a record is checked: names, globs, the reserved name, and no two areas claiming one path', () => {
  assert.deepEqual(areasProblems(THREE), [])
  const overlapping = { areas: [{ name: 'a', paths: ['src/**'] }, { name: 'b', paths: ['src/b/**'] }] }
  assert.match(areasProblems(overlapping)[0].message, /overlaps area "a"/)
  assert.equal(areasProblems({ areas: [{ name: SHARED, paths: ['x/**'] }] })[0].path, 'areas[0].name')
  assert.equal(areasProblems({ areas: [{ name: 'Web', paths: ['x/**'] }] })[0].path, 'areas[0].name')
  assert.equal(areasProblems({ areas: [{ name: 'a', paths: ['/abs/**'] }] })[0].path, 'areas[0].paths[0]')
  assert.equal(areasProblems({ areas: [] })[0].path, 'areas')
  assert.equal(areasProblems({ areas: [{ name: 'a', paths: ['x/**'] }], extra: 1 })[0].path, 'extra')
})

test('the area of a path: a shared glob first, then the area that claims it, else shared; null without a record', () => {
  assert.equal(areaOfPath(record, 'src/lib/a.js'), 'lib')
  assert.equal(areaOfPath(record, 'site/index.html'), 'site')
  assert.equal(areaOfPath(record, 'package.json'), SHARED)
  assert.equal(areaOfPath(record, 'Makefile'), SHARED, 'what no area claims')
  assert.equal(areaOfPath(null, 'src/lib/a.js'), null)
  assert.equal(areaOfTask({ area: 'lib' }), 'lib')
  assert.equal(areaOfTask({}), null)
})

test('criterion 2 (the rule): a scope inside its area passes, a path outside is named; an empty scope takes the area', () => {
  assert.deepEqual(admitArea(record, { area: 'lib', scope: ['src/lib/parse.js', 'test/lib/**', 'package.json'] }).problems, [])
  assert.deepEqual(admitArea(record, { area: 'lib', scope: ['src/lib/**', 'src/cli/main.js'] }).problems, [{ path: 'src/cli/main.js', reason: 'outside area lib' }])
  assert.deepEqual(admitArea(record, { area: 'lib', scope: ['src/**'] }).problems, [{ path: 'src/**', reason: 'outside area lib' }], 'a glob wider than its area')
  assert.deepEqual(admitArea(record, { area: 'lib', scope: ['s*'] }).problems.map((p) => p.path), ['s*'])
  const empty = admitArea(record, { area: 'site', scope: [] })
  assert.deepEqual([empty.problems, empty.scope, empty.scopeFrom], [[], ['site/**'], 'area'])
  assert.deepEqual(admitArea(record, { area: SHARED, scope: [] }).problems, [], 'a shared task may touch anything')
  assert.match(admitArea(record, { area: 'web', scope: [] }).problems[0].reason, /does not exist/)
  assert.deepEqual(admitArea(record, { scope: ['src/lib/a.js'] }).problems, [{ path: '', reason: 'names no area' }])
  assert.match(admitArea(null, { area: 'lib', scope: [] }).problems[0].reason, /no areas/)
})

test('the record is sealed: set writes it and journals area.changed; an edit outside ratchet is a violation', async () => {
  const project = await makeProject()
  const { ctx } = project
  assert.equal(loadAreas(ctx), null)
  const first = setAreas(ctx, THREE, { by: 'human' })
  assert.deepEqual([first.revision, first.areas.map((area) => area.name), first.areas[1].note], [1, ['lib', 'cli', 'site'], ''])
  assert.equal(setAreas(ctx, THREE, { by: 'planner' }).revision, 2)
  assert.deepEqual(project.journal('area.changed').map((event) => [event.revision, event.names.length, event.by]), [[1, 3, 'human'], [2, 3, 'planner']])
  assert.equal(ctx.integrity.verify().ok, true)
  assert.throws(() => setAreas(ctx, { areas: [{ name: 'a', paths: ['src/**'] }, { name: 'b', paths: ['src/x/**'] }] }, { by: 'human' }), (error) => error.code === 'E_USAGE_AREA' && /overlaps/.test(error.message))
  assert.equal(loadAreas(ctx).revision, 2, 'a refused record writes nothing')
  writeFileSync(ctx.paths.areas(), JSON.stringify({ ...loadAreas(ctx), shared: [] }))
  assert.equal(ctx.integrity.verify().ok, false, 'areas.json edited outside ratchet')
})

test('a new task in an area: under on/warn an empty scope takes the area and task.area is journaled; off changes nothing', async () => {
  const task = (id, extra) => ({ id, title: id, goal: 'g', check: { cmd: 'false' }, ...extra })
  for (const enforce of ['off', 'warn', 'on']) {
    const project = await makeProject({ config: { areas: { enforce } } })
    setAreas(project.ctx, THREE, { by: 'human' })
    const empty = createTask(project.ctx, task('T1', { area: 'site' })).task
    const outside = createTask(project.ctx, task('T2', { area: 'lib', scope: ['src/cli/x.js'] })).task
    const none = createTask(project.ctx, task('T3', {})).task
    assert.deepEqual(empty.scope, enforce === 'off' ? [] : ['site/**'], enforce)
    assert.equal(areaOfTask(none), null)
    const events = project.journal('task.area')
    // Under warn a task without an area is admitted, and task.area says so.
    assert.deepEqual(events.map((event) => [event.taskId, event.area, event.scopeFrom ?? null]), [['T1', 'site', enforce === 'off' ? null : 'area'], ['T2', 'lib', null], ...(enforce === 'warn' ? [['T3', null, null]] : [])], enforce)
    assert.deepEqual(events[1].problems ?? null, enforce === 'warn' ? [{ path: 'src/cli/x.js', reason: 'outside area lib' }] : null, enforce)
    if (enforce === 'warn') assert.deepEqual(events[2].problems, [{ path: '', reason: 'names no area' }])
    assert.ok(outside.scope.includes('src/cli/x.js'))
  }
})

async function cli(repo, args) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', repo.dir], {
    env: cleanEnv({ XDG_CACHE_HOME: repo.cache }),
    cwd: repo.dir,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
  })
  let value
  try {
    value = JSON.parse(stdout)
  } catch {
    value = undefined
  }
  return { code, stdout, stderr, value }
}

test('criterion 2 and the surface: capability areas; area set|list|show; task add --area refused outside its area under on, with the paths', async () => {
  assert.ok(CAPABILITIES.includes('areas'))
  const repo = Object.assign(makeRepo({ files: {} }), { cache: tmp('ratchet-cache-') })
  repo.write('README.md', '# A project\n')
  repo.write('src/lib/a.js', 'export const a = 1\n')
  repo.commit('start')
  assert.equal((await cli(repo, ['init', '--json'])).code, 0)
  const none = await cli(repo, ['area', 'list', '--json'])
  assert.deepEqual(none.value, { revision: 0, enforce: 'off', areas: [], shared: [] })
  const file = join(tmp('ratchet-areas-'), 'areas.json')
  writeFileSync(file, JSON.stringify(THREE))
  const set = await cli(repo, ['area', 'set', '--file', file, '--json'])
  assert.equal(set.code, 0, set.stderr)
  assert.deepEqual([set.value.revision, set.value.areas, set.value.outside], [1, ['lib', 'cli', 'site'], []])
  assert.equal((await cli(repo, ['config', 'set', 'areas.enforce', 'on', '--json'])).code, 0)
  const out = await cli(repo, ['task', 'add', '--title', 'x', '--goal', 'g', '--check', 'test -f src/lib/b.js', '--area', 'lib', '--scope', 'src/lib/b.js', '--scope', 'src/cli/main.js', '--json'])
  assert.equal(out.value.tasks[0].admitted, false, out.stdout)
  assert.match(out.value.tasks[0].detail, /scope: src\/cli\/main\.js is outside area lib/)
  const noArea = await cli(repo, ['task', 'add', '--title', 'y', '--goal', 'g', '--check', 'test -f src/lib/c.js', '--scope', 'src/lib/c.js', '--json'])
  assert.match(noArea.value.tasks[0].detail, /area: the task names no area/)
  const ok = await cli(repo, ['task', 'add', '--title', 'z', '--goal', 'g', '--check', 'test -f src/lib/d.js', '--area', 'lib', '--unprotected', '--json'])
  assert.equal(ok.value.tasks[0].admitted, true, ok.stdout)
  const list = await cli(repo, ['area', 'list', '--json'])
  assert.deepEqual(list.value.areas.map((area) => [area.name, area.ready, area.open]), [['lib', 1, 1], ['cli', 0, 0], ['site', 0, 0]])
  const show = await cli(repo, ['area', 'show', 'lib', '--json'])
  assert.deepEqual(show.value.tasks.map((task) => task.status), ['rejected', 'ready'], 'the refused task is in its area too')
  assert.equal((await cli(repo, ['area', 'show', 'web', '--json'])).code, 3)
  // task edit --area moves a task; a move that leaves it outside is refused under on.
  const id = ok.value.tasks[0].taskId
  const moved = await cli(repo, ['task', 'edit', id, '--area', 'cli', '--json'])
  assert.notEqual(moved.code, 0, 'its scope (the paths of lib) is outside cli')
  // a task with an empty scope moved into an area takes the area's paths.
  const loose = await cli(repo, ['task', 'add', '--title', 'w', '--goal', 'g', '--check', 'test -f site/w.html', '--area', SHARED, '--unprotected', '--json'])
  assert.equal(loose.value.tasks[0].admitted, true, loose.stdout)
  const placed = await cli(repo, ['task', 'edit', loose.value.tasks[0].taskId, '--area', 'site', '--json'])
  assert.equal(placed.code, 0, placed.stderr)
  assert.deepEqual(placed.value.task === undefined ? null : placed.value.fields.sort(), ['area', 'scope'])
  const shared = await cli(repo, ['task', 'edit', id, '--area', SHARED, '--json'])
  assert.equal(shared.code, 0, shared.stderr)
  assert.deepEqual(shared.value.fields, ['area'])
})

test('the supervisor\'s own roles get the area their scope lies in; a profile that needs a scope gets the area\'s', async () => {
  const project = await makeProject({ config: { areas: { enforce: 'on' } } })
  setAreas(project.ctx, THREE, { by: 'human' })
  const task = (id, extra) => ({ id, title: id, goal: 'g', check: { cmd: 'false' }, ...extra })
  assert.equal(areaOfScope(loadAreas(project.ctx), ['src/lib/a.js', 'test/lib/a.test.js']), 'lib')
  assert.equal(areaOfScope(loadAreas(project.ctx), ['src/lib/a.js', 'site/x.html']), SHARED, 'a scope across two areas')
  assert.equal(areaOfScope(loadAreas(project.ctx), []), SHARED)
  const steward = createTask(project.ctx, task('S1', { scope: ['src/lib/a.js'] }), { origin: 'steward' }).task
  const verifier = createTask(project.ctx, task('V1', { scope: ['site/**', 'src/cli/x.js'] }), { origin: 'verifier' }).task
  const human = createTask(project.ctx, task('H1', { scope: ['src/lib/b.js'] }), { origin: 'human' }).task
  assert.deepEqual([steward.area, verifier.area, human.area], ['lib', SHARED, undefined], 'a person and the planner name theirs')
  assert.equal(project.journal('task.area').find((event) => event.taskId === 'S1').inferred, true)
  const tests = createTask(project.ctx, task('TS', { area: 'lib', profile: 'test-steward' }), { origin: 'human' })
  assert.deepEqual(tests.task.scope, ['src/lib/**', 'test/lib/**'])
  assert.deepEqual(tests.problems.filter((p) => p.path === 'scope'), [], 'the scope is the area\'s before the record is checked')
})
