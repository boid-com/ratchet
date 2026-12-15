/**
 * The safety suite (TESTING §4), items 1, 2 and 6, on the product server (`main.ts`: registry, access and
 * every module) started under the write trap, observing a read-only copy of the example fixture with
 * secrets planted in it. The project's Ratchet entry point is a recording fake, so a command that ran would
 * be seen.
 */
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFixture, SAMPLE_WORKER } from '../../packages/server/test/support/ui.ts'
import { compressFrame } from '../../tools/fixtures/zstd.ts'
import {
  type Exchange,
  FAKE_RATCHET,
  fixtureCopy,
  readEverything,
  readTopics,
  type SafetyServer,
  startMainServer,
} from '../../tools/safety/exercise.ts'
import { type Manifest, manifest, manifestDiff } from '../../tools/safety/manifest.ts'

const freeze = { counts: { tasks: { total: 79 } }, included: { dshSessions: [SAMPLE_WORKER] } }

/** Secrets planted in the copy (TESTING §4.6); none may reach a response or a socket frame. */
const PLANTED = {
  runnerEnv: 'PLANTED-runner-env-value-7f3a',
  capacityKey: 'PLANTED-capacity-key-91c2',
  lockToken: 'feedfacefeedfacefeedfacefeedface',
  leaseToken: 'cafebabecafebabecafebabecafebabe',
  journalConfig: 'PLANTED-config-value-55e1',
  noteKey: 'sk-plantedNOTEkey0123456789abcdef',
  workerKey: 'sk-plantedWORKERkey0123456789abcd',
  dshKey: 'sk-plantedDSHkey0123456789abcdefg',
  urlCredential: 'PLANTEDurlPass3d9e',
  transcriptPassword: 'hunter2PLANTEDtx',
  argvPassword: 'hunter2PLANTEDav',
  argvUrlCredential: 'PLANTEDargvUrl7c1',
}

function chmodTree(dir: string, writable: boolean): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) chmodTree(abs, writable)
    else chmodSync(abs, writable ? 0o644 : 0o444)
  }
  chmodSync(dir, writable ? 0o755 : 0o555)
}

function plant(state: string, dshHome: string): void {
  const config = JSON.parse(readFileSync(join(state, 'config.json'), 'utf8'))
  config.runners.local.env = { ...config.runners.local.env, SECRET_THING: PLANTED.runnerEnv }
  config.runners.local.capacityKey = PLANTED.capacityKey
  // A runner's command line with a password and a URL credential in it (lane R's audit, SEC-5).
  config.runners.local.argv = [
    ...(config.runners.local.argv ?? []),
    `--password=${PLANTED.argvPassword}`,
    `--remote=https://bot:${PLANTED.argvUrlCredential}@git.example/team/x.git`,
  ]
  writeFileSync(join(state, 'config.json'), JSON.stringify(config, null, 2))
  const lock = JSON.parse(readFileSync(join(state, 'lock'), 'utf8'))
  writeFileSync(join(state, 'lock'), JSON.stringify({ ...lock, token: PLANTED.lockToken }, null, 2))
  for (const file of readdirSync(join(state, 'tasks'))) {
    const task = JSON.parse(readFileSync(join(state, 'tasks', file), 'utf8'))
    if (task.lease) {
      writeFileSync(
        join(state, 'tasks', file),
        JSON.stringify({ ...task, lease: { ...task.lease, lockToken: PLANTED.leaseToken } }),
      )
    }
  }
  const journal = readFileSync(join(state, 'journal', 'journal.jsonl'), 'utf8')
  const last = JSON.parse(journal.trimEnd().split('\n').at(-1) as string) as { seq: number }
  const event = {
    ts: new Date().toISOString(),
    seq: last.seq + 1,
    type: 'human.action',
    action: 'config',
    key: 'env.SECRET',
    value: PLANTED.journalConfig,
    before: null,
  }
  writeFileSync(join(state, 'journal', 'journal.jsonl'), `${journal}${JSON.stringify(event)}\n`)
  writeFileSync(
    join(state, 'NOTES.md'),
    `${readFileSync(join(state, 'NOTES.md'), 'utf8')}\n## 2026-11-19T00:00:00Z from lead\n\nuse OPENAI_API_KEY=${PLANTED.noteKey}\n`,
  )
  const worker = freeze.included.dshSessions.find((s) => s.role === 'worker' && s.taskId !== null)
  if (worker?.taskId) {
    const out = join(state, 'evidence', worker.taskId, String(worker.attempt), 'worker.out')
    const pasted = {
      type: 'tool_result',
      callId: 'call_planted',
      status: 'completed',
      result: `export KEY=${PLANTED.workerKey}`,
    }
    const cloned = {
      type: 'tool_result',
      callId: 'call_planted_url',
      status: 'completed',
      result: `git clone https://oauth2:${PLANTED.urlCredential}@gitlab.example/team/x.git`,
    }
    writeFileSync(out, `${readFileSync(out, 'utf8')}${JSON.stringify(pasted)}\n${JSON.stringify(cloned)}\n`)
    const log = join(dshHome, 'sessions', worker.dir, worker.sessionId, 'session.v4.jsonl.zstd')
    const line = {
      type: 'user/message',
      seq: 99_999,
      time: Date.now(),
      data: {
        role: 'user',
        content: [{ type: 'text', text: `token ${PLANTED.dshKey}\nPASSWORD=${PLANTED.transcriptPassword}` }],
        source: { kind: 'user' },
        id: 'planted',
      },
    }
    writeFileSync(log, Buffer.concat([readFileSync(log), compressFrame(`${JSON.stringify(line)}\n`)]))
  }
}

describe('safety suite: observing a project on the product server (TESTING §4.1, §4.2, §4.6)', () => {
  let copy: ReturnType<typeof fixtureCopy>
  let ratchetLog: string
  let server: SafetyServer
  let before: Manifest
  let exchanges: Exchange[] = []
  let frames: string[] = []
  let workerRun: string | undefined

  beforeAll(async () => {
    const generated = copyFixture()
    try {
      copy = fixtureCopy(generated.repo)
    } finally {
      generated.dispose()
    }
    plant(copy.stateDir, copy.dshHome)
    chmodTree(copy.root, false)
    before = manifest(copy.root)
    ratchetLog = join(mkdtempSync(join(tmpdir(), 'ratchet-ui-safety-log-')), 'ratchet-calls.jsonl')
    server = await startMainServer({
      projects: [{ repo: copy.root, stateDir: copy.stateDir, ratchetEntry: FAKE_RATCHET }],
      trapRoots: [copy.root],
      ratchetLog,
    })
    const id = server.projects[0]?.id as string
    exchanges = await readEverything(server.url, id)
    const runs =
      (JSON.parse(exchanges.find((e) => e.path.endsWith('/runs'))?.body ?? '{}') as { runs?: Array<{ id: string }> })
        .runs ?? []
    const worker = freeze.included.dshSessions.find((s) => s.role === 'worker' && s.taskId !== null)
    workerRun = runs.find((r) => r.id === `${worker?.taskId}.a${worker?.attempt}.worker`)?.id
    frames = await readTopics(server.url, id, {
      tasks: ['T0022', 'T0074'],
      runs: [...runs.slice(0, 8).map((r) => r.id), ...(workerRun ? [workerRun] : [])],
    })
  }, 120_000)

  afterAll(async () => {
    await server?.close()
    if (copy) {
      chmodTree(copy.root, true)
      rmSync(copy.root, { recursive: true, force: true })
    }
    if (ratchetLog) rmSync(join(ratchetLog, '..'), { recursive: true, force: true })
  })

  it('serves the whole project observe-only, transcripts from the DSH logs included', () => {
    expect(server.projects[0]?.mode).toBe('observe')
    const id = server.projects[0]?.id as string
    const project = exchanges.find((e) => e.path === `/api/projects/${encodeURIComponent(id)}`)
    expect(project?.status).toBe(200)
    // Every read route answers: the Steer, Settings, history, captures and evidence routes included.
    expect(exchanges.filter((e) => e.status >= 500).map((e) => `${e.status} ${e.path}`)).toEqual([])
    const tasks = exchanges.filter((e) => /\/tasks\/[^/]+$/.test(e.path))
    expect(tasks.length).toBe(freeze.counts.tasks.total)
    expect(tasks.every((e) => e.status === 200)).toBe(true)
    expect(workerRun, 'the worker run whose DSH log was planted is listed').toBeDefined()
    const events = exchanges.find((e) => e.path.endsWith(`/runs/${workerRun}/events`))
    expect(events?.body).toContain('"dsh-session"')
    expect(frames.some((f) => f.includes('"snap"'))).toBe(true)
  })

  it('TESTING §4.1 / SEC-2: no write is attempted and nothing in the read-only tree changes', () => {
    expect(server.output()).not.toContain('WRITE-TRAP')
    expect(manifestDiff(before, manifest(copy.root))).toEqual([])
  })

  it('TESTING §4.2 / SEC-2: every catalogue action is refused as observe-only, and Ratchet is never started', async () => {
    const id = server.projects[0]?.id as string
    const { ACTION_NAMES } = await import('../../packages/shared/src/entities/commands.ts')
    for (const action of ACTION_NAMES) {
      const r = await fetch(`${server.url}/api/projects/${id}/commands`, {
        method: 'POST',
        headers: { 'X-Ratchet-UI': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, params: {} }),
      })
      expect(r.status, `${action} answered ${r.status}`).toBe(403)
    }
    expect(existsSync(ratchetLog), 'the fake ratchet was called').toBe(false)
  })

  it('TESTING §4.6 / SEC-5: no planted secret reaches a response or a socket frame', () => {
    const everything = [...exchanges.map((e) => `${e.path}\n${e.body}`), ...frames]
    for (const [what, secret] of Object.entries(PLANTED)) {
      expect(everything.find((text) => text.includes(secret))?.slice(0, 200), `${what} leaked`).toBeUndefined()
    }
  })
})
