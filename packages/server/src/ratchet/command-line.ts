/**
 * RS-CMD: the project's own Ratchet line lives in the shared package (`packages/shared/src/command-line.ts`), so
 * the server's remedies and the browser's copy lines are one line; re-exported here for the server's imports.
 *
 * Ruling 41: `ratchetOf` is the one place the server picks a project's Ratchet, for its line, its capabilities and
 * every command it runs (the commands service, Settings, the status route, the live index).
 */
import { type Project, type ProjectRatchet, projectRatchet } from '@ratchet-ui/shared'
import { vendoredEntry } from './cli.ts'

export {
  type ProjectRatchet,
  projectRatchet,
  type RatchetLine,
  type RatchetSource,
  ratchetLineOf,
  shellQuote,
} from '@ratchet-ui/shared'

/** The project's one Ratchet (ruling 41), with this server's vendored copy for an operate project that names none. */
export function ratchetOf(
  project: Pick<Project, 'mode' | 'ratchet'>,
  vendored: string = vendoredEntry(),
): ProjectRatchet {
  return projectRatchet(project, vendored)
}
