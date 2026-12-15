#!/usr/bin/env node
/**
 * A scripted stand-in for `claude -p --input-format stream-json --output-format stream-json`, for the operator
 * console's tests. It records its arguments and every message it is given (`FAKE_CLAUDE_LOG`, JSON lines),
 * speaks the console's MCP endpoint named in `--mcp-config` like Claude Code does, and answers by rule:
 *
 * - "what is running"  → reads "" and states the run state and the number of agents;
 * - "pause"            → proposes `run.pause`;
 * - "retry <task>"     → proposes `task.retry` for that task;
 * - "decide <text>"    → proposes `decisions.set` with that text;
 * - "schedule"         → proposes `schedule.start`;
 * - "read <path>"      → reads that path and says whether it worked;
 * - anything else      → "You said: …".
 *
 * `FAKE_CLAUDE_NO_RESUME=1` makes `--resume` fail the way Claude Code does when the session is gone;
 * `FAKE_CLAUDE_DIE_WITH=<line>` makes it print that line on stderr and exit 1 at once.
 */
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const argv = process.argv.slice(2)
const log = (entry) => {
  if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify(entry)}\n`)
}
log({ argv, cwd: process.cwd() })

const value = (name) => {
  const at = argv.indexOf(name)
  return at === -1 ? null : argv[at + 1]
}
if (process.env.FAKE_CLAUDE_DIE_WITH) {
  process.stderr.write(`${process.env.FAKE_CLAUDE_DIE_WITH}\n`)
  process.exit(1)
}
const resume = value('--resume')
if (resume !== null && process.env.FAKE_CLAUDE_NO_RESUME === '1') {
  process.stderr.write(`No conversation found with session ID: ${resume}\n`)
  process.exit(1)
}
const sessionId = resume ?? value('--session-id')
const url = JSON.parse(value('--mcp-config')).mcpServers.ratchet.url
const out = (record) => process.stdout.write(`${JSON.stringify(record)}\n`)

let rpcId = 0
async function rpc(method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  })
  return (await response.json()).result
}
const tool = async (name, args) => {
  const result = await rpc('tools/call', { name, arguments: args })
  return { text: result.content[0].text, isError: result.isError }
}

out({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  tools: [],
  mcp_servers: [{ name: 'ratchet', status: 'connected' }],
})
await rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'fake-claude', version: '1' },
})
await fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
})
const listed = await rpc('tools/list', {})
log({ tools: listed.tools.map((t) => t.name) })

let turn = 0
const say = (text) =>
  out({ type: 'assistant', message: { id: `m${turn}`, role: 'assistant', content: [{ type: 'text', text }] } })

for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === '') continue
  const message = JSON.parse(line)
  const full = message.message.content.map((block) => block.text).join('')
  log({ said: full })
  turn++
  // The console prefaces each message with notes in parentheses (the time, what happened to proposals).
  const text = full.split('\n\n').at(-1) ?? full
  const lower = text.toLowerCase()
  let answer
  if (lower.includes('what is running')) {
    const read = await tool('read', { path: '' })
    if (read.isError) answer = `I could not read the project: ${read.text}`
    else {
      const { view } = JSON.parse(read.text)
      answer = `The run is ${view.runState.state}; ${view.runState.agents} agents are working.`
    }
  } else if (lower.includes('pause')) {
    const proposed = await tool('propose_action', { action: 'run.pause', params: {}, reason: 'You asked to pause.' })
    answer = proposed.isError
      ? `I cannot propose that: ${proposed.text}`
      : 'I proposed pausing the run; confirm the card to do it.'
  } else if (lower.startsWith('retry ')) {
    const taskId = text.slice(6).trim()
    const proposed = await tool('propose_action', {
      action: 'task.retry',
      params: { taskId },
      reason: `Retry ${taskId}.`,
    })
    answer = proposed.isError ? `I cannot propose that: ${proposed.text}` : `I proposed retrying ${taskId}.`
  } else if (lower === 'schedule') {
    const proposed = await tool('propose_action', { action: 'schedule.start', params: {}, reason: 'You asked for it.' })
    answer = proposed.isError ? `I cannot propose that: ${proposed.text}` : 'I proposed starting the schedule.'
  } else if (lower.startsWith('decide ')) {
    const proposed = await tool('propose_action', {
      action: 'decisions.set',
      params: { text: text.slice(7).trim() },
      reason: 'You asked for this ruling.',
    })
    answer = proposed.isError ? `I cannot propose that: ${proposed.text}` : 'I proposed new standing decisions.'
  } else if (lower.startsWith('read ')) {
    const read = await tool('read', { path: text.slice(5).trim() })
    answer = read.isError ? `Reading failed: ${read.text}` : `Read ${read.text.length} characters.`
  } else {
    answer = `You said: ${text}`
  }
  say(answer)
  out({ type: 'result', subtype: 'success', is_error: false, result: answer, session_id: sessionId })
}
