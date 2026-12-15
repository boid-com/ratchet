/** RS-2: the run's standing reads whole on the first screen of Now (docs/briefs/RUN-STATES-BRIEF.md). */
import { expect, type Page } from '@playwright/test'

export const INTEGRATION = 'refs/heads/ratchet/integration'

/** The standing whole on the first screen: below the top bar, above the bottom navigation, nothing scrolled. */
export async function standingReadsWhole(page: Page): Promise<void> {
  expect(await page.evaluate(() => window.scrollY)).toBe(0)
  const box = await page.getByTestId('standing').boundingBox()
  const nav = await page
    .getByRole('navigation')
    .filter({ has: page.getByRole('link', { name: 'Now' }) })
    .last()
    .boundingBox()
  expect(box, 'the standing is drawn').not.toBeNull()
  // On a phone the navigation is a bar at the bottom; on a wide screen it is beside or above the page.
  const height = page.viewportSize()?.height ?? 0
  const floor = nav !== null && nav.y > height / 2 ? nav.y : height
  expect(box?.y ?? -1, 'the standing starts on the screen').toBeGreaterThanOrEqual(0)
  expect((box?.y ?? 0) + (box?.height ?? 0), 'the standing ends above the bottom navigation').toBeLessThanOrEqual(floor)
}
