import { realpath } from 'node:fs/promises'

/** The real path of `dir` when it differs from the spelling given (a symlink on the way); else none. */
async function realSpelling(dir: string): Promise<string[]> {
  try {
    const real = await realpath(dir)
    return real === dir ? [] : [real]
  } catch {
    return []
  }
}

/**
 * The other spellings of a project's repository and state directory that Ratchet's trespass monitor also
 * kills a worker for naming (`monitor.mjs`: it matches the real paths too). Every check of text bound for an
 * agent passes them on, so the server refuses what the browser's editor refuses (DIR-3, ARCHITECTURE §9.5).
 */
export async function otherSpellings(project: {
  readonly repo: string
  readonly stateDir: string
}): Promise<{ repo: string[]; stateDir: string[] }> {
  const [repo, stateDir] = await Promise.all([realSpelling(project.repo), realSpelling(project.stateDir)])
  return { repo, stateDir }
}
