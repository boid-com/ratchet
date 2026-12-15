/**
 * Unit tests for the supervisor's side of the scope guard (docs/QUALITY.md section Q9): what it writes
 * into the plugin's task file, the worker's environment and the brief.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { SCRATCH_LINE, WRITE_GUARD_LINE, pluginTaskFile, renderBrief, taskView, workerBrief } from '../../src/brief.mjs'
import { DEFAULTS } from '../../src/config.mjs'
import { createIo, roleEnvironment, scratchDirOf } from '../../src/runners.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

const TASK = { id: 'T0001', title: 't', goal: 'g', acceptance: [], check: { cmd: 'true', timeoutSec: 60 }, extraChecks: [], protected: [], scope: ['src/**'], contract: { files: [] } }
const guarded = { ...DEFAULTS, plugin: { ...DEFAULTS.plugin, scopeGuard: true } }
const file = (config, extra = {}) => pluginTaskFile({ config, task: TASK, attempt: 1, cwd: '/w', reportFile: '/io/report.json', ...extra })

test('off by default: the task file carries no scope and no scratch directory', () => {
  assert.equal(DEFAULTS.plugin.scopeGuard, false)
  assert.deepEqual([file(DEFAULTS).scope, file(DEFAULTS).scratchDir], [[], ''])
  assert.deepEqual(file(DEFAULTS, { scratchDir: '/io/scratch' }).scope, [], 'the scope is the guard\'s switch')
})

test('with the scope guard the task file carries the task\'s scope and the scratch directory', () => {
  const written = file(guarded, { scratchDir: '/io/scratch' })
  assert.deepEqual(written.scope, ['src/**'])
  assert.equal(written.scratchDir, '/io/scratch')
  assert.deepEqual(pluginTaskFile({ config: guarded, task: { ...TASK, scope: [] }, attempt: 1, cwd: '/w', reportFile: '/r' }).scope, [], 'a task without a scope has nothing to guard')
})

test('the brief names the scratch directory only when the run has one, and is otherwise unchanged', () => {
  const input = { goal: 'GOAL', decisions: '', commands: { setup: '', regression: '' } }
  const plain = renderBrief({ ...input, task: taskView(TASK) })
  const withScratch = renderBrief({ ...input, task: taskView(TASK, { scratch: true }) })
  assert.equal(plain.includes('RATCHET_SCRATCH'), false)
  assert.ok(withScratch.includes(`Scope (change only files matching these): src/**\n${SCRATCH_LINE}`))
  assert.equal(withScratch.replace(`${SCRATCH_LINE}\n`, ''), plain)
  assert.equal(Object.hasOwn(taskView(TASK), 'scratch'), false)
})

test('the brief promises a refused write only to a worker whose runner loads the plugin', () => {
  const input = { goal: 'GOAL', decisions: '', commands: { setup: '', regression: '' } }
  const unguarded = renderBrief({ ...input, task: taskView(TASK, { scratch: true }) })
  const guardedBrief = renderBrief({ ...input, task: taskView(TASK, { scratch: true, writeGuard: true }) })
  assert.equal(unguarded.includes('refused'), false, 'no plugin (a Claude or command runner): nothing refuses the write')
  assert.ok(guardedBrief.includes(`${SCRATCH_LINE} ${WRITE_GUARD_LINE}\n`))
  assert.equal(guardedBrief.replace(` ${WRITE_GUARD_LINE}`, ''), unguarded)
  assert.equal(Object.hasOwn(taskView(TASK, { writeGuard: true }), 'writeGuard'), false, 'without a scratch directory the guard is off')
})

test('the worker environment names the scratch directory with the scope guard, and only for a worker', async () => {
  const project = await makeProject()
  const runner = { preset: 'command', env: {}, argv: ['true'], format: 'text' }
  const on = Object.freeze({ ...project.ctx, config: { ...project.ctx.config, plugin: { ...project.ctx.config.plugin, scopeGuard: true } } })
  const io = createIo(on, { role: 'worker', taskId: 'T0001', attempt: 1 })
  const env = roleEnvironment(on, { runner, role: 'worker', cwd: '/w', io, taskId: 'T0001', attempt: 1 })
  assert.equal(env.RATCHET_SCRATCH, join(io.dir, 'scratch'))
  assert.equal(scratchDirOf(io), join(io.dir, 'scratch'))
  assert.equal(existsSync(scratchDirOf(io)), false, 'createIo makes only the directory and out/; the attempt makes the scratch directory')

  const off = roleEnvironment(project.ctx, { runner, role: 'worker', cwd: '/w', io, taskId: 'T0001', attempt: 1 })
  assert.equal(Object.hasOwn(off, 'RATCHET_SCRATCH'), false)
  const planner = createIo(on, { role: 'planner' })
  assert.equal(Object.hasOwn(roleEnvironment(on, { runner, role: 'planner', cwd: '/w', io: planner }), 'RATCHET_SCRATCH'), false)
})

test('workerBrief passes the scratch line through in both layouts', async () => {
  const project = await makeProject()
  const task = project.task({ id: 'A', scope: ['src/**'] })
  assert.equal(workerBrief(project.ctx, { task }).includes(SCRATCH_LINE), false)
  assert.ok(workerBrief(project.ctx, { task, scratch: true }).includes(SCRATCH_LINE))
  const focused = Object.freeze({ ...project.ctx, config: { ...project.ctx.config, brief: { ...project.ctx.config.brief, layout: 'focused' } } })
  assert.ok(workerBrief(focused, { task, scratch: true }).includes(SCRATCH_LINE))
  assert.equal(workerBrief(focused, { task, scratch: true }).includes(WRITE_GUARD_LINE), false)
  assert.ok(workerBrief(focused, { task, scratch: true, writeGuard: true }).includes(`${SCRATCH_LINE} ${WRITE_GUARD_LINE}`))
  assert.ok(workerBrief(project.ctx, { task, scratch: true, writeGuard: true }).includes(`${SCRATCH_LINE} ${WRITE_GUARD_LINE}`))
})
