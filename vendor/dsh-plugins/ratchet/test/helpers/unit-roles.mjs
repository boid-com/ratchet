/**
 * Scripted fake agents for the unit tests of the role modules (verifier, planner, auditor, holds).
 *
 * `agentLab()` makes a directory outside any repository; `lab.define(name, body)` writes a fake agent
 * there and returns the runner definition for `config.runners`. The agent speaks the `dsh-json` stream
 * format, reads its prompt from stdin, and records what it was given.
 *
 * In scope of `body` (an async function body): fs, path, prompt, ROLE, TASK_ID, ATTEMPT, OUT_DIR, and
 * the helpers say, tool, out, write, note, bump, sleep, done, fail. A body that returns ends normally.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const created = []

/** Remove every directory made here. Call from `after()`. */
export function cleanupLabs() {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
}

const PREAMBLE = `import fs from 'node:fs'
import path from 'node:path'
const ROLE = process.env.RATCHET_ROLE, TASK_ID = process.env.RATCHET_TASK_ID ?? null, ATTEMPT = Number(process.env.RATCHET_ATTEMPT || 0)
const OUT_DIR = process.env.RATCHET_OUT_DIR
const NOTES = __NOTES__
const prompt = await new Promise((res) => { let s = ''; process.stdin.on('data', (d) => { s += d }); process.stdin.on('end', () => res(s)) })
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
let calls = 0
const say = (text) => emit({ type: 'text', text })
const tool = (name, input = {}) => { const callId = 'c' + (++calls); emit({ type: 'tool_call', callId, tool: name, input }); emit({ type: 'tool_result', callId, status: 'completed', result: 'ok' }) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Write the structured output file; a string is written as it is. */
const out = (name, value) => fs.writeFileSync(path.join(OUT_DIR, name + '.json'), typeof value === 'string' ? value : JSON.stringify(value))
const write = (rel, content) => { fs.mkdirSync(path.dirname(path.resolve(rel)), { recursive: true }); fs.writeFileSync(rel, content) }
const note = (key, value) => { fs.mkdirSync(NOTES, { recursive: true }); fs.appendFileSync(path.join(NOTES, key + '.log'), JSON.stringify(value) + '\\n') }
const bump = (key = 'calls') => { const f = path.join(NOTES, key + '.count'); let n = 0; try { n = Number(fs.readFileSync(f, 'utf8')) } catch {} n += 1; fs.mkdirSync(NOTES, { recursive: true }); fs.writeFileSync(f, String(n)); return n }
const done = (text = 'done') => { emit({ type: 'final', reason: { kind: 'completed' }, text }); process.exit(0) }
const fail = (kind = 'error', text = '') => { emit({ type: 'final', reason: { kind }, text }); process.exit(1) }
const CALL = bump()
note('given', { role: ROLE, task: TASK_ID, attempt: ATTEMPT, prompt, cwd: process.cwd(), outDir: OUT_DIR, env: process.env })
`

/**
 * A place for fake agents and their notes.
 * @returns {{ dir: string, define(name: string, body: string, options?: { frontier?: boolean }): object,
 *   notes(name: string, key: string): unknown[], given(name: string): object[], count(name: string, key?: string): number }}
 */
export function agentLab() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet agents ')))
  created.push(dir)
  const notesDir = (name) => join(dir, name, 'notes')
  return {
    dir,
    /** Write agent `name` and return its runner definition. */
    define(name, body, { frontier = false } = {}) {
      mkdirSync(join(dir, name), { recursive: true })
      const script = join(dir, name, 'agent.mjs')
      writeFileSync(script, `${PREAMBLE.replace('__NOTES__', JSON.stringify(notesDir(name)))}\n${body}\ndone()\n`)
      return { preset: 'command', format: 'dsh-json', frontier, argv: [process.execPath, script] }
    },
    /** What agent `name` recorded with note(key, value), in order. */
    notes(name, key) {
      const file = join(notesDir(name), `${key}.log`)
      return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
    },
    /** What each invocation of agent `name` was given: `{ role, task, attempt, prompt, cwd, outDir, env }`. */
    given(name) {
      return this.notes(name, 'given')
    },
    /** How often agent `name` ran (or bumped another counter). */
    count(name, key = 'calls') {
      const file = join(notesDir(name), `${key}.count`)
      return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0
    },
  }
}

/** A shell command that appends one record per call to `file`: the event, the message, an end marker. */
export function notifyTo(file) {
  return `{ printf 'EVENT=%s\\n' "$RATCHET_EVENT"; printf 'MESSAGE=%s\\n' "$RATCHET_MESSAGE"; printf '%s\\n' '==END=='; } >> '${file}'`
}

/** The records `notifyTo(file)` wrote: `[{ event, message }]`. */
export function notified(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('==END==\n').filter((chunk) => chunk.trim() !== '').map((chunk) => {
    const match = /^EVENT=(.*)\nMESSAGE=([\s\S]*)\n$/.exec(chunk)
    return { event: match[1], message: match[2] }
  })
}
