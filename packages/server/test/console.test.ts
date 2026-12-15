/**
 * The operator console (WP G3 = D8; PRODUCT GDN-6; ARCHITECTURE §13) inside the whole server, with a
 * scripted `claude` that speaks stream-json and the console's MCP endpoint as Claude Code does.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type Command,
  type ConsoleConversation,
  ConsoleConversationSchema,
  type ConsoleMessage,
} from '@ratchet-ui/shared'
import * as v from 'valibot'
import { afterEach, describe, expect, it } from 'vitest'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import { claudeArgs } from '../src/console/agent.ts'
import { answerMcp, CONSOLE_TOOLS } from '../src/console/mcp.ts'
import { commandLine, readTarget } from '../src/console/tools.ts'
import { startTestUi, type TestUi, WRITE } from './support/ui.ts'

const FAKE = fileURLToPath(new URL('./helpers/fake-claude.mjs', import.meta.url))
const sandbox = useSandboxes()
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function consoleUi(env: Record<string, string> = {}, keep?: TestUi): Promise<TestUi> {
  const ui = await startTestUi({
    console: { claude: FAKE, env: { ...process.env, ...env } },
    ...(keep ? { settings: { dataDir: keep.dataDir } } : {}),
  })
  cleanups.push(async () => {
    if (keep === undefined) return ui.close()
    // A restarted server shares the first one's data directory, which the first one's cleanup removes.
    await ui.stop()
    rmSync(ui.root, { recursive: true, force: true })
  })
  return ui
}

async function addProject(ui: TestUi, repo: string, mode: 'observe' | 'operate'): Promise<string> {
  const response = await fetch(`${ui.url}/api/projects`, {
    method: 'POST',
    headers: WRITE,
    body: JSON.stringify({ repo, mode }),
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  return ((await response.json()) as { project: { id: string } }).project.id
}

const post = (ui: TestUi, path: string, body?: unknown) =>
  fetch(`${ui.url}/api${path}`, {
    method: 'POST',
    headers: WRITE,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

async function conversation(ui: TestUi, p: string, s: string): Promise<ConsoleConversation> {
  const response = await fetch(`${ui.url}/api/projects/${p}/console/sessions/${s}`)
  const body = await response.json()
  expect(v.safeParse(ConsoleConversationSchema, body).success).toBe(true)
  return body as ConsoleConversation
}

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 25_000
  for (;;) {
    const value = await read()
    if (ok(value)) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 600)}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const idle = (c: ConsoleConversation) => c.session.state === 'idle' && c.messages.some((m) => m.kind === 'assistant')
const said = (c: ConsoleConversation) => c.messages.filter((m) => m.kind === 'assistant').map((m) => m.text)
const logOf = (file: string) =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { argv?: string[]; said?: string; tools?: string[] })
    : []

describe('console launch and tools (WP G3.1)', () => {
  it('starts Claude Code with no built-in tool, only the two console tools, and nothing that asks', () => {
    const args = claudeArgs({
      claude: 'claude',
      model: 'sonnet',
      cwd: '/x',
      sessionId: 'abc',
      resume: false,
      mcpUrl: 'http://127.0.0.1:1/mcp/s',
      systemPrompt: 'p',
    })
    const after = (flag: string) => args[args.indexOf(flag) + 1]
    expect(after('--tools')).toBe('')
    expect(args).toContain('--strict-mcp-config')
    expect(after('--allowedTools')).toBe('mcp__ratchet__read,mcp__ratchet__propose_action')
    expect(after('--permission-mode')).toBe('dontAsk')
    expect(after('--model')).toBe('sonnet')
    expect(JSON.parse(after('--mcp-config') as string)).toEqual({
      mcpServers: { ratchet: { type: 'http', url: 'http://127.0.0.1:1/mcp/s' } },
    })
    for (const word of args) expect(word).not.toMatch(/^(Bash|Read|Edit|Write|WebFetch|Task)$|dangerously|bypass/i)
    expect(args.join(' ')).not.toContain('--add-dir')
    expect(after('--session-id')).toBe('abc')
    const resumed = claudeArgs({
      claude: 'claude',
      model: 'haiku',
      cwd: '/x',
      sessionId: 'abc',
      resume: true,
      mcpUrl: 'u',
      systemPrompt: 'p',
    })
    expect(resumed[resumed.indexOf('--resume') + 1]).toBe('abc')
    expect(resumed).not.toContain('--session-id')
  })

  it('read reaches only this project’s read routes', () => {
    expect(readTarget('p1', '')).toBe('/api/projects/p1')
    expect(readTarget('p1', '/tasks/T0022')).toBe('/api/projects/p1/tasks/T0022')
    expect(readTarget('p1', 'journal?after=10&limit=5')).toBe('/api/projects/p1/journal?after=10&limit=5')
    for (const bad of ['/../p2', '/tasks/../../p2', '//etc', '/tasks/%2e%2e', '/console/sessions', '/x?a=<b>', '/a b'])
      expect(readTarget('p1', bad), bad).toBeNull()
  })

  it('the MCP endpoint lists exactly the two tools and refuses anything else', async () => {
    const tools = {
      read: async () => ({ text: '{}', isError: false }),
      propose: async () => ({ text: 'ok', isError: false }),
    }
    const listed = (await answerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, tools)) as {
      result: { tools: { name: string }[] }
    }
    expect(listed.result.tools.map((t) => `mcp__ratchet__${t.name}`)).toEqual([...CONSOLE_TOOLS])
    expect(await answerMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, tools)).toBeNull()
    expect(
      await answerMcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bash', arguments: {} } }, tools),
    ).toMatchObject({
      error: { code: -32602 },
    })
    expect(await answerMcp({ jsonrpc: '2.0', id: 3, method: 'resources/list' }, tools)).toMatchObject({
      error: { code: -32601 },
    })
  })

  it('a proposal’s card names the exact Ratchet command', () => {
    const project = { repo: '/r', stateDir: '/r/.ratchet' }
    expect(commandLine('run.pause', {}, project, 'ui:owner')).toBe('ratchet pause')
    expect(commandLine('run.stop', { reason: 'too slow now' }, project, 'ui:owner')).toBe(
      "ratchet halt -- 'too slow now'",
    )
    expect(commandLine('task.retry', { taskId: 'T0022' }, project, 'ui:owner')).toBe('ratchet task retry -- T0022')
  })
})

describe('console conversations (WP G3)', () => {
  it('G3.1/G3.4 answers "what is running?" from the read API; the agent ran with the locked-down arguments', async () => {
    const s = await sandbox()
    const log = join(s.root, 'claude.log')
    const ui = await consoleUi({ FAKE_CLAUDE_LOG: log })
    const p = await addProject(ui, s.repo, 'operate')
    const created = await post(ui, `/projects/${p}/console/sessions`, { text: 'What is running?' })
    expect(created.status).toBe(202)
    const { session } = (await created.json()) as ConsoleConversation
    const done = await until(() => conversation(ui, p, session.id), idle, 'the answer')
    const { view } = (await (await fetch(`${ui.url}/api/projects/${p}`)).json()) as {
      view: { runState: { state: string; agents: number } }
    }
    expect(said(done)).toEqual([`The run is ${view.runState.state}; ${view.runState.agents} agents are working.`])
    expect(done.messages.map((m) => m.kind)).toEqual(['user', 'read', 'assistant'])
    expect(done.messages[1]).toMatchObject({ kind: 'read', path: '', ok: true })
    const [launch] = logOf(log)
    expect(launch?.argv?.[launch.argv.indexOf('--tools') + 1]).toBe('')
    expect(launch?.argv).toContain('--strict-mcp-config')
    expect(logOf(log).find((entry) => entry.tools)?.tools).toEqual(['read', 'propose_action'])
  }, 60_000)

  it('G3.1 a read outside this project is refused and shown as refused', async () => {
    const s = await sandbox()
    const ui = await consoleUi()
    const p = await addProject(ui, s.repo, 'operate')
    const created = await post(ui, `/projects/${p}/console/sessions`, { text: 'read /../../projects' })
    const { session } = (await created.json()) as ConsoleConversation
    const done = await until(() => conversation(ui, p, session.id), idle, 'the answer')
    expect(done.messages[1]).toMatchObject({ kind: 'read', ok: false, note: 'not a read route of this project' })
    expect(said(done)[0]).toContain('Reading failed')
  }, 60_000)

  it('G3.1 the MCP endpoint is loopback only and answers only POSTs under a session’s secret', async () => {
    const s = await sandbox()
    const log = join(s.root, 'claude.log')
    const ui = await consoleUi({ FAKE_CLAUDE_LOG: log })
    const p = await addProject(ui, s.repo, 'operate')
    const { session } = (await (
      await post(ui, `/projects/${p}/console/sessions`, { text: 'hi' })
    ).json()) as ConsoleConversation
    await until(() => conversation(ui, p, session.id), idle, 'the answer')
    const argv = logOf(log).find((entry) => entry.argv)?.argv ?? []
    const url = new URL(JSON.parse(argv[argv.indexOf('--mcp-config') + 1] as string).mcpServers.ratchet.url)
    expect(url.hostname).toBe('127.0.0.1')
    expect(url.pathname).toMatch(/^\/mcp\/[0-9a-f]{48}$/)
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
    const call = (href: string, init: RequestInit = {}) =>
      fetch(href, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(list),
        ...init,
      })
    expect((await call(url.href)).status).toBe(200)
    expect((await call(`${url.origin}/mcp/${'0'.repeat(48)}`)).status).toBe(404)
    expect((await call(`${url.origin}/mcp/`)).status).toBe(404)
    expect((await fetch(url.href)).status).toBe(405)
  }, 60_000)

  it('G3.2 a proposal is a card; nothing runs before confirmation; confirming issues the user’s command via the console', async () => {
    const s = await sandbox()
    const ui = await consoleUi()
    const p = await addProject(ui, s.repo, 'operate')
    const { session } = (await (
      await post(ui, `/projects/${p}/console/sessions`, { text: 'Please pause the run.' })
    ).json()) as ConsoleConversation
    const proposed = await until(() => conversation(ui, p, session.id), idle, 'the proposal')
    const card = proposed.messages.find(
      (m): m is Extract<ConsoleMessage, { kind: 'proposal' }> => m.kind === 'proposal',
    )
    expect(card).toMatchObject({ action: 'run.pause', state: 'proposed', label: 'Pause', command: 'ratchet pause' })
    expect(card?.consequence).toContain('nothing new starts until you resume')
    // Nothing ran: no pause in Ratchet's records, no command queued.
    expect(s.journal().filter((e) => e.type === 'human.action' && e.action === 'pause')).toEqual([])
    expect(existsSync(join(s.stateDir, 'PAUSE'))).toBe(false)
    expect(
      ((await (await fetch(`${ui.url}/api/projects/${p}/commands`)).json()) as { commands: unknown[] }).commands,
    ).toEqual([])

    const confirmed = await post(ui, `/projects/${p}/console/sessions/${session.id}/proposals/${card?.id}/confirm`)
    expect(confirmed.status).toBe(202)
    const command = (await confirmed.json()) as Command
    expect(command).toMatchObject({ action: 'run.pause', actor: 'ui:tester', via: 'console' })
    await until(
      async () => s.journal().filter((e) => e.type === 'human.action' && e.action === 'pause'),
      (events) => events.length === 1,
      'the pause',
    )
    expect(s.journal().find((e) => e.type === 'human.action' && e.action === 'pause')).toMatchObject({
      by: 'ui:tester',
    })
    const after = await conversation(ui, p, session.id)
    expect(after.messages.find((m) => m.id === card?.id)).toMatchObject({
      state: 'confirmed',
      commandId: command.id,
      decidedBy: 'ui:tester',
    })
    // A decided card cannot be confirmed twice.
    expect((await post(ui, `/projects/${p}/console/sessions/${session.id}/proposals/${card?.id}/confirm`)).status).toBe(
      409,
    )
  }, 60_000)

  it('G3.2 dismissing runs nothing, and the agent hears what the user decided with the next message', async () => {
    const s = await sandbox()
    const log = join(s.root, 'claude.log')
    const ui = await consoleUi({ FAKE_CLAUDE_LOG: log })
    const p = await addProject(ui, s.repo, 'operate')
    const { session } = (await (
      await post(ui, `/projects/${p}/console/sessions`, { text: 'pause it' })
    ).json()) as ConsoleConversation
    const proposed = await until(() => conversation(ui, p, session.id), idle, 'the proposal')
    const card = proposed.messages.find((m) => m.kind === 'proposal')
    expect((await post(ui, `/projects/${p}/console/sessions/${session.id}/proposals/${card?.id}/dismiss`)).status).toBe(
      200,
    )
    expect((await post(ui, `/projects/${p}/console/sessions/${session.id}/messages`, { text: 'thanks' })).status).toBe(
      202,
    )
    await until(
      () => conversation(ui, p, session.id),
      (c) => said(c).length === 2,
      'the second answer',
    )
    expect(logOf(log).at(-1)?.said).toContain('The user dismissed your proposal "Pause"; it did not run.')
    expect(s.journal().filter((e) => e.type === 'human.action' && e.action === 'pause')).toEqual([])
  }, 60_000)

  it('B8.2 observe-only: the console explains but cannot put an action card in front of the user', async () => {
    const s = await sandbox()
    const ui = await consoleUi()
    const p = await addProject(ui, s.repo, 'observe')
    const { session } = (await (
      await post(ui, `/projects/${p}/console/sessions`, { text: 'pause please' })
    ).json()) as ConsoleConversation
    const done = await until(() => conversation(ui, p, session.id), idle, 'the answer')
    expect(done.messages.some((m) => m.kind === 'proposal')).toBe(false)
    expect(said(done)[0]).toContain('observed only')
  }, 60_000)

  it('a sandbox: the console cannot put a card that starts the schedule in front of the user (CLAUDE.md rule 3)', async () => {
    const s = await sandbox()
    const ui = await consoleUi()
    const p = await addProject(ui, s.repo, 'operate')
    const { session } = (await (
      await post(ui, `/projects/${p}/console/sessions`, { text: 'schedule' })
    ).json()) as ConsoleConversation
    const done = await until(() => conversation(ui, p, session.id), idle, 'the answer')
    expect(done.messages.some((m) => m.kind === 'proposal')).toBe(false)
    expect(said(done)[0]).toContain('this is a sandbox project')
    const commands = (await (await fetch(`${ui.url}/api/projects/${p}/commands`)).json()) as { commands: unknown[] }
    expect(commands.commands).toEqual([])
  }, 60_000)

  it('SEC-5: a console that dies shows its error line with any secret in it masked', async () => {
    const key = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz012345'
    const s = await sandbox()
    const ui = await consoleUi({ FAKE_CLAUDE_DIE_WITH: `Error: invalid x-api-key ${key}` })
    const p = await addProject(ui, s.repo, 'operate')
    const { session } = (await (
      await post(ui, `/projects/${p}/console/sessions`, { text: 'hello' })
    ).json()) as ConsoleConversation
    const failed = await until(
      () => conversation(ui, p, session.id),
      (c) => c.session.state === 'failed',
      'the console to stop',
    )
    expect(failed.session.problem).toContain('The console stopped unexpectedly: Error: invalid x-api-key')
    expect(JSON.stringify(failed)).not.toContain(key)
  }, 60_000)

  it('Stop ends the answer, and an agent stopped after idling resumes its session with the next message', async () => {
    const s = await sandbox()
    const log = join(s.root, 'claude.log')
    const ui = await startTestUi({
      console: { claude: FAKE, idleMs: 50, env: { ...process.env, FAKE_CLAUDE_LOG: log } },
    })
    cleanups.push(() => ui.close())
    const p = await addProject(ui, s.repo, 'operate')
    const { session } = (await (
      await post(ui, `/projects/${p}/console/sessions`, { text: 'hello' })
    ).json()) as ConsoleConversation
    await until(() => conversation(ui, p, session.id), idle, 'the first answer')
    // Idle for longer than idleMs: the process is stopped; the next message starts it again with --resume.
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect((await post(ui, `/projects/${p}/console/sessions/${session.id}/messages`, { text: 'again' })).status).toBe(
      202,
    )
    await until(
      () => conversation(ui, p, session.id),
      (c) => said(c).length === 2,
      'the second answer',
    )
    const launches = logOf(log).filter((entry) => entry.argv)
    expect(launches).toHaveLength(2)
    expect(launches[1]?.argv).toContain('--resume')
    // Stop: the session is idle again with a notice; nothing is lost.
    expect((await post(ui, `/projects/${p}/console/sessions/${session.id}/stop`)).status).toBe(200)
    const stopped = await conversation(ui, p, session.id)
    expect(stopped.session.state).toBe('idle')
    expect(stopped.messages.at(-1)).toMatchObject({
      kind: 'notice',
      text: 'Stopped. The next message continues the conversation.',
    })
    // A message with no text is refused.
    expect((await post(ui, `/projects/${p}/console/sessions/${session.id}/messages`, {})).status).toBe(400)
  }, 60_000)

  it('G3.3 a conversation survives a restart: the agent resumes; if it cannot, it is given the conversation so far', async () => {
    const s = await sandbox()
    const log = join(s.root, 'claude.log')
    const first = await consoleUi({ FAKE_CLAUDE_LOG: log })
    const p = await addProject(first, s.repo, 'operate')
    const { session } = (await (
      await post(first, `/projects/${p}/console/sessions`, { text: 'remember the jungle' })
    ).json()) as ConsoleConversation
    await until(() => conversation(first, p, session.id), idle, 'the first answer')
    await first.stop()

    // Restarted server, same data directory; Claude Code's session is gone.
    const second = await consoleUi({ FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_NO_RESUME: '1' }, first)
    const kept = await conversation(second, p, session.id)
    expect(kept.messages.map((m) => m.kind)).toEqual(['user', 'assistant'])
    expect(
      (await post(second, `/projects/${p}/console/sessions/${session.id}/messages`, { text: 'and now?' })).status,
    ).toBe(202)
    const after = await until(
      () => conversation(second, p, session.id),
      (c) => said(c).length === 2,
      'the answer after restart',
    )
    const launches = logOf(log).filter((entry) => entry.argv)
    expect(launches[1]?.argv).toContain('--resume')
    expect(launches[2]?.argv).toContain('--session-id')
    expect(after.messages.some((m) => m.kind === 'notice' && m.text.includes('given the conversation so far'))).toBe(
      true,
    )
    const given =
      logOf(log)
        .filter((entry) => entry.said)
        .at(-1)?.said ?? ''
    expect(given).toContain('User: remember the jungle')
    expect(given).toMatch(/The user now says:\n\(It is now \d{4}-\d\d-\d\dT[^)]+\.\)\n\nand now\?$/)
    expect(given).toMatch(/\(It is now [^)]+Z, which is \w{3} \d+ \w{3}, \d\d:\d\d GMT[^)]* where the person is\.\)/)
  }, 60_000)
})
