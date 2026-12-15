// A stand-in for bin/ratchet.mjs that records every invocation (TESTING §4.2).
//
// Environment:
//   FAKE_RECORD  file that gets one JSON line per call: argv, pid, the environment's names, XDG_CACHE_HOME
//   FAKE_STDOUT  printed on stdout; FAKE_EXIT the exit code (default 0)
//   FAKE_SCRIPT  JSON file mapping the command words ("task retry") to a behaviour, which wins over the
//                two above: { stdout, exit, sleepMs, waiting, took }. `waiting: true` prints Ratchet's "waiting
//                for the supervisor lock" line first. A behaviour may be a list, taken in turn per call
//                (the count is kept in FAKE_SCRIPT + ".n.<words>"). `until` names a file beside FAKE_SCRIPT:
//                the call ends once it exists, instead of after `sleepMs` (never later than a minute, so a
//                test that failed before writing it leaves nothing running). `queued: true` prints Ratchet's
//                "queued as request <id>" line (FL-1's inbox; the id is the call's `--request`) and never takes the
//                lock; `resumed: true` is a command started again for a request already queued (no line, no lock);
//                `touch` names a file beside FAKE_SCRIPT that the call creates (to end another call's `until`).
//   FAKE_TIMES   file that gets one JSON line per call when it ends: { argv, pid, start, end, exit } (ms)
//
// The lock (CORE-8): the fake takes it `took` ms after it starts (default: at once, or never when it waits).
// With `--announce-lock` it then prints "took the supervisor lock", and SIGUSR2 before that makes it print
// Ratchet's "did not take" line and exit 5; after, SIGUSR2 is ignored. Each signal it gets is recorded in
// FAKE_RECORD as { signal }.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const argv = process.argv.slice(2)
const started = Date.now()
if (process.env.FAKE_TIMES) {
  const times = process.env.FAKE_TIMES
  process.on('exit', (exit) =>
    appendFileSync(times, `${JSON.stringify({ argv, pid: process.pid, start: started, end: Date.now(), exit })}\n`),
  )
}
if (process.env.FAKE_RECORD) {
  const call = {
    argv,
    pid: process.pid,
    env: Object.keys(process.env).sort(),
    cache: process.env.XDG_CACHE_HOME ?? null,
  }
  appendFileSync(process.env.FAKE_RECORD, `${JSON.stringify(call)}\n`)
}
let behaviour = { stdout: process.env.FAKE_STDOUT ?? '', exit: Number(process.env.FAKE_EXIT ?? 0) }
if (process.env.FAKE_SCRIPT && existsSync(process.env.FAKE_SCRIPT)) {
  const script = JSON.parse(readFileSync(process.env.FAKE_SCRIPT, 'utf8'))
  const words = argv.filter((word) => !word.startsWith('-')).slice(0, 2)
  const key = script[words.join(' ')] !== undefined ? words.join(' ') : words[0]
  let chosen = script[key]
  if (Array.isArray(chosen)) {
    const counter = `${process.env.FAKE_SCRIPT}.n.${key}`
    const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0
    writeFileSync(counter, String(n + 1))
    chosen = chosen[Math.min(n, chosen.length - 1)]
  }
  if (chosen !== undefined) behaviour = { stdout: '', exit: 0, ...chosen }
}
const record = (entry) => {
  if (process.env.FAKE_RECORD) appendFileSync(process.env.FAKE_RECORD, `${JSON.stringify(entry)}\n`)
}
let holding = false
const takeLock = () => {
  holding = true
  if (argv.includes('--announce-lock')) process.stderr.write('ratchet: took the supervisor lock\n')
}
if (argv.includes('--announce-lock')) {
  process.on('SIGUSR2', () => {
    record({ signal: 'SIGUSR2', holding })
    if (holding) return
    process.stderr.write('ratchet: did not take the supervisor lock: the wait was called off; nothing was changed\n')
    process.exit(5)
  })
}
process.on('SIGTERM', () => {
  record({ signal: 'SIGTERM', holding })
  process.exit(5)
})
if (behaviour.touch) writeFileSync(join(dirname(process.env.FAKE_SCRIPT ?? ''), behaviour.touch), '')
if (behaviour.queued) {
  const request = argv.find((word) => word.startsWith('--request='))?.slice('--request='.length) ?? 'R1'
  process.stderr.write(
    `ratchet: queued as request ${request}: the running cycle applies it at its next safe point; pass --no-wait to return at once\n`,
  )
}
if (behaviour.waiting)
  process.stderr.write(
    'ratchet: waiting for the supervisor lock held by process 4242 (a tick can hold it for up to 105 min); pass --wait 0 to give up now\n',
  )
const took = behaviour.took ?? (behaviour.waiting || behaviour.queued || behaviour.resumed ? null : 0)
if (took === 0) takeLock()
else if (took !== null) setTimeout(takeLock, took)
const finish = () => {
  if (behaviour.stdout)
    process.stdout.write(typeof behaviour.stdout === 'string' ? behaviour.stdout : JSON.stringify(behaviour.stdout))
  process.exitCode = behaviour.exit ?? 0
}
if (behaviour.until) {
  const release = join(dirname(process.env.FAKE_SCRIPT ?? ''), behaviour.until)
  const deadline = Date.now() + 60_000
  const poll = setInterval(() => {
    if (!existsSync(release) && Date.now() < deadline) return
    clearInterval(poll)
    finish()
  }, 20)
} else if (behaviour.sleepMs) setTimeout(finish, behaviour.sleepMs)
else finish()
