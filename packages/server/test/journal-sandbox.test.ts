import { describe, expect, it } from 'vitest'
import { useSandboxes } from '../../../tools/sandbox/vitest.ts'
import { createProjectFiles } from '../src/fs/readonly.ts'
import { JournalTail } from '../src/ratchet/journal.ts'
import { stateLayout } from '../src/ratchet/paths.ts'

const sandbox = useSandboxes()

describe('WP A2.2: the journal tail follows a real Ratchet through rotations', () => {
  it('delivers every seq exactly once, in order, while the journal rotates', async () => {
    // A tiny journal.maxBytes makes Ratchet rotate every few events; keep enough files that nothing is
    // deleted before the tail, polling every few milliseconds, reads it.
    const s = await sandbox({ worker: 'solve-slowly', stepMs: 20, config: { journal: { maxBytes: 700, keep: 40 } } })
    const layout = stateLayout(s.stateDir)
    const files = await createProjectFiles([s.stateDir])
    const tail = new JournalTail(files, layout.journalDir)
    const delivered: number[] = []
    const inodes = new Set<number>()
    let resyncs = 0
    let gaps = 0
    let following = true
    const follow = (async () => {
      while (following) {
        const batch = await tail.poll()
        delivered.push(...batch.events.map((event) => event.seq))
        if (batch.resynced) resyncs += 1
        if (batch.gap !== null) gaps += 1
        const current = await files.stat(layout.journal)
        if (current !== null) inodes.add(current.ino)
        await new Promise((resolve) => setTimeout(resolve, 3))
      }
    })()

    await s.addTask('add', { steps: 6 })
    await s.addTask('mul', { steps: 6 })
    await s.tickToEnd()
    await s.tickToEnd()
    following = false
    await follow
    const last = await tail.poll()
    delivered.push(...last.events.map((event) => event.seq))

    const journal = s.journal()
    const highest = Math.max(...journal.map((event) => event.seq))
    expect(delivered).toEqual(Array.from({ length: highest }, (_, i) => i + 1))
    expect(gaps).toBe(0)
    // The first poll reads every retained file; after that the tail followed the rotations itself.
    expect(resyncs).toBe(1)
    const rotated = ((await files.list(layout.journalDir)) ?? []).filter((name) => /^journal\.\d+\.jsonl$/.test(name))
    expect(rotated.length, `rotated files: ${rotated.join(', ')}`).toBeGreaterThanOrEqual(3)
    expect(inodes.size).toBeGreaterThanOrEqual(3)
  }, 60_000)
})
