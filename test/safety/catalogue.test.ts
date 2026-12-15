/**
 * Safety suite item 3 (TESTING §4.3): only catalogue actions are accepted, their parameters are validated,
 * and free text never becomes an option of the Ratchet command line (`--` separates it). Black-box: an
 * operate-mode sandbox on the product server, whose Ratchet entry point is a fake that records its argv.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FAKE_RATCHET, type SafetyServer, startMainServer } from '../../tools/safety/exercise.ts'
import { createSandbox, type Sandbox, waitFor } from '../../tools/sandbox/index.ts'

const HEADERS = { 'X-Ratchet-UI': '1', 'Content-Type': 'application/json' }

describe('safety suite: the action catalogue (TESTING §4.3, SEC-3)', () => {
  let sandbox: Sandbox
  let server: SafetyServer
  let log: string
  let id: string
  const post = (body: unknown, headers: Record<string, string> = HEADERS) =>
    fetch(`${server.url}/api/projects/${id}/commands`, { method: 'POST', headers, body: JSON.stringify(body) })

  beforeAll(async () => {
    sandbox = await createSandbox()
    log = join(mkdtempSync(join(tmpdir(), 'ratchet-ui-catalogue-')), 'ratchet-calls.jsonl')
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

  it('refuses an action that is not in the catalogue, unknown or invalid parameters, and a missing header', async () => {
    expect((await post({ action: 'gc', params: {} })).status).toBe(400)
    expect((await post({ action: 'trust', params: {} })).status).toBe(400)
    expect((await post({ action: 'note.add', params: { text: 'x', extra: '--json' } })).status).toBe(400)
    expect((await post({ action: 'note.add', params: { text: 42 } })).status).toBe(400)
    expect(
      (await post({ action: 'note.add', params: { text: 'hi' } }, { 'Content-Type': 'application/json' })).status,
    ).toBe(403)
    expect(existsSync(log), 'a refused request reached ratchet').toBe(false)
  })

  it('passes free text that looks like options after `--`, as one argument', async () => {
    const text = '--json --repo /etc -h; rm -rf /'
    const r = await post({ action: 'note.add', params: { text } })
    expect(r.status).toBe(202)
    const call = await waitFor(
      () =>
        existsSync(log) &&
        readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { argv: string[] })
          .find((c) => c.argv.includes(text)),
      { what: 'the note command' },
    )
    const at = call.argv.indexOf(text)
    expect(call.argv.indexOf('--')).toBeGreaterThanOrEqual(0)
    expect(call.argv.indexOf('--')).toBeLessThan(at)
    // The only --repo is the project's own (options are written --name=value, so values cannot be split off).
    expect(call.argv.filter((a) => a.startsWith('--repo'))).toEqual([`--repo=${sandbox.repo}`])
  })
})
