import { mkdirSync, readFileSync, rmSync, symlinkSync, watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ALERT_WORDS } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { listItemOf } from '../src/api/core.ts'
import { nodeReadFs, type ReadFs } from '../src/fs/readonly.ts'
import { type LiveProject, openLiveProject } from '../src/live/project.ts'
import { readProblemOf } from '../src/ratchet/read/problems.ts'
import { projectRecord } from './support/live-server.ts'
import { copyFixture } from './support/ui.ts'

// var/night/issues/r-one-unreadable-file-kills-the-server.md, parts (a) and (b), lane A's: RULINGS 8, "one odd
// record never fails a whole read". A file that exists but cannot be read becomes that record's problem; the
// rest of the read and of every later pass is applied; the project says what it could not read.

/** A file layer that answers EACCES for the paths in `denied`, as a file the server's user may not read does. */
function denying(denied: Set<string>): ReadFs {
  const refuse = (path: string) => {
    if (!denied.has(path)) return
    throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: 'EACCES' })
  }
  return {
    ...nodeReadFs,
    readFile: async (path) => {
      refuse(path)
      return nodeReadFs.readFile(path)
    },
    open: async (path, flags) => {
      refuse(path)
      return nodeReadFs.open(path, flags)
    },
    readdir: async (path) => {
      refuse(path)
      return nodeReadFs.readdir(path)
    },
  }
}

let fixture: ReturnType<typeof copyFixture> | null = null
let live: LiveProject | null = null
afterEach(() => {
  live?.close()
  live = null
  fixture?.dispose()
  fixture = null
})

/** The fixture opened as a live project that only refreshes when the test says so. */
async function open(fs: ReadFs = nodeReadFs): Promise<{ live: LiveProject; stateDir: string }> {
  fixture = copyFixture()
  const { repo, stateDir } = fixture
  return { stateDir, live: await reopen(repo, stateDir, fs) }
}

async function reopen(repo: string, stateDir: string, fs: ReadFs): Promise<LiveProject> {
  live = await openLiveProject(projectRecord(repo, stateDir), {
    fs,
    // Real watchers whose events are ignored: the test says when the index refreshes.
    watch: (dir) => watch(dir, () => {}),
    reconcileMs: 3_600_000,
  })
  return live
}

const unreadableAlerts = (project: LiveProject) =>
  project.index.view().alerts.filter((alert) => alert.kind === 'unreadable')

describe('a file that exists but cannot be read is that record’s problem, not the project’s end', () => {
  it('opens a project with an unreadable task and a directory where a question belongs; the rest reads', async () => {
    fixture = copyFixture()
    const { repo, stateDir } = fixture
    const taskPath = join(stateDir, 'tasks', 'T0022.json')
    const questionPath = join(stateDir, 'escalations', 'E0040.json')
    const taskTitle = (JSON.parse(readFileSync(taskPath, 'utf8')) as { title: string }).title
    rmSync(questionPath)
    mkdirSync(questionPath)
    const project = await reopen(repo, stateDir, denying(new Set([taskPath])))

    const view = project.index.view()
    expect(view.tasks).toHaveLength(79)
    const task = project.index.records.tasks.get('T0022')
    expect(task?.problem).toBe('its file could not be read: permission denied')
    expect(task?.title).not.toBe(taskTitle)
    expect(project.index.records.questions.get('E0040')?.problem).toBe(
      'its file could not be read: a directory where a file was expected',
    )
    // Everything else is as a clean read gives it.
    expect(project.index.records.tasks.get('T0073')?.problem).toBeUndefined()
    expect(view.questions.length).toBeGreaterThan(30)

    const [alert, ...more] = unreadableAlerts(project)
    expect(more).toEqual([])
    expect(alert).toMatchObject({ kind: 'unreadable', lane: 'operator' })
    expect(alert?.detail).toMatch(
      /^(tasks\/T0022\.json: permission denied|escalations\/E0040\.json: a directory where a file was expected) \(and 1 more\)$/,
    )
    expect(ALERT_WORDS.unreadable).toContain('cannot be read')

    const item = listItemOf({
      project: project.index.project,
      mode: 'observe',
      files: project.context.files,
      index: project.index,
    })
    expect(item.problem).toBe(`Part of this project cannot be read: ${alert?.detail}`)
    expect(item.runState).not.toBeNull()
  })

  it('a pass applies every readable change around an unreadable file, keeps the last good record, and clears once readable', async () => {
    const denied = new Set<string>()
    const { live: project, stateDir } = await open(denying(denied))
    const index = project.index
    const blocked = join(stateDir, 'tasks', 'T0022.json')
    const changed = join(stateDir, 'tasks', 'T0073.json')
    const before = index.records.tasks.get('T0022')
    expect(before?.problem).toBeUndefined()
    expect(unreadableAlerts(project)).toEqual([])

    // T0022 becomes unreadable while T0073 and the notes change, in the same pass.
    denied.add(blocked)
    const record = JSON.parse(readFileSync(changed, 'utf8')) as { title: string }
    writeFileSync(changed, JSON.stringify({ ...record, title: 'Renamed while T0022 was unreadable' }))
    writeFileSync(blocked, `${readFileSync(blocked, 'utf8')}\n`)
    const notes = join(stateDir, 'NOTES.md')
    writeFileSync(
      notes,
      `${readFileSync(notes, 'utf8')}\n## 2026-11-19T02:00:00.000Z from ui:tester\n\nA note written in the same pass.\n`,
    )
    const rev = index.rev
    await index.refresh(new Set([blocked, changed, notes]))

    expect(index.rev).toBeGreaterThan(rev)
    expect(index.records.tasks.get('T0073')?.title).toBe('Renamed while T0022 was unreadable')
    expect(index.records.notes[0]?.text).toBe('A note written in the same pass.')
    const kept = index.records.tasks.get('T0022')
    expect(kept).toEqual({ ...before, problem: 'its file could not be read: permission denied' })
    const [alert] = unreadableAlerts(project)
    expect(alert?.detail).toBe('tasks/T0022.json: permission denied')
    // It leads to the task it is about (r-lane-a-pass-3.md item 2).
    expect(alert).toMatchObject({ taskId: 'T0022', questionId: null })

    // The same problem at the next pass: the alert keeps its id (it appears once).
    await index.refresh('reconcile')
    expect(unreadableAlerts(project).map((entry) => entry.id)).toEqual([alert?.id])

    // Readable again: the record is read afresh, the problem and the alert go.
    denied.delete(blocked)
    await index.refresh(new Set([blocked]))
    expect(index.records.tasks.get('T0022')?.problem).toBeUndefined()
    expect(unreadableAlerts(project)).toEqual([])
  })

  it('a link out of the project, an unreadable listing and an unreadable journal keep what was read before', async () => {
    const denied = new Set<string>()
    const { live: project, stateDir } = await open(denying(denied))
    const index = project.index
    const notesBefore = index.records.notes
    const tasksBefore = [...index.records.tasks.keys()]
    const eventsBefore = index.events(0, 1_000_000).events.length

    const notes = join(stateDir, 'NOTES.md')
    rmSync(notes)
    symlinkSync('/etc/hostname', notes)
    denied.add(join(stateDir, 'tasks'))
    denied.add(join(stateDir, 'journal'))
    denied.add(join(stateDir, 'journal', 'journal.jsonl'))
    await index.refresh('reconcile')

    expect(index.records.notes).toEqual(notesBefore)
    expect([...index.records.tasks.keys()]).toEqual(tasksBefore)
    expect(index.events(0, 1_000_000).events).toHaveLength(eventsBefore)
    const [alert] = unreadableAlerts(project)
    expect(alert?.detail).toMatch(/\(and [1-9] more\)$/)
    expect(index.view().tasks).toHaveLength(79)
  })

  it('only input/output errors are absorbed; a defect still fails the pass', () => {
    expect(readProblemOf(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe('permission denied')
    expect(readProblemOf(Object.assign(new Error('x'), { code: 'EWHATEVER' }))).toBe('EWHATEVER')
    expect(readProblemOf(new TypeError('undefined is not a function'))).toBeNull()
    expect(readProblemOf(Object.assign(new Error('x'), { code: 'ERR_INVALID_ARG_TYPE' }))).toBeNull()
  })
})
