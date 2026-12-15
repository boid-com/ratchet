/**
 * The list of projects this server knows (PRODUCT PRJ-1), live. Snapshot `{ projects: ProjectListItem[] }`;
 * deltas name entity `project` with the project id.
 */
import { type Change, type ProjectListItem, ProjectListItemSchema, parse } from '@ratchet-ui/shared'
import { SvelteMap } from 'svelte/reactivity'
import * as v from 'valibot'
import type { DeltaResult, TopicStatus } from './project.svelte.ts'

const SnapshotSchema = v.object({ projects: v.array(ProjectListItemSchema) })

export class ProjectsStore {
  status = $state<TopicStatus>('loading')
  problem = $state<string | null>(null)
  /** The server's error code when it refused the topic (`not_found`, `unknown_topic`, …). */
  problemCode = $state<string | null>(null)
  receivedAt = $state<number | null>(null)
  readonly items = new SvelteMap<string, ProjectListItem>()
  rev = -1

  /** Projects in a stable order: by name, then id. */
  sorted = $derived(
    [...this.items.values()].sort(
      (a, b) => a.project.name.localeCompare(b.project.name) || a.project.id.localeCompare(b.project.id),
    ),
  )

  applySnapshot(rev: number, data: unknown, now = Date.now()): boolean {
    const snapshot = parse(SnapshotSchema, data)
    if (snapshot === null) {
      this.status = 'error'
      this.problem = 'The server sent a project list this page cannot read.'
      return false
    }
    const keep = new Set<string>()
    for (const item of snapshot.projects) {
      keep.add(item.project.id)
      this.items.set(item.project.id, item)
    }
    for (const id of [...this.items.keys()]) if (!keep.has(id)) this.items.delete(id)
    this.rev = rev
    this.status = 'ready'
    this.problem = null
    this.receivedAt = now
    return true
  }

  applyDelta(rev: number, changes: Change[], now = Date.now(), from = rev - 1): DeltaResult {
    if (this.rev < 0) return 'gap'
    if (rev <= this.rev) return 'duplicate'
    // The server coalesces revisions: a delta applies to the revision it names as `from`.
    if (from !== this.rev) return 'gap'
    const checked: { id: string; value: ProjectListItem | null }[] = []
    for (const change of changes) {
      if (change.entity !== 'project') continue
      if (change.op === 'delete') {
        checked.push({ id: change.id, value: null })
        continue
      }
      const value = parse(ProjectListItemSchema, change.value)
      if (value === null) return 'invalid'
      checked.push({ id: change.id, value })
    }
    for (const { id, value } of checked) {
      if (value === null) this.items.delete(id)
      else this.items.set(id, value)
    }
    this.rev = rev
    this.receivedAt = now
    return 'applied'
  }

  fail(message: string, code: string | null = null): void {
    this.status = 'error'
    this.problem = message
    this.problemCode = code
  }
}
