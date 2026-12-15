#!/usr/bin/env node
/**
 * A race-finding task's check (FLOW.md F8.3): run a flaky check's command several times in a row, in this
 * directory, and pass only when every run passes. The command is given in base64, so no quoting can change it.
 *
 *   node flaky-repeat.mjs --times N --cmd <base64>
 */
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { times: { type: 'string' }, cmd: { type: 'string' } } })
const times = Number(values.times)
if (!Number.isInteger(times) || times < 1 || values.cmd === undefined) {
  process.stderr.write('usage: flaky-repeat.mjs --times N --cmd <base64>\n')
  process.exit(2)
}
const cmd = Buffer.from(values.cmd, 'base64').toString('utf8')
for (let run = 1; run <= times; run++) {
  const result = spawnSync('sh', ['-c', cmd], { stdio: 'inherit' })
  const code = result.status ?? 1
  if (code !== 0) {
    process.stderr.write(`flaky-repeat: run ${run} of ${times} failed (exit ${code})\n`)
    process.exit(code)
  }
}
process.stdout.write(`flaky-repeat: all ${times} runs passed\n`)
