import { describe, expect, it } from 'vitest'
import {
  acceptHello,
  ClientMessageSchema,
  ERROR_CODES,
  ERROR_STATUS,
  errorBody,
  PROTOCOL_VERSION,
  parse,
  protocolMismatch,
  ServerMessageSchema,
  type Topic,
  topicKey,
} from '../src/index.ts'

describe('WP A1.4: builds of different protocol versions refuse each other', () => {
  const hello = (protocol: number) => ({ t: 'hello', protocol, serverTime: '2026-11-19T00:00:00.000Z', user: 'owner' })

  it('a client accepts the hello of a server of its own version', () => {
    expect(acceptHello(hello(PROTOCOL_VERSION))).toMatchObject({ t: 'hello', protocol: PROTOCOL_VERSION })
  })

  it('a client refuses the hello of a server of another version with a typed error', () => {
    const refusal = acceptHello(hello(PROTOCOL_VERSION + 1))
    expect(refusal).toMatchObject({ code: 'protocol_mismatch', local: PROTOCOL_VERSION, remote: PROTOCOL_VERSION + 1 })
  })

  it('a client built for version 2 refuses a version 1 server', () => {
    expect(acceptHello(hello(1), 2)).toMatchObject({ code: 'protocol_mismatch', local: 2, remote: 1 })
  })

  it('a first message that is not a hello is a mismatch, not a crash', () => {
    expect(acceptHello({ type: 'hello', protocol: 1 })).toMatchObject({ code: 'protocol_mismatch', remote: -1 })
    expect(protocolMismatch(1, '1')).toMatchObject({ code: 'protocol_mismatch' })
    expect(protocolMismatch(1, 1)).toBeNull()
  })
})

describe('socket messages', () => {
  it('accepts the client messages of ARCHITECTURE §10', () => {
    const topics: Topic[] = [
      { k: 'projects' },
      { k: 'project', p: 'demo-1a2b3c4d' },
      { k: 'task', p: 'demo-1a2b3c4d', task: 'T0001' },
      { k: 'run', p: 'demo-1a2b3c4d', run: 'r1', after: 3 },
      { k: 'journal', p: 'demo-1a2b3c4d' },
      { k: 'commands', p: 'demo-1a2b3c4d' },
      { k: 'review', p: 'demo-1a2b3c4d' },
      { k: 'console', p: 'demo-1a2b3c4d', session: 's1' },
    ]
    for (const topic of topics) expect(parse(ClientMessageSchema, { t: 'sub', id: 1, topic, since: 4 })).not.toBeNull()
    expect(parse(ClientMessageSchema, { t: 'unsub', id: 1 })).not.toBeNull()
    expect(parse(ClientMessageSchema, { t: 'ping' })).not.toBeNull()
  })

  it('refuses client messages with unknown fields, kinds or topics', () => {
    expect(parse(ClientMessageSchema, { t: 'ping', extra: 1 })).toBeNull()
    expect(parse(ClientMessageSchema, { t: 'run', id: 1 })).toBeNull()
    expect(parse(ClientMessageSchema, { t: 'sub', id: 1, topic: { k: 'everything' } })).toBeNull()
    expect(parse(ClientMessageSchema, { t: 'sub', id: 1, topic: { k: 'project', p: '' } })).toBeNull()
    expect(parse(ClientMessageSchema, { t: 'sub', id: -1, topic: { k: 'projects' } })).toBeNull()
  })

  it('parses every server message kind', () => {
    const messages = [
      { t: 'hello', protocol: 1, serverTime: 'x', user: 'owner' },
      { t: 'snap', id: 1, rev: 3, data: { anything: true } },
      {
        t: 'delta',
        id: 1,
        from: 3,
        rev: 4,
        changes: [
          { op: 'upsert', entity: 'task', id: 'T1', value: {} },
          { op: 'delete', entity: 'activity', id: 'a1' },
        ],
      },
      { t: 'event', id: 1, events: [{ seq: 1 }] },
      { t: 'gone', id: 1, reason: 'project removed' },
      { t: 'error', code: 'unknown_topic', message: 'no such topic' },
      { t: 'pong' },
    ]
    for (const message of messages) expect(parse(ServerMessageSchema, message), message.t).not.toBeNull()
  })

  it('gives equal topics the same key, whatever the read position', () => {
    expect(topicKey({ k: 'run', p: 'a', run: 'r', after: 1 })).toBe(topicKey({ k: 'run', p: 'a', run: 'r' }))
    expect(topicKey({ k: 'project', p: 'a' })).not.toBe(topicKey({ k: 'commands', p: 'a' }))
  })

  it('maps every error code to an HTTP status', () => {
    for (const code of ERROR_CODES) expect(ERROR_STATUS[code]).toBeGreaterThanOrEqual(400)
    expect(errorBody('stale', 'changed')).toEqual({ error: { code: 'stale', message: 'changed' } })
  })
})

describe('the shared package runs in the browser', () => {
  it('imports nothing from Node', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const root = join(import.meta.dirname, '..', 'src')
    const sources = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'))
    expect(sources.length).toBeGreaterThan(3)
    for (const name of sources) expect(readFileSync(join(root, name), 'utf8'), name).not.toMatch(/from 'node:/)
  })
})
