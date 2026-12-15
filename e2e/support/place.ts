/**
 * Ruling 33: an interaction inside a page keeps the page. A test scrolls down, tags a node outside what the
 * control governs, uses the control, and then checks that the window did not move, the tagged node is the
 * same node (not rebuilt) and focus stayed on the control used.
 */
import { expect, type Locator, type Page } from '@playwright/test'

/** The window's scroll position may drift this much (sub-pixel layout), no more. */
const SCROLL_SLACK_PX = 2

/** Mark a node with a property only that DOM node carries: a rebuilt node will not have it. */
export async function tag(node: Locator, name: string): Promise<void> {
  await node.evaluate((element, mark) => {
    ;(element as unknown as Record<string, unknown>)[`__keep_${mark}`] = true
  }, name)
}

/** Whether the node the locator finds now is the very node that was tagged. */
export async function isTagged(node: Locator, name: string): Promise<boolean> {
  return node.evaluate(
    (element, mark) => (element as unknown as Record<string, unknown>)[`__keep_${mark}`] === true,
    name,
  )
}

/** Scroll the window to `y` and wait until it is there (the page must be tall enough). */
export async function scrollWindowTo(page: Page, y: number): Promise<number> {
  await page.evaluate((top) => window.scrollTo(0, top), y)
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBeGreaterThanOrEqual(y - SCROLL_SLACK_PX)
  return page.evaluate(() => window.scrollY)
}

/**
 * Wait until the page has stopped changing height (it reads its data after it mounts): the same height at
 * three readings 300 ms apart.
 */
export async function settled(page: Page): Promise<void> {
  const heights: number[] = []
  await expect
    .poll(
      async () => {
        heights.push(await page.evaluate(() => document.documentElement.scrollHeight))
        const last = heights.slice(-3)
        return last.length === 3 && last.every((height) => height === last[0])
      },
      { intervals: [300] },
    )
    .toBe(true)
}

/**
 * Scroll the window so `node` sits `offset` pixels below its top, on a settled page; returns the window's
 * scroll position. Every control the test will use must then be wholly on screen: a click on one that is not
 * makes the browser scroll the window itself.
 *
 * This is the test's setup, not what it checks: under load a page can still grow after it looked settled (a
 * late read above the controls pushes them down), so the window is placed again until every control is
 * wholly on screen on a page whose height held while it was checked.
 */
export async function scrollNodeNearTop(
  page: Page,
  node: Locator,
  offset = 120,
  controls: Locator[] = [node],
  /** How far down the page must be for the test to mean anything (a control at the top allows less). */
  least = 100,
): Promise<number> {
  let scrollY = 0
  await expect(async () => {
    await settled(page)
    const height = await page.evaluate(() => document.documentElement.scrollHeight)
    const y = await node.evaluate((element, gap) => {
      const top = element.getBoundingClientRect().top + window.scrollY - gap
      const bottom = document.documentElement.scrollHeight - window.innerHeight
      return Math.round(Math.max(0, Math.min(top, bottom)))
    }, offset)
    expect(y, 'the page must be scrolled down for the test to mean anything').toBeGreaterThan(least)
    scrollY = await scrollWindowTo(page, y)
    for (const control of controls) await expect(control).toBeInViewport({ ratio: 1, timeout: 1_000 })
    expect(await page.evaluate(() => document.documentElement.scrollHeight), 'the page grew meanwhile').toBe(height)
  }).toPass({ timeout: 30_000 })
  return scrollY
}

/** The window is where it was (within two pixels), now and still after the page settles. */
export async function expectScrollKept(page: Page, y: number): Promise<void> {
  // Let the view finish what the control started (a read, a redraw) before judging.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  const now = await page.evaluate(() => window.scrollY)
  expect(Math.abs(now - y), `the window moved from ${y} to ${now}`).toBeLessThanOrEqual(SCROLL_SLACK_PX)
}

/** Focus is on `control` (the element itself, or inside it). */
export async function expectFocusOn(control: Locator): Promise<void> {
  await expect
    .poll(() =>
      control.evaluate((element) => element === document.activeElement || element.contains(document.activeElement)),
    )
    .toBe(true)
}

/** All three of ruling 33's checks after a control was used. */
export async function expectPlaceKept(
  page: Page,
  options: { scrollY: number; tagged: { node: Locator; name: string }[]; control?: Locator },
): Promise<void> {
  await expectScrollKept(page, options.scrollY)
  for (const { node, name } of options.tagged) expect(await isTagged(node, name), `${name} was rebuilt`).toBe(true)
  if (options.control) await expectFocusOn(options.control)
  // And a moment later still: a late read must not move it either.
  await page.waitForTimeout(400)
  await expectScrollKept(page, options.scrollY)
}

/** Scroll a pane that scrolls inside the page (a list) to `y`; returns where it stands. */
export async function scrollPaneTo(pane: Locator, y: number): Promise<number> {
  await pane.evaluate((element, top) => element.scrollTo(0, top), y)
  await expect.poll(() => pane.evaluate((element) => Math.round(element.scrollTop))).toBeGreaterThan(y - 3)
  return pane.evaluate((element) => element.scrollTop)
}

/** The pane is where it was (within two pixels). */
export async function expectPaneKept(pane: Locator, y: number): Promise<void> {
  const now = await pane.evaluate((element) => element.scrollTop)
  expect(Math.abs(now - y), `the pane moved from ${y} to ${now}`).toBeLessThanOrEqual(SCROLL_SLACK_PX)
}

/**
 * The pane `node` scrolls in (its nearest ancestor that scrolls vertically), marked so the test can find it
 * again; a rebuilt pane loses the mark.
 */
export async function markPane(page: Page, node: Locator, name: string): Promise<Locator> {
  const found = await node.evaluate((element, mark) => {
    for (let at: Element | null = element; at; at = at.parentElement) {
      const style = getComputedStyle(at)
      if (/(auto|scroll)/.test(style.overflowY) && at.scrollHeight > at.clientHeight + 4) {
        at.setAttribute('data-test-pane', mark)
        return true
      }
    }
    return false
  }, name)
  expect(found, 'the node scrolls in a pane of its own').toBe(true)
  return page.locator(`[data-test-pane="${name}"]`)
}
