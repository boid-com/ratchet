/**
 * Review finding plugin-1: the stop gate reads the report path without checking that it is a regular
 * file, so a FIFO there freezes the whole DSH process.
 *
 * `onStop` (ratchet-gate/lib.js) calls `readReport(task)` before anything else. `readReport` does
 * `statSync(file).size > REPORT_MAX_BYTES` and then `readFileSync(file, 'utf8')`. `statSync` follows
 * symbolic links and reports size 0 for a FIFO, so the size limit passes, and `readFileSync` opens the
 * FIFO with a blocking O_RDONLY open(2) on the main thread. That open waits for a writer that never comes.
 *
 * The worker can put a FIFO there: its bash runs under Seatbelt with `file-write*` allowed under every
 * `--add-dir` root (docs/dsh-api/sandbox.md section 1), the I/O directory is one (DESIGN.md 12.1), the
 * variable `RATCHET_REPORT_FILE` survives DSH's env scrub (sandbox.md gotcha 9) and the brief names it
 * (src/brief.mjs). The write guard covers only the file tools; DESIGN.md 12.3 item 2 says shell commands
 * still reach the report path.
 *
 * DESIGN.md 12.3 item 1: when the turn is about to stop the plugin runs the checks, and the turn ends
 * when they pass, are undetermined, a valid blocked report has been filed, or the cap is reached. A FIFO
 * is not a valid blocked report, so the checks must run and the turn must end or be steered. The
 * supervisor's own reader (`readFileLimited`, src/fsx.mjs) already opens with O_NONBLOCK | O_NOFOLLOW
 * and refuses anything but a regular file; the plugin has no equivalent.
 *
 * Each case runs the plugin in a child process, because a blocked open(2) freezes the event loop of the
 * process that makes it (this test runner included) and cannot be timed out from inside.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const LIB_URL = pathToFileURL(resolve(HERE, '../../../ratchet-gate/lib.js')).href
const ROOT = mkdtempSync(join(tmpdir(), 'ratchet-review-plugin-1-'))
/** Far longer than a fixed readReport needs (it returns in microseconds). */
const DEADLINE_MS = 4000

after(() => rmSync(ROOT, { recursive: true, force: true }))

let seq = 0
/** A fresh worker directory and I/O directory; returns the report path. */
function place() {
  const dir = join(ROOT, `case-${++seq}`)
  mkdirSync(join(dir, 'work'), { recursive: true })
  mkdirSync(join(dir, 'io'), { recursive: true })
  return { cwd: join(dir, 'work'), reportFile: join(dir, 'io', 'report.json'), dir }
}

/**
 * Child script: build a task whose one check the caller's runner reports as `pass`, arm a 100 ms timer
 * first, call `onStop`, and print what happened. `READY` goes out with a synchronous write so the parent
 * knows the child reached the call.
 */
const CHILD = `
import { writeSync } from 'node:fs'
const lib = await import(process.env.LIB_URL)
const task = {
  taskId: 'T0001', attempt: 1, cwd: process.env.CWD, reportFile: process.env.REPORT,
  checks: [{ id: 'check', cmd: 'true', timeoutSec: 5 }], maxContinuations: 3,
}
if (process.env.ON_TERM === '1') {
  process.on('SIGTERM', () => { writeSync(1, 'TERM-HANDLED\\n'); process.exit(0) })
}
let timerFired = false
setTimeout(() => { timerFired = true }, 100)
writeSync(1, 'READY\\n')
const ran = []
const outcome = await lib.onStop(task, { continuations: 0 }, async (check) => { ran.push(check.id); return { state: 'pass' } })
await new Promise(done => setTimeout(done, 200))
writeSync(1, JSON.stringify({ outcome, ran, timerFired }) + '\\n')
if (process.env.ON_TERM === '1') setInterval(() => {}, 1000)
`

function childEnv(where, extra = {}) {
  return { ...process.env, LIB_URL, CWD: where.cwd, REPORT: where.reportFile, ...extra }
}

/** Run the child to completion or until the deadline; SIGKILL on the deadline, as a blocked open needs. */
function runStopGate(where) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], {
    env: childEnv(where), encoding: 'utf8', timeout: DEADLINE_MS, killSignal: 'SIGKILL',
  })
  const lines = result.stdout.split('\n').filter(Boolean)
  const last = lines.at(-1)
  let parsed = null
  try {
    parsed = last && last !== 'READY' ? JSON.parse(last) : null
  } catch {
    parsed = null
  }
  return { result, lines, parsed }
}

function assertNotFrozen({ result, lines, parsed }, what) {
  assert.ok(lines.includes('READY'), `the child did not reach onStop: ${result.stderr}`)
  assert.equal(result.signal, null,
    `onStop never returned with ${what} at reportFile: the child was still blocked after ${DEADLINE_MS} ms and had to be killed (${result.signal})`)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(parsed?.outcome, { action: 'end', reason: 'pass' }, 'with no usable report the checks decide the stop')
  assert.deepEqual(parsed?.ran, ['check'], 'the check runs when the report path holds no valid blocked report')
  assert.equal(parsed?.timerFired, true, 'the event loop kept running')
}

test('control: a valid blocked report in a regular file still ends the turn without running the checks', () => {
  const where = place()
  writeFileSync(where.reportFile, JSON.stringify({ status: 'blocked', summary: 's', blocker: 'cannot reach the database' }))
  const { result, parsed } = runStopGate(where)
  assert.equal(result.signal, null, result.stderr)
  assert.deepEqual(parsed?.outcome, { action: 'end', reason: 'blocked' })
  assert.deepEqual(parsed?.ran, [])
})

test('a FIFO at the report path does not freeze the stop gate; it counts as no report and the checks run', () => {
  const where = place()
  execFileSync('mkfifo', [where.reportFile])
  assertNotFrozen(runStopGate(where), 'a FIFO')
})

test('a symbolic link to a FIFO at the report path does not freeze the stop gate either', () => {
  const where = place()
  const fifo = join(where.dir, 'io', 'pipe')
  execFileSync('mkfifo', [fifo])
  symlinkSync(fifo, where.reportFile)
  assertNotFrozen(runStopGate(where), 'a symlink to a FIFO')
})

test('while the stop gate reads a FIFO report path, the host still handles SIGTERM (DSH shuts down on it)', async () => {
  const where = place()
  execFileSync('mkfifo', [where.reportFile])
  const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD], {
    env: childEnv(where, { ON_TERM: '1' }), stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  let err = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk) => { err += chunk })
  const exited = new Promise(done => child.on('exit', (code, signal) => done({ code, signal })))
  const wait = ms => new Promise(done => setTimeout(done, ms))
  try {
    for (let waited = 0; !out.includes('READY') && waited < DEADLINE_MS; waited += 25) await wait(25)
    assert.ok(out.includes('READY'), `the child did not reach onStop: ${err}`)
    await wait(500)
    child.kill('SIGTERM')
    const ended = await Promise.race([exited, wait(2500).then(() => null)])
    assert.notEqual(ended, null,
      'SIGTERM was not handled within 2.5 s: the main thread is blocked in open(2) on the FIFO, so the host\'s SIGTERM handler cannot run and only SIGKILL ends the process')
    assert.ok(out.includes('TERM-HANDLED'), `the SIGTERM handler did not run: ${JSON.stringify(ended)} ${err}`)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  }
})
