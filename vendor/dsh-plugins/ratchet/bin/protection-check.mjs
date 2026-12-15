#!/usr/bin/env node
/**
 * The check of a task that asks for a test catching one planted bug (QUALITY.md section Q5).
 *
 *   protection-check.mjs caught --spec <encoded>
 *
 * The spec (`src/mutantspec.mjs`: base64url JSON, so no shell quoting can break it) holds the mutant, the
 * test command, how often the command must pass on the unchanged code and its timeout:
 *
 *   { "mutant": { "path", "line", "column", "operator", "before", "after", "id" }, "cmd": "...", "repeat": 3, "timeoutSec": 300 }
 *
 * Run in a checkout, it
 *
 * 1. runs the test command `repeat` times on the code as it is: every run must pass;
 * 2. plants the null mutant (a line break appended to the file, which no program can observe) exactly as
 *    it plants a bug, note and all, runs the command once, and puts the file back: that run must pass.
 *    Tests that fail on it notice that the file changed, not what it does (its bytes, its time stamp, the
 *    note), and would "catch" every planted bug;
 * 3. plants the mutant in the file, runs the command once, and puts the file back;
 * 4. passes (exit 0) when that run fails: the tests notice the bug. A run that does not finish counts as
 *    one that failed: a planted bug can make the code run forever, and the runs of step 1 have shown how
 *    long the tests take (`plantedTimeoutSec`: ten times that, at least ten seconds). But only when the
 *    unchanged code, run once more right after, passes within half that limit (`loadControlSeconds`): else
 *    a loaded machine, not the bug, may have made it run on, and the check is undetermined (NX-15).
 *
 * Exit 1, with a `RATCHET-VIOLATION:` line, when the tests fail on the unchanged code, fail with the null
 * mutant, or pass with the bug planted. What the tests print is not passed through; the last lines are
 * shown of a run that failed where it had to pass, and of the run that noticed the bug.
 * Exit 126 (the supervisor reads it as undetermined) for a usage error, a mutant that no
 * longer applies, or a test command that decides nothing (a timeout, a signal): a broken invocation must
 * never look like a failing check, or it would be admitted as a task.
 *
 * The file is put back byte for byte whatever happens: after the run, on SIGINT, SIGTERM and SIGHUP, and,
 * when a run was killed outright, by the next invocation, from a note kept outside the checkout. A signal
 * also stops the test run under way, with its whole process group: a planted bug that loops must not keep
 * a core busy after the check was stopped.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeAtomic } from '../src/fsx.mjs'
import { applyMutant, describeMutant, loadControlSeconds, nullMutant, plantedTimeoutSec } from '../src/mutate.mjs'
import { decodeSpec } from '../src/mutantspec.mjs'

/** Exit statuses: the condition holds, it does not, nothing could be decided. */
export const EXIT = Object.freeze({ PASS: 0, FAIL: 1, UNDETERMINED: 126 })

/** Characters of a test run's output that are kept (the end is kept). */
const OUTPUT_KEEP_CHARS = 200_000
/** Lines of a test run's output that are shown: of a clean run that failed, and of the run that noticed the bug. */
const FAILURE_LINES = 40
const CAUGHT_LINES = 20

/** The process groups of the test runs under way (each run is the leader of its own group). */
const runningGroups = new Set()

/**
 * Stop every test run under way, with everything it started: SIGKILL to each process group.
 * @returns {void}
 */
export function stopRuns() {
  for (const group of runningGroups) {
    try {
      process.kill(-group, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  runningGroups.clear()
}

/**
 * Run a shell command in a directory.
 * @param {string} cmd
 * @param {{ cwd: string, timeoutSec: number, output?: string[] | null }} options `output`: an array that
 *   receives what the command prints (the end of it, when it prints a lot); without it the output is
 *   passed through
 * @returns {Promise<'pass' | 'fail' | 'timeout' | 'undetermined'>} `timeout`: stopped at the time limit;
 *   `undetermined`: a signal, a command that could not start or exit status 126 or 127
 */
export function runShell(cmd, { cwd, timeoutSec, output = null }) {
  return new Promise((done) => {
    let settled = false
    const settle = (verdict) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      runningGroups.delete(child.pid)
      done(verdict)
    }
    const sink = output === null ? 'inherit' : 'pipe'
    const child = spawn('/bin/sh', ['-c', cmd], { cwd, stdio: ['ignore', sink, sink], detached: true })
    if (child.pid !== undefined) runningGroups.add(child.pid)
    let kept = 0
    for (const stream of output === null ? [] : [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (chunk) => {
        output.push(chunk)
        kept += chunk.length
        while (kept > OUTPUT_KEEP_CHARS && output.length > 1) kept -= output.shift().length
      })
    }
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // already gone
      }
      settle('timeout')
    }, timeoutSec * 1000)
    child.on('error', () => settle('undetermined'))
    child.on('close', (code, signal) => {
      if (signal !== null || code === null || code === 126 || code === 127) settle('undetermined')
      else settle(code === 0 ? 'pass' : 'fail')
    })
  })
}

/**
 * Where the note about a planted mutant is kept: outside the checkout, by the file it belongs to.
 * @param {string} file absolute path of the mutated file
 * @returns {string}
 */
export function noteFile(file) {
  return join(tmpdir(), `ratchet-mutation-${createHash('sha1').update(file).digest('hex')}.json`)
}

/**
 * Put a file back that an earlier, killed run left mutated.
 * @param {string} file absolute path
 * @returns {boolean} whether anything was restored
 */
export function healLeftover(file) {
  const note = noteFile(file)
  if (!existsSync(note)) return false
  try {
    // `bytes`: the file as it was, base64; `original`: the text, as notes written before were kept.
    const { bytes, original } = JSON.parse(readFileSync(note, 'utf8'))
    if (typeof bytes === 'string') writeFileSync(file, Buffer.from(bytes, 'base64'))
    else if (typeof original === 'string') writeFileSync(file, original)
  } finally {
    rmSync(note, { force: true })
  }
  return true
}

/**
 * The `caught` check: see the file comment.
 * @param {{ cwd: string, spec: { mutant: object, cmd: string, repeat: number, timeoutSec: number }, run?: typeof runShell, say?: (line: string) => void }} options
 *   `run` and `say` are replaceable for tests
 * @returns {Promise<number>} an exit status of `EXIT`
 */
export async function caught({ cwd, spec, run = runShell, say = (line) => console.log(line) }) {
  const { mutant, cmd, repeat, timeoutSec } = spec
  const file = resolve(cwd, mutant.path)
  const artifacts = process.env.RATCHET_ARTIFACTS
  if (!artifacts) healLeftover(file)
  let bytes
  try {
    bytes = readFileSync(file)
  } catch {
    say(`protection-check: ${mutant.path} does not exist here; the planted bug cannot be applied`)
    return EXIT.UNDETERMINED
  }
  const original = bytes.toString('utf8')
  let mutated
  try {
    mutated = applyMutant(original, mutant)
  } catch {
    say(`protection-check: the planted bug no longer applies to ${mutant.path} (the line it changes is gone)`)
    return EXIT.UNDETERMINED
  }
  const lineText = (original.split('\n')[mutant.line - 1] ?? '').trim()
  const what = describeMutant(mutant, lineText)
  const control = nullMutant(mutant.path)
  // The tests run several times. Only the end of a run that explains the result is shown: whoever reads
  // this output (a worker's brief, for one) needs the reason, not the whole suite once per run.
  const sayEnd = (output, lines) => {
    const end = output.join('').trimEnd().split('\n').slice(-lines).join('\n')
    if (end !== '') say(end)
  }

  // A change is planted the same way every time: the note first, then the file. Whatever a test could
  // tell a planted bug by, other than what the code does, it tells the null mutant by too.
  const note = noteFile(file)
  let planted = false
  const plant = (text) => {
    writeFileSync(note, JSON.stringify({ file, bytes: bytes.toString('base64') }))
    planted = true
    writeFileSync(file, text)
  }
  const restore = () => {
    if (!planted) return
    writeFileSync(file, bytes)
    rmSync(note, { force: true })
    planted = false
  }
  const onSignal = (signal) => {
    stopRuns()
    restore()
    process.exit(signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143)
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const signal of signals) process.on(signal, onSignal)
  /** Plant a text, run the tests once within the planted limit, put the file back. */
  const runPlanted = async (text, limitSec, output) => {
    // A gate owns the original checkout and checks its identity after this process exits. Give the
    // null control and the actual trial separate copies of the prepared project, including setup
    // outputs. A killed trial can leave only disposable artifacts, never a changed candidate.
    if (artifacts) {
      const trial = realpathSync(mkdtempSync(join(artifacts, 'trial-')))
      try {
        cpSync(cwd, trial, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
        const target = resolve(trial, mutant.path)
        if (realpathSync(target) !== target || !statSync(target).isFile()) return 'undetermined'
        writeAtomic(target, text, { mode: statSync(target).mode & 0o555 })
        return await run(cmd, { cwd: trial, timeoutSec: limitSec, output })
      } finally {
        rmSync(trial, { recursive: true, force: true })
      }
    }
    try {
      plant(text)
      return await run(cmd, { cwd, timeoutSec: limitSec, output })
    } finally {
      restore()
    }
  }
  try {
    let cleanMs = 0
    for (let i = 1; i <= repeat; i += 1) {
      const output = []
      const started = Date.now()
      const clean = await run(cmd, { cwd, timeoutSec, output })
      cleanMs = Math.max(cleanMs, Date.now() - started)
      if (clean === 'undetermined' || clean === 'timeout') {
        say(`protection-check: \`${cmd}\` ${clean === 'timeout' ? `did not finish within ${timeoutSec} s` : 'decided nothing'} on the unchanged code (run ${i} of ${repeat})`)
        return EXIT.UNDETERMINED
      }
      if (clean === 'fail') {
        sayEnd(output, FAILURE_LINES)
        say(`RATCHET-VIOLATION: input \`${cmd}\` on the unchanged code, run ${i} of ${repeat}; expected it to pass every time; observed a failure`)
        return EXIT.FAIL
      }
    }

    const plantedSec = plantedTimeoutSec(cleanMs, timeoutSec)
    const controlOutput = []
    const nulled = await runPlanted(applyMutant(original, control), plantedSec, controlOutput)
    if (nulled === 'fail') {
      sayEnd(controlOutput, FAILURE_LINES)
      say(`RATCHET-VIOLATION: input ${describeMutant(control)}; expected the tests to pass, since no program can observe this change; observed a failure: tests that notice that the file changed, not what it does, would catch every planted bug`)
      return EXIT.FAIL
    }
    if (nulled !== 'pass') {
      say(`protection-check: \`${cmd}\` ${nulled === 'timeout' ? `did not finish within ${plantedSec} s` : 'decided nothing'} with a change no program can observe (${describeMutant(control)})`)
      return EXIT.UNDETERMINED
    }

    const output = []
    const verdict = await runPlanted(mutated, plantedSec, output)
    if (verdict === 'undetermined') {
      say(`protection-check: \`${cmd}\` decided nothing with the bug planted (${what})`)
      return EXIT.UNDETERMINED
    }
    if (verdict === 'pass') {
      say(`RATCHET-VIOLATION: input ${what}; expected the tests to fail with this bug planted; observed they pass`)
      return EXIT.FAIL
    }
    if (verdict === 'timeout') {
      // NX-15: the unchanged code again, at once: as slow now, the machine may be what made the tests run on.
      const controlSec = loadControlSeconds(plantedSec)
      if (await run(cmd, { cwd, timeoutSec: controlSec }) !== 'pass') {
        say(`protection-check: with the bug planted the tests did not finish within ${plantedSec} s, and the unchanged code did not pass within ${controlSec} s either: the machine, not the bug, may have made them run on (${what})`)
        return EXIT.UNDETERMINED
      }
      say(`protection-check: with the bug planted the tests do not finish (stopped after ${plantedSec} s; they take ${(cleanMs / 1000).toFixed(1)} s on the unchanged code, and did again). They did not pass, so they notice the planted bug (${what})`)
      return EXIT.PASS
    }
    sayEnd(output, CAUGHT_LINES)
    say(`protection-check: the tests notice the planted bug (${what})`)
    return EXIT.PASS
  } finally {
    restore()
    for (const signal of signals) process.removeListener(signal, onSignal)
  }
}

/**
 * The command line.
 * @param {readonly string[]} argv the arguments after the script name
 * @param {{ cwd?: string, say?: (line: string) => void, warn?: (line: string) => void }} [options]
 * @returns {Promise<number>} the exit status
 */
export async function main(argv, { cwd = process.cwd(), say = (line) => console.log(line), warn = (line) => console.error(line) } = {}) {
  const usage = 'usage: protection-check.mjs caught --spec <base64url JSON of { mutant, cmd, repeat, timeoutSec }>'
  if (argv[0] !== 'caught' || argv[1] !== '--spec' || argv.length !== 3) {
    warn(usage)
    return EXIT.UNDETERMINED
  }
  const { spec, problem } = decodeSpec(argv[2])
  if (spec === null) {
    warn(`protection-check: ${problem}\n${usage}`)
    return EXIT.UNDETERMINED
  }
  try {
    return await caught({ cwd, spec, say })
  } catch (error) {
    warn(`protection-check: ${error?.message ?? error}`)
    return EXIT.UNDETERMINED
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2))
}
