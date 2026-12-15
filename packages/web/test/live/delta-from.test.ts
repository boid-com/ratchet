import { describe, expect, it } from 'vitest'
import { ProjectsStore } from '../../src/lib/live/projects.svelte.ts'
import { listItem } from '../fixtures/project-view.ts'

// The server coalesces revisions and skips those that do not touch a topic, so a delta names the revision it
// applies to (`from`). Added by lane A with the `from` field (ARCHITECTURE §10).
describe('a delta applies to the revision it names', () => {
  it('applies a coalesced delta whose from is the store’s revision, and calls any other a gap', () => {
    const store = new ProjectsStore()
    expect(store.applySnapshot(5, { projects: [] })).toBe(true)
    const item = listItem()
    expect(
      store.applyDelta(9, [{ op: 'upsert', entity: 'project', id: item.project.id, value: item }], Date.now(), 7),
    ).toBe('gap')
    expect(
      store.applyDelta(9, [{ op: 'upsert', entity: 'project', id: item.project.id, value: item }], Date.now(), 5),
    ).toBe('applied')
    expect(store.rev).toBe(9)
    expect(store.applyDelta(10, [])).toBe('applied')
  })
})
