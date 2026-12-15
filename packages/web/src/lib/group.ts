/** Build an index in insertion order. Mutate only a fresh, unpublished map. */
export function appendTo<K, V>(groups: Map<K, V[]>, key: K, item: V): void {
  const group = groups.get(key)
  if (group) group.push(item)
  else groups.set(key, [item])
}
