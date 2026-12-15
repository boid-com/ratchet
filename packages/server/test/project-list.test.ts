import { readdirSync, readFileSync, watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectListItem, ProjectsResponse, ProjectView, Question, TaskSummary } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { listItemOf } from '../src/api/core.ts'
import type { ProjectContext } from '../src/module.ts'
import { type LiveServer, startLiveServer } from './support/live-server.ts'
import { copyFixture } from './support/ui.ts'

// PRODUCT PRJ-1: each project's row says how many questions wait for you and when work was last accepted,
// live (lane R audit 04:40, item 4: no server test covered either).

const question = (id: string, lane: 'you' | 'operator', status: 'open' | 'resolved') =>
  ({ id, lane, status, active: status === 'open' }) as Question
const task = (id: string, at: string | null) =>
  ({ id, accepted: at === null ? null : { at, commit: 'c' } }) as unknown as TaskSummary

/** A project context whose index answers `view()` with the given tasks and questions. */
function contextWith(view: Partial<ProjectView> | Error): ProjectContext {
  return {
    project: { id: 'p' },
    index: {
      view: () => {
        if (view instanceof Error) throw view
        return { runState: null, alerts: [], tasks: [], questions: [], ...view }
      },
    },
  } as unknown as ProjectContext
}

describe('a row of the project list', () => {
  it('counts the open questions for you only, and names the latest accepted work whatever the task order', () => {
    const item = listItemOf(
      contextWith({
        questions: [
          question('discovery:scope', 'you', 'open'),
          question('discovery:plan', 'you', 'open'),
          question('discovery:old', 'you', 'resolved'),
          question('E0001', 'operator', 'open'),
        ],
        tasks: [
          task('T2', '2026-11-18T16:16:22.504Z'),
          task('T3', null),
          task('T1', '2026-11-18T09:00:00.000Z'),
          task('T4', '2026-11-18T16:00:00.000Z'),
        ],
      }),
    )
    expect(item.questionsForYou).toBe(2)
    expect(item.technicalIssues).toBe(1)
    expect(item.lastAcceptedAt).toBe('2026-11-18T16:16:22.504Z')
  })

  it('counts what waits for the owner besides questions: held tasks a person must act on, set-aside work (ruling 40)', () => {
    const held = (id: string, who: 'person' | 'ratchet') =>
      ({ id, accepted: null, held: { reason: 'check-missing', actor: { who, at: null } } }) as unknown as TaskSummary
    const item = listItemOf(
      contextWith({
        tasks: [held('camera', 'person'), held('probe', 'ratchet'), task('T1', null)],
        runState: { foreign: [{ waits: true }, { waits: false }] } as unknown as ProjectView['runState'],
      }),
    )
    expect(item.waitingForYou).toEqual({ heldTasks: 1, setAside: 1 })
    expect(listItemOf(contextWith(new Error('gone'))).waitingForYou).toEqual({ heldTasks: 0, setAside: 0 })
  })

  it('has no last accepted time before any work is accepted, and says why when the project cannot be read', () => {
    expect(listItemOf(contextWith({ tasks: [task('T1', null)] })).lastAcceptedAt).toBeNull()
    const broken = listItemOf(contextWith(new Error('the state directory is gone')))
    expect(broken).toMatchObject({
      runState: null,
      questionsForYou: 0,
      lastAcceptedAt: null,
      problem: 'the state directory is gone',
    })
  })
})

describe('the project list over a real state directory', () => {
  let fixture: ReturnType<typeof copyFixture> | null = null
  let served: LiveServer | null = null
  afterEach(async () => {
    await served?.close()
    served = null
    fixture?.dispose()
    fixture = null
  })

  const row = async (): Promise<ProjectListItem> => {
    const response = (await (await fetch(`${served?.server.url}/api/projects`)).json()) as ProjectsResponse
    expect(response.projects).toHaveLength(1)
    return response.projects[0] as ProjectListItem
  }
  const forYouOnTheNowPage = () =>
    served?.live.index.view().questions.filter((entry) => entry.lane === 'you' && entry.status === 'open').length

  it('follows the files: the latest acceptance on disk, and a new required question waits for you', async () => {
    fixture = copyFixture()
    const { repo, stateDir } = fixture
    // Real watchers whose events are ignored: the test says when the index refreshes.
    served = await startLiveServer(repo, stateDir, { watch: (dir) => watch(dir, () => {}), reconcileMs: 3_600_000 })
    const index = served.live.index

    const acceptedOnDisk = readdirSync(join(stateDir, 'tasks'))
      .filter((name) => /^T\d+\.json$/.test(name))
      .map((name) => JSON.parse(readFileSync(join(stateDir, 'tasks', name), 'utf8')) as { accepted?: { at?: string } })
      .flatMap((record) => (record.accepted?.at ? [record.accepted.at] : []))
      .sort()
    const before = await row()
    expect(before.lastAcceptedAt).toBe(acceptedOnDisk.at(-1))
    expect(before.questionsForYou).toBe(forYouOnTheNowPage())

    // A task accepted later than any other moves the time.
    const taskPath = join(stateDir, 'tasks', 'T0074.json')
    const record = JSON.parse(readFileSync(taskPath, 'utf8')) as Record<string, unknown>
    writeFileSync(
      taskPath,
      JSON.stringify({
        ...record,
        status: 'merged',
        accepted: { commit: 'c'.repeat(40), at: '2026-11-18T18:00:00.000Z' },
      }),
    )
    // The client adds a required question nobody has answered yet: Ratchet waits for its answer.
    const discoveryPath = join(stateDir, 'discovery.json')
    const discovery = JSON.parse(readFileSync(discoveryPath, 'utf8')) as { questions: unknown[] }
    discovery.questions.push({ id: 'audience', prompt: 'Who plays it first?', required: true, answer: '' })
    writeFileSync(discoveryPath, JSON.stringify(discovery))
    // And Ratchet escalates a technical issue: the operator's, not yours.
    const escalations = join(stateDir, 'escalations')
    const resolved = readdirSync(escalations).find((name) => /^E\d+\.json$/.test(name)) as string
    const escalationPath = join(escalations, 'E9001.json')
    const escalation = JSON.parse(readFileSync(join(escalations, resolved), 'utf8')) as Record<string, unknown>
    writeFileSync(
      escalationPath,
      JSON.stringify({ ...escalation, id: 'E9001', taskId: null, status: 'open', answer: null, resolvedAt: null }),
    )
    await index.refresh(new Set([taskPath, discoveryPath, escalationPath]))

    const after = await row()
    expect(after.lastAcceptedAt).toBe('2026-11-18T18:00:00.000Z')
    expect(after.questionsForYou).toBeGreaterThan(before.questionsForYou)
    expect(served.live.index.view().questions.map((entry) => entry.id)).toContain('discovery:audience')
    // The row's number is the Now page's "for you" lane, and escalations are not counted in it.
    expect(after.questionsForYou).toBe(forYouOnTheNowPage())
    expect(after.technicalIssues).toBe(before.technicalIssues + 1)
  })
})
