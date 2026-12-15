/**
 * Files that exist but cannot be read (RULINGS 8: one odd record never fails a whole read). A permission
 * error, a directory where a file belongs, a link out of the project's roots: the record it held gets a
 * `problem`, the rest of the read goes on, and the project says what it could not read.
 *
 * Only input/output errors are caught; a programming error still throws.
 */
import { OutsideRootsError } from '../../fs/readonly.ts'

/** Words for the error codes a read of a present file can end with. */
const ERROR_WORDS: Readonly<Record<string, string>> = {
  EACCES: 'permission denied',
  EPERM: 'not permitted',
  EISDIR: 'a directory where a file was expected',
  ELOOP: 'a loop of symbolic links',
  EMFILE: 'too many open files',
  ENFILE: 'too many open files',
  EIO: 'an input/output error',
  ENAMETOOLONG: 'a name too long',
  E_OUTSIDE_ROOTS: 'a link that leads outside the project',
}

/** Why a read failed, in words; null when `error` is not an input/output error (a defect, rethrown). */
export function readProblemOf(error: unknown): string | null {
  if (error instanceof OutsideRootsError) return ERROR_WORDS.E_OUTSIDE_ROOTS as string
  const code = (error as { code?: unknown } | null)?.code
  // System error codes (`EACCES`, …); Node's own `ERR_*` codes are a caller's defect.
  if (typeof code !== 'string' || !/^E[A-Z]+$/.test(code)) return null
  return ERROR_WORDS[code] ?? code
}

/**
 * Runs one read of the file or directory at `path`. On an input/output error it returns `fallback(problem)`
 * instead (the caller's previous value, a placeholder, nothing) and the guard remembers why.
 */
export type ReadGuard = <T>(path: string, read: () => Promise<T>, fallback: (problem: string) => T) => Promise<T>

/** A guard that guards nothing: every error is the caller's. */
export const unguarded: ReadGuard = (_path, read) => read()

/** A file the reader could not read, as the project reports it. */
export interface ReadProblem {
  path: string
  problem: string
  /** When it was first seen failing this way. */
  since: string
}

/** A guard that collects what failed, and forgets a path once it is read again. */
export class ReadProblems {
  readonly #now: () => Date
  readonly #problems = new Map<string, ReadProblem>()

  constructor(now: () => Date) {
    this.#now = now
  }

  readonly guard: ReadGuard = async (path, read, fallback) => {
    try {
      const value = await read()
      this.#problems.delete(path)
      return value
    } catch (error) {
      const problem = readProblemOf(error)
      if (problem === null) throw error
      const seen = this.#problems.get(path)
      this.#problems.set(path, {
        path,
        problem,
        since: seen?.problem === problem ? seen.since : this.#now().toISOString(),
      })
      return fallback(problem)
    }
  }

  /** Every path that failed at its latest read, oldest first. */
  list(): ReadProblem[] {
    return [...this.#problems.values()].sort((a, b) => a.since.localeCompare(b.since) || a.path.localeCompare(b.path))
  }
}
