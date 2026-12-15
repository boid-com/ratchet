import { describe, expect, it } from 'vitest'
import { createProjectFiles } from '../src/fs/readonly.ts'
import { JournalTail } from '../src/ratchet/journal.ts'
import { MemFs } from './support/memfs.ts'

const DIR = '/p/.ratchet/journal'
const CURRENT = `${DIR}/journal.jsonl`
const line = (seq: number, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ ts: `2026-11-18T00:00:${String(seq % 60).padStart(2, '0')}.000Z`, seq, type: 'tick.idle', tick: seq, ...extra })}\n`

/** A fake Ratchet journal writer: appends, and rotates exactly as `journal.mjs` rotateFiles does. */
class Writer {
  seq = 0
  readonly mem: MemFs
  readonly keep: number
  constructor(mem: MemFs, keep = 5) {
    this.mem = mem
    this.keep = keep
    mem.mkdir(DIR)
  }
  append(count = 1) {
    for (let i = 0; i < count; i++) this.mem.append(CURRENT, line(++this.seq))
  }
  rotate() {
    for (let n = this.keep; n >= 1; n--) {
      const from = `${DIR}/journal.${n}.jsonl`
      if (!this.mem.exists(from)) continue
      if (n + 1 > this.keep) this.mem.unlink(from)
      else this.mem.rename(from, `${DIR}/journal.${n + 1}.jsonl`)
    }
    if (this.keep >= 1) this.mem.rename(CURRENT, `${DIR}/journal.1.jsonl`)
    else this.mem.unlink(CURRENT)
  }
}

async function setup(keep = 5) {
  const mem = new MemFs()
  const writer = new Writer(mem, keep)
  const files = await createProjectFiles(['/p/.ratchet'], mem.fs)
  const tail = new JournalTail(files, DIR)
  const seen: number[] = []
  const poll = async () => {
    const batch = await tail.poll()
    seen.push(...batch.events.map((event) => event.seq))
    return batch
  }
  return { mem, writer, tail, seen, poll }
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

describe('WP A2.2: the journal tail', () => {
  it('delivers appended events once, in order, and waits for a line to be complete', async () => {
    const { mem, writer, seen, poll } = await setup()
    writer.append(3)
    await poll()
    mem.append(CURRENT, line(4).slice(0, 20))
    await poll()
    expect(seen).toEqual([1, 2, 3])
    mem.append(CURRENT, line(4).slice(20))
    writer.seq = 4
    writer.append(2)
    await poll()
    await poll()
    expect(seen).toEqual(range(1, 6))
  })

  it('finishes the rotated file, waits while the new one does not exist, then follows it', async () => {
    const { writer, seen, poll } = await setup()
    writer.append(2)
    await poll()
    writer.append(2)
    writer.rotate()
    const quiet = await poll()
    expect(quiet.resynced).toBe(false)
    expect(seen).toEqual(range(1, 4))
    writer.append(3)
    const after = await poll()
    expect(after.resynced).toBe(false)
    expect(seen).toEqual(range(1, 7))
  })

  it('recovers from several rotations between two reads without repeating an event', async () => {
    const { writer, seen, poll } = await setup(5)
    writer.append(2)
    await poll()
    for (let i = 0; i < 3; i++) {
      writer.append(4)
      writer.rotate()
    }
    writer.append(1)
    await poll()
    expect(seen).toEqual(range(1, writer.seq))
  })

  it('reports events Ratchet deleted before they could be read as a gap, and goes on', async () => {
    const { writer, seen, poll } = await setup(1)
    writer.append(2)
    await poll()
    for (let i = 0; i < 3; i++) {
      writer.append(5)
      writer.rotate()
    }
    writer.append(2)
    const batch = await poll()
    expect(batch.gap).not.toBeNull()
    expect(batch.resynced).toBe(true)
    expect(seen).toEqual([...seen].sort((a, b) => a - b))
    expect(new Set(seen).size).toBe(seen.length)
    expect(seen.at(-1)).toBe(writer.seq)
    writer.append(1)
    await poll()
    expect(seen.at(-1)).toBe(writer.seq)
  })

  it('skips a line that is not an event and redacts what it delivers', async () => {
    const { mem, writer, seen, poll } = await setup()
    writer.append(1)
    mem.append(CURRENT, 'not json\n')
    mem.append(
      CURRENT,
      `${JSON.stringify({ ts: 't', seq: 2, type: 'human.action', action: 'config', key: 'env.X', value: 'secret-value' })}\n`,
    )
    writer.seq = 2
    const batch = await poll()
    expect(batch.malformed).toBe(1)
    expect(seen).toEqual([1, 2])
    expect(JSON.stringify(batch.events)).not.toContain('secret-value')
  })

  it('serialises concurrent polls so nothing is delivered twice', async () => {
    const { writer, seen, poll } = await setup()
    writer.append(10)
    await Promise.all([poll(), poll(), poll()])
    expect(seen).toEqual(range(1, 10))
  })

  it('reads a journal that started over (the state directory made again) from its beginning, and says so', async () => {
    // r-live-state-pass-1-medium.md item 13: the tail waited for seq 8 forever.
    const { mem, writer, seen, poll } = await setup()
    writer.append(7)
    await poll()
    mem.unlink(CURRENT)
    writer.seq = 0
    writer.append(3)
    const batch = await poll()
    expect(batch.restarted).toBe(true)
    expect(batch.events.map((event) => event.seq)).toEqual([1, 2, 3])
    writer.append(2)
    const next = await poll()
    expect(next.restarted).toBe(false)
    expect(seen).toEqual([...range(1, 7), ...range(1, 5)])
  })

  it('knows the oldest event Ratchet still keeps, after a full read and after each rotation', async () => {
    const { writer, tail, poll } = await setup(2)
    writer.append(5)
    await poll()
    expect(tail.firstRetained?.seq).toBe(1)
    for (let round = 0; round < 3; round++) {
      writer.rotate()
      writer.append(5)
      await poll()
    }
    // Kept: journal.2 (6–10), journal.1 (11–15) and the current file (16–20); 1–5 were rotated away.
    expect(tail.firstRetained).toEqual({ seq: 6, ts: '2026-11-18T00:00:06.000Z' })
  })

  it('starts after a given seq', async () => {
    const mem = new MemFs()
    const writer = new Writer(mem)
    writer.append(5)
    const files = await createProjectFiles(['/p/.ratchet'], mem.fs)
    const tail = new JournalTail(files, DIR, 3)
    expect((await tail.poll()).events.map((event) => event.seq)).toEqual([4, 5])
  })
})
