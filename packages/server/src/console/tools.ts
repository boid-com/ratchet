/**
 * What the console's two tools may do (WP G3.1, G3.2). Pure policy:
 *
 * - `readTarget`: the only REST paths `read` reaches are this project's GET routes, and not the console's
 *   own; no `..`, no encoded characters in the path, no other project.
 * - `paramsHint`: the parameters of each catalogue action, in a compact form for the system prompt.
 * - `commandLine`: the exact `ratchet …` line a proposal maps to, for its card.
 */
import { ACTION_PARAMS, type ActionName } from '@ratchet-ui/shared'
import { actionDef } from '../commands/catalogue.ts'
import { buildArgv } from '../ratchet/cli.ts'

const SEGMENT = /^[A-Za-z0-9._:@-]+$/
const QUERY = /^[A-Za-z0-9._~:@,=&+-]*$/

/** The server path `read` fetches for `path` (relative to the project), or null when it is not allowed. */
export function readTarget(projectId: string, path: string): string | null {
  const trimmed = path.trim()
  const relative = trimmed === '' || trimmed === '/' ? '' : trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  const at = relative.indexOf('?')
  const pathname = at === -1 ? relative : relative.slice(0, at)
  const query = at === -1 ? '' : relative.slice(at + 1)
  const segments = pathname.split('/').slice(1)
  if (segments.some((segment) => !SEGMENT.test(segment) || segment === '.' || segment === '..')) return null
  if (segments[0] === 'console') return null
  if (!QUERY.test(query)) return null
  return `/api/projects/${encodeURIComponent(projectId)}${pathname}${query === '' ? '' : `?${query}`}`
}

type Schema = {
  type?: string
  entries?: Record<string, Schema>
  options?: unknown[]
  wrapped?: Schema
  item?: Schema
  literal?: unknown
}

/** A compact description of a valibot schema: `{ taskId: string, follow: "none"|"retry" }`. */
function describe(schema: Schema): string {
  switch (schema.type) {
    case 'strict_object':
    case 'object':
      return `{ ${Object.entries(schema.entries ?? {})
        .map(([key, entry]) => `${key}${entry.type === 'optional' ? '?' : ''}: ${describe(entry)}`)
        .join(', ')} }`
    case 'optional':
      return describe(schema.wrapped ?? {})
    case 'picklist':
      return (schema.options ?? []).map((option) => JSON.stringify(option)).join('|')
    case 'array':
      return `${describe(schema.item ?? {})}[]`
    case 'union':
      return (schema.options as Schema[]).map(describe).join(' or ')
    case 'literal':
      return JSON.stringify(schema.literal)
    case 'unknown':
      return 'any JSON value'
    default:
      return schema.type ?? 'value'
  }
}

/** Every action with its parameters, one per line, for the system prompt. */
export function paramsHint(actions: readonly ActionName[]): string {
  return actions.map((action) => `- ${action} ${describe(ACTION_PARAMS[action] as Schema)}`).join('\n')
}

const quote = (word: string) => (/^[A-Za-z0-9._/:=@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`)

/** The `ratchet …` command a proposal runs, without the project options the server adds. */
export function commandLine(
  action: ActionName,
  params: Record<string, unknown>,
  project: { repo: string; stateDir: string },
  actor: string,
): string {
  try {
    const call = actionDef(action).invoke(params as never, { actor, file: () => '<a file with the text>' })
    const words = buildArgv(project, call).filter(
      (word) => !word.startsWith('--repo=') && !word.startsWith('--state=') && word !== '--json',
    )
    return `ratchet ${words.map(quote).join(' ')}`
  } catch {
    return `ratchet (${action})`
  }
}
