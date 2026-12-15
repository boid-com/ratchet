import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { PreviewAccess, PreviewList } from '../packages/shared/src/index.ts'
import { createSandbox } from '../tools/sandbox/index.ts'
import { type ReviewServer, startReviewServer } from './support/review-server.ts'

const SHOTS = 'test-results/shots/previews'

/** An agent-written page that tries to reach the interface and reports what it could do. */
const PROBE = `<!doctype html><meta charset="utf-8"><title>probe</title>
<pre id="probe">running</pre>
<script>
(async () => {
  const out = {}
  try { out.cookie = document.cookie } catch (e) { out.cookie = 'blocked: ' + e.name }
  try { out.parent = String(window.parent.document.title) } catch (e) { out.parent = 'blocked: ' + e.name }
  try { localStorage.setItem('x', '1'); out.storage = 'open' } catch (e) { out.storage = 'blocked: ' + e.name }
  try {
    const r = await fetch(new URLSearchParams(location.search).get('main') + '/api/projects', { credentials: 'include' })
    out.api = 'read ' + r.status + ' ' + (await r.text()).slice(0, 20)
  } catch (e) { out.api = 'blocked: ' + e.name }
  document.getElementById('probe').textContent = JSON.stringify(out)
})()
</script>`

test.describe('previews in the browser', () => {
  let server: ReviewServer | null = null
  test.afterEach(async () => {
    await server?.close()
    server = null
  })

  test('E4.3 an exported site opens in the sandbox frame and cannot read the interface’s cookies or call its API', async ({
    page,
    context,
  }) => {
    const s = await createSandbox({ template: 'demo-site' })
    try {
      await s.addTask('hero')
      await s.tickToEnd()
      // The site of a later finished version carries the probe (merged in from main, as a human would).
      s.commit({ 'site/probe.html': PROBE }, 'add a probe page')
      expect(s.json<{ result: string }>(['sync']).result).toBe('advanced')
      server = await startReviewServer({ repo: s.repo, stateDir: s.stateDir })
      const main = server.server.url
      await context.addCookies([{ name: 'session', value: 'secret', url: main }])
      const list = (await (await fetch(`${main}/api/projects/${server.id}/previews`)).json()) as PreviewList
      const sites = list.previews.filter((p) => p.kind === 'site')
      expect(sites.length).toBe(2) // the accepted hero and the sync
      const synced = sites.at(-1)
      await page.goto(`${main}/p/${server.id}/work?view=map`)
      const access = (await page.evaluate(
        async (path) => (await fetch(path)).json(),
        `/api/projects/${server.id}/previews/${synced?.id}/access`,
      )) as PreviewAccess
      await page.evaluate(
        ({ url, main }) => {
          const frame = document.createElement('iframe')
          frame.setAttribute('sandbox', 'allow-scripts')
          frame.src = `${new URL('probe.html', url)}?main=${encodeURIComponent(main)}`
          frame.style.cssText = 'position:fixed;inset:80px;width:800px;height:500px;background:white;z-index:99'
          frame.dataset.testid = 'preview-frame'
          document.body.append(frame)
        },
        { url: access.url, main },
      )
      const probe = page.frameLocator('[data-testid="preview-frame"]').locator('#probe')
      await expect(probe).not.toHaveText('running')
      const result = JSON.parse((await probe.textContent()) ?? '{}') as Record<string, string>
      expect(result.cookie).toMatch(/^blocked: SecurityError/)
      expect(result.parent).toMatch(/^blocked/)
      expect(result.storage).toMatch(/^blocked/)
      expect(result.api).toMatch(/^blocked/)
      // Opened as a page of its own (no frame, no sandbox attribute): the server's own sandbox still holds.
      const alone = await context.newPage()
      await alone.goto(`${new URL('probe.html', access.url)}?main=${encodeURIComponent(main)}`)
      await expect(alone.locator('#probe')).not.toHaveText('running')
      const top = JSON.parse((await alone.locator('#probe').textContent()) ?? '{}') as Record<string, string>
      expect(top.cookie).toMatch(/^blocked: SecurityError/)
      expect(top.storage).toMatch(/^blocked/)
      expect(top.api).toMatch(/^blocked/)
      expect(await alone.evaluate(() => window.origin)).toBe('null') // an opaque origin
      await alone.close()

      // The page itself renders inside the frame.
      await page.evaluate((url) => {
        const frame = document.querySelector('[data-testid="preview-frame"]') as HTMLIFrameElement
        frame.src = url
      }, access.url)
      await expect(page.frameLocator('[data-testid="preview-frame"]').locator('h1')).toContainText('Riverside Park')
      await page.screenshot({ path: `${SHOTS}/site-in-frame-1440.png` })
    } finally {
      await s.dispose()
    }
  })

  test('E4.2 a video preview plays and seeks in Chromium', async ({ page }) => {
    const s = await createSandbox({ template: 'demo-site' })
    const folder = mkdtempSync(join(tmpdir(), 'ratchet-ui-clips-'))
    try {
      await s.addTask('hero')
      await s.tickToEnd()
      const commit = (s.task('hero').accepted as { commit?: string } | null)?.commit as string
      mkdirSync(join(folder, commit))
      execFileSync('ffmpeg', [
        ...['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x240:rate=24'],
        ...['-c:v', 'libvpx', '-b:v', '300k', join(folder, commit, 'run.webm')],
      ])
      server = await startReviewServer({ repo: s.repo, stateDir: s.stateDir })
      const main = server.server.url
      const registered = await fetch(`${main}/api/projects/${server.id}/previews/folders`, {
        method: 'POST',
        headers: { 'x-ratchet-ui': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ path: folder, pattern: '{commit}/*.webm', label: 'Run', evidence: 'rendered' }),
      })
      expect(registered.status).toBe(201)
      const list = (await (
        await fetch(`${main}/api/projects/${server.id}/previews?commit=${commit}`)
      ).json()) as PreviewList
      const clip = list.previews.find((p) => p.kind === 'video')
      expect(clip).toBeTruthy()
      await page.goto(`${main}/p/${server.id}/work?view=map`)
      const access = (await page.evaluate(
        async (path) => (await fetch(path)).json(),
        `/api/projects/${server.id}/previews/${clip?.id}/access`,
      )) as PreviewAccess
      const outcome = await page.evaluate(async (url) => {
        const video = document.createElement('video')
        video.muted = true
        video.src = url
        document.body.append(video)
        await new Promise((resolve, reject) => {
          video.onloadedmetadata = resolve
          video.onerror = () => reject(new Error(`video error ${video.error?.code}`))
        })
        const duration = video.duration
        video.currentTime = 4
        await new Promise((resolve) => {
          video.onseeked = resolve
        })
        const seekedTo = video.currentTime
        await video.play()
        await new Promise((resolve) => setTimeout(resolve, 400))
        return { duration, seekedTo, playedTo: video.currentTime }
      }, access.url)
      expect(outcome.duration).toBeGreaterThan(5)
      expect(outcome.seekedTo).toBeCloseTo(4, 0)
      expect(outcome.playedTo).toBeGreaterThan(outcome.seekedTo)
    } finally {
      rmSync(folder, { recursive: true, force: true })
      await s.dispose()
    }
  })

  test('preview addresses are renewed: a site before its address expires, a video when loading fails; choosing a tile again reopens it', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const s = await createSandbox({ template: 'demo-site' })
    const folder = mkdtempSync(join(tmpdir(), 'ratchet-ui-clips-'))
    try {
      await s.addTask('hero')
      await s.tickToEnd()
      const commit = (s.task('hero').accepted as { commit?: string } | null)?.commit as string
      mkdirSync(join(folder, commit))
      execFileSync('ffmpeg', [
        ...['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=24'],
        ...['-c:v', 'libvpx', '-b:v', '200k', join(folder, commit, 'run.webm')],
      ])
      // Addresses that live 70 s: a site's is renewed 60 s before it expires, so after about 10 s.
      server = await startReviewServer({ repo: s.repo, stateDir: s.stateDir, review: { previewTtlSeconds: 70 } })
      const main = server.server.url
      const registered = await fetch(`${main}/api/projects/${server.id}/previews/folders`, {
        method: 'POST',
        headers: { 'x-ratchet-ui': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ path: folder, pattern: '{commit}/*.webm', label: 'Run', evidence: 'rendered' }),
      })
      expect(registered.status).toBe(201)
      await page.goto(`${main}/p/${server.id}/review/${commit}`)
      const entry = page.getByTestId('review-entry')

      // The site: its frame gets a new address before the old one expires.
      await entry.locator('[data-kind="site"]').click()
      const frame = entry.getByTestId('site-frame')
      const first = await frame.getAttribute('src')
      expect(first).toBeTruthy()
      await expect.poll(() => frame.getAttribute('src'), { timeout: 30_000 }).not.toBe(first)
      await expect(page.frameLocator('[data-testid="site-frame"]').locator('h1')).toContainText('Riverside Park')

      // The video: the first load is refused (as an expired address is); the viewer asks for a new one.
      let refused = 0
      await page.route(/\/v\/[^/]+\/run\.webm/, async (route) => {
        if (refused++ === 0) await route.fulfill({ status: 403, body: 'expired' })
        else await route.continue()
      })
      await entry.locator('[data-kind="video"]').click()
      const video = entry.getByTestId('video')
      await expect
        .poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState), { timeout: 30_000 })
        .toBeGreaterThanOrEqual(1)
      expect(refused).toBeGreaterThanOrEqual(2)
      const src = await video.getAttribute('src')

      // Choosing the open tile again reopens it.
      await entry.locator('[data-kind="video"]').click()
      await expect
        .poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState), { timeout: 30_000 })
        .toBeGreaterThanOrEqual(1)
      expect(src).toBeTruthy()
    } finally {
      rmSync(folder, { recursive: true, force: true })
      await s.dispose()
    }
  })

  test('previews of work that never joined the branch open from the task on the map; the others link to their version', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const s = await createSandbox({ template: 'demo-site' })
    const shots = mkdtempSync(join(tmpdir(), 'ratchet-ui-shots-'))
    const clips = mkdtempSync(join(tmpdir(), 'ratchet-ui-clips-'))
    try {
      await s.addTask('hero')
      await s.tickToEnd()
      await s.addTask('contact') // added, never run: its clip has no version to sit on
      const hero = (s.task('hero').accepted as { commit?: string } | null)?.commit as string
      mkdirSync(join(shots, hero))
      const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args])
      ff('-f', 'lavfi', '-i', 'testsrc=size=320x240', '-frames:v', '1', join(shots, hero, 'home.png'))
      ff(
        ...['-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=24', '-c:v', 'libvpx', '-b:v', '200k'],
        join(clips, 'try.webm'),
      )
      server = await startReviewServer({ repo: s.repo, stateDir: s.stateDir })
      const main = server.server.url
      const register = async (body: Record<string, unknown>) =>
        expect(
          (
            await fetch(`${main}/api/projects/${server?.id}/previews/folders`, {
              method: 'POST',
              headers: { 'x-ratchet-ui': '1', 'content-type': 'application/json' },
              body: JSON.stringify(body),
            })
          ).status,
        ).toBe(201)
      await register({
        path: shots,
        pattern: '{commit}/*.png',
        label: 'Shot',
        evidence: 'rendered',
        task: 'hero',
        attempt: 1,
      })
      await register({
        path: clips,
        pattern: '*.webm',
        label: 'Clip',
        evidence: 'rendered',
        task: 'contact',
        attempt: 1,
      })
      await page.goto(`${main}/p/${server.id}/work?view=map`)

      // hero's previews (its site and the shot) sit on its version: the summary links there.
      await page.locator('[data-node="task:hero"]').click()
      const summary = page.getByTestId('node-summary')
      await expect(summary.getByTestId('task-previews-version')).toHaveText(`2 previews on version ${hero.slice(0, 8)}`)
      await expect(summary.getByTestId('task-previews-version')).toHaveAttribute('href', new RegExp(`/review/${hero}$`))

      // contact's clip has no version: it plays from the task's summary.
      await page.locator('[data-node="task:contact"]').click()
      await summary.getByTestId('preview-tile').click()
      const video = summary.getByTestId('video')
      await expect
        .poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState), { timeout: 30_000 })
        .toBeGreaterThanOrEqual(1)
      await page.screenshot({ path: `${SHOTS}/task-previews-1440.png` })
    } finally {
      rmSync(shots, { recursive: true, force: true })
      rmSync(clips, { recursive: true, force: true })
      await s.dispose()
    }
  })

  test('REV-2 REV-3 on a phone a video plays inline and seeks, a recording plays, and a build downloads', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const s = await createSandbox({ template: 'demo-site' })
    const folder = mkdtempSync(join(tmpdir(), 'ratchet-ui-media-'))
    try {
      await s.addTask('hero')
      await s.tickToEnd()
      const commit = (s.task('hero').accepted as { commit?: string } | null)?.commit as string
      mkdirSync(join(folder, commit))
      const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args])
      ff(
        ...['-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=24', '-c:v', 'libvpx', '-b:v', '200k'],
        join(folder, commit, 'run.webm'),
      )
      ff('-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', join(folder, commit, 'jingle.ogg'))
      writeFileSync(join(folder, commit, 'example-playtest.pck'), Buffer.alloc(4096, 7)) // a build, as the platformer's
      server = await startReviewServer({ repo: s.repo, stateDir: s.stateDir })
      const registered = await fetch(`${server.server.url}/api/projects/${server.id}/previews/folders`, {
        method: 'POST',
        headers: { 'x-ratchet-ui': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ path: folder, pattern: '{commit}/*', label: 'Run', evidence: 'rendered' }),
      })
      expect(registered.status).toBe(201)
      await page.goto(`${server.server.url}/p/${server.id}/review/${commit}`)
      const entry = page.getByTestId('review-entry')

      // The video plays inside the page (not full screen), fits the phone, seeks and plays on.
      await entry.locator('[data-kind="video"]').click()
      const video = entry.getByTestId('video')
      await expect(video).toHaveAttribute('playsinline', '')
      await expect
        .poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState), { timeout: 30_000 })
        .toBeGreaterThanOrEqual(1)
      const box = await video.boundingBox()
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390)
      await video.evaluate((v) => {
        const el = v as HTMLVideoElement
        el.muted = true
        el.currentTime = 2
      })
      await entry.getByTestId('play').click()
      await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).currentTime)).toBeGreaterThan(2.1)
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)

      // The recording plays in the page too.
      await entry.locator('[data-kind="audio"]').click()
      const audio = entry.locator('audio')
      await expect
        .poll(() => audio.evaluate((a) => (a as HTMLAudioElement).readyState), { timeout: 30_000 })
        .toBeGreaterThanOrEqual(1)
      expect(await audio.evaluate((a) => (a as HTMLAudioElement).duration)).toBeGreaterThan(2.5)
      await audio.evaluate(async (a) => {
        const el = a as HTMLAudioElement
        el.muted = true
        await el.play()
      })
      await expect.poll(() => audio.evaluate((a) => (a as HTMLAudioElement).currentTime)).toBeGreaterThan(0.2)

      // A build is offered as a download, with its name and size, and the download is the file.
      await entry.locator('[data-kind="build"]').click()
      const link = entry.getByTestId('preview-download')
      await expect(link).toContainText('Download example-playtest.pck')
      await expect(entry.getByTestId('preview-viewer')).toContainText('4 KB')
      const [download] = await Promise.all([page.waitForEvent('download'), link.click()])
      expect(download.suggestedFilename()).toBe('example-playtest.pck')
      expect(readFileSync((await download.path()) as string).length).toBe(4096)
      await page.screenshot({ path: `${SHOTS}/media-390.png`, fullPage: true })
    } finally {
      rmSync(folder, { recursive: true, force: true })
      await s.dispose()
    }
  })
})
