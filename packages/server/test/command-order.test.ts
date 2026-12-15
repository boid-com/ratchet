import { getEventListeners } from 'node:events'
import type { CommandTarget } from '@ratchet-ui/shared'
import { describe, expect, it } from 'vitest'
import { nextCommand } from '../src/commands/ordering.ts'
import { delay } from '../src/commands/process.ts'
import type { CommandRow } from '../src/commands/store.ts'

type Entry = Pick<CommandRow, 'id' | 'seq' | 'lock' | 'targets' | 'waitingFor'>
const entry = (seq: number, lock: Entry['lock'], ...targets: CommandTarget[]): Entry => ({
  id: String(seq),
  seq,
  lock,
  targets,
  waitingFor: null,
})
const one: CommandTarget = { kind: 'task', id: '1' }
const two: CommandTarget = { kind: 'task', id: '2' }

describe('command order', () => {
  it('respects the earliest outstanding decision regardless of the target order', () => {
    const pending = [
      entry(1, 'lock', one),
      entry(2, 'lock', two),
      entry(3, 'no-lock', two, one),
      entry(4, 'no-lock', { kind: 'question', id: '1' }),
      entry(5, 'lock', { kind: 'question', id: '1' }),
    ]
    const messages: string[][] = []
    const wait = (row: Entry, id: string) => messages.push([row.id, id])
    expect(nextCommand(pending, 'lock', wait)?.seq).toBe(1)
    expect(nextCommand(pending, 'free', wait)?.seq).toBe(4)
    expect(messages).toEqual([['3', '1']])
  })
  it('does not rescan lock holders or emit duplicate waiting notifications', () => {
    let reads = 0
    const first = {
      ...entry(1, 'lock', one),
      get targets() {
        reads++
        return [one]
      },
    }
    const held = Array.from({ length: 500 }, (_, i) => ({
      ...entry(i + 2, 'no-lock', one),
      waitingFor: { kind: 'command' as const, commandId: '1' },
    }))
    expect(
      nextCommand([first, ...held], 'free', () => {
        throw Error('duplicate update')
      }),
    ).toBeNull()
    expect(reads).toBe(1)
  })
  it('releases abort listeners after a normal retry and a cancelled retry', async () => {
    const controller = new AbortController()
    const { signal } = controller
    await delay(1, signal)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    const pending = delay(10000, signal)
    controller.abort()
    await pending
    await delay(10000, signal)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  })
})
