#!/usr/bin/env node
/**
 * The check of a task that repairs a test selector (FLOW.md F11.7): for each case, run the project's selector
 * on the case's changed paths and require that it names the tests that change broke.
 *
 *   selector-check.mjs --select "<selector command>" --case "<path>[,<path>…]=<test>[,<test>…]" [--case …]
 *
 * A test is named when a printed target equals it, or is a leading part of it followed by a space, `/`, `:`,
 * `>` or `#`, or ends with `/` (a file or a directory named for the tests in it). Exit 0: every case is covered. Exit 1: a case is not, with one
 * `RATCHET-VIOLATION:` line per missing test. Exit 126: the invocation is broken (so a task can never be
 * admitted on it as a failing check).
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const USAGE = 'usage: selector-check.mjs --select "<cmd>" --case "<path>[,<path>]=<test>[,<test>]" [--case ...]'

/**
 * @param {string[]} argv
 * @returns {{ select: string, cases: { changed: string[], expect: string[] }[] } | null}
 */
export function parseArgs(argv) {
  let select = null
  const cases = []
  for (let i = 0; i < argv.length; i += 2) {
    const [name, value] = [argv[i], argv[i + 1]]
    if (typeof value !== 'string' || value === '') return null
    if (name === '--select') select = value
    else if (name === '--case') {
      const at = value.indexOf('=')
      if (at <= 0 || at === value.length - 1) return null
      cases.push({ changed: value.slice(0, at).split(',').filter(Boolean), expect: value.slice(at + 1).split(',').filter(Boolean) })
    } else return null
  }
  return select === null || cases.length === 0 ? null : { select, cases }
}

/**
 * Whether one of the printed targets names a test.
 * @param {readonly string[]} targets
 * @param {string} test
 * @returns {boolean}
 */
export function covers(targets, test) {
  return targets.some((target) => target === test || (test.startsWith(target) && (target.endsWith('/') || /^[\s/:>#]/.test(test.slice(target.length)))))
}

function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed === null) {
    process.stderr.write(`${USAGE}\n`)
    return 126
  }
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-selector-check-'))
  let missing = 0
  try {
    parsed.cases.forEach((one, n) => {
      const changedFile = join(dir, `changed-${n}.txt`)
      writeFileSync(changedFile, `${one.changed.join('\n')}\n`)
      const run = spawnSync('/bin/sh', ['-c', parsed.select], { encoding: 'utf8', env: { ...process.env, RATCHET_CHANGED_FILES: changedFile }, timeout: 120_000 })
      if (run.error || run.status !== 0) {
        for (const test of one.expect) process.stdout.write(`RATCHET-VIOLATION: the selector failed for ${one.changed.join(', ')} (exit ${run.status ?? run.error?.code}); it must name ${test}\n`)
        missing += one.expect.length
        return
      }
      const targets = run.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'))
      for (const test of one.expect) {
        if (covers(targets, test)) continue
        process.stdout.write(`RATCHET-VIOLATION: for a change to ${one.changed.join(', ')} the selector names ${targets.length === 0 ? 'nothing' : targets.slice(0, 5).join(', ')}; it must name ${test}\n`)
        missing += 1
      }
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return missing === 0 ? 0 : 1
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exitCode = main()
