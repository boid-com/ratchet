/**
 * Whether a running worker reads a message at its next step (`runningPreset`, the composer's "live"), decided as
 * Ratchet's `task tell` decides it (DESIGN §11.5): the worker `activity.json` names, with its I/O directory, on
 * the try the task's lease is on, and its inbox there. The live view's activities are not enough: while a try
 * is set up, before `activity.json` names its worker, the view stands a worker in for the leased task (seen in a
 * probe on a real sandbox for about 40 ms at every try's start, longer under load). A message sent then was not
 * live for Ratchet and the test that waited for its delivery timed out
 * (`var/night/issues/lane-d-d6-2-timed-out-once-under-load.md`).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Activity, Project, ProjectView, TaskView } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { createProjectFiles } from '../src/fs/readonly.ts'
import { runningPreset } from '../src/guidance/facts.ts'
import type { LiveIndex, ProjectContext } from '../src/module.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** What the live view shows for a leased task before `activity.json` names its worker (`activitiesOf`). */
const STAND_IN: Activity = {
  id: '1-worker-B-1',
  kind: 'worker',
  taskId: 'B',
  attempt: 1,
  runner: 'claudeCode',
  where: null,
  startedAt: null,
  detail: 'B',
  runnerKind: null,
  limitSeconds: null,
  toolCallBudget: null,
}

async function project(lease: { attempt: number } | null) {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-live-now-'))
  dirs.push(dir)
  const stateDir = join(dir, 'state')
  const io = join(dir, 'work', 'io-B-1')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(io, { recursive: true })
  writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ runners: { claudeCode: { preset: 'claude' } } }))
  const index = {
    view: () => ({ activities: [STAND_IN] }) as unknown as ProjectView,
    task: (id: string) =>
      id === 'B' ? ({ task: { id: 'B', status: 'running', lease } } as unknown as TaskView) : null,
  } as unknown as LiveIndex
  const context: ProjectContext = {
    project: { id: 'p', stateDir } as Project,
    mode: 'operate',
    files: await createProjectFiles([stateDir, join(dir, 'work')]),
    index,
  }
  const activity = (entries: unknown[]) =>
    writeFileSync(join(stateDir, 'activity.json'), JSON.stringify({ pid: 1, tick: 1, activities: entries }))
  return { context, io, activity }
}

const worker = (io: string, attempt = 1) => ({
  id: 'a3',
  kind: 'worker',
  taskId: 'B',
  attempt,
  runner: 'claudeCode',
  io,
})

describe('a running worker reads a message at its next step only when Ratchet would give it one (DESIGN §11.5)', () => {
  it('not while the try is set up: the view’s stand-in worker is not enough', async () => {
    const { context, activity } = await project({ attempt: 1 })
    expect(await runningPreset(context, 'B')).toBeNull()
    activity([{ id: 'a2', kind: 'check', taskId: 'B', attempt: 1, runner: null }])
    expect(await runningPreset(context, 'B')).toBeNull()
  })

  it('once activity.json names the worker of the leased try, with its inbox there', async () => {
    const { context, io, activity } = await project({ attempt: 1 })
    activity([worker(io)])
    expect(await runningPreset(context, 'B'), 'no inbox yet').toBeNull()
    mkdirSync(join(io, 'inbox'))
    expect(await runningPreset(context, 'B')).toBe('claude')
  })

  it('not for another try than the lease’s, nor for a task that is not leased', async () => {
    const { context, io, activity } = await project({ attempt: 2 })
    mkdirSync(join(io, 'inbox'))
    activity([worker(io, 1)])
    expect(await runningPreset(context, 'B')).toBeNull()
    const idle = await project(null)
    mkdirSync(join(idle.io, 'inbox'))
    idle.activity([worker(idle.io)])
    expect(await runningPreset(idle.context, 'B')).toBeNull()
  })
})
