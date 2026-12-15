/**
 * The console service against fakes of the server around it (lane R's review of G3, items 1 and 2): a
 * confirmation whose queuing waits cannot be doubled, and a proposal carries what the console saw of its
 * targets, so the queue refuses it as stale once they changed (NOW-3).
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { ActionSpec, Command, ConsoleMessage, IssueCommandRequest, Project } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import type { CommandsService } from '../src/commands/service.ts'
import { systemPrompt, timeNote } from '../src/console/prompt.ts'
import { ConsoleError, ConsoleService } from '../src/console/service.ts'
import type { ProjectContext, ServerContext } from '../src/module.ts'

const FAKE = fileURLToPath(new URL('./helpers/fake-claude.mjs', import.meta.url))
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const PROJECT: Project = {
  id: 'p1',
  name: 'p1',
  repo: '/srv/p1',
  stateDir: '/srv/p1/.ratchet',
  workRoot: null,
  mode: 'operate',
  ratchet: { cli: null, schedule: null },
  scheduleUnit: null,
  addedAt: '2026-11-19T00:00:00.000Z',
}

const spec = (name: ActionSpec['name'], label: string): ActionSpec => ({
  name,
  label,
  lock: 'lock',
  capability: null,
  consequence: `${label} happens.`,
  confirm: false,
  available: true,
  unavailableReason: null,
})

/** A command queue that takes `delayMs` to queue and records what it was asked. */
function fakeQueue(delayMs: number) {
  const issued: IssueCommandRequest[] = []
  const queue = {
    actions: async () => [
      spec('run.pause', 'Pause'),
      spec('task.retry', 'Retry'),
      spec('decisions.set', 'Save decisions'),
    ],
    issue: async (_project: string, request: IssueCommandRequest) => {
      issued.push(request)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      return { id: `c${issued.length}`, action: request.action, via: 'console' } as unknown as Command
    },
  }
  return { issued, queue: queue as unknown as CommandsService }
}

function service(delayMs: number) {
  const root = mkdtempSync(join(tmpdir(), 'ratchet-ui-console-'))
  const context = {
    project: PROJECT,
    mode: 'operate',
    files: { read: async (path: string) => (path.endsWith('/DECISIONS.md') ? Buffer.from('# Decisions\n') : null) },
    index: {
      task: (id: string) => (id === 'T1' ? { task: { updatedAt: '2026-11-19T01:00:00.000Z' } } : null),
      view: () => ({ questions: [] }),
    },
  } as unknown as ProjectContext
  const server = {
    project: (id: string) => (id === 'p1' ? context : null),
    projects: () => [context],
    hub: { subscribers: () => 0 },
    db: null,
    user: 'tester',
    now: () => new Date(),
    log: () => {},
    request: async () => new Response('{}', { headers: { 'content-type': 'application/json' } }),
  } as unknown as ServerContext
  const { issued, queue } = fakeQueue(delayMs)
  const db = new DatabaseSync(':memory:')
  const console = new ConsoleService({ db, dataDir: root, server, commands: () => queue, claude: FAKE })
  cleanups.push(async () => {
    await console.stop()
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { console, issued }
}

async function proposalAfter(
  console: ConsoleService,
  text: string,
): Promise<Extract<ConsoleMessage, { kind: 'proposal' }>> {
  const { session } = console.create('p1', text, 'ui:tester')
  const deadline = Date.now() + 25_000
  for (;;) {
    const found = console.conversation('p1', session.id).messages.find((m) => m.kind === 'proposal')
    if (found?.kind === 'proposal') return found
    if (Date.now() > deadline) throw new Error('no proposal')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe('console proposals (lane R review of G3)', () => {
  it('a second confirmation while the first is still being queued is refused; the action is queued once', async () => {
    const { console, issued } = service(300)
    await console.start()
    const card = await proposalAfter(console, 'pause please')
    const sessionId = console.list('p1')[0]?.id as string
    const results = await Promise.allSettled([
      console.confirm('p1', sessionId, card.id, 'ui:tester'),
      console.confirm('p1', sessionId, card.id, 'ui:tester'),
    ])
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect(refused.reason).toBeInstanceOf(ConsoleError)
    expect((refused.reason as ConsoleError).code).toBe('conflict')
    expect(issued).toHaveLength(1)
  }, 60_000)

  it('a proposal records what the console saw of its task, and confirming sends it as the command’s seen', async () => {
    const { console, issued } = service(0)
    await console.start()
    const card = await proposalAfter(console, 'retry T1')
    expect(card).toMatchObject({ action: 'task.retry', seen: { 'task:T1': '2026-11-19T01:00:00.000Z' } })
    const sessionId = console.list('p1')[0]?.id as string
    await console.confirm('p1', sessionId, card.id, 'ui:tester')
    expect(issued[0]).toMatchObject({
      action: 'task.retry',
      params: { taskId: 'T1' },
      seen: { 'task:T1': '2026-11-19T01:00:00.000Z' },
      via: 'console',
    })
  }, 60_000)
})

describe('a proposal that replaces a directive (lane R review, item 6)', () => {
  it('records the revision of the file the console read, so a confirmation after a change is refused as stale', async () => {
    const { console } = service(0)
    await console.start()
    const card = await proposalAfter(console, 'decide - Keep each level small.')
    expect(card).toMatchObject({
      action: 'decisions.set',
      params: { text: '- Keep each level small.' },
      seen: { 'directives:decisions': createHash('sha256').update('# Decisions\n').digest('hex') },
    })
  }, 60_000)
})

describe('console times (issue console-tells-times-in-utc)', () => {
  it('tells the agent the person’s local time and zone, and asks for times in it, never in UTC', () => {
    expect(timeNote(new Date('2026-11-19T19:35:00.000Z'), 'Asia/Jakarta')).toBe(
      'It is now 2026-11-19T19:35:00.000Z, which is Fri 20 Nov, 02:35 GMT+7 where the person is.',
    )
    const prompt = systemPrompt(PROJECT, 'operate', 'Asia/Jakarta')
    expect(prompt).toContain('the person reads local time (Asia/Jakarta)')
    expect(prompt).toContain('never in UTC')
    expect(prompt).not.toContain('say "UTC"')
  })
})
