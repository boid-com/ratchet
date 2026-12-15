/**
 * RS-CMD (lane R): the project's own Ratchet line, which every command the site and ratchet-view's guard give to
 * copy starts with. A bare `ratchet` fails on a machine without one on the PATH, and one there could be another
 * release acting on this run's state: the line names the project's own release (`node <entry>`), then `--repo`, and
 * `--state` when the state directory is not the repository's default. Ratchet takes its global options before the
 * command (`ratchet --repo <dir> unhalt`). Shared so that the server's remedies and the browser's copy lines are
 * one line (lane F wrote it in the server; lane G moved it here for the question cards and Settings).
 */
import type { Project } from './entities/core.ts'

/** Where the project's own Ratchet line goes when it cannot be named (as ratchet-view's guard writes it). */
export const UNKNOWN_RATCHET = "<this project's ratchet>"

export interface RatchetLine {
  /** The program and the leading arguments: `['node', '<entry>', '--repo', '<repo>', ('--state', '<dir>')]`. */
  argv: string[]
  /** The same, quoted for a POSIX shell. */
  line: string
}

/** Where a project's one Ratchet comes from (ruling 41). */
export type RatchetSource = 'schedule' | 'registered' | 'vendored'

export interface ProjectRatchet {
  /**
   * The one Ratchet of the project: its line, its release's capabilities, and every command the server runs for
   * it. Null: none (an observe-only project with no schedule and nothing registered); nothing is run.
   */
  entry: string | null
  source: RatchetSource | null
  /** A registered entry that differs from the schedule's, which acts instead (ruling 41 (4)); else null. */
  unused: string | null
}

/**
 * Ruling 41: one Ratchet per project, the same for the page and the buttons. The entry its schedule runs the cycles
 * with; else the one registered for it; else, only for an operate project with neither, the server's own copy
 * (`vendored`; null where it is not known, as in the browser). An observe-only project with neither has none. The
 * Ratchet that runs a project's cycles is so the only one the server runs its commands with: a newer one never
 * writes into the records of a run an older release cycles.
 */
export function projectRatchet(project: Pick<Project, 'mode' | 'ratchet'>, vendored: string | null): ProjectRatchet {
  const schedule = project.ratchet.schedule ?? null
  const registered = project.ratchet.cli ?? null
  if (schedule !== null) {
    return {
      entry: schedule,
      source: 'schedule',
      unused: registered !== null && registered !== schedule ? registered : null,
    }
  }
  if (registered !== null) return { entry: registered, source: 'registered', unused: null }
  if (project.mode === 'operate' && vendored !== null) return { entry: vendored, source: 'vendored', unused: null }
  return { entry: null, source: null, unused: null }
}

/** One argument as a POSIX shell reads it back unchanged. */
export function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`
}

/** Ratchet's default state directory of a repository (`<repo>/.ratchet`; the registry keeps paths resolved). */
function defaultStateDir(repo: string): string {
  return `${repo.replace(/\/+$/, '')}/.ratchet`
}

/** The project's Ratchet line with its one entry (`projectRatchet`); null when it has none. */
export function ratchetLineOf(project: Pick<Project, 'repo' | 'stateDir'>, entry: string | null): RatchetLine | null {
  if (entry === null) return null
  const state = project.stateDir === defaultStateDir(project.repo) ? [] : ['--state', project.stateDir]
  const argv = ['node', entry, '--repo', project.repo, ...state]
  return { argv, line: argv.map(shellQuote).join(' ') }
}

/**
 * The line to copy commands with: the server's (`RunState.ratchet`, lane F), else the same worked out from the
 * project's record, for a view from before the server sent it. Null when neither names an entry.
 */
export function ratchetLineFor(
  served: RatchetLine | null | undefined,
  project: Pick<Project, 'mode' | 'ratchet' | 'repo' | 'stateDir'> | null,
): RatchetLine | null {
  if (served !== undefined) return served
  // The browser does not know the server's own copy: a project that would use it waits for the served line.
  return project === null ? null : ratchetLineOf(project, projectRatchet(project, null).entry)
}

/**
 * A command written as Ratchet's usage names it (`ratchet <command> …`, as the shared words keep it), to copy for
 * this project: its own line in place of `ratchet`, or `UNKNOWN_RATCHET` when the line cannot be named.
 */
export function withRatchetLine(command: string, line: RatchetLine | null): string {
  return command.replace(/^ratchet(?= |$)/, line?.line ?? UNKNOWN_RATCHET)
}
