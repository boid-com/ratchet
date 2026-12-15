/**
 * The safety suite for `serve --observe-only` (lane I, SERVE: the owner's website for a run someone else
 * operates). The product server (`main.ts`) runs under the write trap with that option, over a copy of the
 * platformer fixture that was registered to be **operated** and whose Ratchet entry point is a recording
 * fake. It serves the project observe-only, every read answers, every way to operate it is refused, no write
 * is attempted, nothing in the tree changes and Ratchet is never started.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copyFixture } from '../../packages/server/test/support/ui.ts'
import { ACTION_NAMES } from '../../packages/shared/src/entities/commands.ts'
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

const WRITE = { 'X-Ratchet-UI': '1', 'Content-Type': 'application/json' }

describe('safety suite: a server started with --observe-only over a project registered to be operated', () => {
  let copy: ReturnType<typeof fixtureCopy>
  let ratchetLog: string
  let server: SafetyServer
  let before: Manifest
  let exchanges: Exchange[] = []
  const refused: { what: string; status: number; code: string }[] = []

  beforeAll(async () => {
    const generated = copyFixture()
    try {
      copy = fixtureCopy(generated.repo)
    } finally {
      generated.dispose()
    }
    // Operate mode is for git repositories: registered as one, so only the server's option can watch it.
    mkdirSync(join(copy.root, '.git'))
    before = manifest(copy.root)
    ratchetLog = join(mkdtempSync(join(tmpdir(), 'ratchet-ui-safety-log-')), 'ratchet-calls.jsonl')
    server = await startMainServer({
      projects: [{ repo: copy.root, stateDir: copy.stateDir, mode: 'operate', ratchetEntry: FAKE_RATCHET }],
      trapRoots: [copy.root],
      ratchetLog,
      serverArgs: ['--observe-only'],
    })
    const id = server.projects[0]?.id as string
    exchanges = await readEverything(server.url, id)
    await readTopics(server.url, id, { tasks: ['T0022'] })
    const tries: [string, string, string, unknown][] = [
      ...ACTION_NAMES.map((action): [string, string, string, unknown] => [
        action,
        'POST',
        `/api/projects/${id}/commands`,
        { action, params: {} },
      ]),
      ['switch to operate', 'PATCH', `/api/projects/${id}`, { mode: 'operate' }],
      ['set up a project', 'POST', '/api/setup', { path: copy.root }],
      ['a set-up step', 'POST', '/api/setup/any/init', {}],
    ]
    for (const [what, method, path, body] of tries) {
      const response = await fetch(`${server.url}${path}`, { method, headers: WRITE, body: JSON.stringify(body) })
      const answer = (await response.json().catch(() => ({}))) as { error?: { code?: string } }
      refused.push({ what, status: response.status, code: answer.error?.code ?? '' })
    }
  }, 120_000)

  afterAll(async () => {
    await server?.close()
    if (copy) rmSync(copy.root, { recursive: true, force: true })
    if (ratchetLog) rmSync(join(ratchetLog, '..'), { recursive: true, force: true })
  })

  it('serves the project observe-only, says so, and every read answers', () => {
    expect(server.projects[0]?.mode).toBe('observe')
    expect(server.output()).toContain('observe-only: every project is only watched')
    const me = JSON.parse(exchanges.find((e) => e.path === '/api/me')?.body ?? '{}') as { observeOnly?: boolean }
    expect(me.observeOnly).toBe(true)
    expect(exchanges.filter((e) => e.status >= 500).map((e) => `${e.status} ${e.path}`)).toEqual([])
  })

  it('refuses every action, the switch to operate and the New project wizard as observe-only', () => {
    expect(refused.filter((r) => r.status !== 403 || r.code !== 'observe_only')).toEqual([])
    expect(refused.length).toBe(ACTION_NAMES.length + 3)
  })

  it('attempts no write, changes nothing in the tree and never starts Ratchet', () => {
    expect(server.output()).not.toContain('WRITE-TRAP')
    expect(manifestDiff(before, manifest(copy.root))).toEqual([])
    expect(existsSync(ratchetLog), 'the fake ratchet was called').toBe(false)
  })
})
