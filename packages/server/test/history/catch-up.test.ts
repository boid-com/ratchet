/**
 * "Since you last looked" must count every event Ratchet has written when it is asked, also those a file
 * event has not reported yet (a loaded machine; issue `rev9-since-last-look-race-under-load.md`). The
 * history routes about "until now" read the journal to its end first (`index.catchUp()`), then write what
 * the recorder holds. Here no file event is ever delivered, so only that read can find the new events.
 */
import { watch } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { useSandboxes } from '../../../../tools/sandbox/vitest.ts'
import { ProjectRecorder } from '../../src/history/recorder.ts'
import { HistoryStore } from '../../src/history/store.ts'
import { openLiveProject } from '../../src/live/project.ts'
import { projectRecord } from '../support/live-server.ts'

const sandbox = useSandboxes()

describe('reading the journal to its end before answering about "until now"', () => {
  it('finds events no file event reported, and the recorder mirrors them', async () => {
    const s = await sandbox()
    await s.addTask('add')
    const project = projectRecord(s.repo, s.stateDir)
    const live = await openLiveProject(project, {
      // Watched, but every event is dropped; and no reconcile pass during the test.
      watch: (dir) => watch(dir, { persistent: false }, () => {}),
      reconcileMs: 3_600_000,
    })
    const db = new DatabaseSync(':memory:')
    const store = new HistoryStore(db)
    const recorder = new ProjectRecorder({ store, context: live.context, now: () => new Date(), flushMs: 60_000 })
    try {
      await recorder.ready
      recorder.flush()
      const before = store.lastSeq(project.id)
      await s.tickToEnd()
      const last = Math.max(...s.journal().map((event: { seq: number }) => event.seq))
      expect(last).toBeGreaterThan(before ?? 0)
      // Nothing reported the new lines: the mirror does not have them yet.
      recorder.flush()
      expect(store.lastSeq(project.id)).toBe(before)
      // Read to the end: the index and the mirror have every event, the acceptance among them.
      await live.index.catchUp()
      recorder.flush()
      expect(store.lastSeq(project.id)).toBe(last)
      const accepted = store
        .events(project.id, 0, 1000, 'task.status')
        .filter((event) => (event as { to?: string }).to === 'accepted')
      expect(accepted.map((event) => event.taskId)).toEqual(['add'])
    } finally {
      recorder.stop()
      live.close()
      db.close()
    }
  }, 60_000)
})
