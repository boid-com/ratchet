import type { Preview } from '@ratchet-ui/shared'
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PreviewsStore } from '../../src/routes/review/previews.svelte.ts'
import PreviewViewer from '../../src/routes/review/viewers/PreviewViewer.svelte'

/**
 * F-FU2 item 1: a text file opened in the viewer shows what the server masked (SEC-5), from the interface's
 * own origin, as inert text; the file as written is a separate download by name that says it is not masked.
 * Before, the viewer framed the file as written from the preview origin.
 */
const log: Preview = {
  id: 'p-godot',
  source: 'check',
  kind: 'text',
  label: 'godot.log (check)',
  evidence: 'rendered',
  commit: null,
  taskId: 'T0016',
  attempt: 1,
  name: 'out/godot.log',
  mediaType: 'text/plain; charset=utf-8',
  bytes: 3 * 1024 * 1024,
  sha256: null,
  createdAt: '2026-11-17T14:14:00.000Z',
  discovery: null,
}
const RAW = 'http://127.0.0.1:9/v/token/godot.log'

function store(): { store: PreviewsStore; asked: string[] } {
  const asked: string[] = []
  const previews = new PreviewsStore('demo', async (input) => {
    const url = String(input)
    asked.push(url)
    const body = url.endsWith('/text')
      ? {
          previewId: log.id,
          text: 'Godot Engine v4.7.2\nRATCHET_TOKEN=‹redacted›',
          bytes: log.bytes,
          shownBytes: 512 * 1024,
        }
      : { previewId: log.id, url: RAW, expiresAt: '2099-01-01T00:00:00.000Z' }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  return { store: previews, asked }
}

describe('a text file in the viewer', () => {
  it('shows the masked text, never a frame of the file as written, and offers the raw file as a named download', async () => {
    const { store: previews, asked } = store()
    render(PreviewViewer, { props: { preview: log, store: previews } })

    const text = await screen.findByTestId('viewer-text')
    expect(text.tagName).toBe('PRE')
    expect(text.textContent).toBe('Godot Engine v4.7.2\nRATCHET_TOKEN=‹redacted›')
    expect(document.querySelector('iframe')).toBeNull()
    expect(asked.some((url) => url.endsWith('/previews/p-godot/text'))).toBe(true)
    // How much of the file this is.
    expect(screen.getByTestId('viewer-text-note').textContent).toContain('the first 512 KB of 3.0 MB')

    const download = await screen.findByTestId('viewer-raw-download')
    expect(download.textContent).toBe('Download godot.log as written')
    expect(download.getAttribute('href')).toBe(RAW)
    expect(download.getAttribute('download')).toBe('godot.log')
    expect(download.parentElement?.textContent).toContain('not masked')
  })
})

describe('the download of the file as written', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('asks for a new address when clicked after the first one expired, and downloads from it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.parse('2026-11-19T10:00:00.000Z'))
    let issued = 0
    const previews = new PreviewsStore('demo', async (input) => {
      const url = String(input)
      const body = url.endsWith('/text')
        ? { previewId: log.id, text: 'ok', bytes: 2, shownBytes: 2 }
        : {
            previewId: log.id,
            url: `http://127.0.0.1:9/v/token-${++issued}/godot.log`,
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          }
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const clicked: string[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.href)
    })
    render(PreviewViewer, { props: { preview: log, store: previews } })
    const link = await screen.findByTestId('viewer-raw-download')
    expect(link.getAttribute('href')).toContain('/v/token-')
    const shownWith = issued

    // Twelve minutes of reading: the address shown on opening has expired.
    vi.setSystemTime(Date.parse('2026-11-19T10:12:00.000Z'))
    await fireEvent.click(link)
    await waitFor(() => expect(clicked).toHaveLength(1))
    expect(issued).toBe(shownWith + 1)
    expect(clicked[0]).toBe(`http://127.0.0.1:9/v/token-${issued}/godot.log`)
  })
})
