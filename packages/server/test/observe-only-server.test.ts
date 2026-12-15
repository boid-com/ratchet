/**
 * `serve --observe-only` (lane I, SERVE): a server for a run someone else operates. Every project is served
 * observe-only whatever mode is stored, and the API refuses every way to operate one: switching a project to
 * operate, adding one to operate, the New project wizard and any command. The stored mode is kept, so the same
 * data directory served without the option operates again. `GET /api/me` tells the interface.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Me, ProjectsResponse } from '@ratchet-ui/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { startRatchetUi } from '../src/compose.ts'
import { copyFixture, startTestUi, type TestUi, WRITE } from './support/ui.ts'

const settingsFor = (dataDir: string, observeOnly: boolean) => ({
  host: '127.0.0.1',
  port: 0,
  requireLogin: false,
  observeOnly,
  dataDir,
  previewPort: null,
  user: 'tester',
  allowedHosts: [],
})

async function modes(url: string): Promise<string[]> {
  const list = (await (await fetch(`${url}/api/projects`)).json()) as ProjectsResponse
  return list.projects.map((item) => item.project.mode)
}

describe('serve --observe-only: every project is only watched, and nothing can make one operated', () => {
  let test: TestUi
  let fixture: ReturnType<typeof copyFixture>
  let other: ReturnType<typeof copyFixture>
  afterEach(async () => {
    await test?.close()
    fixture?.dispose()
    other?.dispose()
  })

  it('serves a project stored as operate as observe-only and refuses every way to operate one; the stored mode survives', async () => {
    test = await startTestUi()
    fixture = copyFixture()
    mkdirSync(join(fixture.repo, '.git'))
    const added = await fetch(`${test.url}/api/projects`, {
      method: 'POST',
      headers: WRITE,
      body: JSON.stringify({ repo: fixture.repo, stateDir: fixture.stateDir, mode: 'operate' }),
    })
    const { project } = (await added.json()) as { project: { id: string } }
    expect(await modes(test.url)).toEqual(['operate'])
    await test.stop()

    const watching = await startRatchetUi({
      settings: settingsFor(test.dataDir, true),
      candidates: { systemdDirs: [], searchRoots: [] },
      webRoot: join(test.root, 'web'),
    })
    const url = watching.server.url
    try {
      expect(watching.observeOnly).toBe(true)
      expect(await modes(url)).toEqual(['observe'])
      const view = (await (await fetch(`${url}/api/projects/${project.id}`)).json()) as {
        view: { project: { mode: string } }
      }
      expect(view.view.project.mode).toBe('observe')
      const me = (await (await fetch(`${url}/api/me`)).json()) as Me
      expect(me).toEqual({ user: 'tester', loginRequired: false, authenticated: true, observeOnly: true })

      const refusals = {
        'switch to operate': await fetch(`${url}/api/projects/${project.id}`, {
          method: 'PATCH',
          headers: WRITE,
          body: JSON.stringify({ mode: 'operate' }),
        }),
        'a command': await fetch(`${url}/api/projects/${project.id}/commands`, {
          method: 'POST',
          headers: WRITE,
          body: JSON.stringify({ action: 'run.pause', params: {} }),
        }),
        'the New project wizard': await fetch(`${url}/api/setup`, {
          method: 'POST',
          headers: WRITE,
          body: JSON.stringify({ path: join(test.root, 'search') }),
        }),
        'a wizard step': await fetch(`${url}/api/setup/any/init`, { method: 'POST', headers: WRITE, body: '{}' }),
      }
      for (const [what, response] of Object.entries(refusals)) {
        expect(response.status, what).toBe(403)
        expect(((await response.json()) as { error: { code: string } }).error.code, what).toBe('observe_only')
      }
      const switched = (await (
        await fetch(`${url}/api/projects/${project.id}`, {
          method: 'PATCH',
          headers: WRITE,
          body: JSON.stringify({ mode: 'operate' }),
        })
      ).json()) as { error: { message: string } }
      expect(switched.error.message).toBe('this server only watches its projects: it was started with --observe-only')

      // Another project cannot come in operated; observed, it can (and a rename keeps the stored mode).
      other = copyFixture()
      mkdirSync(join(other.repo, '.git'))
      const operated = await fetch(`${url}/api/projects`, {
        method: 'POST',
        headers: WRITE,
        body: JSON.stringify({ repo: other.repo, stateDir: other.stateDir, mode: 'operate' }),
      })
      expect(operated.status).toBe(403)
      const observed = await fetch(`${url}/api/projects`, {
        method: 'POST',
        headers: WRITE,
        body: JSON.stringify({ repo: other.repo, stateDir: other.stateDir }),
      })
      expect(observed.status).toBe(201)
      const renamed = await fetch(`${url}/api/projects/${project.id}`, {
        method: 'PATCH',
        headers: WRITE,
        body: JSON.stringify({ name: 'watched' }),
      })
      expect(((await renamed.json()) as { project: { mode: string } }).project.mode).toBe('observe')
    } finally {
      await watching.close()
    }

    // Without the option the same data directory operates the first project again: it was never rewritten.
    const operating = await startRatchetUi({
      settings: settingsFor(test.dataDir, false),
      candidates: { systemdDirs: [], searchRoots: [] },
      webRoot: join(test.root, 'web'),
    })
    try {
      const list = (await (await fetch(`${operating.server.url}/api/projects`)).json()) as ProjectsResponse
      const byId = new Map(list.projects.map((item) => [item.project.id, item.project]))
      expect(byId.get(project.id)).toMatchObject({ mode: 'operate', name: 'watched' })
      expect([...byId.values()].map((p) => p.mode).sort()).toEqual(['observe', 'operate'])
      const me = (await (await fetch(`${operating.server.url}/api/me`)).json()) as Me
      expect(me.observeOnly).toBe(false)
    } finally {
      await operating.close()
    }
  }, 60_000)
})
