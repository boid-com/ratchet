#!/usr/bin/env node
/**
 * The check of a task that brings a measurement back within its bound (FLOW.md F8.5): run the budget's
 * command with an empty output directory, read the measurement from its result.json, and pass only when the
 * value is within the bound. A command that fails or names no such measurement is undetermined (exit 126, one of exit.undeterminedCodes).
 *
 *   node budget-check.mjs --cmd <base64> --name N --bound B --worse above|below
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { cmd: { type: 'string' }, name: { type: 'string' }, bound: { type: 'string' }, worse: { type: 'string' } } })
const bound = Number(values.bound)
if (values.cmd === undefined || !values.name || !Number.isFinite(bound) || !['above', 'below'].includes(values.worse ?? '')) {
  process.stderr.write('usage: budget-check.mjs --cmd <base64> --name N --bound B --worse above|below\n')
  process.exit(2)
}
const out = mkdtempSync(join(tmpdir(), 'ratchet-budget-check-'))
try {
  const run = spawnSync('sh', ['-c', Buffer.from(values.cmd, 'base64').toString('utf8')], { stdio: 'inherit', env: { ...process.env, RATCHET_JOB_OUT: out } })
  if (run.status !== 0) {
    process.stderr.write(`budget-check: the measuring command exited ${run.status}\n`)
    process.exit(126)
  }
  let found
  try {
    found = (JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')).measurements ?? []).find((m) => m?.name === values.name)
  } catch {
    found = undefined
  }
  if (typeof found?.value !== 'number' || !Number.isFinite(found.value)) {
    process.stderr.write(`budget-check: no measurement ${values.name} in result.json\n`)
    process.exit(126)
  }
  const over = values.worse === 'below' ? found.value < bound : found.value > bound
  process.stdout.write(`budget-check: ${values.name} = ${found.value}, bound ${bound} (${values.worse} is worse): ${over ? 'over' : 'within'}\n`)
  process.exit(over ? 1 : 0)
} finally {
  rmSync(out, { recursive: true, force: true })
}
