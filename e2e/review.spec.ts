import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'
import { presentForReview } from '../packages/server/test/helpers/discovery-sandbox.ts'
import { createSandbox, type Sandbox } from '../tools/sandbox/index.ts'
import { type ReviewServer, startReviewServer } from './support/review-server.ts'

const SHOTS = 'test-results/shots/review'

async function axe(page: Page, what: string) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa'])
    .include('[data-testid="review-page"]')
    .exclude('iframe')
    .analyze()
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes[0]?.target.join(' ')} ${v.nodes[0]?.any[0]?.message ?? ''}`),
    what,
  ).toEqual([])
}

/** A 1 × 1 PNG. */
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const accepted = (s: Sandbox, id: string) => (s.task(id).accepted as { commit?: string } | null)?.commit as string

async function register(server: ReviewServer, body: Record<string, unknown>) {
  const response = await fetch(`${server.server.url}/api/projects/${server.id}/previews/folders`, {
    method: 'POST',
    headers: { 'x-ratchet-ui': '1', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  expect(response.status).toBe(201)
}

test.describe('review page', () => {
  test('E5.1 one entry per branch move in the task’s words with suite state; work taken back out says so and why', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const s = await createSandbox({
      config: {
        project: {
          regression: { cmd: 'node test/suite.mjs', schedule: 'batched', batch: { minutes: 0, accepted: 1 } },
        },
      },
    })
    let server: ReviewServer | null = null
    try {
      s.commit({
        'test/suite.mjs':
          "import { mul } from '../src/mul.mjs'\nlet p = null\ntry { p = mul(2, 2) } catch {}\nif (p === 4) process.exit(1)\n",
      })
      expect(s.json<{ result: string }>(['sync']).result).toBe('advanced')
      await s.addTask('add')
      await s.tickToEnd()
      await s.addTask('mul')
      for (let i = 0; i < 6 && !s.journal().some((e) => e.type === 'batch.result' && e.revert); i++) await s.tickToEnd()
      server = await startReviewServer({ repo: s.repo, stateDir: s.stateDir, review: { previews: false } })
      await page.goto(`${server.server.url}/p/${server.id}/review`)
      const marks = page.getByTestId('timeline-entry')
      await expect(marks).toHaveCount(4)
      // Each mark identifies its task without repeating its id beside an equivalent title.
      await expect(marks.nth(0)).toContainText('Your main branch')
      await expect(marks.nth(1)).toContainText('Implement add')
      await expect(marks.nth(1)).toHaveAttribute('data-task', 'add')
      await expect(marks.nth(1).locator('.id')).toHaveCount(0)
      await expect(marks.nth(3)).toContainText('Taken back out')
      // Opened without a version, the newest is shown (and stays: the page holds it, the address is unchanged).
      const newest = s.readState('state.json') as { integration: string }
      await expect(page.getByTestId('review-entry')).toHaveAttribute('data-commit', newest.integration)
      await expect(page).toHaveURL(/\/review$/)
      // The newest move is selected: the revert, with its reason.
      await expect(page.getByTestId('review-entry')).toContainText('Taken back out: mul')
      await expect(page.getByTestId('review-entry')).toContainText('the full suite failed')
      await marks.nth(2).click() // mul's accept
      await expect(page.getByTestId('review-entry')).toContainText('Implement mul')
      await expect(page.getByTestId('entry-taken-out')).toContainText('Taken back out later')
      await expect(page.getByTestId('entry-suite')).toContainText('The full test suite failed')
      await marks.nth(1).click() // add's accept
      await expect(page.getByTestId('review-entry')).toContainText('Implement add')
      await expect(page.getByTestId('review-entry')).toContainText('Try 1')
      await expect(page.getByTestId('entry-suite')).toContainText('passed')
      await page.getByTestId('timeline-scrubber').fill('0')
      await expect(page.getByTestId('review-entry')).toContainText('Your main branch, merged in')
      await page.screenshot({ path: `${SHOTS}/timeline-revert-1440.png` })
      await axe(page, 'timeline with a revert')
      // In the past (`?at=`, REV-8), the timeline is the one of that moment: at mul's accept, the suite had not
      // run on it and it had not been taken back out. The page opens on that version and keeps the moment in
      // its links.
      const timeline = (await (await fetch(`${server.server.url}/api/projects/${server.id}/timeline`)).json()) as {
        entries: { to: string; at: string; taskId: string | null; kind: string }[]
      }
      const mul = timeline.entries.find((e) => e.taskId === 'mul' && e.kind === 'accept')
      await page.goto(`${server.server.url}/p/${server.id}/review?at=${encodeURIComponent(mul?.at ?? '')}`)
      await expect(page.getByTestId('review-shows-present')).toContainText('as it was at this moment')
      await expect(marks).toHaveCount(3)
      await expect(marks.nth(2)).toContainText('Implement mul')
      await expect(page.getByTestId('review-entry')).toHaveAttribute('data-commit', mul?.to ?? '')
      await expect(page.getByTestId('entry-suite')).toContainText('has not run on this version yet')
      await expect(page.getByTestId('entry-taken-out')).toHaveCount(0)
      await expect(marks.first()).toHaveAttribute('href', /\?at=/)
      await page.screenshot({ path: `${SHOTS}/timeline-past-1440.png` })
      await axe(page, 'timeline in the past')

      // A version the project does not have is said so, not silently replaced.
      await page.goto(`${server.server.url}/p/${server.id}/review/deadbeefdeadbeef`)
      await expect(page.getByTestId('review-unknown')).toContainText('has no version deadbeefdead')
    } finally {
      await server?.close()
      await s.dispose()
    }
  })

  test('E5 a version arriving while the page is open becomes a new mark; the version shown stays, and so does what is being written on it', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const s = await createSandbox({})
    const folder = mkdtempSync(join(tmpdir(), 'ratchet-ui-shots-'))
    const folders = [folder]
    let server: ReviewServer | null = null
    try {
      await s.addTask('add')
      await s.tickToEnd()
      server = await startReviewServer({ repo: s.repo, stateDir: s.stateDir })
      mkdirSync(join(folder, accepted(s, 'add')))
      writeFileSync(join(folder, accepted(s, 'add'), 'home.png'), Buffer.from(PNG_1PX, 'base64'))
      await register(server, { path: folder, pattern: '{commit}/*', label: 'Capture', evidence: 'rendered' })
      // Count the Review pages the browser creates: one, however the version shown is chosen.
      await page.addInitScript(() => {
        const w = window as unknown as { __pages: number }
        w.__pages = 0
        new MutationObserver((records) => {
          for (const record of records)
            for (const node of record.addedNodes)
              if (
                node instanceof Element &&
                node.matches('[data-testid="review-page"], :has([data-testid="review-page"])')
              )
                w.__pages += 1
        }).observe(document, { childList: true, subtree: true })
      })
      await page.goto(`${server.server.url}/p/${server.id}/review`)
      const add = accepted(s, 'add')
      await expect(page.getByTestId('review-entry')).toHaveAttribute('data-commit', add)
      const version = page.getByTestId('review-entry').locator('.version-feedback')
      await version.getByTestId('feedback-open').click()
      await version.getByTestId('feedback-text').fill('half-written')
      // A comment being written on the open preview, too.
      const viewer = page.getByTestId('preview-viewer')
      await viewer.getByTestId('preview-comment').click()
      await viewer.getByTestId('feedback-text').fill('about this screenshot')
      // Another preview of this version arrives (a second folder): the image open here is not loaded again.
      await viewer.getByTestId('image').evaluate((image) => image.setAttribute('data-kept', ''))
      const more = mkdtempSync(join(tmpdir(), 'ratchet-ui-shots-'))
      folders.push(more)
      mkdirSync(join(more, add))
      writeFileSync(join(more, add, 'menu.png'), Buffer.from(PNG_1PX, 'base64'))
      await register(server, { path: more, pattern: '{commit}/*', label: 'More', evidence: 'rendered' })
      await expect(page.getByTestId('review-entry').getByTestId('preview-tile')).toHaveCount(2, { timeout: 30_000 })
      await expect(viewer.locator('[data-testid="image"][data-kept]')).toHaveCount(1)
      await expect(viewer.getByTestId('feedback-text')).toHaveValue('about this screenshot')

      await s.addTask('mul')
      await s.tickToEnd()
      await expect(page.getByTestId('timeline-entry')).toHaveCount(2, { timeout: 30_000 })
      await expect(page.getByTestId('review-entry')).toHaveAttribute('data-commit', add)
      await expect(version.getByTestId('feedback-text')).toHaveValue('half-written')
      await expect(viewer.getByTestId('feedback-text')).toHaveValue('about this screenshot')
      await expect(page).toHaveURL(/\/review$/)
      expect(await page.evaluate(() => (window as unknown as { __pages: number }).__pages)).toBe(1)
    } finally {
      await server?.close()
      await s.dispose()
      for (const f of folders) rmSync(f, { recursive: true, force: true })
    }
  })

  test('NOW-2 REV-2 a preview presented for review on the starting point opens from a link; a link names the preview to open', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const s = await createSandbox({})
    let server: ReviewServer | null = null
    try {
      const { presentation, commit } = presentForReview(s) // made on the starting point: no timeline entry
      server = await startReviewServer({ repo: s.repo, stateDir: s.stateDir, mode: 'operate' })
      const base = `${server.server.url}/p/${server.id}/review`

      // By its version and presentation, as the Now card's link gives it: the preview, viewable.
      await page.goto(`${base}/${commit}?presentation=${presentation}`)
      const version = page.getByTestId('review-version')
      await expect(version).toContainText('Presented for review: files')
      await expect(version).toContainText(`Made on version ${commit.slice(0, 8)}`)
      await expect(version.getByTestId('preview-tile')).toHaveCount(1)
      await expect(version.getByTestId('preview-viewer')).toContainText('Listing of src/')
      // A listing (a text file): shown as masked text on this page (F-FU2), no longer framed from the preview port.
      await expect(version.getByTestId('preview-viewer').getByTestId('viewer-text')).toBeVisible()
      await page.screenshot({ path: `${SHOTS}/presented-on-baseline-1440.png` })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await axe(page, 'a presented preview')

      // By its presentation alone.
      await page.goto(`${base}?presentation=${presentation}`)
      await expect(page.getByTestId('review-version')).toContainText('Presented for review: files')

      // A version with nothing on it says so.
      await page.goto(`${base}/${'0'.repeat(40)}`)
      await expect(page.getByTestId('review-unknown')).toContainText('nothing to look at was made on it')
    } finally {
      await server?.close()
      await s.dispose()
    }
  })

  test('E5.2 E5.3 E5.4 images zoom, video steps by frame, sites switch width; compare two versions; acknowledge from the entry', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const s = await createSandbox({ template: 'demo-site' })
    const folder = mkdtempSync(join(tmpdir(), 'ratchet-ui-shots-'))
    let server: ReviewServer | null = null
    try {
      await s.addTask('hero')
      await s.addTask('palette')
      await s.tickToEnd()
      const hero = accepted(s, 'hero')
      const palette = accepted(s, 'palette')
      expect(hero && palette).toBeTruthy()
      mkdirSync(join(folder, palette))
      const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args])
      ff('-f', 'lavfi', '-i', 'testsrc=size=640x360', '-frames:v', '1', join(folder, palette, 'home.png'))
      ff(
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=4:size=320x240:rate=30',
        '-c:v',
        'libvpx',
        '-b:v',
        '200k',
        join(folder, palette, 'walkthrough.webm'),
      )
      server = await startReviewServer({ repo: s.repo, stateDir: s.stateDir, mode: 'operate' })
      await register(server, { path: folder, pattern: '{commit}/*', label: 'Capture', evidence: 'rendered' })

      // A link can name the preview to open on a version (the Now card's way in).
      const listed = (await (
        await fetch(`${server.server.url}/api/projects/${server.id}/previews?commit=${palette}`)
      ).json()) as { previews: { id: string; kind: string }[] }
      const clip = listed.previews.find((p) => p.kind === 'video')
      await page.goto(`${server.server.url}/p/${server.id}/review/${palette}?preview=${clip?.id}`)
      await expect(page.getByTestId('review-entry').getByTestId('video')).toBeVisible()

      await page.goto(`${server.server.url}/p/${server.id}/review/${palette}`)
      const entry = page.getByTestId('review-entry')
      await expect(entry).toHaveAttribute('data-commit', palette)
      const tiles = entry.getByTestId('preview-tile')
      await expect(tiles).toHaveCount(3) // the site, the image, the video
      await expect(entry.locator('[data-kind="site"]')).toContainText('Committed files')
      await expect(entry.locator('[data-kind="image"]')).toContainText('Rendered here')

      // Image: zoom in, and the picture gets bigger.
      await entry.locator('[data-kind="image"]').click()
      const image = entry.getByTestId('image')
      await expect(image).toBeVisible()
      const fitted = (await image.boundingBox())?.width ?? 0
      await entry.getByTestId('image-zoom-in').click()
      await entry.getByTestId('image-zoom-in').click()
      await expect(entry.getByTestId('image-zoom')).toHaveText('200 %')
      await expect.poll(async () => (await image.boundingBox())?.width ?? 0).toBeGreaterThan(fitted)
      await expect.poll(async () => (await image.boundingBox())?.width ?? 0).toBe(1280)

      // Video: step forward three frames, then back one.
      await entry.locator('[data-kind="video"]').click()
      const video = entry.getByTestId('video')
      await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(1)
      for (let i = 0; i < 3; i++) await entry.getByTestId('frame-forward').click()
      await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).currentTime)).toBeCloseTo(0.1, 2)
      await entry.getByTestId('frame-back').click()
      await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).currentTime)).toBeCloseTo(2 / 30, 2)
      await expect(entry.getByTestId('video-time')).toContainText('0:00.07')

      // Site: the width switch changes the frame's width.
      await entry.locator('[data-kind="site"]').click()
      const frame = entry.getByTestId('site-frame')
      await expect(frame).toHaveAttribute('data-width', '1280')
      await entry.getByTestId('width-phone').click()
      await expect(frame).toHaveAttribute('data-width', '390')
      await expect(page.frameLocator('[data-testid="site-frame"]').locator('h1')).toContainText('Riverside Park')
      await page.screenshot({ path: `${SHOTS}/entry-site-phone-1440.png` })

      // Acknowledge from the entry: exactly the finished tasks up to it, with the suite state of each.
      const ack = entry.getByTestId('entry-ack')
      await expect(ack.getByTestId('ack-targets').locator('li')).toHaveCount(2)
      await expect(ack.getByTestId('ack-targets')).toContainText('hero')
      await expect(ack.getByTestId('ack-targets')).toContainText('palette')
      // The sandbox has no full suite (Ratchet's default): the list says so and nothing warns of a suite.
      await expect(ack.getByTestId('ack-targets')).toContainText('no full suite')
      await expect(ack.getByTestId('ack-warning')).toHaveCount(0)
      // The press freezes the list; the confirmation names exactly those tasks; the result stays in view.
      await ack.getByTestId('ack-button').click()
      await expect(ack.getByTestId('ack-confirm')).toContainText('Acknowledge exactly hero, palette?')
      // A confirmation belongs to its version: going to another one leaves it behind (the page stays mounted).
      await page.locator(`[data-testid="timeline-entry"][data-commit="${hero}"]`).click()
      await expect(entry).toHaveAttribute('data-commit', hero ?? '')
      await expect(page.getByTestId('ack-confirm')).toHaveCount(0)
      await page.locator(`[data-testid="timeline-entry"][data-commit="${palette}"]`).click()
      await expect(entry).toHaveAttribute('data-commit', palette ?? '')
      await expect(ack.getByTestId('ack-confirm')).toHaveCount(0)
      await ack.getByTestId('ack-button').click()
      await expect(ack.getByTestId('ack-confirm')).toContainText('Acknowledge exactly hero, palette?')
      await ack.getByTestId('ack-confirm-button-press').click()
      await expect(entry.getByTestId('ack-done')).toContainText(/^Acknowledged at .*: hero, palette\.$/, {
        timeout: 30_000,
      })
      await expect(entry.getByTestId('entry-ack')).toHaveCount(0) // nothing is left waiting
      await expect.poll(() => s.task('hero').status).toBe('merged')
      // One command acknowledges both; Ratchet writes their records one after the other.
      await expect.poll(() => s.task('palette').status).toBe('merged')

      // Compare: the two versions side by side and what came between.
      await page.getByTestId('compare-pick').selectOption(hero)
      const compare = page.getByTestId('review-compare')
      await expect(compare.getByTestId('review-entry')).toHaveCount(2)
      await expect(page.getByTestId('compare-between').locator('li')).toHaveCount(1)
      await expect(page.getByTestId('compare-between')).toContainText(/palette/i)
      await page.screenshot({ path: `${SHOTS}/compare-1440.png` })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await axe(page, 'compare')

      // At phone width the page still reads top to bottom without sideways scrolling.
      await page.setViewportSize({ width: 390, height: 844 })
      await page.getByTestId('compare-pick').selectOption('')
      await expect(page.getByTestId('review-entry')).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
      await page.screenshot({ path: `${SHOTS}/entry-390.png`, fullPage: true })
    } finally {
      await server?.close()
      rmSync(folder, { recursive: true, force: true })
      await s.dispose()
    }
  })
})

test.describe('feedback (WP E6)', () => {
  test('E6.1 E6.4 a comment on an area of an image is saved with a proposed route, sent where chosen, and its pin follows it', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const s = await createSandbox({ template: 'demo-site' })
    const folder = mkdtempSync(join(tmpdir(), 'ratchet-ui-shots-'))
    let server: ReviewServer | null = null
    try {
      await s.addTask('hero')
      await s.addTask('palette')
      await s.tickToEnd()
      const palette = accepted(s, 'palette')
      mkdirSync(join(folder, palette))
      execFileSync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=640x360',
        '-frames:v',
        '1',
        join(folder, palette, 'home.png'),
      ])
      server = await startReviewServer({ repo: s.repo, stateDir: s.stateDir, mode: 'operate' })
      await register(server, { path: folder, pattern: '{commit}/*', label: 'Capture', evidence: 'rendered' })
      await page.goto(`${server.server.url}/p/${server.id}/review/${palette}`)
      const entry = page.getByTestId('review-entry')
      await entry.locator('[data-kind="image"]').click()
      const image = entry.getByTestId('image')
      await expect(image).toBeVisible()

      // Mark an area: drag across the image while commenting.
      await entry.getByTestId('preview-comment').click()
      await expect(entry.getByTestId('comment-where')).toContainText('the whole image')
      const box = await image.boundingBox()
      if (!box) throw new Error('the image is not on screen')
      await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.25)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.4, { steps: 5 })
      await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.6, { steps: 5 })
      await page.mouse.up()
      await expect(entry.getByTestId('comment-where')).toContainText('the marked area')

      // Saved with a proposed route (palette is finished: the planner), which can be changed before sending.
      await entry.getByTestId('feedback-text').fill('The colour bars are too loud here; tone them down.')
      await entry.getByTestId('feedback-save').click()
      const routes = entry.getByTestId('feedback-route')
      await expect(routes.first()).toHaveAttribute('data-route', 'planner-guidance')
      await expect(routes.first()).toBeChecked()
      await expect(entry.getByTestId('feedback-composer')).toContainText('(proposed)')
      // The exact words Ratchet will receive can be read before sending.
      await entry.getByText('What Ratchet receives').click()
      await expect(entry.getByTestId('feedback-message')).toContainText('The colour bars are too loud here')
      await expect(entry.getByTestId('feedback-message')).toContainText('in the area from 20 % to')
      await entry.locator('[data-testid="feedback-route"][data-route="directive"]').check()
      await page.screenshot({ path: `${SHOTS}/feedback-route-1440.png` })
      await entry.getByTestId('feedback-send').click()
      await expect(entry.getByTestId('feedback-sent')).toContainText('A lesson for every worker')

      // The pin sits on the marked area and says where the item has got to.
      const pin = entry.getByTestId('image-pin')
      await expect(pin).toHaveCount(1)
      await expect(pin).toContainText('Sent', { timeout: 30_000 })
      const pinBox = await pin.boundingBox()
      const imageBox = await image.boundingBox()
      expect(pinBox && imageBox).toBeTruthy()
      expect(((pinBox?.x ?? 0) - (imageBox?.x ?? 0)) / (imageBox?.width ?? 1)).toBeCloseTo(0.2, 1)
      expect((pinBox?.width ?? 0) / (imageBox?.width ?? 1)).toBeCloseTo(0.3, 1)

      // The next worker's brief carries it; then that work is accepted. The pin follows.
      await s.addTask('contact')
      await s.tickToEnd()
      await expect(pin).toContainText('contact', { timeout: 30_000 })
      const item = entry.getByTestId('feedback-item')
      await expect(item.getByTestId('feedback-hop')).toHaveText([
        /^Received/,
        /^Sent/,
        /^In the brief of contact, try 1/,
        /^Accepted in [0-9a-f]{8} \(contact\)/,
      ])
      await page.screenshot({ path: `${SHOTS}/feedback-pin-1440.png` })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await axe(page, 'feedback on a preview')

      // A comment on the whole version: proposed for the planner, naming the version; sent as a lesson here.
      const version = entry.locator('.version-feedback')
      await version.getByTestId('feedback-open').click()
      await version.getByTestId('feedback-text').fill('Keep the accent colour on the buttons too.')
      await version.getByTestId('feedback-save').click()
      await expect(version.getByTestId('feedback-route').first()).toHaveAttribute('data-route', 'planner-guidance')
      await expect(version.getByTestId('feedback-composer')).toContainText(`about version ${palette.slice(0, 8)}`)
      await version.locator('[data-testid="feedback-route"][data-route="directive"]').check()
      await version.getByTestId('feedback-send').click()
      await expect(version.getByTestId('feedback-item')).toContainText('Sent', { timeout: 30_000 })

      // The comment sent on the image is still open where it was written: the versions that arrived since did not
      // close it. At phone width a fresh composer and the items fit without sideways scrolling.
      const comment = entry.getByTestId('preview-comment')
      await expect(comment).toHaveText('Close the comment')
      await page.setViewportSize({ width: 390, height: 844 })
      await comment.click()
      await comment.click()
      await expect(entry.getByTestId('preview-viewer').getByTestId('feedback-composer')).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
      await page.screenshot({ path: `${SHOTS}/feedback-390.png`, fullPage: true })
    } finally {
      await server?.close()
      rmSync(folder, { recursive: true, force: true })
      await s.dispose()
    }
  })

  test('REV-5 REV-6 a comment on a task goes to its next brief and is followed there; one at a moment of a video is marked at that moment', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const s = await createSandbox({ template: 'demo-site' })
    const folder = mkdtempSync(join(tmpdir(), 'ratchet-ui-clips-'))
    let server: ReviewServer | null = null
    try {
      await s.addTask('hero')
      await s.tickToEnd()
      await s.addTask('palette') // ready, not started
      const hero = accepted(s, 'hero')
      mkdirSync(join(folder, hero))
      execFileSync('ffmpeg', [
        ...['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=30'],
        ...['-c:v', 'libvpx', '-b:v', '200k', join(folder, hero, 'walk.webm')],
      ])
      server = await startReviewServer({ repo: s.repo, stateDir: s.stateDir, mode: 'operate' })
      await register(server, { path: folder, pattern: '{commit}/*.webm', label: 'Walk', evidence: 'rendered' })

      // On the board: a comment on palette, proposed and sent as guidance for it.
      await page.goto(`${server.server.url}/p/${server.id}/work?view=board`)
      await page.locator('[data-task="palette"]').getByTestId('task-open').click()
      const panel = page.getByTestId('task-panel').getByTestId('feedback-panel')
      await panel.getByTestId('feedback-open').click()
      await panel.getByTestId('feedback-text').fill('Use the brand teal, not a new colour.')
      await panel.getByTestId('feedback-save').click()
      await expect(panel.getByTestId('feedback-route').first()).toHaveAttribute('data-route', 'task-guidance')
      await panel.getByTestId('feedback-send').click()
      await expect(panel.getByTestId('feedback-item')).toContainText('Sent', { timeout: 30_000 })
      // The next tick runs palette: the comment is in its brief, then its work is accepted.
      await s.tickToEnd()
      const hops = panel.getByTestId('feedback-item').getByTestId('feedback-hop')
      await expect(hops).toHaveText(
        [/^Received/, /^Sent/, /^In the brief of palette, try 1/, /^Accepted in [0-9a-f]{8} \(palette\)/],
        {
          timeout: 30_000,
        },
      )

      // On the review page: a comment at 1.5 s of hero's video is listed at that moment with where it is.
      await page.goto(`${server.server.url}/p/${server.id}/review/${hero}`)
      const entry = page.getByTestId('review-entry')
      await entry.locator('[data-kind="video"]').click()
      const video = entry.getByTestId('video')
      await expect
        .poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState), { timeout: 30_000 })
        .toBeGreaterThanOrEqual(1)
      await video.evaluate((v) => {
        ;(v as HTMLVideoElement).currentTime = 1.5
      })
      await expect(entry.getByTestId('video-time')).toContainText('0:01.50')
      await entry.getByTestId('preview-comment').click()
      await expect(entry.getByTestId('comment-at-time')).toBeChecked()
      const composer = entry.getByTestId('preview-viewer').getByTestId('feedback-composer')
      await composer.getByTestId('feedback-text').fill('The river otter clips through the floor here.')
      await composer.getByTestId('feedback-save').click()
      await composer.locator('[data-testid="feedback-route"][data-route="directive"]').check()
      await composer.getByTestId('feedback-send').click()
      const marker = entry.getByTestId('video-marker')
      await expect(marker).toHaveCount(1)
      await expect(marker).toContainText('0:01.50')
      await expect(marker).toContainText('Sent', { timeout: 30_000 })
      // Choosing the marker goes back to that moment.
      await video.evaluate((v) => {
        ;(v as HTMLVideoElement).currentTime = 3
      })
      await marker.click()
      await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).currentTime)).toBeCloseTo(1.5, 1)
      await page.screenshot({ path: `${SHOTS}/feedback-video-1440.png` })
    } finally {
      await server?.close()
      rmSync(folder, { recursive: true, force: true })
      await s.dispose()
    }
  })
})
