#!/usr/bin/env node
/**
 * Claude Code hook of a worker run: refuses a trespassing tool call (FLOW.md F23) and gives the agent the
 * operator's guidance that waits in the attempt's inbox (DESIGN.md section 11.5). The claude runner registers
 * it through `--settings` as
 *
 *   steer-hook.mjs pre-tool-use <task file>       before every tool call: a trespassing call is denied
 *   steer-hook.mjs post-tool-use <inbox> <code>   after every tool call: the messages become additional context
 *   steer-hook.mjs stop <inbox> <code>            when the agent would stop: the stop is blocked once with them
 *
 * `pre-tool-use` reads the plugin's task file: the worker's checkout and the trespass rules, in which the
 * state directory and the repository are digests only (`src/trespass.mjs`). A call whose `tool_input` names
 * one of them, `/.ratchet` or `heldout` is denied with the refusal, which names the checkout; Claude Code
 * shows the model the reason. Without usable rules or input it prints nothing and the call goes on.
 *
 * `<code>` is the try's code, which the worker's brief gives: only messages that carry it are given, each
 * with it. With nothing waiting it prints nothing and the agent goes on as it would. Every message it gives is
 * marked delivered in the inbox; after a tool call the receipt names that call (`tool_use_id` of the hook's
 * input), so the message can be shown where the agent read it. It never waits for anything: the input is
 * read only when a message is waiting, and for at most a second.
 */
import { readFileSync } from 'node:fs'
import { GUIDANCE_CODE, guidanceText, markDelivered, messagesForTry, TOOL_USE_ID } from '../src/inbox.mjs'
import { readTrespassRules, refuseTrespass } from '../src/trespass.mjs'

const USAGE = 'usage: steer-hook.mjs pre-tool-use <task file> | post-tool-use|stop <inbox> <try code>\n'
const [event, ...args] = process.argv.slice(2)
process.stdin.on('error', () => {})

/** The hook's input (Claude Code writes one JSON document and closes the pipe), or null. */
function hookInput(limitMs) {
  return new Promise((resolve) => {
    const chunks = []
    const done = () => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolve(null)
      }
    }
    const timer = setTimeout(done, limitMs)
    process.stdin.on('data', (chunk) => chunks.push(chunk))
    process.stdin.on('end', done)
  })
}

/** The worker's checkout and trespass rules, from the plugin's task file; null when there are none to apply. */
function refusalRules(taskFile) {
  try {
    const data = JSON.parse(readFileSync(taskFile, 'utf8'))
    const { rules } = readTrespassRules(data?.trespass)
    return rules === null || typeof data.cwd !== 'string' ? null : { cwd: data.cwd, trespass: rules }
  } catch {
    return null
  }
}

if (event === 'pre-tool-use') {
  const rules = typeof args[0] === 'string' && args[0] !== '' ? refusalRules(args[0]) : null
  if (rules === null) {
    // Read nothing, but let the writer finish: it never sees a closed pipe.
    process.stdin.resume()
    process.exit(0)
  }
  const given = await hookInput(5000)
  const reason = given === null ? null : refuseTrespass(rules, given.tool_input)
  if (reason !== null) {
    const output = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
    process.stdout.write(`${JSON.stringify(output)}\n`)
  }
  process.exit(0)
}

const [inbox, code] = args
if (!['post-tool-use', 'stop'].includes(event) || typeof inbox !== 'string' || inbox === '' || !GUIDANCE_CODE.test(code ?? '')) {
  process.stderr.write(USAGE)
  process.exit(0)
}

if (messagesForTry(inbox, code).length === 0) {
  // Read nothing, but let the writer finish: it never sees a closed pipe.
  process.stdin.resume()
  process.exit(0)
}
const input = await hookInput(1000)
const call = event === 'post-tool-use' ? input?.tool_use_id : null
const toolUseId = typeof call === 'string' && TOOL_USE_ID.test(call) ? call : null
// Read again: a message withdrawn while the input arrived is not given.
const pending = messagesForTry(inbox, code)
if (pending.length === 0) process.exit(0)
const text = pending.map(guidanceText).join('\n\n')
const at = new Date().toISOString()
const via = event === 'stop' ? 'claude-stop' : 'claude-post-tool-use'
for (const entry of pending) markDelivered(inbox, entry.id, { via, at, toolUseId })
const output = event === 'stop'
  ? { decision: 'block', reason: text }
  : { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } }
process.stdout.write(`${JSON.stringify(output)}\n`)
process.exit(0)
