/** Keep useful identifiers like T0074, but avoid repeating a readable slug under the title. */
export function showTaskId(id: string, title: string | null): boolean {
  if (!title) return true
  const words = (text: string) => text.toLowerCase().replace(/[-_]+/g, ' ').trim()
  return !` ${words(title)} `.includes(` ${words(id)} `)
}
