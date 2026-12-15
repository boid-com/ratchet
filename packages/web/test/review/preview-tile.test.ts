import type { EvidenceClass, Preview, PreviewKind, PreviewSource } from '@ratchet-ui/shared'
import { render, screen, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import PreviewTile from '../../src/routes/review/PreviewTile.svelte'
import { PreviewsStore } from '../../src/routes/review/previews.svelte.ts'

/**
 * F-FU1 criterion 6: each kind of preview carries a label that is true of it ("Rendered here" only for a
 * picture, a clip or a page) and a tile that shows something: a text, log or JSON file its first lines, as the
 * server gives them (masked there, SEC-5: `packages/server/test/previews-excerpt.test.ts`, and end to end in
 * `e2e/review-opening.spec.ts`).
 */
const preview = (
  name: string,
  kind: PreviewKind,
  evidence: EvidenceClass | null = 'rendered',
  source: PreviewSource = 'check',
): Preview => ({
  id: `p-${name}`,
  source,
  kind,
  label: `${name.split('/').at(-1)} (check)`,
  evidence,
  commit: null,
  taskId: 'T0016',
  attempt: 1,
  name,
  mediaType: kind === 'document' ? 'application/pdf' : 'text/plain; charset=utf-8',
  bytes: 100,
  sha256: null,
  createdAt: '2026-11-17T14:14:00.000Z',
  discovery: null,
})

const EXCERPTS: Record<string, string[]> = {
  'p-out/godot.log': ['Godot Engine v4.7.2.stable', 'RATCHET_TOKEN=‹redacted›', 'M00_DESKTOP_READY_FOR_ESCAPE'],
  'p-out/result.json': ['{', '  "ok": true,', '  "frames": 120'],
  'p-out/notes.txt': [],
}

function store(): PreviewsStore {
  return new PreviewsStore('demo', async (input) => {
    const url = String(input)
    const id = decodeURIComponent(url.split('/previews/')[1]?.split('/')[0] ?? '')
    const body = url.endsWith('/excerpt')
      ? { previewId: id, lines: EXCERPTS[id] ?? [], more: id.endsWith('.log') }
      : { previewId: id, url: `http://127.0.0.1:9/v/token/${id}`, expiresAt: '2099-01-01T00:00:00.000Z' }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
}

function tile(p: Preview) {
  render(PreviewTile, { props: { preview: p, store: store(), onopen: () => {} } })
  return screen.getByTestId('preview-tile')
}
const label = () => screen.getByTestId('tile-label').textContent

describe('a preview tile', () => {
  it('an image rendered here says so, and shows the image', async () => {
    const t = tile(preview('out/before.png', 'image'))
    expect(label()).toBe('Rendered here')
    await waitFor(() => expect(t.querySelector('img')?.getAttribute('src')).toContain('/v/token/'))
  })

  it('a video and a page say how they came about', () => {
    tile(preview('out/run.webm', 'video', 'check'))
    expect(label()).toBe('Automatic check')
  })

  it('a page from the commit’s files claims nothing more', () => {
    tile(preview('index.html', 'site', null, 'export'))
    expect(label()).toBe('Committed files')
  })

  it.each([
    ['out/godot.log', 'Log', 'Godot Engine v4.7.2.stable'],
    ['out/result.json', 'JSON', '"ok": true,'],
    ['out/notes.txt', 'Text', '(empty)'],
  ])('a text file %s is called %s, never "Rendered here", and shows its first lines', async (name, word, line) => {
    const t = tile(preview(name, 'text', 'rendered'))
    expect(label()).toBe(word)
    expect(label()).not.toBe('Rendered here')
    // Where it came from, on hover: not a claim that it was rendered.
    expect(screen.getByTestId('tile-label').title).toBe(
      'Written by the automatic check of T0016, try 1, and kept with its evidence.',
    )
    await waitFor(() => expect(screen.getByTestId('tile-excerpt').textContent).toContain(line))
    // Inert text, not a frame, and out of the button's name (the file's label names it).
    expect(t.querySelector('iframe')).toBeNull()
    expect(screen.getByTestId('tile-excerpt').getAttribute('aria-hidden')).toBe('true')
  })

  it('a log’s tile shows what the server sent, masked secret included, and fades where the file goes on', async () => {
    tile(preview('out/godot.log', 'text'))
    const excerpt = await screen.findByTestId('tile-excerpt')
    expect(excerpt.textContent?.split('\n')).toEqual(EXCERPTS['p-out/godot.log'])
    expect(excerpt.classList.contains('more')).toBe(true)
  })

  it('a sound, a PDF, a build and another file are called what they are', () => {
    const cases: [string, PreviewKind, string][] = [
      ['out/tone.wav', 'audio', 'Sound'],
      ['out/manual.pdf', 'document', 'PDF'],
      ['out/game.pck', 'build', 'Build to download'],
      ['out/blob.bin', 'other', 'File'],
    ]
    for (const [name, kind, word] of cases) {
      const { unmount } = render(PreviewTile, {
        props: { preview: preview(name, kind), store: store(), onopen: () => {} },
      })
      expect(label()).toBe(word)
      unmount()
    }
  })
})
