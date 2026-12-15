import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import type { Project } from '@ratchet-ui/shared'

/** A directory and its real path (they differ behind a symlink), each with a trailing separator. */
function spellings(dir: string): string[] {
  let real = dir
  try {
    real = realpathSync(dir)
  } catch {
    // A root that does not exist holds no project.
  }
  return [...new Set([dir, real])].map((path) => path + sep)
}

/** Where sandbox projects live (CLAUDE.md rule 3): `~/.cache/ratchet-ui/` and the temporary directory. */
const SANDBOX_ROOTS = [
  ...spellings(join(process.env.HOME ?? '/nonexistent', '.cache', 'ratchet-ui')),
  ...spellings(tmpdir()),
  ...spellings('/tmp'),
]

/** Whether a project is a sandbox: its repository, or its state directory, lies under a sandbox root. */
export function isSandbox(project: Pick<Project, 'repo'> & { readonly stateDir?: string }): boolean {
  return [project.repo, project.stateDir]
    .filter((path): path is string => path !== undefined)
    .some((path) => SANDBOX_ROOTS.some((root) => path.startsWith(root)))
}
