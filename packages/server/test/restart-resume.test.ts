/**
 * A browser tab outlives a restart of the server and resumes with the last revision it saw (ARCHITECTURE §10).
 * Revisions are per process, so the new process must not take that number for one of its own: the tab has to
 * get a fresh snapshot, never silence ("you are current") over a state that changed while the server was down.
 * Two real server processes, one data directory (issue r-live-state-pass-1-medium, item 1).
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { copyFixture, WRITE } from './support/ui.ts'
import { connect } from './support/ws-client.ts'

const MAIN = resolve(import.meta.dirname, '..', 'src', 'main.ts')

interface Served {
  url: string
  stop(): Promise<void>
}

/** `ratchet-ui serve` as a process of its own, on loopback and a free port. */
function serve(dataDir: string): Promise<Served> {
  const child: ChildProcess = spawn(
    process.execPath,
    [MAIN, 'serve', '--host', '127.0.0.1', '--port', '0', '--data', dataDir],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  )
  const stop = () =>
    new Promise<void>((done) => {
      if (child.exitCode !== null) return done()
      child.once('exit', () => done())
      child.kill('SIGTERM')
    })
  return new Promise((ready, failed) => {
    let out = ''
    child.stdout?.on('data', (chunk) => {
      out += chunk
      const url = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out)?.[1]
      if (url) ready({ url, stop })
    })
    child.once('exit', (code) => failed(new Error(`the server exited with ${code} before it listened: ${out}`)))
  })
}

describe('resuming after the server was restarted', () => {
  const cleanups: (() => void | Promise<void>)[] = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  it('a tab that resumes with a revision of the earlier process gets a fresh snapshot of the project and of the list', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ratchet-ui-restart-'))
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
    const fixture = copyFixture()
    cleanups.push(() => fixture.dispose())

    const first = await serve(dataDir)
    cleanups.push(() => first.stop())
    const added = await fetch(`${first.url}/api/projects`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ repo: fixture.repo, stateDir: fixture.stateDir }),
    })
    expect(added.status).toBe(201)
    const { project } = (await added.json()) as { project: { id: string } }
    const tab = await connect(first.url)
    tab.send({ t: 'sub', id: 1, topic: { k: 'project', p: project.id } })
    tab.send({ t: 'sub', id: 2, topic: { k: 'projects' } })
    const seen = (await tab.next((frame) => frame.t === 'snap' && frame.id === 1)).rev as number
    const listSeen = (await tab.next((frame) => frame.t === 'snap' && frame.id === 2)).rev as number
    tab.close()
    await first.stop()

    // While the server is down the project moves on: a task is withdrawn.
    const taskFile = join(fixture.stateDir, 'tasks', 'T0076.json')
    const task = JSON.parse(readFileSync(taskFile, 'utf8')) as Record<string, unknown>
    expect(task.status).toBe('ready')
    writeFileSync(taskFile, JSON.stringify({ ...task, status: 'superseded' }))

    const second = await serve(dataDir)
    cleanups.push(() => second.stop())
    const resumed = await connect(second.url)
    resumed.send({ t: 'sub', id: 1, topic: { k: 'project', p: project.id }, since: seen })
    resumed.send({ t: 'sub', id: 2, topic: { k: 'projects' }, since: listSeen })
    const snapshot = await resumed.next((frame) => frame.t === 'snap' && frame.id === 1, 10_000)
    const tasks = (snapshot.data as { tasks: { id: string; status: string }[] }).tasks
    expect(tasks.find((entry) => entry.id === 'T0076')?.status).toBe('superseded')
    await resumed.next((frame) => frame.t === 'snap' && frame.id === 2, 10_000)
    resumed.close()
  }, 60_000)
})
