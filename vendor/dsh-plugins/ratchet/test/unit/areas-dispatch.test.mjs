/**
 * FL-3, dispatch by area (FLOW.md F3.4): at most one try per area, a shared task alone, areas in place of the
 * disjoint-scope rule for a batch, the wait reasons. Scripted agents that take a moment, so tries overlap when
 * the scheduler lets them. The brief's acceptance criteria are marked "criterion n".
 */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { SHARED, areaWait, dispatchWaits, reachOf, setAreas } from '../../src/areas.mjs'
import { selectBatch } from '../../src/ledger.mjs'
import { cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

const DIR = { a: 'lib', b: 'cli', c: 'site' }
const FILES = Object.fromEntries([...['a1', 'a2', 'b1', 'b2', 'c1', 'c2'].map((id) => [`${DIR[id[0]]}/${id}.txt`, 'broken\n']), ['test/keep.txt', 'kept\n'], ['README.md', 'readme\n']])
const AREAS = {
  areas: [{ name: 'lib', paths: ['lib/**'] }, { name: 'cli', paths: ['cli/**'] }, { name: 'site', paths: ['site/**'] }],
  shared: ['README.md'],
}
/** A worker that takes a moment, then fixes its own file. */
const WORKER = "await sleep(700)\nwrite({ a: 'lib', b: 'cli', c: 'site' }[TASK_ID[0]] + '/' + TASK_ID + '.txt', 'fixed\\n')"
const task = (id, extra = {}) => ({ id, priority: Number(id.slice(1)) * 10 + 'abc'.indexOf(id[0]), check: { cmd: `grep -qx fixed ${DIR[id[0]]}/${id}.txt`, timeoutSec: 30 }, ...extra })

/** The most tries in flight at once, from the journal (attempt.start to attempt.end). */
function widest(project) {
  const marks = project.journal().filter((event) => event.type === 'attempt.start' || event.type === 'attempt.end')
  let now = 0
  let most = 0
  const live = new Map()
  for (const event of marks) {
    if (event.type === 'attempt.start') live.set(event.taskId, true)
    else live.delete(event.taskId)
    now = live.size
    most = Math.max(most, now)
  }
  return most
}

/** For each pair of tasks whose tries overlapped, the two ids. */
function overlaps(project) {
  const marks = project.journal().filter((event) => event.type === 'attempt.start' || event.type === 'attempt.end')
  const live = new Set()
  const pairs = new Set()
  for (const event of marks) {
    if (event.type === 'attempt.start') {
      for (const other of live) pairs.add([other, event.taskId].sort().join('+'))
      live.add(event.taskId)
    } else live.delete(event.taskId)
  }
  return pairs
}

async function project(config) {
  return startProject({ files: FILES, agents: { w: WORKER }, config: { tick: { maxAttempts: 12, maxSeconds: 600 }, ...config } })
}

test('criterion 1: three areas, six tasks: three tries at once, all six integrated, no conflict; the same tasks with overlapping scopes and no areas run one at a time', async () => {
  const wide = await project({ parallel: { max: 3 }, areas: { enforce: 'on' } })
  setAreas(wide.ctx, AREAS, { by: 'human' })
  for (const id of ['a1', 'a2', 'b1', 'b2', 'c1', 'c2']) await wide.addTask(task(id, { area: DIR[id[0]] }))
  assert.equal(await wide.tick(), 0, wide.logs.join('\n'))
  assert.deepEqual(['a1', 'a2', 'b1', 'b2', 'c1', 'c2'].map((id) => wide.task(id).status), Array(6).fill('accepted'))
  assert.equal(widest(wide), 3, 'one try per area, three areas')
  assert.equal(wide.events('attempt.end').filter((event) => event.outcome === 'integration-conflict').length, 0)
  for (const pair of overlaps(wide)) assert.notEqual(pair[0], pair.split('+')[1][0], `two tries of one area overlapped: ${pair}`)

  // Today's behaviour: the same six tasks, each allowed to edit anything under the three folders, no areas.
  const narrow = await project({ parallel: { max: 3 } })
  for (const id of ['a1', 'a2', 'b1', 'b2', 'c1', 'c2']) await narrow.addTask(task(id, { scope: ['lib/**', 'cli/**', 'site/**'] }))
  assert.equal(await narrow.tick(), 0, narrow.logs.join('\n'))
  assert.equal(widest(narrow), 1, 'overlapping scopes: one at a time')
  assert.deepEqual(['a1', 'a2', 'b1', 'b2', 'c1', 'c2'].map((id) => narrow.task(id).status), Array(6).fill('accepted'))
})

test('criterion 3: with the pipeline, two tasks of one area never run at once, and a shared task runs alone', async () => {
  const p = await project({ parallel: { max: 3, pipeline: true, inFlight: 4 }, areas: { enforce: 'on' } })
  setAreas(p.ctx, AREAS, { by: 'human' })
  await p.addTask(task('a1', { area: 'lib' }))
  await p.addTask(task('a2', { area: 'lib' }))
  await p.addTask(task('b1', { area: 'cli' }))
  await p.addTask(task('c1', { area: SHARED, scope: ['site/c1.txt', 'README.md'] }))
  await p.addTask(task('c2', { area: 'site' }))
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.deepEqual(['a1', 'a2', 'b1', 'c1', 'c2'].map((id) => p.task(id).status), Array(5).fill('accepted'))
  const pairs = overlaps(p)
  assert.ok(!pairs.has('a1+a2'), 'two tries of lib overlapped')
  assert.ok(![...pairs].some((pair) => pair.includes('c1')), `the shared task overlapped another: ${[...pairs].join(', ')}`)
  assert.ok(pairs.has('a1+b1') || pairs.has('a2+b1'), `lib and cli ran side by side: ${[...pairs].join(', ')}`)
})

test('criterion 3 without the pipeline: two tasks of one area with disjoint files are not batched together (the scope rule alone would)', async () => {
  const p = await project({ parallel: { max: 3 }, areas: { enforce: 'on' } })
  setAreas(p.ctx, AREAS, { by: 'human' })
  await p.addTask(task('a1', { area: 'lib', scope: ['lib/a1.txt'] }))
  await p.addTask(task('a2', { area: 'lib', scope: ['lib/a2.txt'] }))
  await p.addTask(task('b1', { area: 'cli', scope: ['cli/b1.txt'] }))
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.deepEqual(['a1', 'a2', 'b1'].map((id) => p.task(id).status), Array(3).fill('accepted'))
  const pairs = overlaps(p)
  assert.ok(!pairs.has('a1+a2'), 'two tries of lib were batched together')
  assert.ok(pairs.has('a1+b1'), `lib and cli were batched together: ${[...pairs].join(', ')}`)
})

test('criterion 6: the steward with width: while the builders\' area is busy, a maintenance task in a free area takes the slot that would be empty', async () => {
  const p = await project({ parallel: { max: 3, pipeline: true, inFlight: 3 }, areas: { enforce: 'on' }, stewardship: { maxShare: 0 }, project: { protected: ['test/**'], regression: { cmd: 'true' } } })
  setAreas(p.ctx, AREAS, { by: 'human' })
  await p.addTask(task('a1', { area: 'lib' }))
  await p.addTask(task('a2', { area: 'lib' }))
  await p.addTask(task('b1', { area: 'cli', profile: 'refactorer', priority: 999 }))
  assert.equal(await p.tick(), 0, p.logs.join('\n'))
  assert.deepEqual(['a1', 'a2', 'b1'].map((id) => p.task(id).status), Array(3).fill('accepted'))
  const pairs = overlaps(p)
  // maxShare 0: maintenance never goes before a builder that can start; it starts beside a1 because a2,
  // the only other builder, cannot (its area is busy), so the slot would otherwise be empty.
  assert.ok(pairs.has('a1+b1'), `the maintenance task ran beside a1: ${[...pairs].join(', ')}`)
  assert.ok(!pairs.has('a1+a2'))
})

test('criterion 5 (the rule): with areas off nothing changes: selectBatch is the disjoint-scope rule, areaWait says nothing', () => {
  const ctx = { config: { areas: { enforce: 'off' } } }
  const tasks = [{ id: 'x', scope: ['a/**'], deps: [] }, { id: 'y', scope: ['a/b/**'], deps: [] }, { id: 'z', scope: ['c/**'], deps: [] }]
  assert.deepEqual(selectBatch(tasks, { max: 3 }).map((t) => t.id), ['x', 'z'])
  assert.equal(areaWait(ctx, null, tasks[0], tasks), null)
  assert.deepEqual(dispatchWaits(ctx, tasks, tasks), [])
})

test('a glob without a literal prefix reaches every area; under warn a task outside its area holds the areas its paths reach', () => {
  const record = { ...AREAS, areas: AREAS.areas.map((area) => ({ note: '', ...area })), revision: 1 }
  assert.deepEqual([...reachOf(record, { area: 'lib', scope: ['lib/x.txt'] })], ['lib'])
  assert.deepEqual([...reachOf(record, { area: 'lib', scope: ['**/*.css'] })].sort(), ['cli', 'lib', 'site'])
  assert.deepEqual([...reachOf(record, { area: 'lib', scope: ['lib/x.txt', 'cli/y.txt'] })].sort(), ['cli', 'lib'])
  assert.deepEqual([...reachOf(record, { scope: ['site/**'] })], ['site'], 'a task without an area reaches the areas of its scope')
  const warn = { config: { areas: { enforce: 'warn' }, parallel: { max: 3, pipeline: false, inFlight: 3, serializePaths: [] } } }
  const running = [{ id: 'B', area: 'cli', scope: ['cli/**'], status: 'running', deps: [] }]
  assert.deepEqual(areaWait(warn, record, { id: 'A', area: 'lib', scope: ['lib/x.txt', 'cli/y.txt'] }, running), { reason: 'area', area: 'cli', by: 'B', detail: null })
  assert.equal(areaWait(warn, record, { id: 'A', area: 'lib', scope: ['lib/x.txt'] }, running), null)
  assert.equal(areaWait(warn, record, { id: 'S', area: SHARED, scope: [] }, running).reason, 'shared')
  assert.equal(areaWait(warn, record, { id: 'R', area: 'site', scope: ['site/**', 'README.md'] }, [{ id: 'Q', area: 'lib', scope: ['lib/**', 'README.md'] }]).detail, 'README.md', 'a shared path is held by one try at a time')
  // waits: each eligible task that did not start, and why.
  const on = { config: { ...warn.config, areas: { enforce: 'on' } }, paths: { areas: () => '/nonexistent/areas.json' } }
  const ready = [{ id: 'A2', area: 'cli', scope: ['cli/z.txt'], status: 'ready', deps: [] }, { id: 'N', scope: ['lib/n.txt'], status: 'ready', deps: [] }]
  const waits = dispatchWaits({ ...on, paths: { areas: () => '/nonexistent' } }, [...running, ...ready], ready)
  assert.deepEqual(waits.map((wait) => [wait.taskId, wait.reason]), [['A2', 'no-area'], ['N', 'no-area']], 'without a record, under on, nothing can be admitted to an area')
})

test('the wait reasons with a record: area, shared, no-area, slot', async () => {
  const p = await project({ parallel: { max: 1 }, areas: { enforce: 'on' } })
  setAreas(p.ctx, AREAS, { by: 'human' })
  const running = { id: 'R', area: 'lib', scope: ['lib/**'], status: 'running', deps: [] }
  const ready = [
    { id: 'L', area: 'lib', scope: ['lib/a2.txt'], status: 'ready', deps: [] },
    { id: 'C', area: 'cli', scope: ['cli/b1.txt'], status: 'ready', deps: [] },
    { id: 'X', scope: ['cli/b2.txt'], status: 'ready', deps: [] },
  ]
  const waits = dispatchWaits(p.ctx, [running, ...ready], ready)
  assert.deepEqual(waits.map((wait) => [wait.taskId, wait.reason, wait.by]), [['L', 'area', 'R'], ['C', 'slot', null], ['X', 'no-area', null]])
})

// Review of step 3 (G1, G2, G3, G7, the steward): two tries that may edit the same path never run at
// once, in either loop, whatever the areas say.
const PROBE = {
  areas: [{ name: 'lib', paths: ['src/lib/**'], note: '' }, { name: 'site', paths: ['site/**'], note: '' }],
  shared: ['package.json', 'config/**'],
  revision: 1,
}
const t = (id, extra) => ({ id, deps: [], scope: [], ...extra })
const CASES = [
  ['G1: an area task with an empty scope', t('a', { area: 'lib' }), t('b', { area: 'site', scope: ['site/**'] })],
  ['G2: a path no area claims, named by two tasks', t('a', { area: 'lib', scope: ['src/lib/**', 'docs/**'] }), t('b', { area: 'site', scope: ['site/**', 'docs/guide.md'] })],
  ['G3: a shared glob and a path it matches', t('a', { area: 'lib', scope: ['src/lib/**', 'config/**'] }), t('b', { area: 'site', scope: ['site/**', 'config/app.json'] })],
  ['a shared path named by both', t('a', { area: 'lib', scope: ['src/lib/**', 'package.json'] }), t('b', { area: 'site', scope: ['site/**', 'package.json'] })],
  ['G7: two areas that do not exist, one scope', t('a', { area: 'ghost1', scope: ['docs/**'] }), t('b', { area: 'ghost2', scope: ['docs/**'] })],
  ['a steward task with no area in an area', t('a', { area: 'lib', scope: ['src/lib/**'] }), t('b', { scope: ['src/lib/**'], profile: 'refactorer' })],
  ['a shared task', t('a', { area: 'lib', scope: ['src/lib/**'] }), t('b', { area: SHARED, scope: ['site/x.txt'] })],
]
for (const enforce of ['warn', 'on']) {
  const ctx = { config: { areas: { enforce } } }
  for (const [name, a, b] of CASES) {
    test(`${enforce}: ${name}: not batched together, and not started beside each other`, () => {
      const wait = (task, batch) => areaWait(ctx, PROBE, task, batch)
      assert.deepEqual(selectBatch([a, b], { max: 3, wait }).map((task) => task.id), ['a'], 'the serial loop batches them together')
      if (enforce === 'warn' || !/ghost|steward/.test(name)) assert.notEqual(areaWait(ctx, PROBE, b, [a]), null, 'the pipeline starts b beside a')
    })
  }
}

test('two tasks in two areas, each inside its own, still batch together (the overlap rule costs them nothing)', () => {
  const ctx = { config: { areas: { enforce: 'on' } } }
  const wait = (task, batch) => areaWait(ctx, PROBE, task, batch)
  const a = t('a', { area: 'lib', scope: ['src/lib/**', 'package.json'] })
  const b = t('b', { area: 'site', scope: ['site/**'] })
  assert.deepEqual(selectBatch([a, b], { max: 3, wait }).map((task) => task.id), ['a', 'b'])
  assert.equal(areaWait(ctx, PROBE, b, [a]), null)
})
