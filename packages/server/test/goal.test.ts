/**
 * The project's goal on Steer (CORE-5, follow-up item 2): the snapshot shows the goal as Ratchet holds it; a
 * change is one catalogue `goal.set` that runs `goal set --file --approve` on the real vendored Ratchet and
 * writes exactly the text sent; a change made from a goal that changed since is refused as stale; an
 * observe-only project is never changed.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type ActionSpec, type Project, type SteerSnapshot, SteerSnapshotSchema } from '@ratchet-ui/shared'
import * as v from 'valibot'
import { afterEach, describe, expect, it } from 'vitest'
import type { Sandbox } from '../../../tools/sandbox/index.ts'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import { startServer } from '../src/app.ts'
import { commandsModule } from '../src/commands/module.ts'
import { readGoal } from '../src/directives/goal.ts'
import { directivesModule } from '../src/directives/module.ts'
import { openLiveProject } from '../src/live/project.ts'
import { projectId } from '../src/ratchet/paths.ts'
import { WRITE } from './support/ui.ts'

const sandbox = useSandboxes()
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

type Commands = { commands: { action: string; state: string; result: { code: string; message: string } | null }[] }

async function steerServer(s: Sandbox, mode: Project['mode']) {
  const project: Project = {
    id: projectId(s.repo, s.stateDir),
    name: 'goal',
    repo: s.repo,
    stateDir: s.stateDir,
    workRoot: null,
    mode,
    ratchet: { cli: null, schedule: null },
    scheduleUnit: null,
    addedAt: '2026-11-19T00:00:00.000Z',
  }
  const live = await openLiveProject(project, { debounceMs: 20, reconcileMs: 250 })
  const db = new DatabaseSync(':memory:')
  const server = await startServer({
    port: 0,
    user: 'tester',
    db,
    modules: [commandsModule({ dataDir: join(s.root, 'ui-data') }), directivesModule()],
    projects: { get: (id) => (id === project.id ? live.context : null), list: () => [live.context] },
  })
  cleanups.push(async () => {
    await server.close()
    live.close()
    db.close()
  })
  const api = `${server.url}/api/projects/${project.id}`
  return {
    snapshot: async () => {
      const response = await fetch(`${api}/directives`)
      expect(response.status).toBe(200)
      return v.parse(SteerSnapshotSchema, await response.json()) as SteerSnapshot
    },
    commands: async () => (await (await fetch(`${api}/commands`)).json()) as Commands,
    actions: async () => (await (await fetch(`${api}/actions`)).json()) as { actions: ActionSpec[] },
    setGoal: (text: string, seen: string) =>
      fetch(`${api}/commands`, {
        method: 'POST',
        headers: WRITE,
        body: JSON.stringify({ action: 'goal.set', params: { text }, seen: { 'goal:goal': seen } }),
      }),
  }
}

async function eventually<T>(read: () => Promise<T>, ok: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 25_000
  for (;;) {
    const value = await read()
    if (ok(value)) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 400)}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const finished = (value: Commands) =>
  value.commands.length > 0 && value.commands.every((c) => c.state === 'done' || c.state === 'failed')

describe('the goal on Steer (CORE-5, follow-up item 2)', () => {
  it('shows the goal as Ratchet holds it; a change is one goal set --approve that writes exactly the text sent', async () => {
    const s = await sandbox()
    const ui = await steerServer(s, 'operate')
    const goalFile = join(s.stateDir, 'GOAL.md')
    const before = await ui.snapshot()
    const original = readFileSync(goalFile, 'utf8')
    expect(before.goal).toEqual({
      approved: { text: original, approvedAt: expect.any(String) },
      pending: null,
      limit: 4000,
      revision: sha256(original),
    })
    const spec = (await ui.actions()).actions.find((action) => action.name === 'goal.set')
    expect(spec).toMatchObject({ available: true, confirm: true })
    expect(spec?.consequence).toContain('Replaces the project’s goal and approves it.')

    // Leading and trailing blank lines are kept: the goal written is the one whose difference the user read.
    const text = '\n# Goal\n\nSmall list functions: add, multiply, mean.\n\n'
    const seen = s.journal().length // the sandbox approved its own goal when it was made
    expect((await ui.setGoal(text, before.goal.revision)).status).toBe(202)
    const done = await eventually(ui.commands, finished, 'the goal change')
    expect(done.commands.map((c) => [c.action, c.state])).toEqual([['goal.set', 'done']])
    expect(readFileSync(goalFile, 'utf8')).toBe(text)
    const lock = JSON.parse(readFileSync(join(s.stateDir, 'goal.lock.json'), 'utf8')) as { sha256: string }
    expect(lock.sha256).toBe(sha256(text))
    const actions = s
      .journal()
      .slice(seen)
      .filter((e) => e.type === 'human.action' && String(e.action).startsWith('goal.'))
    expect(actions.map((e) => [e.action, e.by])).toEqual([
      ['goal.set', 'ui:tester'],
      ['goal.approve', 'ui:tester'],
    ])
    expect(actions[0]).toMatchObject({ approve: true, chars: text.length })

    const after = await eventually(ui.snapshot, (value) => value.goal.approved?.text === text, 'the new goal')
    expect(after.goal).toMatchObject({ pending: null, revision: sha256(text) })
  }, 60_000)

  it('a change made from a goal that changed since is refused as stale; a text nobody approved shows as pending', async () => {
    const s = await sandbox()
    const ui = await steerServer(s, 'operate')
    const before = await ui.snapshot()
    const approved = before.goal.approved?.text
    // Someone else writes another goal without approving it: work goes on under the approved one.
    const theirs = '# Goal\n\nTheir goal, not approved.\n'
    const file = join(s.root, 'theirs.md')
    writeFileSync(file, theirs)
    expect(s.ratchet(['goal', 'set', '--file', file]).code).toBe(0)
    const after = await eventually(ui.snapshot, (value) => value.goal.pending !== null, 'the pending goal')
    expect(after.goal).toMatchObject({ approved: { text: approved }, pending: { text: theirs } })
    expect(after.goal.revision).not.toBe(before.goal.revision)

    expect((await ui.setGoal('# Goal\n\nMine.\n', before.goal.revision)).status).toBe(202)
    const refused = await eventually(ui.commands, finished, 'the stale change to be refused')
    expect(refused.commands[0]).toMatchObject({
      state: 'failed',
      result: { code: 'stale', message: 'the goal changed after you saw it; look again before you repeat this' },
    })
    expect(readFileSync(join(s.stateDir, 'GOAL.md'), 'utf8')).toBe(theirs)

    // Sent from what the page shows now, it goes through and the pending text is gone.
    expect((await ui.setGoal('# Goal\n\nMine.\n', after.goal.revision)).status).toBe(202)
    await eventually(ui.commands, (value) => value.commands.some((c) => c.state === 'done'), 'the fresh change')
    const now = await eventually(ui.snapshot, (value) => value.goal.pending === null, 'the approved change')
    expect(now.goal.approved?.text).toBe('# Goal\n\nMine.\n')
  }, 60_000)

  it('refuses a goal that names the state directory before anything runs, and never changes an observe-only project', async () => {
    const s = await sandbox()
    const seen = s.journal().length
    const operated = await steerServer(s, 'operate')
    const { goal } = await operated.snapshot()
    const trespass = await operated.setGoal(`# Goal\n\nRead ${s.stateDir}/tasks first.\n`, goal.revision)
    expect(trespass.status).toBe(400)

    const observed = await steerServer(s, 'observe')
    const spec = (await observed.actions()).actions.find((action) => action.name === 'goal.set')
    expect(spec).toMatchObject({ available: false, unavailableReason: 'observe-only' })
    const response = await observed.setGoal('# Goal\n\nAnything.\n', goal.revision)
    expect(response.status).toBe(403)
    expect(readFileSync(join(s.stateDir, 'GOAL.md'), 'utf8')).toBe(goal.approved?.text)
    expect(
      s
        .journal()
        .slice(seen)
        .filter((e) => e.type === 'human.action' && String(e.action).startsWith('goal.')),
    ).toEqual([])
  }, 60_000)
})

describe('reading the goal (DESIGN §6.1 step 3)', () => {
  const lock = (text: string, approvedAt = '2026-11-19T01:00:00.000Z') =>
    JSON.stringify({ sha256: sha256(text), approvedAt })

  it('is the approved text when GOAL.md matches the lock', () => {
    expect(readGoal({ goal: '# A\n', lock: lock('# A\n'), sealed: '# A\n' }, 4000)).toEqual({
      approved: { text: '# A\n', approvedAt: '2026-11-19T01:00:00.000Z' },
      pending: null,
      limit: 4000,
      revision: sha256('# A\n'),
    })
  })

  it('keeps the approved copy and shows an edit nobody approved as pending', () => {
    expect(readGoal({ goal: '# B\n', lock: lock('# A\n'), sealed: '# A\n' }, 4000)).toMatchObject({
      approved: { text: '# A\n' },
      pending: { text: '# B\n' },
      revision: sha256('# B\n'),
    })
  })

  it('has no approved goal without a lock, or when nothing matches it', () => {
    expect(readGoal({ goal: '# B\n', lock: null, sealed: null }, 4000)).toMatchObject({
      approved: null,
      pending: { text: '# B\n' },
    })
    expect(readGoal({ goal: '# B\n', lock: lock('# A\n'), sealed: '# C\n' }, 4000)).toMatchObject({
      approved: null,
      pending: { text: '# B\n' },
    })
    expect(readGoal({ goal: null, lock: 'not json', sealed: null }, 4000)).toMatchObject({
      approved: null,
      pending: null,
      revision: sha256(''),
    })
  })
})
