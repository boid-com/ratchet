#!/usr/bin/env node
// Run ratchet's test suites one after another and print, for each, a one-line summary (tests, pass, fail,
// skipped, cancelled, seconds) and the details of every failing test. The full output of each suite goes
// to a log file whose path is printed. The exit code is non-zero when any suite fails or does not finish,
// so a caller never needs to pipe the output through tail or grep to learn the result.
//
//   node test/run.mjs                     unit, review, scenarios and the ratchet-gate and ratchet-view plugins
//   node test/run.mjs unit review         only the named suites
//   RATCHET_TEST_LOG_DIR=dir node test/run.mjs   where the logs go (default: a new temporary directory)
import { spawn } from 'node:child_process'
import { createWriteStream, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const SUITES = {
  unit: { cwd: root, args: ['--test-concurrency=4', 'test/unit/*.test.mjs'] },
  review: { cwd: root, args: ['--test-concurrency=4', 'test/review/*.test.mjs'] },
  scenarios: { cwd: root, args: ['--test-concurrency=4', 'test/scenarios/*.test.mjs'] },
  plugin: { cwd: join(root, '..', 'ratchet-gate'), args: ['test/test.mjs'] },
  view: { cwd: join(root, '..', 'ratchet-view'), args: ['--test-concurrency=4', 'test/*.test.mjs'] },
}

const wanted = process.argv.slice(2)
for (const name of wanted) {
  if (!Object.hasOwn(SUITES, name)) {
    console.error(`unknown suite ${JSON.stringify(name)}; known: ${Object.keys(SUITES).join(', ')}`)
    process.exit(2)
  }
}
const names = wanted.length > 0 ? wanted : Object.keys(SUITES)
const logDir = process.env.RATCHET_TEST_LOG_DIR || mkdtempSync(join(tmpdir(), 'ratchet-tests-'))
mkdirSync(logDir, { recursive: true })

/** Run one suite with the spec reporter; collect its summary counters and its "failing tests" section. */
function runSuite(name) {
  const suite = SUITES[name]
  const logFile = join(logDir, `${name}.log`)
  const log = createWriteStream(logFile)
  const started = Date.now()
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ['--test', '--test-reporter=spec', ...suite.args], { cwd: suite.cwd, env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', RATCHET_UNIT_PREFIX: 'ratchet-test' } })
    let text = ''
    const take = (chunk) => {
      log.write(chunk)
      text += chunk.toString('utf8')
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    child.on('error', (error) => take(Buffer.from(`\ncould not start: ${error.message}\n`)))
    child.on('close', (code, signal) => {
      log.end()
      const counter = (key) => {
        // The last summary: a test that starts a nested test run prints that run's summary earlier.
        const found = [...text.matchAll(new RegExp(`^ℹ ${key} (\\d+)$`, 'gm'))].at(-1)
        return found === undefined ? null : Number(found[1])
      }
      const marker = text.lastIndexOf('✖ failing tests:')
      resolvePromise({
        name,
        code,
        signal,
        logFile,
        seconds: Math.round((Date.now() - started) / 1000),
        tests: counter('tests'),
        pass: counter('pass'),
        fail: counter('fail'),
        skipped: counter('skipped'),
        cancelled: counter('cancelled'),
        failures: marker < 0 ? '' : text.slice(marker),
        tail: text.split('\n').slice(-20).join('\n'),
      })
    })
  })
}

const results = []
for (const name of names) {
  const result = await runSuite(name)
  results.push(result)
  const ok = result.code === 0 && result.fail === 0 && result.cancelled === 0
  const counts = result.tests === null ? 'no summary (the run did not finish)' : `tests ${result.tests}, pass ${result.pass}, fail ${result.fail}, skipped ${result.skipped}, cancelled ${result.cancelled}`
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${counts}, ${result.seconds} s, exit ${result.code ?? result.signal}; log ${result.logFile}`)
  if (!ok) {
    const details = result.failures !== '' ? result.failures : result.tail
    console.log(details.split('\n').slice(0, 200).map((line) => `    ${line}`).join('\n'))
  }
}
const failed = results.filter((r) => !(r.code === 0 && r.fail === 0 && r.cancelled === 0))
const total = (key) => results.reduce((sum, r) => sum + (r[key] ?? 0), 0)
console.log(`${failed.length === 0 ? 'ALL PASS' : `FAILED: ${failed.map((r) => r.name).join(', ')}`} (${results.length} suites; tests ${total('tests')}, pass ${total('pass')}, fail ${total('fail')}, skipped ${total('skipped')})`)
process.exit(failed.length === 0 ? 0 : 1)
