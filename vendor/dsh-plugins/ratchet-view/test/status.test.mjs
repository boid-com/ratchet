/**
 * Status in the conversation (stage 1b), tested by calling the handlers: no model, no DSH. The tools and the
 * command answer the UI server's two texts as they are; a failure is a plain sentence; the skill asks the model
 * for the tools' texts and is the owner's to invoke only.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createBridge, readConfig } from '../lib.js'
import { PROGRESS_TOOL, STATUS_COMMAND, STATUS_SKILL, STATUS_TOOL, statusCommand, statusSkill, statusTools } from '../status.js'
import { standIn } from './stand-in.mjs'

async function setUp(options = {}) {
  const { url, state } = await standIn(options)
  const config = readConfig({ uiUrl: url, statusTools: true, statusCommand: true, ...options.config })
  return { bridge: createBridge(config), config, state }
}

describe('the tools ratchet_status and ratchet_progress', () => {
  test('answer the status and the progress text as the UI server words them, and read nothing else', async () => {
    const { bridge, config, state } = await setUp()
    const [status, progress] = statusTools(bridge, config)
    assert.deepEqual([status.name, progress.name], [STATUS_TOOL, PROGRESS_TOOL])
    assert.equal(await status.execute({}), state.text)
    assert.equal(await progress.execute({}), state.progress)
    assert.deepEqual(status.output.render({}, 'two\nlines'), [{ type: 'text', text: 'two\nlines' }])
    assert.ok(state.seen.every((entry) => entry.method === 'GET'))
    assert.deepEqual(status.parameters, { type: 'object', properties: {}, additionalProperties: false })
  })

  test('carry a title for clients that draw a row per tool (Android shows it as the row name)', () => {
    const [status, progress] = statusTools(createBridge(readConfig({})), readConfig({}))
    assert.deepEqual(status.presentCall({}), { card: 'generic', title: 'Ratchet status', kind: 'read' })
    assert.deepEqual(progress.presentResult({}, {}), { card: 'generic', title: 'Ratchet progress' })
  })

  test('a failure reaches the model as one plain sentence, with no address or token', async () => {
    const [status] = statusTools(createBridge(readConfig({ uiUrl: 'http://127.0.0.1:1', token: 'secret-token' })), readConfig({}))
    await assert.rejects(status.execute({}), (error) => error.message === 'Ratchet: the Ratchet UI server cannot be reached.')
  })
})

describe('the command /ratchet', () => {
  test('answers the status, or the progress with "progress", with no model; anything else is a usage error', async () => {
    const { bridge, config, state } = await setUp()
    const command = statusCommand(bridge, config)
    assert.equal(command.name, STATUS_COMMAND)
    assert.deepEqual(command.input, { hint: '[progress]' })
    assert.deepEqual(await command.handler({ rawInput: '' }), { kind: 'success', text: state.text })
    assert.deepEqual(await command.handler({ rawInput: ' status ' }), { kind: 'success', text: state.text })
    assert.deepEqual(await command.handler({ rawInput: ' Progress' }), { kind: 'success', text: state.progress })
    assert.deepEqual(await command.handler({ rawInput: ' unhalt' }), { kind: 'error', text: 'Use /ratchet for the status, or /ratchet progress.' })
  })

  test('a failure is an error result, never a throw', async () => {
    const command = statusCommand(createBridge(readConfig({})), readConfig({}))
    assert.deepEqual(await command.handler({ rawInput: '' }), { kind: 'error', text: 'Ratchet: no Ratchet UI server is configured (uiUrl).' })
  })

  test('reports on the configured project', async () => {
    const { bridge, config } = await setUp({ config: { project: 'p9' } })
    assert.deepEqual(await statusCommand(bridge, config).handler({ rawInput: '' }), { kind: 'error', text: 'Ratchet: no such project.' })
  })
})

describe('the skill ratchet-status', () => {
  test('only the owner may invoke it, and it asks the model for the two tools’ texts unchanged', () => {
    const skill = statusSkill()
    assert.equal(skill.name, STATUS_SKILL)
    assert.deepEqual(skill.invocation, { modelInvocable: false, userInvocable: true })
    assert.match(skill.content, new RegExp(`\`${STATUS_TOOL}\`[\\s\\S]*\`${PROGRESS_TOOL}\``))
    assert.match(skill.content, /exactly as they are/)
    assert.match(skill.content, /change nothing in the run/)
  })
})
