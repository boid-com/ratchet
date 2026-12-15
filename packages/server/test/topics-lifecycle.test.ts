import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { JournalEvent, TaskResponse } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { copyFixture, startTestUi, type TestUi, WRITE } from './support/ui.ts'
import { connect, type Frame } from './support/ws-client.ts'

// var/night/issues/r-live-state-pass-1-medium.md, lane A's items: 2 (a journal subscription far behind),
// 3 (a removed project's topics end with `gone`) and 13 (the REST task view lists evidence file names).

let test: TestUi
let fixture: ReturnType<typeof copyFixture>
afterEach(async () => {
  await test?.close()
  fixture?.dispose()
})

async function addFixture(): Promise<string> {
  test = await startTestUi()
  fixture = copyFixture()
  const added = await fetch(`${test.url}/api/projects`, {
    method: 'POST',
    headers: WRITE,
    body: JSON.stringify({ repo: fixture.repo, stateDir: fixture.stateDir }),
  })
  return ((await added.json()) as { project: { id: string } }).project.id
}

describe('topics of a project', () => {
  it('end with a gone frame, every one, when the project is removed; the project list goes on', async () => {
    const id = await addFixture()
    const client = await connect(test.url)
    const topics = [
      { k: 'project', p: id },
      { k: 'task', p: id, task: 'T0022' },
      { k: 'journal', p: id },
      { k: 'commands', p: id },
      { k: 'projects' },
    ]
    for (const [i, topic] of topics.entries()) client.send({ t: 'sub', id: i + 1, topic })
    for (let i = 1; i <= topics.length; i++) await client.next((frame) => frame.t === 'snap' && frame.id === i)

    const removed = await fetch(`${test.url}/api/projects/${id}`, {
      method: 'DELETE',
      headers: { 'x-ratchet-ui': '1' },
    })
    expect(removed.status).toBe(204)
    for (let i = 1; i <= 4; i++) {
      const gone = await client.next((frame) => frame.t === 'gone' && frame.id === i, 5000)
      expect(gone.reason).toBe(`project ${id} was removed from this server`)
    }
    await client.next(
      (frame) => frame.t === 'delta' && frame.id === 5 && JSON.stringify(frame.changes).includes('"op":"delete"'),
    )
    expect(client.frames.filter((frame) => frame.t === 'gone' && frame.id === 5)).toEqual([])
    // A subscription that ended sends nothing more.
    const after = client.frames.length
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(client.frames.slice(after).filter((frame) => [1, 2, 3, 4].includes(frame.id as number))).toEqual([])
    client.close()
  }, 30_000)

  it('a journal subscription from far behind receives every retained event once, in order', async () => {
    const id = await addFixture()
    const client = await connect(test.url)
    client.send({ t: 'sub', id: 1, topic: { k: 'journal', p: id, after: 0 } })
    const snap = await client.next((frame) => frame.t === 'snap' && frame.id === 1)
    const seqs = ((snap.data as { events: JournalEvent[] }).events ?? []).map((event) => event.seq)
    const last = 3122
    const collected = () => [
      ...seqs,
      ...client.frames
        .filter((frame: Frame) => frame.t === 'event' && frame.id === 1)
        .flatMap((frame) => (frame.events as JournalEvent[]).map((event) => event.seq)),
    ]
    await client.next(() => collected().at(-1) === last, 10_000)
    expect(collected()).toEqual(Array.from({ length: last }, (_, i) => i + 1))
    client.close()
  }, 30_000)

  it('a journal that started over (the state directory made again) is followed from its beginning', async () => {
    // r-live-state-pass-1-medium.md item 13.
    const id = await addFixture()
    const client = await connect(test.url)
    client.send({ t: 'sub', id: 1, topic: { k: 'journal', p: id } })
    await client.next((frame) => frame.t === 'snap' && frame.id === 1)
    const journal = join(fixture.stateDir, 'journal')
    rmSync(journal, { recursive: true })
    mkdirSync(journal)
    const event = (seq: number) =>
      `${JSON.stringify({ ts: `2026-11-19T03:00:0${seq}.000Z`, seq, type: 'tick.idle', tick: seq })}\n`
    writeFileSync(join(journal, 'journal.jsonl'), event(1) + event(2) + event(3))
    const snap = await client.next(
      (frame) => frame.t === 'snap' && frame.id === 1 && (frame.data as { events: JournalEvent[] }).events.length === 3,
      15_000,
    )
    expect((snap.data as { events: JournalEvent[] }).events.map((entry) => entry.seq)).toEqual([1, 2, 3])
    const page = (await (await fetch(`${test.url}/api/projects/${id}/journal?after=0&limit=1000`)).json()) as {
      events: JournalEvent[]
    }
    expect(page.events.map((entry) => entry.seq)).toEqual([1, 2, 3])
    client.close()
  }, 30_000)

  it('journal pages filtered to one task hold all its events, page by page (its timeline)', async () => {
    // r-task-page-states-things-that-did-not-happen.md item 4.
    const id = await addFixture()
    const all = (await (await fetch(`${test.url}/api/projects/${id}/journal?after=0&limit=1000`)).json()) as {
      events: JournalEvent[]
    }
    const rest = (
      await Promise.all(
        [1000, 2000, 3000].map(async (after) => {
          const page = await fetch(`${test.url}/api/projects/${id}/journal?after=${after}&limit=1000`)
          return ((await page.json()) as { events: JournalEvent[] }).events
        }),
      )
    ).flat()
    const expected = [...all.events, ...rest].filter((event) => event.taskId === 'T0022').map((event) => event.seq)
    expect(expected.length).toBeGreaterThan(20)
    const seen: number[] = []
    for (let after: number | null = 0; after !== null; ) {
      const response = await fetch(`${test.url}/api/projects/${id}/journal?after=${after}&limit=10&task=T0022`)
      const page = (await response.json()) as { events: JournalEvent[]; next: number | null }
      expect(page.events.every((event) => event.taskId === 'T0022')).toBe(true)
      seen.push(...page.events.map((event) => event.seq))
      after = page.next
    }
    expect(seen).toEqual(expected)
    expect((await fetch(`${test.url}/api/projects/${id}/journal?task=../x`)).status).toBe(400)
  }, 30_000)

  it('the REST task view lists each try’s evidence files without a socket following the task', async () => {
    const id = await addFixture()
    const response = await fetch(`${test.url}/api/projects/${id}/tasks/T0022`)
    const { view } = (await response.json()) as TaskResponse
    const first = view.attempts.find((attempt) => attempt.n === 1)
    expect(first?.files).toEqual(expect.arrayContaining(['brief.md', 'outcome.json']))
    expect((await fetch(`${test.url}/api/projects/${id}/tasks/NOPE`)).status).toBe(404)
  }, 30_000)
})
