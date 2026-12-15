/**
 * Entity maps and their differences. A view is a map from `<entity>:<id>` to a value; the difference of two
 * views is the ordered list of `Change`s that turns the first into the second. Values are compared by
 * their JSON text, which is what the client receives.
 */
import type { Change } from '@ratchet-ui/shared'

export interface EntityEntry {
  entity: string
  id: string
  value: unknown
  json: string
}

export type EntityMap = Map<string, EntityEntry>

/** Build a map from entries; the key keeps entity kinds and ids apart. */
export function entityMap(entries: Iterable<{ entity: string; id: string; value: unknown }>): EntityMap {
  const map: EntityMap = new Map()
  for (const { entity, id, value } of entries)
    map.set(`${entity}:${id}`, { entity, id, value, json: JSON.stringify(value) })
  return map
}

/** The changes from `before` to `after`: upserts in `after`'s order, then deletes. */
export function diffEntities(before: EntityMap, after: EntityMap): Change[] {
  const changes: Change[] = []
  for (const [key, entry] of after) {
    if (before.get(key)?.json !== entry.json)
      changes.push({ op: 'upsert', entity: entry.entity, id: entry.id, value: entry.value })
  }
  for (const [key, entry] of before) {
    if (!after.has(key)) changes.push({ op: 'delete', entity: entry.entity, id: entry.id })
  }
  return changes
}

/** Merge consecutive change lists into one with the same effect: the last change of each entity wins. */
export function mergeChanges(lists: readonly Change[][]): Change[] {
  const last = new Map<string, Change>()
  for (const list of lists) {
    for (const change of list) {
      const key = `${change.entity}:${change.id}`
      last.delete(key)
      last.set(key, change)
    }
  }
  return [...last.values()]
}
