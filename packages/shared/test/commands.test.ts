import * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import {
  ACTION_NAMES,
  ACTION_PARAMS,
  CONFIG_KEYS,
  CommandSchema,
  GUIDANCE_MAX_CHARS,
  parseActionParams,
} from '../src/index.ts'

describe('commands contract (lane D, D1)', () => {
  it('names every action once and gives each a parameter schema', () => {
    expect(new Set(ACTION_NAMES).size).toBe(ACTION_NAMES.length)
    for (const name of ACTION_NAMES) expect(ACTION_PARAMS[name]).toBeDefined()
  })

  it('accepts a valid answer and reports each problem of an invalid one', () => {
    expect(
      parseActionParams('question.answer', { questionId: 'E0040', answer: ' Retry it. ', follow: 'retry' }),
    ).toEqual({
      ok: true,
      params: { questionId: 'E0040', answer: 'Retry it.', follow: 'retry' },
    })
    const bad = parseActionParams('question.answer', { questionId: '../E1', answer: '', follow: 'accept' })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.issues.length).toBe(3)
  })

  it('refuses unknown parameters (our wire shapes are strict)', () => {
    expect(parseActionParams('run.pause', { force: true }).ok).toBe(false)
    expect(parseActionParams('task.add', { title: 't', goal: 'g', check: 'c', unprotected: true }).ok).toBe(false)
  })

  it('bounds guidance text', () => {
    expect(parseActionParams('task.tell', { taskId: 'T1', text: 'x'.repeat(GUIDANCE_MAX_CHARS) }).ok).toBe(true)
    expect(parseActionParams('task.tell', { taskId: 'T1', text: 'x'.repeat(GUIDANCE_MAX_CHARS + 1) }).ok).toBe(false)
  })

  // SEC-3: configuration that would weaken a gate is not offered.
  it('offers no configuration key that turns off review, protection or the trespass monitor', () => {
    for (const key of CONFIG_KEYS)
      expect(key).not.toMatch(/^(verification|monitor|project\.protected|roles\.verifier)|onTamper/)
    expect(parseActionParams('config.set', { key: 'verification.mode', value: 'off' }).ok).toBe(false)
  })

  it('describes a command strictly', () => {
    const command = {
      id: 'c1',
      projectId: 'demo-12345678',
      action: 'task.retry',
      params: { taskId: 'T1' },
      targets: [{ kind: 'task', id: 'T1' }],
      lock: 'lock',
      actor: 'ui:owner',
      via: 'ui',
      state: 'waiting-lock',
      position: 1,
      waitingFor: { kind: 'lock', holderPid: 42, holderMode: 'tick', since: '2026-11-18T00:00:00.000Z' },
      argv: ['task', 'retry', 'T1'],
      createdAt: '2026-11-18T00:00:00.000Z',
      startedAt: null,
      finishedAt: null,
      tries: 1,
      result: null,
    }
    expect(v.safeParse(CommandSchema, command).success).toBe(true)
    expect(v.safeParse(CommandSchema, { ...command, extra: 1 }).success).toBe(false)
  })
})

describe('decisions.set sends the text as typed (lane R review, item 11)', () => {
  it('keeps a leading blank line, as Ratchet does, and refuses an empty text', () => {
    const typed = '\n# Decisions\n\n- One.\n'
    expect(parseActionParams('decisions.set', { text: typed })).toEqual({ ok: true, params: { text: typed } })
    const empty = parseActionParams('decisions.set', { text: ' \n ' })
    expect(empty.ok).toBe(false)
  })
})
