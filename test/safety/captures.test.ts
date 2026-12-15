/**
 * Safety: the one route where a request becomes a shell command (a capture recipe, REV-10, lane F's E8) is
 * guarded like every state-changing request (TESTING §4.8, ARCHITECTURE §9.1): no `X-Ratchet-UI` header,
 * a non-JSON body or another origin is refused, and an observe-only project never gets a recipe (SEC-2).
 * A marker file shows that no refused recipe ever ran. Black-box, on the product server.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type SafetyServer, startMainServer } from '../../tools/safety/exercise.ts'
import { createSandbox, type Sandbox } from '../../tools/sandbox/index.ts'

describe('safety suite: a capture recipe runs a command, so it is guarded (TESTING §4.8, SEC-2)', () => {
  let operate: Sandbox
  let observe: Sandbox
  let server: SafetyServer
  let scratch: string
  let marker: string
  let ids: { operate: string; observe: string }
  const recipe = (id: string) => `${server.url}/api/projects/${id}/captures/recipe`
  const send = (url: string, method: string, headers: Record<string, string>, body?: unknown) =>
    fetch(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const JSON_WRITE = { 'X-Ratchet-UI': '1', 'Content-Type': 'application/json' }

  beforeAll(async () => {
    operate = await createSandbox()
    observe = await createSandbox()
    scratch = mkdtempSync(join(tmpdir(), 'ratchet-ui-captures-'))
    marker = join(scratch, 'recipe-ran')
    server = await startMainServer({
      projects: [
        { repo: operate.repo, stateDir: operate.stateDir, mode: 'operate' },
        { repo: observe.repo, stateDir: observe.stateDir },
      ],
      trapRoots: [observe.stateDir],
    })
    ids = { operate: server.projects[0]?.id as string, observe: server.projects[1]?.id as string }
  }, 60_000)

  afterAll(async () => {
    await server?.close()
    await operate?.dispose()
    await observe?.dispose()
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  })

  it('refuses setting or running a recipe without the header, as a form post, or from another origin', async () => {
    const evil = { command: `touch ${marker}` }
    const attempts: Array<[string, Response]> = [
      ['no header', await send(recipe(ids.operate), 'PUT', { 'Content-Type': 'application/json' }, evil)],
      [
        'a form post',
        await send(recipe(ids.operate), 'PUT', { 'X-Ratchet-UI': '1', 'Content-Type': 'text/plain' }, evil),
      ],
      [
        'another origin',
        await send(recipe(ids.operate), 'PUT', { ...JSON_WRITE, Origin: 'http://evil.example' }, evil),
      ],
      ['run, no header', await send(`${server.url}/api/projects/${ids.operate}/captures/run`, 'POST', {})],
    ]
    for (const [what, response] of attempts) expect(response.status, what).toBe(403)
    const status = (await (await fetch(`${server.url}/api/projects/${ids.operate}/captures`)).json()) as {
      recipe: unknown
    }
    expect(status.recipe).toBeNull()
    expect(existsSync(marker), 'a refused recipe ran').toBe(false)
  })

  it('an observe-only project gets no recipe even from a proper request', async () => {
    const response = await send(recipe(ids.observe), 'PUT', JSON_WRITE, { command: `touch ${marker}` })
    expect(response.status).toBe(403)
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('observe_only')
    expect(existsSync(marker)).toBe(false)
  })

  it('a proper request from this interface sets and removes one (the guards are not refusing everything)', async () => {
    expect((await send(recipe(ids.operate), 'PUT', JSON_WRITE, { command: 'exit 0' })).status).toBe(200)
    expect((await send(recipe(ids.operate), 'DELETE', { 'Content-Type': 'application/json' })).status).toBe(403)
    expect((await send(recipe(ids.operate), 'DELETE', JSON_WRITE)).status).toBe(200)
  })
})
