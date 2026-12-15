/**
 * `GET /runs?task=…&usage=transcripts` (lane F, C8; issue task-usage-says-tokens-not-reported-beside-tokens): a
 * task's runs with the usage their own page shows, completed from their transcripts, so the Task page's usage
 * panel and the run headers agree. On the generated sample, whose DSH workers' session logs carry
 * the input and cached tokens that the journal does not.
 */
import type { AgentRun, RunList } from '@ratchet-ui/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFixture, startTestUi, type TestUi, WRITE } from './support/ui.ts'

let test: TestUi
let fixture: ReturnType<typeof copyFixture>
let id: string

beforeAll(async () => {
  fixture = copyFixture()
  test = await startTestUi()
  const added = await fetch(`${test.url}/api/projects`, {
    method: 'POST',
    headers: WRITE,
    body: JSON.stringify({
      repo: fixture.repo,
      stateDir: fixture.stateDir,
      mode: 'observe',
      sessionsRoots: [`${fixture.repo}/dsh-sessions`],
    }),
  })
  expect(added.status).toBe(201)
  id = ((await added.json()) as { project: { id: string } }).project.id
}, 60_000)
afterAll(async () => {
  await test?.close()
  fixture?.dispose()
})

const get = async <T>(path: string): Promise<T> =>
  (await (await fetch(`${test.url}/api/projects/${id}${path}`)).json()) as T

describe("a task's runs with the usage their transcripts complete", () => {
  it('equals what each run page shows; without asking, the figures are the records’ own', async () => {
    const workers = (await get<RunList>('/runs?role=worker')).runs
    const logged = workers.find(
      (run) => run.taskId !== null && run.sources.some((source) => source.kind === 'dsh-session' && source.primary),
    ) as AgentRun
    expect(logged).toBeDefined()
    const task = encodeURIComponent(logged.taskId as string)

    const plain = (await get<RunList>(`/runs?task=${task}`)).runs.find((run) => run.id === logged.id) as AgentRun
    const completed = (await get<RunList>(`/runs?task=${task}&usage=transcripts`)).runs.find(
      (run) => run.id === logged.id,
    ) as AgentRun
    const page = await get<AgentRun>(`/runs/${encodeURIComponent(logged.id)}`)

    // The journal gives a DSH worker's output only; its session log adds what it read.
    expect(plain.usage.inputTokens).toBeNull()
    expect(completed.usage.inputTokens).not.toBeNull()
    expect(completed.usage).toEqual(page.usage)
  })
})
