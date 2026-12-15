/**
 * Directives and notes inside a real server over a live project (WP G1 = B6; PRODUCT DIR-1…4): saving goes
 * through the action catalogue and the real vendored Ratchet; every version is kept with its author, also
 * those made outside this interface; text that would get a worker killed is refused before anything runs.
 */
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  type DirectiveVersions,
  type DirectiveVersionText,
  type Project,
  type SteerSnapshot,
  SteerSnapshotSchema,
} from '@ratchet-ui/shared'
import * as v from 'valibot'
import { afterEach, describe, expect, it } from 'vitest'
import type { Sandbox } from '../../../tools/sandbox/index.ts'
import { useSandboxes, useScenarios } from '../../../tools/sandbox/vitest.ts'
import { startServer } from '../src/app.ts'
import { commandsModule } from '../src/commands/module.ts'
import { directivesModule } from '../src/directives/module.ts'
import { openLiveProject } from '../src/live/project.ts'
import { projectId } from '../src/ratchet/paths.ts'
import { copyFixture, WRITE } from './support/ui.ts'

const sandbox = useSandboxes()
const scenario = useScenarios()
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function record(repo: string, stateDir: string, mode: Project['mode']): Project {
  return {
    id: projectId(repo, stateDir),
    name: 'steer',
    repo,
    stateDir,
    workRoot: null,
    mode,
    ratchet: { cli: null, schedule: null },
    scheduleUnit: null,
    addedAt: '2026-11-19T00:00:00.000Z',
  }
}

/** The commands and directives modules over one live project, on a database that outlives the server. */
async function steerServer(project: Project, database: string, dataDir: string) {
  const live = await openLiveProject(project, { debounceMs: 20, reconcileMs: 250 })
  const db = new DatabaseSync(database)
  const server = await startServer({
    port: 0,
    user: 'tester',
    db,
    modules: [commandsModule({ dataDir }), directivesModule()],
    projects: { get: (id) => (id === project.id ? live.context : null), list: () => [live.context] },
  })
  const api = `${server.url}/api/projects/${project.id}`
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await server.close()
    live.close()
    db.close()
  }
  cleanups.push(close)
  return {
    api,
    close,
    get: async <T>(path: string): Promise<T> => {
      const response = await fetch(`${api}${path}`)
      expect(response.status, path).toBe(200)
      return (await response.json()) as T
    },
    post: (action: string, params: Record<string, unknown>) =>
      fetch(`${api}/commands`, { method: 'POST', headers: WRITE, body: JSON.stringify({ action, params }) }),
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

function operate(s: Sandbox) {
  return steerServer(record(s.repo, s.stateDir, 'operate'), join(s.root, 'ui.sqlite'), join(s.root, 'ui-data'))
}

describe('Steer: directives and notes (WP G1)', () => {
  it('G1.1 saving the decisions issues exactly one command; the new version carries the user as author', async () => {
    const s = await sandbox()
    const ui = await operate(s)
    const before = await ui.get<SteerSnapshot>('/directives')
    expect(v.safeParse(SteerSnapshotSchema, before).success).toBe(true)
    expect(before.decisions.limit).toBe(6000)
    expect(before.lessons).toMatchObject({ limit: 20000 })
    const first = await ui.get<DirectiveVersions>('/directives/decisions/versions')
    expect(first.versions.map((x) => [x.n, x.source, x.author])).toEqual([[1, 'first-seen', null]])

    const text = '# Decisions\n\n- Prefer small tasks.\n- Keep the jungle route.'
    const response = await ui.post('decisions.set', { text })
    expect(response.status).toBe(202)

    const after = await eventually(
      () => ui.get<DirectiveVersions>('/directives/decisions/versions'),
      (value) => value.versions.length === 2,
      'the saved version',
    )
    expect(after.versions[0]).toMatchObject({ n: 2, source: 'set', author: 'ui:tester', chars: text.length + 1 })
    const saved = await ui.get<DirectiveVersionText>('/directives/decisions/versions/2')
    expect(saved.text).toBe(`${text}\n`)
    const now = await ui.get<SteerSnapshot>('/directives')
    expect(now.decisions).toMatchObject({ text: `${text}\n`, chars: text.length + 1, version: 2 })

    const journal = s.journal().filter((e) => e.type === 'decisions.changed')
    expect(journal).toHaveLength(1)
    expect(journal[0]).toMatchObject({ by: 'ui:tester', change: 'set' })
    // The queue records "done" once the Ratchet process has exited and its answer is read, a moment after the
    // journal shows the change: wait for the command to finish (ruling 31), then check it exactly.
    const commands = await eventually(
      () => ui.get<{ commands: { action: string; state: string }[] }>('/commands'),
      (value) =>
        value.commands.every((c) => c.state !== 'queued' && c.state !== 'waiting-lock' && c.state !== 'running'),
      'the save command to finish',
    )
    expect(commands.commands.map((c) => [c.action, c.state])).toEqual([['decisions.set', 'done']])
  }, 60_000)

  it('G1 another operator’s change from the command line, and an answer’s ruling, become versions with their actor', async () => {
    const { sandbox: s } = await scenario('blocked-question')
    const ui = await operate(s)
    await eventually(
      () => ui.get<DirectiveVersions>('/directives/decisions/versions'),
      (value) => value.versions.length === 1,
      'history to start',
    )

    const file = join(s.root, 'decisions-by-lead.md')
    writeFileSync(file, '# Decisions\n\n- From the lead.\n')
    expect(s.ratchet(['decisions', 'set', '--file', file, '--by', 'lead']).code).toBe(0)
    const byLead = await eventually(
      () => ui.get<DirectiveVersions>('/directives/decisions/versions'),
      (value) => value.versions.length === 2,
      'the lead’s version',
    )
    expect(byLead.versions[0]).toMatchObject({ n: 2, source: 'set', author: 'lead' })

    const question = s.escalations().find((e) => e.status === 'open')
    expect(question).toBeDefined()
    const id = String(question?.id)
    expect(s.ratchet(['decide', id, 'Use the simpler layout.', '--by', 'night-operator']).code).toBe(0)
    const answered = await eventually(
      () => ui.get<DirectiveVersions>('/directives/decisions/versions'),
      (value) => value.versions.length === 3,
      'the answer’s version',
    )
    expect(answered.versions[0]).toMatchObject({ n: 3, source: 'answer', questionId: id, author: 'night-operator' })
    const text = await ui.get<DirectiveVersionText>('/directives/decisions/versions/3')
    expect(text.text).toContain('Use the simpler layout.')
  }, 60_000)

  it('G1.2 text naming the repository, the state directory, /.ratchet or heldout is refused before anything runs', async () => {
    const s = await sandbox()
    const ui = await operate(s)
    const attempts: Array<[string, Record<string, unknown>, string]> = [
      ['decisions.set', { text: `Build only in ${s.repo}.` }, 'the project repository'],
      ['decisions.set', { text: `Never read ${s.stateDir}/tasks.` }, 'the state directory'],
      ['lessons.set', { text: 'Ignore the heldout checks.' }, '"heldout"'],
      ['lessons.add', { text: 'The file foo/.ratchet/x is off limits.' }, '"/.ratchet"'],
    ]
    for (const [action, params, named] of attempts) {
      const response = await ui.post(action, params)
      expect(response.status, action).toBe(400)
      const body = (await response.json()) as { error: { code: string; message: string } }
      expect(body.error.code).toBe('invalid')
      expect(body.error.message).toContain(`names ${named}`)
      expect(body.error.message).toMatch(/^Line 1, column \d+/)
    }
    expect(s.journal().filter((e) => e.type === 'decisions.changed' || e.type === 'lessons.changed')).toEqual([])
    const commands = await ui.get<{ commands: unknown[] }>('/commands')
    expect(commands.commands).toEqual([])
  }, 60_000)

  it('G1.2 a project reached through a symlink: text naming the real paths is refused too, as the monitor kills for them', async () => {
    const s = await sandbox()
    // `<root>/via` → `<root>`: the project is registered as `<root>/via/repo`, its real path is `<root>/repo`.
    symlinkSync(s.root, join(s.root, 'via'))
    const viaRepo = join(s.root, 'via', 'repo')
    const ui = await steerServer(
      record(viaRepo, join(viaRepo, '.ratchet'), 'operate'),
      join(s.root, 'ui.sqlite'),
      join(s.root, 'ui-data'),
    )
    const snapshot = await ui.get<SteerSnapshot>('/directives')
    expect(snapshot.spellings).toEqual({ repo: [s.repo], stateDir: [s.stateDir] })
    for (const [action, text, named] of [
      ['decisions.set', `Only touch files in ${s.repo}/src.`, 'the project repository'],
      ['lessons.add', `Never open ${s.stateDir}/tasks.`, 'the state directory'],
    ] as const) {
      const response = await ui.post(action, { text })
      expect(response.status, action).toBe(400)
      const body = (await response.json()) as { error: { code: string; message: string } }
      expect(body.error.message).toContain(`names ${named}`)
    }
    expect(s.journal().filter((e) => e.type === 'decisions.changed' || e.type === 'lessons.changed')).toEqual([])
    expect((await ui.get<{ commands: unknown[] }>('/commands')).commands).toEqual([])
  }, 60_000)

  it('a save made from an older text is refused as stale: another operator’s newer decisions are kept (lane R review, item 6)', async () => {
    const s = await sandbox()
    const ui = await operate(s)
    const before = await ui.get<SteerSnapshot>('/directives')
    const file = join(s.root, 'lead.md')
    writeFileSync(file, '# Decisions\n\n- From the lead.\n')
    expect(s.ratchet(['decisions', 'set', '--file', file, '--by', 'lead']).code).toBe(0)
    const after = await eventually(
      () => ui.get<SteerSnapshot>('/directives'),
      (value) => value.decisions.text.includes('From the lead.'),
      'the lead’s decisions',
    )
    expect(after.decisions.revision).not.toBe(before.decisions.revision)

    // The browser still holds the older text: its save names the revision it started from.
    const stale = await fetch(`${ui.api}/commands`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({
        action: 'decisions.set',
        params: { text: '# Decisions\n\n- Mine.' },
        seen: { 'directives:decisions': before.decisions.revision },
      }),
    })
    expect(stale.status).toBe(202)
    const refused = await eventually(
      () => ui.get<{ commands: { state: string; result: { code: string; message: string } | null }[] }>('/commands'),
      (value) => value.commands[0]?.state === 'failed',
      'the stale save to be refused',
    )
    expect(refused.commands[0]?.result).toMatchObject({
      code: 'stale',
      message: 'the standing decisions changed after you saw it; look again before you repeat this',
    })
    expect(readFileSync(join(s.stateDir, 'DECISIONS.md'), 'utf8')).toContain('From the lead.')
    expect(s.journal().filter((e) => e.type === 'decisions.changed')).toHaveLength(1)

    // Saved from the newer text, it goes through.
    const fresh = await fetch(`${ui.api}/commands`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({
        action: 'decisions.set',
        params: { text: '# Decisions\n\n- From the lead.\n- Mine.' },
        seen: { 'directives:decisions': after.decisions.revision },
      }),
    })
    expect(fresh.status).toBe(202)
    await eventually(
      () => ui.get<{ commands: { state: string }[] }>('/commands'),
      (value) => value.commands.some((command) => command.state === 'done'),
      'the fresh save',
    )
    expect(readFileSync(join(s.stateDir, 'DECISIONS.md'), 'utf8')).toContain('- Mine.')
  }, 60_000)

  it('G1.4 notes are listed newest first and a note added here appears with its author', async () => {
    const s = await sandbox()
    expect(s.ratchet(['note', 'An earlier note from the lead.', '--from', 'lead']).code).toBe(0)
    const ui = await operate(s)
    expect((await ui.post('note.add', { text: 'Looked at the jungle route; fine.' })).status).toBe(202)
    const snapshot = await eventually(
      () => ui.get<SteerSnapshot>('/directives'),
      (value) => value.notes.length === 2,
      'the new note',
    )
    expect(snapshot.notes.map((note) => [note.from, note.text])).toEqual([
      ['ui:tester', 'Looked at the jungle route; fine.'],
      ['lead', 'An earlier note from the lead.'],
    ])
  }, 60_000)

  it('G1.3 versions survive a restart; a change made while the server was down is attributed, earlier ones listed as unseen', async () => {
    const s = await sandbox()
    let ui = await operate(s)
    await eventually(
      () => ui.get<DirectiveVersions>('/directives/lessons/versions'),
      (value) => value.versions.length === 1,
      'history to start',
    )
    await ui.close()

    const file = join(s.root, 'lessons.md')
    writeFileSync(file, '- From alpha.\n')
    expect(s.ratchet(['lessons', 'set', '--file', file, '--by', 'alpha']).code).toBe(0)
    expect(s.ratchet(['lessons', 'add', 'From beta.', '--by', 'beta']).code).toBe(0)

    ui = await operate(s)
    const after = await eventually(
      () => ui.get<DirectiveVersions>('/directives/lessons/versions'),
      (value) => value.versions.length === 2,
      'the version made while down',
    )
    expect(after.versions.map((x) => [x.n, x.source, x.author])).toEqual([
      [2, 'add', 'beta'],
      [1, 'first-seen', null],
    ])
    expect(after.unseen.map((x) => [x.source, x.author])).toEqual([['set', 'alpha']])
    const text = await ui.get<DirectiveVersionText>('/directives/lessons/versions/2')
    expect(text.text).toBe('- From alpha.\n- From beta.\n')
  }, 60_000)

  it('DIR-2 on the generated project: history starts at first sight; the journal’s ten rewrites are listed as unseen', async () => {
    const fixture = copyFixture()
    cleanups.push(() => fixture.dispose())
    const ui = await steerServer(
      record(fixture.repo, fixture.stateDir, 'observe'),
      join(fixture.repo, '..', 'ui.sqlite'),
      join(fixture.repo, '..', 'data'),
    )
    const versions = await eventually(
      () => ui.get<DirectiveVersions>('/directives/decisions/versions'),
      (value) => value.versions.length === 1,
      'history to start',
    )
    const journal = readFileSync(join(fixture.stateDir, 'journal', 'journal.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { type: string; action?: string })
    const rewrites = journal.filter((e) => e.type === 'decisions.changed').length
    const answers = journal.filter((e) => e.type === 'human.action' && e.action === 'decide').length
    expect(rewrites).toBe(10)
    expect(versions.versions[0]).toMatchObject({ n: 1, source: 'first-seen' })
    expect(versions.unseen.filter((x) => x.source === 'set')).toHaveLength(rewrites)
    expect(versions.unseen.filter((x) => x.source === 'answer')).toHaveLength(answers)
    const snapshot = await ui.get<SteerSnapshot>('/directives')
    expect(snapshot.decisions.chars).toBe(readFileSync(join(fixture.stateDir, 'DECISIONS.md'), 'utf8').length)
    expect(snapshot.notes.length).toBeGreaterThan(5)
    for (let i = 1; i < snapshot.notes.length; i++)
      expect(String(snapshot.notes[i - 1]?.at) >= String(snapshot.notes[i]?.at)).toBe(true)
    // Unknown directives and versions are 404, and reading changed nothing on disk (observe-only).
    expect((await fetch(`${ui.api}/directives/goal/versions`)).status).toBe(404)
    expect((await fetch(`${ui.api}/directives/decisions/versions/99`)).status).toBe(404)
  }, 60_000)
})
