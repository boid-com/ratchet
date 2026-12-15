/**
 * The DSH adapter (`index.js`) against a stand-in plugin context: with no setting it registers the stage 0 routes
 * and nothing else; each stage 1b setting adds its own registration, through the service it needs; the wake-ups
 * stop when the plugin is disposed.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { apply, inject } from '../index.js'

/** A stand-in Cordis context: records what the plugin registers, and disposes it on `dispose()`. */
function context() {
  const seen = { routes: [], tools: [], commands: [], skills: [], listeners: [], effects: [], injected: [] }
  const disposers = []
  const services = {
    tools: { register: (tool) => seen.tools.push(tool.name) },
    commands: { register: (command) => seen.commands.push(command.name) },
    skills: { register: (skill) => seen.skills.push(skill.name) },
    agents: { get: () => undefined },
  }
  const ctx = {
    connection: {
      fetch: {
        register: (route) => {
          seen.routes.push(route.path)
          return () => {}
        },
      },
    },
    effect(callback, label) {
      seen.effects.push(label)
      disposers.push(callback())
    },
    get: (name) => services[name],
    inject(names, callback) {
      seen.injected.push(names.join(','))
      callback({ ...ctx, ...Object.fromEntries(names.map((name) => [name, services[name]])) })
    },
    on(event, listener, options) {
      seen.listeners.push({ event, prepend: options?.prepend === true, listener })
    },
  }
  return { ctx, seen, dispose: () => disposers.forEach((dispose) => dispose?.()) }
}

const UI = 'http://127.0.0.1:1'

describe('index.js: what the plugin registers', () => {
  test('it needs only the connection; with no setting, the three stage 0 routes and nothing else', () => {
    assert.deepEqual(inject, ['connection'])
    const { ctx, seen } = context()
    apply(ctx, { uiUrl: UI })
    assert.deepEqual(seen.routes, ['/api/ratchet-view/summary', '/api/ratchet-view/stream', '/api/ratchet-view/sessions'])
    assert.deepEqual([seen.tools, seen.commands, seen.skills, seen.listeners, seen.injected], [[], [], [], [], []])
  })

  test('each setting adds its own registration through the service it needs', () => {
    const { ctx, seen, dispose } = context()
    apply(ctx, {
      uiUrl: UI,
      operatorSession: 'session-operator',
      statusTools: true,
      statusCommand: true,
      statusSkill: true,
      wakeups: { pollMs: 60_000 },
      guard: true,
    })
    assert.deepEqual(seen.tools, ['ratchet_status', 'ratchet_progress'])
    assert.deepEqual(seen.commands, ['ratchet'])
    assert.deepEqual(seen.skills, ['ratchet-status'])
    assert.deepEqual(seen.injected, ['tools', 'commands', 'skills', 'agents', 'agents'])
    assert.ok(seen.effects.includes('ratchet-view: wake-ups'))
    assert.deepEqual(seen.listeners.map(({ event, prepend }) => [event, prepend]), [['tools/pre-execute', true]])
    dispose()
  })

  test('the guard listener refuses a hand move in the registered session only', async () => {
    const { ctx, seen } = context()
    apply(ctx, { uiUrl: UI, operatorSession: 'session-operator', guard: true })
    const [{ listener }] = seen.listeners
    const call = (id) =>
      listener({ agent: { id, session: { header: { id } } }, name: 'bash', arguments: { command: 'git branch -f ratchet/integration HEAD' } }, async () => 'next')
    assert.equal((await call('session-operator')).kind, 'deny')
    assert.equal(await call('session-other'), 'next')
  })
})
