import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createProjectFiles } from '../../src/fs/readonly.ts'
import { JournalFollower } from '../../src/runs/facts.ts'

/** The run index's journal (lane R's parsers pass, item 8): read on as it grows, across a rotation. */
describe('journal follower', () => {
  const made: string[] = []
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const line = (seq: number) =>
    `${JSON.stringify({ seq, ts: '2026-11-19T00:00:00.000Z', type: 'attempt.start', taskId: 'T1', attempt: seq })}\n`

  it('a rotation that leaves a longer new file is noticed by its inode, so nothing is lost or read twice', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ratchet-ui-journal-'))
    made.push(root)
    const dir = join(root, 'journal')
    mkdirSync(dir)
    writeFileSync(join(dir, 'journal.jsonl'), line(1) + line(2))
    const follower = new JournalFollower(await createProjectFiles([root]), dir)
    expect((await follower.read()).map((event) => event.seq)).toEqual([1, 2])
    // Ratchet rotates: the file moves aside and a new one starts, here already longer than the old one.
    renameSync(join(dir, 'journal.jsonl'), join(dir, 'journal.1.jsonl'))
    writeFileSync(join(dir, 'journal.jsonl'), line(3) + line(4) + line(5))
    expect((await follower.read()).map((event) => event.seq)).toEqual([1, 2, 3, 4, 5])
    writeFileSync(join(dir, 'journal.jsonl'), line(3) + line(4) + line(5) + line(6))
    expect((await follower.read()).map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6])
  })
})
