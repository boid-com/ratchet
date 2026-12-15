/**
 * The named screenshots of TESTING §5: full page, dark theme, at 1440×900 and at 390×844, under
 * `test-results/shots/<feature>/<name>-<width>x<height>.png`. They are for people to look at, not compared.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { REPO_ROOT } from './server.ts'

export const SHOT_SIZES = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const

export const SHOTS_DIR = join(REPO_ROOT, 'test-results', 'shots')

/** Save both sizes of the page as it is now; returns the file paths. */
export async function shoot(page: Page, feature: string, name: string): Promise<string[]> {
  const dir = join(SHOTS_DIR, feature)
  mkdirSync(dir, { recursive: true })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark'
  })
  const original = page.viewportSize()
  const files: string[] = []
  for (const size of SHOT_SIZES) {
    await page.setViewportSize(size)
    await page.evaluate(() => document.fonts.ready)
    const file = join(dir, `${name}-${size.width}x${size.height}.png`)
    await page.screenshot({ path: file, fullPage: true, animations: 'disabled' })
    files.push(file)
  }
  if (original !== null) await page.setViewportSize(original)
  return files
}
