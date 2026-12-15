import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { expect, test } from '@playwright/test'
import { budget } from '../tools/budgets/budget.ts'

const DIST = join(process.cwd(), 'packages/web/dist')
const ENTRY_BUDGET = 200 * 1024

/** The scripts the browser must load before the first view: the entry and what index.html preloads. */
function entryScripts(): string[] {
  const html = readFileSync(join(DIST, 'index.html'), 'utf8')
  const sources = [
    ...html.matchAll(/<script[^>]+src="([^"]+)"/g),
    ...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g),
  ]
  return [...new Set(sources.map((m) => m[1] as string))]
}

test('UX-1 / WP B1.5: the entry chunk (shell and Now) is at most 200 KB of compressed JavaScript', () => {
  const scripts = entryScripts()
  expect(scripts.length).toBeGreaterThan(0)
  let total = 0
  for (const src of scripts) total += gzipSync(readFileSync(join(DIST, src.replace(/^\//, '')))).length
  // The number itself, for the budget record (RULINGS 31); the size does not depend on load, so the bound
  // below stays an ordinary assertion as well.
  budget('UX-1 the entry chunk, compressed', Math.round(total / 1024), { below: ENTRY_BUDGET / 1024 + 1, unit: 'KB' })
  expect(
    total,
    `entry scripts ${scripts.join(', ')} are ${Math.round(total / 1024)} KB compressed`,
  ).toBeLessThanOrEqual(ENTRY_BUDGET)
})

test('the entry chunk does not carry the lazy screens', () => {
  for (const src of entryScripts()) {
    const code = readFileSync(join(DIST, src.replace(/^\//, '')), 'utf8')
    expect(code).not.toContain('kit-page')
  }
})
