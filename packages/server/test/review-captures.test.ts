/**
 * Capture recipes (PRODUCT REV-10; lane F, E8) on a real Ratchet: the whole server, a `demo-site` sandbox in
 * operate mode, and a recipe that builds the site and takes two screenshots with Playwright.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CaptureStatus, PreviewList, Timeline } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import { startTestUi, type TestUi, WRITE } from './support/ui.ts'

const sandbox = useSandboxes()
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function addProject(test: TestUi, repo: string, mode: 'observe' | 'operate'): Promise<string> {
  const response = await fetch(`${test.url}/api/projects`, {
    method: 'POST',
    headers: WRITE,
    body: JSON.stringify({ repo, mode }),
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { project: { id: string } }).project.id
}

async function json<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const response = await fetch(url, init)
  return { status: response.status, body: (await response.json()) as T }
}

const putRecipe = (test: TestUi, id: string, command: string, timeoutSec?: number) =>
  json<CaptureStatus>(`${test.url}/api/projects/${id}/captures/recipe`, {
    method: 'PUT',
    headers: WRITE,
    body: JSON.stringify(timeoutSec === undefined ? { command } : { command, timeoutSec }),
  })

/** Wait (up to `ms`) until the run on `commit` has finished; returns it. */
async function finished(test: TestUi, id: string, commit: string, ms: number) {
  const until = Date.now() + ms
  for (;;) {
    const status = (await json<CaptureStatus>(`${test.url}/api/projects/${id}/captures`)).body
    const run = status.runs.find((entry) => entry.commit === commit)
    if (run && (run.state === 'done' || run.state === 'failed')) return run
    if (Date.now() > until)
      throw new Error(`the capture of ${commit} did not finish within ${ms} ms: ${JSON.stringify(run)}`)
    await sleep(250)
  }
}

/** The commit the finished-work branch last moved to, from the journal. */
function lastIntegration(journal: readonly { type: string; to?: unknown }[]): string {
  const event = journal.findLast((entry) => entry.type === 'integrate.result')
  return String(event?.to ?? '')
}

const SCREENSHOTS = [
  'node build.mjs',
  'node "$RATCHET_UI_SCREENSHOT" dist "$CAPTURE_OUT/home.png"',
  'node "$RATCHET_UI_SCREENSHOT" dist "$CAPTURE_OUT/home-phone.png" --width 390',
].join(' && ')

describe('E8 capture recipes (REV-10)', () => {
  it('builds the site and takes two screenshots of each accepted commit: two rendered image previews, automatically', async () => {
    const s = await sandbox({ template: 'demo-site' })
    await s.addTask('hero')
    const test = await startTestUi()
    try {
      const id = await addProject(test, s.repo, 'operate')
      const saved = await putRecipe(test, id, SCREENSHOTS)
      expect(saved.status).toBe(200)
      expect(saved.body.recipe?.command).toBe(SCREENSHOTS)
      await s.tickToEnd()
      expect(s.task('hero').status).toBe('accepted')
      const accepted = Date.now()
      const commit = lastIntegration(s.journal())
      const run = await finished(test, id, commit, 120_000)
      console.log(`E8 capture of ${commit.slice(0, 8)}: ${run.state} ${Date.now() - accepted} ms after acceptance`)
      expect(run).toMatchObject({ state: 'done', taskId: 'hero', message: null })
      expect(run.files.sort()).toEqual(['home-phone.png', 'home.png'])

      const previews = (await json<PreviewList>(`${test.url}/api/projects/${id}/previews?commit=${commit}`)).body
      const captured = previews.previews.filter((preview) => preview.source === 'recipe')
      expect(captured.map((preview) => [preview.kind, preview.evidence, preview.commit, preview.mediaType])).toEqual([
        ['image', 'rendered', commit, 'image/png'],
        ['image', 'rendered', commit, 'image/png'],
      ])
      expect(captured.every((preview) => (preview.bytes ?? 0) > 1000 && preview.sha256 !== null)).toBe(true)

      // The timeline entry of that commit carries the capture, and counts its previews.
      const timeline = (await json<Timeline>(`${test.url}/api/projects/${id}/timeline`)).body
      const entry = timeline.entries.find((item) => item.to === commit)
      expect(entry?.capture).toEqual({ state: 'done', message: null, files: 2 })
      expect(entry?.previews).toBeGreaterThanOrEqual(2)

      // Only our own cache was written: the project's repository has no build output.
      expect(existsSync(join(s.repo, 'dist'))).toBe(false)
    } finally {
      await test.close()
    }
  }, 180_000)

  it('a failing recipe is reported on its entry and blocks nothing; a recipe past its time limit is stopped whole', async () => {
    const s = await sandbox({ template: 'demo-site', config: { tick: { maxAttempts: 1 } } })
    await s.addTask('hero')
    await s.addTask('palette')
    const test = await startTestUi()
    try {
      const id = await addProject(test, s.repo, 'operate')
      // It also prints a secret (a fake token in the shape GitHub's have): it must not reach the page or the disk.
      const token = 'ghp_1234567890abcdefghijABCDEFGHIJ123456'
      expect((await putRecipe(test, id, `echo "no browser here; GITHUB_TOKEN=${token}" >&2; exit 3`)).status).toBe(200)
      await s.tickToEnd()
      const first = lastIntegration(s.journal())
      const failed = await finished(test, id, first, 60_000)
      expect(failed).toMatchObject({ state: 'failed', exitCode: 3, message: 'exited with code 3', files: [] })
      expect(failed.output).toContain('no browser here')
      expect(failed.output).not.toContain(token)
      const record = readFileSync(join(test.dataDir, 'previews', id, 'captures', first, 'run.json'), 'utf8')
      expect(record).toContain('no browser here')
      expect(record).not.toContain(token)
      const timeline = (await json<Timeline>(`${test.url}/api/projects/${id}/timeline`)).body
      expect(timeline.entries.find((item) => item.to === first)?.capture).toMatchObject({ state: 'failed' })

      // A recipe that outlives its limit: it and what it started are stopped; the run says why.
      const slow = 'sleep 60 & echo $! > "$CAPTURE_OUT/child.pid"; wait'
      expect((await putRecipe(test, id, slow, 5)).status).toBe(200)
      // Nothing waits for the recipe: the next task runs and is accepted meanwhile.
      await s.tickToEnd()
      expect(s.task('palette').status).toBe('accepted')
      const second = lastIntegration(s.journal())
      const stopped = await finished(test, id, second, 60_000)
      expect(stopped).toMatchObject({ state: 'failed', message: 'stopped after 5 s (its time limit)' })
      const pidFile = join(test.dataDir, 'previews', id, 'captures', second, 'out', 'child.pid')
      const pid = Number(readFileSync(pidFile, 'utf8'))
      await sleep(4000) // the group gets SIGTERM, then SIGKILL after a grace
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      await test.close()
    }
  }, 180_000)

  it('an observe-only project refuses a recipe: it would run a command', async () => {
    const s = await sandbox({ template: 'demo-site' })
    const test = await startTestUi()
    try {
      const id = await addProject(test, s.repo, 'observe')
      const refused = await putRecipe(test, id, 'true')
      expect(refused.status).toBe(403)
      const status = (await json<CaptureStatus>(`${test.url}/api/projects/${id}/captures`)).body
      expect(status.recipe).toBeNull()
    } finally {
      await test.close()
    }
  }, 60_000)
})
