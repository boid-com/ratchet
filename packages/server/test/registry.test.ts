import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectsResponse } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { copyFixture, manifest, startTestUi, type TestUi, WRITE } from './support/ui.ts'
import { connect } from './support/ws-client.ts'

describe('WP A4.1: projects are added by path, listed live, changed and removed (PRJ-1…3, PRJ-5)', () => {
  let test: TestUi
  let fixture: ReturnType<typeof copyFixture>
  afterEach(async () => {
    await test?.close()
    fixture?.dispose()
  })

  it('adds a project as observe-only, lists it live, switches its mode, and forgets it without touching its files', async () => {
    test = await startTestUi()
    fixture = copyFixture()
    // Operate mode is for git repositories; the fixture is a plain directory.
    mkdirSync(join(fixture.repo, '.git'))
    const before = manifest(fixture.repo)
    const client = await connect(test.url)
    client.send({ t: 'sub', id: 1, topic: { k: 'projects' } })
    const snap = await client.next((frame) => frame.t === 'snap')
    expect((snap.data as ProjectsResponse).projects).toEqual([])

    const added = await fetch(`${test.url}/api/projects`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ repo: fixture.repo, stateDir: fixture.stateDir }),
    })
    expect(added.status).toBe(201)
    const { project } = (await added.json()) as { project: { id: string; mode: string; name: string } }
    expect(project).toMatchObject({ mode: 'observe', name: 'sample-project' })
    expect(project.id).toMatch(/^sample-project-[0-9a-f]{8}$/)

    const listed = await client.next(
      (frame) => frame.t === 'delta' && JSON.stringify(frame.changes).includes(project.id),
      5000,
    )
    expect(JSON.stringify(listed.changes)).toContain('"mode":"observe"')
    const list = (await (await fetch(`${test.url}/api/projects`)).json()) as ProjectsResponse
    expect(list.projects).toHaveLength(1)
    expect(list.projects[0]?.runState?.state).toBeDefined()
    expect(list.projects[0]?.project.repo).toBe(fixture.repo)

    const duplicate = await fetch(`${test.url}/api/projects`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ repo: fixture.repo, stateDir: fixture.stateDir }),
    })
    expect(duplicate.status).toBe(409)
    const notRatchet = await fetch(`${test.url}/api/projects`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ repo: test.root }),
    })
    expect(notRatchet.status).toBe(400)

    const patched = await fetch(`${test.url}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: WRITE,
      body: JSON.stringify({ mode: 'operate' }),
    })
    expect(((await patched.json()) as { project: { mode: string } }).project.mode).toBe('operate')
    await client.next((frame) => frame.t === 'delta' && JSON.stringify(frame.changes).includes('"mode":"operate"'))
    const view = (await (await fetch(`${test.url}/api/projects/${project.id}`)).json()) as {
      view: { project: { mode: string } }
    }
    expect(view.view.project.mode).toBe('operate')

    const removed = await fetch(`${test.url}/api/projects/${project.id}`, {
      method: 'DELETE',
      headers: { 'x-ratchet-ui': '1' },
    })
    expect(removed.status).toBe(204)
    await client.next((frame) => frame.t === 'delta' && JSON.stringify(frame.changes).includes('"op":"delete"'))
    expect(((await (await fetch(`${test.url}/api/projects`)).json()) as ProjectsResponse).projects).toEqual([])
    expect(manifest(fixture.repo)).toEqual(before)
    client.close()
  }, 30_000)

  it('keeps registered projects across a restart', async () => {
    test = await startTestUi()
    fixture = copyFixture()
    mkdirSync(join(fixture.repo, '.git'))
    await fetch(`${test.url}/api/projects`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ repo: fixture.repo, stateDir: fixture.stateDir, mode: 'operate' }),
    })
    await test.stop()
    const { startRatchetUi } = await import('../src/compose.ts')
    const again = await startRatchetUi({
      settings: {
        host: '127.0.0.1',
        port: 0,
        requireLogin: false,
        observeOnly: false,
        dataDir: test.dataDir,
        previewPort: null,
        user: 'tester',
        allowedHosts: [],
      },
      candidates: { systemdDirs: [], searchRoots: [] },
    })
    try {
      const list = (await (await fetch(`${again.server.url}/api/projects`)).json()) as ProjectsResponse
      expect(list.projects.map((item) => item.project.mode)).toEqual(['operate'])
    } finally {
      await again.close()
    }
  }, 30_000)
})
