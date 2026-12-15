import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type PreviewAccess,
  type PreviewExcerpt,
  PreviewExcerptSchema,
  type PreviewList,
  PreviewTextSchema,
} from '@ratchet-ui/shared'
import * as v from 'valibot'
import { afterEach, describe, expect, it } from 'vitest'
import { type RunningServer, startServer } from '../src/app.ts'
import { REDACTED } from '../src/redact.ts'
import { reviewModule } from '../src/review/module.ts'
import { EXCERPT_LIMITS, excerptOf, shownTextOf, TEXT_LIMIT } from '../src/review/previews/excerpt.ts'
import { sandboxProject } from './helpers/sandbox-project.ts'

/**
 * F-FU1: a text preview's tile shows its first lines, bounded and masked (SEC-5), instead of an empty box;
 * and the preview origin answers a fixed image that tells the page whether this browser can reach it.
 * F-FU2 item 1: the viewer shows a text preview masked too, from this origin; the file as written leaves the
 * preview origin only as a download by name.
 */
const P = 'demo-00000000'
/** A fake token in the shape GitHub's have: it must never reach the page. */
const TOKEN = 'ghp_1234567890abcdefghijABCDEFGHIJ123456'

describe('the first lines of a text preview', () => {
  it('are bounded in lines and width, without colour codes, and leave out a line cut in half', () => {
    const text = [
      '\x1b[32mGodot Engine v4.7.2\x1b[0m',
      `long ${'x'.repeat(400)}`,
      ...Array.from({ length: 30 }, (_, i) => `line ${i}`),
    ].join('\n')
    const all = excerptOf(Buffer.from(text), text.length)
    expect(all.lines).toHaveLength(EXCERPT_LIMITS.lines)
    expect(all.lines[0]).toBe('Godot Engine v4.7.2')
    expect(all.lines[1]).toHaveLength(EXCERPT_LIMITS.width)
    expect(all.lines[1]?.endsWith('…')).toBe(true)
    expect(all.more).toBe(true)

    // Only the first bytes were read: the last, partial line is not shown as if it were whole.
    const head = Buffer.from('first\nsecond\nthi')
    expect(excerptOf(head, 1000)).toEqual({ lines: ['first', 'second'], more: true })
    // A short file is shown whole.
    expect(excerptOf(Buffer.from('{\n  "ok": true\n}\n'), 16)).toEqual({
      lines: ['{', '  "ok": true', '}'],
      more: false,
    })
  })

  it('mask a secret before cutting a line, so no part of it is shown', () => {
    const line = `${'padding '.repeat(18)}GITHUB_TOKEN=${TOKEN}`
    const { lines } = excerptOf(Buffer.from(`${line}\nexport ${TOKEN}\n`), 500)
    expect(lines.join('\n')).not.toContain('ghp_')
    expect(lines.join('\n')).not.toContain('1234567890abcdef')
    expect(lines[1]).toContain(REDACTED)
  })
})

describe('the text the viewer shows (F-FU2)', () => {
  it('is whole lines, masked, without colour codes, and says how much of the file it covers', () => {
    const text = `\x1b[31mstart\x1b[0m\n\tindented GITHUB_TOKEN=${TOKEN}\n${'x'.repeat(100)}\npartial`
    const head = Buffer.from(text)
    const shown = shownTextOf(head, head.length + 50)
    expect(shown.text.split('\n')).toEqual(['start', `\tindented GITHUB_TOKEN=${REDACTED}`, 'x'.repeat(100)])
    expect(shown.text).not.toContain('ghp_')
    expect(shown.bytes).toBe(head.length + 50)
    expect(shown.shownBytes).toBe(Buffer.byteLength(text) - 'partial'.length)
    // A whole file is shown whole.
    expect(shownTextOf(Buffer.from('a\nb\n'), 4)).toEqual({ text: 'a\nb', bytes: 4, shownBytes: 4 })
  })
})

describe('the excerpt route and the reachability image (F-FU1)', () => {
  let server: RunningServer | null = null
  const dirs: string[] = []
  afterEach(async () => {
    await server?.close()
    server = null
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  async function serve(artifacts: Record<string, string>) {
    const state = mkdtempSync(join(tmpdir(), 'ratchet-ui-state-'))
    const data = mkdtempSync(join(tmpdir(), 'ratchet-ui-data-'))
    dirs.push(state, data)
    const attempt = join(state, 'evidence', 'T1', '1')
    mkdirSync(join(attempt, 'check.out.artifacts'), { recursive: true })
    const stored: Record<string, string> = {}
    const declared = Object.entries(artifacts).map(([path, body]) => {
      const sha = createHash('sha256').update(body).digest('hex')
      const ext = path.split('.').at(-1)
      stored[path] = join(attempt, 'check.out.artifacts', `${sha}.${ext}`)
      writeFileSync(stored[path], body)
      return {
        path,
        bytes: Buffer.byteLength(body),
        sha256: sha,
        storedPath: `/elsewhere/check.out.artifacts/${sha}.${ext}`,
      }
    })
    writeFileSync(
      join(attempt, 'gate.json'),
      JSON.stringify({
        endedAt: '2026-11-19T00:00:00Z',
        check: { evidence: { context: { renderer: 'hardware-amd' }, artifacts: declared } },
      }),
    )
    mkdirSync(join(state, 'tasks'))
    mkdirSync(join(state, 'journal'))
    writeFileSync(join(state, 'journal', 'journal.jsonl'), '')
    writeFileSync(join(state, 'state.json'), '{"integration":null}')
    writeFileSync(
      join(state, 'tasks', 'T1.json'),
      JSON.stringify({ id: 'T1', status: 'ready', updatedAt: 'x', attempts: [{ n: 1, outcome: 'gate-fail' }] }),
    )
    const project = sandboxProject({ id: P, repo: state, stateDir: state })
    server = await startServer({
      port: 0,
      modules: [reviewModule({ dataDir: data })],
      projects: { get: (id) => (id === P ? project.context : null), list: () => [project.context] },
    })
    const api = (path: string) => fetch(`${server?.url}/api/projects/${P}${path}`)
    const list = (await (await api('/previews')).json()) as PreviewList
    const byName = (name: string) => list.previews.find((p) => p.name === name)
    return { api, byName, stored }
  }

  it('gives a log’s first lines with a planted secret masked; refuses an image; says when the file changed', async () => {
    const log = ['Godot Engine v4.7.2.stable', `RATCHET_TOKEN=${TOKEN}`, 'M00_DESKTOP_READY_FOR_ESCAPE', ''].join('\n')
    const { api, byName, stored } = await serve({ 'out/godot.log': log, 'out/before.png': 'not really a png' })
    const logPreview = byName('out/godot.log')
    expect(logPreview?.kind).toBe('text')

    const response = await api(`/previews/${logPreview?.id}/excerpt`)
    expect(response.status).toBe(200)
    const excerpt = v.parse(PreviewExcerptSchema, await response.json()) satisfies PreviewExcerpt
    expect(excerpt.lines[0]).toBe('Godot Engine v4.7.2.stable')
    expect(excerpt.lines[2]).toBe('M00_DESKTOP_READY_FOR_ESCAPE')
    expect(excerpt.lines[1]).toContain(REDACTED)
    expect(JSON.stringify(excerpt)).not.toContain('ghp_')
    expect(excerpt.more).toBe(false)

    expect((await api(`/previews/${byName('out/before.png')?.id}/excerpt`)).status).toBe(400)
    expect((await api('/previews/nope/excerpt')).status).toBe(404)
    // Changed under its hash: not read, as the preview origin would not serve it.
    writeFileSync(stored['out/godot.log'] as string, `${log}tampered`)
    expect((await api(`/previews/${logPreview?.id}/excerpt`)).status).toBe(404)
  })

  it('the preview origin answers a fixed image, holding nothing of any project, at a fixed address', async () => {
    const { api, byName } = await serve({ 'out/godot.log': 'hello\n' })
    const access = (await (await api(`/previews/${byName('out/godot.log')?.id}/access`)).json()) as PreviewAccess
    const probe = await fetch(new URL('/reachable.gif', access.url))
    expect(probe.status).toBe(200)
    expect(probe.headers.get('content-type')).toBe('image/gif')
    expect(probe.headers.get('cache-control')).toBe('no-store')
    expect(probe.headers.get('cross-origin-resource-policy')).toBe('cross-origin')
    expect(probe.headers.get('content-security-policy')).toMatch(/^sandbox;/)
    expect(
      Buffer.from(await probe.arrayBuffer())
        .subarray(0, 6)
        .toString(),
    ).toBe('GIF89a')
    // Everything else still needs a signed address.
    expect((await fetch(new URL('/reachable.gif/../v/x', access.url))).status).toBe(404)
  })

  it('answers at once for 512 KB of one long run of key-like characters: masking is linear (lane R, F-FU2)', async () => {
    // One line each, exactly the viewer's bound: random base64url, and "a-" repeated. Before lane A's
    // bounded names in redact.ts (77e263a) masking these took minutes on the server's one thread.
    const { api, byName } = await serve({
      'out/blob.log': randomBytes((TEXT_LIMIT / 4) * 3).toString('base64url'),
      'out/dashes.log': 'a-'.repeat(TEXT_LIMIT / 2),
    })
    for (const name of ['out/blob.log', 'out/dashes.log']) {
      const started = performance.now()
      const response = await api(`/previews/${byName(name)?.id}/text`)
      expect(response.status).toBe(200)
      const shown = v.parse(PreviewTextSchema, await response.json())
      expect(shown).toMatchObject({ bytes: TEXT_LIMIT, shownBytes: TEXT_LIMIT })
      // Ruling 31: a functional test waits generously (the test's 30 s) and prints what it measured.
      console.info(
        `${name}: masked and answered ${TEXT_LIMIT / 1024} KB in ${Math.round(performance.now() - started)} ms`,
      )
    }
  }, 30_000)

  it('shows the viewer a log masked, whole up to its bound; serves the file as written only as a named download', async () => {
    const log = ['Godot Engine v4.7.2.stable', `RATCHET_TOKEN=${TOKEN}`, 'done', ''].join('\n')
    const big = `${'line of a long log\n'.repeat(Math.ceil((TEXT_LIMIT + 4096) / 19))}`
    const { api, byName, stored } = await serve({
      'out/godot.log': log,
      'out/long.log': big,
      'out/before.png': 'not really a png',
    })
    const logPreview = byName('out/godot.log')

    const response = await api(`/previews/${logPreview?.id}/text`)
    expect(response.status).toBe(200)
    const shown = v.parse(PreviewTextSchema, await response.json())
    expect(shown.text.split('\n')).toEqual(['Godot Engine v4.7.2.stable', `RATCHET_TOKEN=${REDACTED}`, 'done'])
    expect(JSON.stringify(shown)).not.toContain('ghp_')
    expect(shown).toMatchObject({ bytes: Buffer.byteLength(log), shownBytes: Buffer.byteLength(log) })

    // A long file: its first 512 KB, in whole lines, and how much that is of the whole.
    const long = v.parse(PreviewTextSchema, await (await api(`/previews/${byName('out/long.log')?.id}/text`)).json())
    expect(long.bytes).toBe(Buffer.byteLength(big))
    expect(long.shownBytes).toBeLessThanOrEqual(TEXT_LIMIT)
    expect(long.shownBytes).toBeGreaterThan(TEXT_LIMIT - 20)
    expect(long.text.endsWith('line of a long log')).toBe(true)

    expect((await api(`/previews/${byName('out/before.png')?.id}/text`)).status).toBe(400)
    expect((await api('/previews/nope/text')).status).toBe(404)

    // The preview origin: the file as written, but never as a page; a download named after the file.
    const access = (await (await api(`/previews/${logPreview?.id}/access`)).json()) as PreviewAccess
    const raw = await fetch(access.url)
    expect(raw.status).toBe(200)
    expect(raw.headers.get('content-disposition')).toBe('attachment; filename="godot.log"')
    expect(raw.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await raw.text()).toBe(log)

    writeFileSync(stored['out/godot.log'] as string, `${log}tampered`)
    expect((await api(`/previews/${logPreview?.id}/text`)).status).toBe(404)
  })
})
