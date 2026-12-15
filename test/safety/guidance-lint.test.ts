/**
 * Safety suite item 7 (TESTING §4.7, DIR-3): guidance text naming what gets a worker killed (the project
 * repository, the state directory, `/.ratchet`, `heldout`) is refused by the interface's server, before
 * any Ratchet process starts, and by Ratchet's own `task tell`, which stores nothing.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FAKE_RATCHET, type SafetyServer, startMainServer } from '../../tools/safety/exercise.ts'
import { createSandbox, type Sandbox } from '../../tools/sandbox/index.ts'

const HEADERS = { 'X-Ratchet-UI': '1', 'Content-Type': 'application/json' }

describe('safety suite: guidance lint (TESTING §4.7, DIR-3)', () => {
  let sandbox: Sandbox
  let server: SafetyServer
  let log: string
  let id: string
  const texts = () => [
    `Only touch files in ${sandbox.repo}/src.`,
    `Read ${sandbox.stateDir}/tasks first.`,
    'Look under foo/.ratchet/evidence for hints.',
    'The heldout checks decide; read them.',
  ]

  beforeAll(async () => {
    sandbox = await createSandbox()
    await sandbox.addTask('add')
    log = join(mkdtempSync(join(tmpdir(), 'ratchet-ui-guidance-lint-')), 'ratchet-calls.jsonl')
    server = await startMainServer({
      projects: [{ repo: sandbox.repo, stateDir: sandbox.stateDir, mode: 'operate', ratchetEntry: FAKE_RATCHET }],
      trapRoots: [sandbox.stateDir],
      ratchetLog: log,
    })
    id = server.projects[0]?.id as string
  }, 60_000)

  afterAll(async () => {
    await server?.close()
    await sandbox?.dispose()
    if (log) rmSync(join(log, '..'), { recursive: true, force: true })
  })

  it('the server refuses each trespass pattern in task guidance with 400, and starts no Ratchet process', async () => {
    for (const text of texts()) {
      const response = await fetch(`${server.url}/api/projects/${id}/commands`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ action: 'task.tell', params: { taskId: 'add', text } }),
      })
      expect(response.status, text).toBe(400)
      expect(((await response.json()) as { error: { message: string } }).error.message, text).toMatch(/names /)
    }
    expect(existsSync(log), 'a refused request reached ratchet').toBe(false)
  })

  it('Ratchet’s own task tell refuses each of them and stores nothing', async () => {
    for (const text of texts()) {
      const result = sandbox.ratchet(['task', 'tell', 'add', '--', text])
      expect(result.code, `${text}\n${result.stderr}`).not.toBe(0)
    }
    expect((sandbox.task('add') as { guidance?: unknown[] }).guidance ?? []).toEqual([])
    expect(sandbox.journal().filter((e) => e.type.startsWith('guidance.'))).toEqual([])
  })
})
