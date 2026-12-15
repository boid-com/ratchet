/**
 * The action catalogue and the REST surface (WP D2.6, SEC-3, TESTING §4.3): only catalogue actions run,
 * parameters are validated, argument strings cannot inject options, and no action accepts work or skips a
 * gate.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import {
  ACTION_NAMES,
  type ActionName,
  ActionSpecSchema,
  type CommandResult,
  parseActionParams,
} from '@ratchet-ui/shared'
import { Hono } from 'hono'
import * as v from 'valibot'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerCommandRoutes } from '../src/api/commands.ts'
import { actionDef, CATALOGUE, redactValue } from '../src/commands/catalogue.ts'
import { CommandsService } from '../src/commands/service.ts'
import { buildArgv, createRatchetCli } from '../src/ratchet/cli.ts'

const FAKE = fileURLToPath(new URL('./helpers/fake-ratchet.mjs', import.meta.url))

/** One valid parameter set per action; `satisfies` makes the test fail to compile when an action is added. */
const SAMPLES = {
  'question.answer': { questionId: 'E0001', answer: '--unprotected', follow: 'retry' },
  'discovery.answer': { questionId: 'scope', answer: '--confirm yes' },
  'discovery.approve': { revision: 'a'.repeat(64), confirmation: '--revision x' },
  'discovery.accept': { elementId: 'design', presentation: 'b'.repeat(64), criteria: [1, 2], feedback: '-h' },
  'discovery.feedback': { elementId: 'design', presentation: 'b'.repeat(64), feedback: 'wider bill' },
  'run.pause': {},
  'run.resume': {},
  'run.stop': { reason: '-h' },
  'run.restart': {},
  'note.add': { text: '--wait 0' },
  'lessons.add': { text: 'prefer small diffs' },
  'lessons.set': { text: 'lessons' },
  'decisions.set': { text: 'decisions' },
  'config.set': { key: 'tick.maxAttempts', value: 3 },
  'task.add': { title: 't', goal: 'g', check: 'npm test', accept: ['a'], deps: ['T1'], priority: 5 },
  'task.approve': { taskIds: ['T1', 'T2'] },
  'task.withdraw': { taskId: 'T1' },
  'task.retry': { taskId: 'T1' },
  'task.replace': { taskId: 'T1', replacementId: 'T2' },
  'task.drop-check': { taskId: 'T1', checkId: 'V1' },
  'review.acknowledge': { taskIds: ['T1'] },
  'plan.run': {},
  'sync.run': {},
  'task.priority': { taskId: 'T1', priority: 10 },
  'task.edit': { taskId: 'T1', title: 'new', deps: [] },
  'task.hold': { taskId: 'T1', reason: 'not now' },
  'task.release': { taskId: 'T1' },
  'task.tell': { taskId: 'T1', text: '--clear' },
  'task.tell.clear': { taskId: 'T1' },
  'task.cancel': { taskId: 'T1', attempt: 2, reason: 'wrong approach', hold: true },
  'plan.guidance': { text: 'favour the level editor' },
  'manager.now': { note: 'look at T1' },
  'goal.set': { text: '# Goal' },
  'schedule.start': { intervalSec: 3600 },
  'schedule.stop': {},
} satisfies Record<ActionName, unknown>

/** CLI verbs and flags no action may reach (SEC-3: accept work, skip a gate, bypass the reviewer, or rewrite seals). */
const DENIED_VERBS = ['trust', 'tick', 'run', 'canary', 'serve', 'timer', 'dsh', 'init', 'gc', 'doctor']
const DENIED_FLAGS = ['--unprotected', '--force', '--all']
/** Of `timer`, only the schedule's own install and uninstall (SET-4), never `serve`'s or anything else. */
const TIMER_ACTIONS: Readonly<Record<string, string>> = { 'schedule.start': 'install', 'schedule.stop': 'uninstall' }
/** Of `discovery`, only the user's own decisions (ruling 14): never a draft, an import or a presentation. */
const DISCOVERY_VERBS = ['answer', 'approve', 'accept', 'feedback']

function argvOf(action: ActionName): string[] {
  const parsed = parseActionParams(action, SAMPLES[action])
  if (!parsed.ok) throw new Error(`${action}: ${parsed.issues.join('; ')}`)
  const call = actionDef(action).invoke(parsed.params as never, { actor: 'ui:owner', file: () => '/data/f.txt' })
  return buildArgv({ repo: '/r', stateDir: '/r/.ratchet' }, call)
}

describe('action catalogue (WP D2.6, SEC-3)', () => {
  it('has an entry with a label and consequence for every action of the contract', () => {
    expect(Object.keys(CATALOGUE).sort()).toEqual([...ACTION_NAMES].sort())
    for (const name of ACTION_NAMES) {
      expect(actionDef(name).label.length, name).toBeGreaterThan(2)
      expect(actionDef(name).consequence.length, name).toBeGreaterThan(20)
    }
  })

  it('SEC-3: no action maps to a denied verb or flag', () => {
    for (const action of ACTION_NAMES) {
      const argv = argvOf(action)
      const end = argv.includes('--') ? argv.indexOf('--') : argv.length
      const options = argv.slice(0, end)
      if (argv[0] === 'timer') expect(argv[1], action).toBe(TIMER_ACTIONS[action])
      else expect(DENIED_VERBS, action).not.toContain(argv[0])
      if (argv[0] === 'discovery') expect(DISCOVERY_VERBS, action).toContain(argv[1])
      for (const flag of DENIED_FLAGS)
        expect(
          options.some((arg) => arg === flag || arg.startsWith(`${flag}=`)),
          `${action} ${flag}`,
        ).toBe(false)
    }
  })

  it('TESTING §4.3: free text never becomes an option; ids that look like options are refused', () => {
    const answer = argvOf('question.answer')
    expect(answer.indexOf('--unprotected')).toBeGreaterThan(answer.indexOf('--'))
    expect(argvOf('task.tell').slice(argvOf('task.tell').indexOf('--'))).toEqual(['--', 'T1', '--clear'])
    expect(argvOf('discovery.answer').slice(-3)).toEqual(['--', 'scope', '--confirm yes'])
    // Text that is an option's value is written `--name=value`, so it cannot become another option.
    expect(argvOf('discovery.approve')).toContain('--confirm=--revision x')
    expect(argvOf('discovery.accept')).toEqual(
      expect.arrayContaining(['--criterion=1', '--criterion=2', '--feedback=-h']),
    )
    // Ratchet's own id rule allows a leading dash; such an id is still only ever a positional after `--`.
    const retry = actionDef('task.retry').invoke({ taskId: '--all' }, { actor: 'ui:owner', file: () => '' })
    const argv = buildArgv({ repo: '/r', stateDir: '/s' }, retry)
    expect(argv.slice(argv.indexOf('--'))).toEqual(['--', '--all'])
    expect(parseActionParams('task.retry', { taskId: 'T 1' }).ok).toBe(false)
    // WRK-5: Ratchet cannot empty these lists by an edit; only the dependencies (`--no-deps`).
    for (const field of ['accept', 'scope', 'protect', 'requirements']) {
      const emptied = parseActionParams('task.edit', { taskId: 'T1', title: 'new', [field]: [] })
      expect(emptied.ok, field).toBe(false)
      if (!emptied.ok) expect(emptied.issues[0], field).toMatch(/cannot be emptied by an edit/)
    }
    expect(argvOf('task.edit')).toContain('--no-deps')
    // Cancel names the try its user saw; Ratchet refuses it if another one runs by then (CORE-6 --attempt).
    expect(argvOf('task.cancel')).toContain('--attempt=2')
    expect(argvOf('task.cancel').slice(argvOf('task.cancel').indexOf('--'))).toEqual(['--', 'T1', 'wrong approach'])
    for (const attempt of [undefined, 0, 1.5]) {
      expect(parseActionParams('task.cancel', { taskId: 'T1', attempt, reason: 'x' }).ok, String(attempt)).toBe(false)
    }
  })
})

describe('commands REST routes (WP D2.6)', () => {
  let dir: string
  let app: Hono
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-d-api-'))
    const script = join(dir, 'script.json')
    writeFileSync(
      script,
      JSON.stringify({
        version: { stdout: { version: '0.1.0', capabilities: [] } },
        pause: { stdout: { paused: true } },
      }),
    )
    const cli = createRatchetCli({ entry: FAKE, env: { ...process.env, FAKE_SCRIPT: script } })
    const service = new CommandsService({
      db: new DatabaseSync(':memory:'),
      projects: (id) =>
        id === 'p' ? { id: 'p', repo: '/r', stateDir: '/r/.ratchet', mode: 'operate', cacheHome: null } : null,
      cli: () => cli,
      dataDir: dir,
    })
    const api = new Hono()
    registerCommandRoutes(api, { service, actor: () => 'ui:owner' })
    app = new Hono().route('/api', api)
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const post = (path: string, payload: unknown, headers: Record<string, string> = { 'x-ratchet-ui': '1' }) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    })

  it('lists the catalogue with availability', async () => {
    const response = await app.request('/api/projects/p/actions')
    expect(response.status).toBe(200)
    const { actions } = (await response.json()) as { actions: unknown[] }
    expect(actions).toHaveLength(ACTION_NAMES.length)
    for (const action of actions) expect(v.safeParse(ActionSpecSchema, action).success).toBe(true)
  })

  it('accepts a catalogue action, attributed to the user via ui', async () => {
    const response = await post('/api/projects/p/commands', { action: 'run.pause', params: {}, via: 'console' })
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({ action: 'run.pause', actor: 'ui:owner', via: 'ui', state: 'queued' })
  })

  it('rejects an action that is not in the catalogue, bad parameters, a missing header, and a non-JSON body', async () => {
    expect((await post('/api/projects/p/commands', { action: 'trust', params: {} })).status).toBe(400)
    expect(
      (await post('/api/projects/p/commands', { action: 'task.retry', params: { taskId: 'T1', extra: 1 } })).status,
    ).toBe(400)
    expect(
      (await post('/api/projects/p/commands', { action: 'task.retry', params: { taskId: 'T1' } }, {})).status,
    ).toBe(403)
    const notJson = await app.request('/api/projects/p/commands', {
      method: 'POST',
      headers: { 'x-ratchet-ui': '1', 'content-type': 'text/plain' },
      body: 'x',
    })
    expect(notJson.status).toBe(400)
    expect((await post('/api/projects/nope/commands', { action: 'run.pause', params: {} })).status).toBe(404)
    const missing = await post('/api/projects/p/commands', {
      action: 'task.priority',
      params: { taskId: 'T1', priority: 1 },
    })
    expect(missing.status).toBe(403)
    expect(await missing.json()).toMatchObject({ error: { code: 'missing_capability' } })
  })
})

describe('config.set results as shown (lane R review of Settings, item 8)', () => {
  const result = (message: string): CommandResult => ({
    outcome: 'refused',
    exitCode: 3,
    code: 'E_CONFIG',
    message,
    document: { key: 'tick.maxAttempts', before: 3, value: 1 },
    stderrTail: message,
    ms: 5,
  })

  it('keeps a message readable when the value is a number, and still hides the document’s values', () => {
    const shown = redactValue(result('tick.maxAttempts must be at least 1 (sha 0a1b2c)'), 1)
    expect(shown.message).toBe('tick.maxAttempts must be at least 1 (sha 0a1b2c)')
    expect(shown.document).toEqual({ key: 'tick.maxAttempts', before: '‹redacted›', value: '‹redacted›' })
  })

  it('cuts a long text value out of the message', () => {
    const shown = redactValue(result('roles.planner: "secret-runner-name" is not a runner'), 'secret-runner-name')
    expect(shown.message).toBe('roles.planner: ‹redacted› is not a runner')
  })
})
