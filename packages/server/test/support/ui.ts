import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createDshSessionLog, dshProjectKey } from '../../../../tools/sandbox/dsh-log.ts'
import { type RatchetUi, startRatchetUi, type UiOptions } from '../../src/compose.ts'
import type { ServerSettings } from '../../src/config.ts'

import { generatedProject, writeStateDir } from '../helpers/generated-project.ts'
export const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..', '..')

export interface TestUi {
  ui: RatchetUi
  url: string
  dataDir: string
  root: string
  /** Stop the server, keeping its data directory (a restart reads it again). */
  stop(): Promise<void>
  close(): Promise<void>
}

export async function startTestUi(
  options: Partial<Omit<UiOptions, 'settings'>> & { settings?: Partial<ServerSettings> } = {},
): Promise<TestUi> {
  const root = mkdtempSync(join(tmpdir(), 'ratchet-ui-test-'))
  const dataDir = join(root, 'data')
  for (const dir of ['systemd', 'cache', 'search', 'web']) mkdirSync(join(root, dir))
  // A stand-in for the built client, so server tests do not depend on `npm run build` having run.
  writeFileSync(join(root, 'web', 'index.html'), '<!doctype html><title>Ratchet UI</title>')
  const ui = await startRatchetUi({
    webRoot: join(root, 'web'),
    ...options,
    settings: {
      host: '127.0.0.1',
      port: 0,
      requireLogin: false,
      observeOnly: false,
      dataDir,
      previewPort: null,
      user: 'tester',
      allowedHosts: [],
      ...options.settings,
    },
    candidates: {
      systemdDirs: [join(root, 'systemd')],
      ratchetCache: join(root, 'cache'),
      searchRoots: [join(root, 'search')],
      ...options.candidates,
    },
  })
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await ui.close()
  }
  return {
    ui,
    url: ui.server.url,
    dataDir,
    root,
    stop,
    async close() {
      await stop()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

const SAMPLE_CWD = '/example/checkout'
export const SAMPLE_WORKER = {
  taskId: 'T0022',
  attempt: 1,
  role: 'worker',
  sessionId: 'session-00000000-0000-4000-8000-000000000001',
  dir: '--' + dshProjectKey(SAMPLE_CWD) + '--',
  cwd: SAMPLE_CWD,
}

/** A disposable sample with both completed and unfinished work, generated without captured sessions. */
export function copyFixture(): { repo: string; stateDir: string; dispose(): void } {
  const root = mkdtempSync(join(tmpdir(), 'ratchet-ui-fixture-'))
  const repo = join(root, 'sample-project')
  const stateDir = join(repo, 'state')
  const generated = generatedProject({ tasks: 79, requirements: 12 })
  writeStateDir(stateDir, generated)
  const record = (file: string, value: unknown) => writeFileSync(join(stateDir, file), JSON.stringify(value))
  for (const folder of ['escalations', 'dsh', 'evidence', 'requests']) mkdirSync(join(stateDir, folder))
  mkdirSync(join(repo, 'dsh-sessions', 'sample'), { recursive: true })
  record('config.json', {
    version: 1,
    roles: { worker: ['local'] },
    runners: { local: { preset: 'dsh', profile: 'headless', env: {} } },
    limits: { attemptSeconds: 30 },
    monitor: { pollSeconds: 1, stallSeconds: 120, silenceSeconds: 240 },
    verification: { timeoutSec: 90 },
    tick: { maxSeconds: 600 },
    project: { regression: { timeoutSec: 60 } },
  })
  record('state.json', { version: 1, tick: 37, integration: '5'.repeat(40) })
  for (const task of generated.tasks) {
    const status = task.id === 'T0076' ? 'ready' : task.status
    const attempts = task.id === 'T0022' ? [{ n: 1, runner: 'local', outcome: 'accepted' }] : task.attempts
    record('tasks/' + task.id + '.json', {
      ...task,
      status,
      attempts,
      goal: 'Complete ' + task.id,
      origin: 'human',
      kind: 'change',
    })
  }
  mkdirSync(join(stateDir, 'evidence/T0022/1'), { recursive: true })
  writeFileSync(join(stateDir, 'evidence/T0022/1/brief.md'), 'Change a single file.\n')
  record('evidence/T0022/1/outcome.json', { outcome: 'accepted' })
  const { taskId, attempt, sessionId, cwd } = SAMPLE_WORKER
  const session = createDshSessionLog({
    sessionsRoot: join(repo, 'dsh-sessions'),
    cwd,
    sessionId,
    prompt: 'Count items in the basket.',
    id: randomUUID,
    now: () => Date.UTC(2026, 10, 18, 9, 0, 2),
  })
  session.start()
  session.step({ text: 'I checked the quantity and the result is three.' })
  session.finish(true, 'The basket count is correct.')
  const attemptDir = join(stateDir, 'evidence', taskId, String(attempt))
  const header = { type: 'session', sessionId, cwd }
  writeFileSync(join(attemptDir, 'worker.out'), JSON.stringify(header) + '\n')
  writeFileSync(join(attemptDir, 'worker.err'), '')
  record('lock', { pid: 998000, mode: 'tick', host: 'runner', token: 'sample', startedAt: '2026-11-18T09:00:00.000Z' })
  for (let i = 1; i <= 40; i++) {
    const id = 'E' + String(i).padStart(4, '0')
    record('escalations/' + id + '.json', {
      id,
      taskId: null,
      kind: 'infra',
      status: 'answered',
      raisedAt: '2026-11-18T10:00:00.000Z',
      question: 'Which test runner is available?',
      answer: 'Use the project test command.',
      resolvedAt: '2026-11-18T11:30:00.000Z',
    })
  }
  writeFileSync(join(stateDir, 'DECISIONS.md'), '# Decisions\n\nUse the local checks.\n')
  const notes = Array.from(
    { length: 8 },
    (_, i) => '## 2026-11-18T10:0' + i + ':00.000Z from operator\n\nNote number ' + i + '.\n',
  )
  writeFileSync(join(stateDir, 'NOTES.md'), '# Notes\n\n' + notes.join('\n'))
  const lines: string[] = []
  function emit(type: string, detail: Record<string, unknown> = {}) {
    const seq = lines.length + 1
    const ts = new Date(Date.UTC(2026, 10, 18, 9, 0, seq)).toISOString()
    lines.push(JSON.stringify({ type, seq, ts, ...detail }))
  }
  for (let tick = 1; tick <= 26; tick++) {
    const taskId = tick % 2 === 1 ? 'T0022' : 'T0001'
    emit('tick.start', { tick })
    emit('attempt.start', { tick, taskId, runner: 'local', attempt: tick })
    emit('verify.result', { tick, taskId, runner: 'local', attempt: tick, ms: 3000 })
    emit('attempt.end', { tick, taskId, runner: 'local', attempt: tick, outcome: 'accepted', ms: (tick + 8) * 1000 })
    emit('tick.end', { tick, attempts: 1 })
    if (tick <= 10) emit('decisions.changed', { by: 'operator' })
    if (tick <= 2) emit('human.action', { action: 'decide', id: 'E000' + tick })
  }
  // More than three thousand rows exercise multi-page REST and socket history.
  while (lines.length < 3122) emit('tick.idle', { tick: lines.length })
  writeFileSync(join(stateDir, 'journal', 'journal.jsonl'), lines.join('\n') + '\n')
  writeFileSync(
    join(stateDir, 'dsh', 'worker.patch.yml'),
    '- insert:\n    - name: "/opt/releases/1111111111111111111111111111111111111111/ratchet-gate/index.js"\n',
  )
  return { repo, stateDir, dispose: () => rmSync(root, { recursive: true, force: true }) }
}

export const WRITE = { 'x-ratchet-ui': '1', 'content-type': 'application/json' }

/** Path → size, mode and SHA-256 of every file under a directory. */
export function manifest(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name)
      if (entry.isDirectory()) walk(full)
      else {
        const stat = statSync(full)
        out[full] =
          `${stat.size}:${stat.mode}:${stat.mtimeMs}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`
      }
    }
  }
  walk(dir)
  return out
}
