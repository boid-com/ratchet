/**
 * Lane I's wiring check (WP I2/I5: "the wiring of modules in compose.ts — you make sure they are all there"):
 * every server module factory a lane exports (`export function <name>Module(`) is started by the product's
 * composition, so a module that exists cannot be missing from what users run.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = fileURLToPath(new URL('../src', import.meta.url))

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return name.endsWith('.ts') ? [path] : []
  })
}

describe('the product composition (compose.ts)', () => {
  it('starts every server module a lane exports', () => {
    // Calls only: a registration that is commented out does not count.
    const compose = readFileSync(join(SRC, 'compose.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
    const factories = sources(SRC).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/^export function (\w+Module)\(/gm)].map((m) => ({
        name: m[1] as string,
        file: relative(SRC, file),
      })),
    )
    expect(factories.length).toBeGreaterThanOrEqual(10)
    const missing = factories.filter(({ name }) => !new RegExp(`\\b${name}\\(`).test(compose))
    expect(missing, 'module factories that compose.ts never calls').toEqual([])
  })
})
