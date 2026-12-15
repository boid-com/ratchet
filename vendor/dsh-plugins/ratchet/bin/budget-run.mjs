#!/usr/bin/env node
/**
 * A budget job's command (FLOW.md F8.5): it runs holding the exclusive `measure` lease, so no new try starts;
 * it waits until the tries already running have ended (read, never written, from the supervisor's state
 * directory, RATCHET_STATE_DIR), then runs the budget's command, which writes result.json in RATCHET_JOB_OUT.
 *
 *   node budget-run.mjs --cmd <base64> [--wait-sec N]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { cmd: { type: 'string' }, 'wait-sec': { type: 'string', default: '3600' } } })
if (values.cmd === undefined) {
  process.stderr.write('usage: budget-run.mjs --cmd <base64> [--wait-sec N]\n')
  process.exit(2)
}
const cmd = Buffer.from(values.cmd, 'base64').toString('utf8')
const waitMs = Number(values['wait-sec']) * 1000

/** The tasks with a try running now, from the sealed task records (read only); null when they cannot be read. */
function running(stateDir) {
  if (!existsSync(stateDir)) return null
  const dir = join(stateDir, 'tasks')
  if (!existsSync(dir)) return []
  let names
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return null
  }
  return names.filter((name) => {
    try {
      return JSON.parse(readFileSync(join(dir, name), 'utf8')).status === 'running'
    } catch {
      return false
    }
  })
}

const stateDir = process.env.RATCHET_STATE_DIR
const started = Date.now()
if (stateDir) {
  // A state the wrapper cannot see is not "no try running": it does not measure.
  for (let busy = running(stateDir); busy === null || busy.length > 0; busy = running(stateDir)) {
    if (busy === null) {
      process.stderr.write(`budget-run: cannot read which tries run (${stateDir}); not measuring\n`)
      process.exit(75)
    }
    if (Date.now() - started > waitMs) {
      process.stderr.write(`budget-run: tries still running after ${values['wait-sec']} s (${busy.join(', ')}); not measuring\n`)
      process.exit(75)
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000)
  }
}
process.stdout.write(`budget-run: no try running${Date.now() - started > 1000 ? ` after ${Math.round((Date.now() - started) / 1000)} s` : ''}; measuring\n`)
const result = spawnSync('sh', ['-c', cmd], { stdio: 'inherit' })
process.exit(result.status ?? 1)
