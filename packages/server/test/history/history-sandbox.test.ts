/**
 * The history store on a real Ratchet (WP A6 = lane F's F1): the whole server, a sandbox driven by the
 * vendored Ratchet with scripted workers, and the server's own database in a temporary data directory.
 */
import { describe, expect, it } from 'vitest'
import { useSandboxes } from '../../../../tools/sandbox/vitest.ts'
import { startTestUi, type TestUi, WRITE } from '../support/ui.ts'
import { projectViewEntities } from '../support/ws-client.ts'

const sandbox = useSandboxes()
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function addProject(test: TestUi, repo: string, stateDir: string): Promise<string> {
  const response = await fetch(`${test.url}/api/projects`, {
    method: 'POST',
    headers: WRITE,
    body: JSON.stringify({ repo, stateDir }),
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { project: { id: string } }).project.id
}

async function getJson<T = Record<string, unknown>>(url: string): Promise<{ status: number; body: T }> {
  const response = await fetch(url)
  return { status: response.status, body: (await response.json()) as T }
}

/** The project view as entities, without the project record (a past view carries today's). */
function entities(view: Record<string, unknown>): Map<string, unknown> {
  const map = projectViewEntities(view)
  map.delete('project:')
  return map
}

function withoutFiles(view: unknown): unknown {
  const task = view as { attempts: { files: unknown }[] }
  return { ...task, attempts: task.attempts.map((attempt) => ({ ...attempt, files: [] })) }
}

/**
 * A moment at which the live view is known: two reads of the project and its task that agree, with the
 * moment taken between them. Retries while the server still moves (a reconcile pass, a coalesced change).
 */
async function moment(test: TestUi, id: string, task: string) {
  for (let i = 0; i < 40; i++) {
    const first = await getJson<{ view: Record<string, unknown> }>(`${test.url}/api/projects/${id}`)
    const firstTask = await getJson<{ view: unknown }>(`${test.url}/api/projects/${id}/tasks/${task}`)
    const at = new Date().toISOString()
    await sleep(5)
    const second = await getJson<{ view: Record<string, unknown> }>(`${test.url}/api/projects/${id}`)
    const secondTask = await getJson<{ view: unknown }>(`${test.url}/api/projects/${id}/tasks/${task}`)
    const same =
      JSON.stringify([...entities(first.body.view)]) === JSON.stringify([...entities(second.body.view)]) &&
      JSON.stringify(firstTask.body.view) === JSON.stringify(secondTask.body.view)
    if (same) return { at, view: entities(first.body.view), task: firstTask.body.view }
    await sleep(150)
  }
  throw new Error('the server did not settle')
}

describe('WP A6 (lane F, F1): the history store on a real Ratchet', () => {
  it('A6.2 answers ?at= on the project and task routes with the state of that moment, over four cycles', async () => {
    const s = await sandbox({ worker: 'solve', config: { tick: { maxAttempts: 1 } } })
    await s.addTask('add')
    await s.addTask('mul', { worker: 'fail-then-solve' })
    const test = await startTestUi()
    try {
      const id = await addProject(test, s.repo, s.stateDir)
      const moments = [await moment(test, id, 'mul')]
      for (let tick = 0; tick < 4; tick++) {
        await s.tickToEnd()
        moments.push(await moment(test, id, 'mul'))
      }
      // The run really moved: mul failed once, then was accepted.
      expect(s.task('mul').attempts.map((attempt: { outcome: string }) => attempt.outcome)).toEqual([
        'gate-fail',
        'accepted',
      ])
      const info = await getJson<{ startsAt: string }>(`${test.url}/api/projects/${id}/history`)
      expect(info.status).toBe(200)
      for (const [i, then] of moments.entries()) {
        const past = await getJson<{ view: Record<string, unknown>; history: { at: string; startsAt: string } }>(
          `${test.url}/api/projects/${id}?at=${encodeURIComponent(then.at)}`,
        )
        expect(past.status, `moment ${i}`).toBe(200)
        expect(past.body.history).toEqual({ at: then.at, startsAt: info.body.startsAt })
        expect(entities(past.body.view), `project at moment ${i}`).toEqual(then.view)
        const pastTask = await getJson<{ view: unknown; history: unknown }>(
          `${test.url}/api/projects/${id}/tasks/mul?at=${encodeURIComponent(then.at)}`,
        )
        expect(pastTask.status, `task at moment ${i}`).toBe(200)
        // Evidence file names are listed from disk for a past view (the live REST view lists them only
        // while someone follows the task); everything else is the view of that moment.
        expect(withoutFiles(pastTask.body.view), `task at moment ${i}`).toEqual(withoutFiles(then.task))
      }
      const last = await getJson<{ view: { attempts: { n: number; files: string[] }[] } }>(
        `${test.url}/api/projects/${id}/tasks/mul?at=${encodeURIComponent(moments.at(-1)?.at ?? '')}`,
      )
      expect(last.body.view.attempts[0]?.files).toContain('worker.out')
      // The states differ from moment to moment: the test compares something that moved.
      const statusOf = (view: Map<string, unknown>) => (view.get('task:mul') as { status: string }).status
      expect(moments.map((then) => statusOf(then.view))).toEqual(['ready', 'ready', 'ready', 'accepted', 'accepted'])
    } finally {
      await test.close()
    }
  }, 120_000)

  it('says where history starts, and refuses a moment before it or a malformed one', async () => {
    const s = await sandbox()
    const test = await startTestUi()
    try {
      const id = await addProject(test, s.repo, s.stateDir)
      const info = await getJson<{ startsAt: string; journal: { events: number; firstSeq: number } }>(
        `${test.url}/api/projects/${id}/history`,
      )
      expect(Date.parse(info.body.startsAt)).toBeGreaterThan(Date.now() - 60_000)
      expect(info.body.journal.firstSeq).toBe(1)
      expect(info.body.journal.events).toBe(s.journal().length)
      const before = await getJson<{ error: { code: string; details: { startsAt: string } } }>(
        `${test.url}/api/projects/${id}?at=2020-01-01T00:00:00Z`,
      )
      expect(before.status).toBe(400)
      expect(before.body.error.details.startsAt).toBe(info.body.startsAt)
      const malformed = await getJson(`${test.url}/api/projects/${id}?at=yesterday`)
      expect(malformed.status).toBe(400)
      const task = await getJson(`${test.url}/api/projects/${id}/tasks/nothing?at=${new Date().toISOString()}`)
      expect(task.status).toBe(404)
    } finally {
      await test.close()
    }
  }, 60_000)

  it('A6.3 the journal mirror answers for events Ratchet rotated away, after a restart', async () => {
    // Small journal files and few kept: the early events are deleted from disk during the run.
    const s = await sandbox({ worker: 'solve', config: { journal: { maxBytes: 3000, keep: 2 } } })
    await s.addTask('add')
    await s.addTask('mul')
    let test = await startTestUi()
    const dataDir = test.dataDir
    try {
      const id = await addProject(test, s.repo, s.stateDir)
      await s.tickToEnd()
      const onDisk = s.journal()
      const lowest = Math.min(...onDisk.map((event) => event.seq))
      const highest = Math.max(...onDisk.map((event) => event.seq))
      expect(lowest, 'Ratchet rotated early events away').toBeGreaterThan(1)
      // Let the server see the last events before it stops.
      for (let i = 0; i < 100; i++) {
        const info = await getJson<{ journal: { lastSeq: number } }>(`${test.url}/api/projects/${id}/history`)
        if (info.body.journal.lastSeq === highest) break
        await sleep(50)
      }
      await test.stop()

      test = await startTestUi({ settings: { dataDir } })
      const page = await getJson<{ events: { seq: number; type: string }[]; firstSeq: number }>(
        `${test.url}/api/projects/${id}/journal?after=0&limit=1000`,
      )
      expect(page.status).toBe(200)
      expect(page.body.firstSeq).toBe(1)
      const seqs = page.body.events.map((event) => event.seq)
      expect(seqs).toEqual(Array.from({ length: highest }, (_, i) => i + 1))
      // Events still on disk are the same in the mirror.
      const mirrored = new Map(page.body.events.map((event) => [event.seq, event.type]))
      for (const event of onDisk) expect(mirrored.get(event.seq)).toBe(event.type)
      // A page the live index still holds is answered as before.
      const recent = await getJson<{ events: { seq: number }[] }>(
        `${test.url}/api/projects/${id}/journal?after=${highest - 2}&limit=10`,
      )
      expect(recent.body.events.map((event) => event.seq)).toEqual([highest - 1, highest])
    } finally {
      await test.close()
    }
  }, 120_000)
})

interface Graph {
  at: string
  nodes: { id: string; kind: string; taskId?: string; status?: string }[]
  edges: { id: string }[]
  stats: Record<string, number>
}

/** A graph with its order and its moment left out: the same work, however listed. */
function sameWork(graph: Graph) {
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)
  return { ...graph, at: null, nodes: [...graph.nodes].sort(byId), edges: [...graph.edges].sort(byId) }
}

/** A moment at which the live work graph and project view are known: two agreeing reads around it. */
async function graphMoment(test: TestUi, id: string) {
  for (let i = 0; i < 40; i++) {
    const first = await getJson<Graph>(`${test.url}/api/projects/${id}/graph`)
    const firstView = await getJson<{ view: Record<string, unknown> }>(`${test.url}/api/projects/${id}`)
    const at = new Date().toISOString()
    await sleep(5)
    const second = await getJson<Graph>(`${test.url}/api/projects/${id}/graph`)
    const secondView = await getJson<{ view: Record<string, unknown> }>(`${test.url}/api/projects/${id}`)
    const same =
      JSON.stringify(sameWork(first.body)) === JSON.stringify(sameWork(second.body)) &&
      JSON.stringify([...entities(firstView.body.view)]) === JSON.stringify([...entities(secondView.body.view)])
    if (same) return { at, graph: first.body }
    await sleep(150)
  }
  throw new Error('the server did not settle')
}

describe('REV-8 the work map in the past (lane F)', () => {
  it('the work graph of a moment is the graph the server showed at that moment', async () => {
    const s = await sandbox({ worker: 'solve', config: { tick: { maxAttempts: 1 } } })
    await s.addTask('add')
    const test = await startTestUi()
    try {
      const id = await addProject(test, s.repo, s.stateDir)
      const moments = [await graphMoment(test, id)]
      await s.addTask('mul', { worker: 'fail-then-solve' })
      for (let tick = 0; tick < 3; tick++) {
        await s.tickToEnd()
        moments.push(await graphMoment(test, id))
      }
      for (const [i, then] of moments.entries()) {
        const past = await getJson<Graph>(`${test.url}/api/projects/${id}/graph?at=${encodeURIComponent(then.at)}`)
        expect(past.status, `moment ${i}`).toBe(200)
        expect(past.body.at).toBe(then.at)
        expect(sameWork(past.body), `graph at moment ${i}`).toEqual(sameWork(then.graph))
      }
      // The graphs differ from moment to moment: mul appears, then add and mul are accepted.
      const statuses = (graph: Graph) =>
        graph.nodes
          .filter((node) => node.kind === 'task')
          .map((node) => `${node.taskId}:${node.status}`)
          .sort()
          .join(' ')
      expect(new Set(moments.map((then) => statuses(then.graph))).size).toBeGreaterThan(2)
      expect(statuses(moments[0]?.graph as Graph)).toBe('add:ready')

      // Without a moment the review module answers as before; before history starts, a clear refusal.
      const live = await getJson<Graph>(`${test.url}/api/projects/${id}/graph`)
      expect(live.status).toBe(200)
      expect(sameWork(live.body)).toEqual(sameWork(moments.at(-1)?.graph as Graph))
      const before = await getJson<{ error: { code: string } }>(
        `${test.url}/api/projects/${id}/graph?at=2020-01-01T00:00:00Z`,
      )
      expect(before.status).toBe(400)
      expect(before.body.error.code).toBe('invalid')
    } finally {
      await test.close()
    }
  }, 120_000)
})
