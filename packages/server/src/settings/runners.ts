/**
 * Runner definitions as the browser may see them (SET-2): from the redacted configuration, with the
 * environment reduced to variable names. Pure.
 */
import type { RunnerView } from '@ratchet-ui/shared'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)

/** The roles that name each runner (`roles.worker` is a list; the others one name or null). */
function rolesByRunner(roles: unknown): Map<string, string[]> {
  const out = new Map<string, string[]>()
  if (!isRecord(roles)) return out
  for (const [role, value] of Object.entries(roles)) {
    for (const name of Array.isArray(value) ? value : [value]) {
      if (typeof name !== 'string') continue
      out.set(name, [...(out.get(name) ?? []), role])
    }
  }
  return out
}

/** Every runner of a redacted configuration, by name. */
export function runnerViews(redacted: unknown): RunnerView[] {
  if (!isRecord(redacted) || !isRecord(redacted.runners)) return []
  const used = rolesByRunner(redacted.roles)
  return Object.entries(redacted.runners)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, runner]) => {
      const def = isRecord(runner) ? runner : {}
      return {
        name,
        preset: text(def.preset),
        format: text(def.format),
        model: text(def.model),
        where: text(def.where),
        frontier: def.frontier === true,
        argv: Array.isArray(def.argv) ? def.argv.map(String) : [],
        env: isRecord(def.env) ? Object.keys(def.env).sort() : [],
        usedBy: used.get(name) ?? [],
      }
    })
}
