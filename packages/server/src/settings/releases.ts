/**
 * The three Ratchet releases that touch a project, and where they differ (SET-3; research 02 §7.6):
 *
 * - the schedule's: the entry point in the schedule unit's effective `ExecStart` (the registry reads it);
 * - the one this interface runs commands with: the project's one Ratchet (ruling 41, `ratchetOf`): the schedule's,
 *   else the registered entry point, else the vendored copy;
 * - a registered entry point the schedule's overrides, which is not used (ruling 41 (4));
 * - the worker plugin's: the release whose `ratchet-gate` the sealed DSH overlay loads by absolute path.
 *
 * A release directory is `…/ratchet-releases/<40-hex commit>/`; nothing inside names its commit, so the
 * commit is read from the path. Pure, apart from what the caller reads.
 */
import { join } from 'node:path'
import type { ReleaseMismatch, ReleaseRef } from '@ratchet-ui/shared'

const COMMIT_IN_PATH = /(?:^|\/)([0-9a-f]{40})(?:\/|$)/

/** The original release (`da327fb`): it has none of the flow packages' options (RS-3). */
export const BASELINE_COMMIT = 'da327fb72a2adcbede8506535d95a68c99e79843'

/**
 * Whether the Ratchet that runs the project's cycles is known to lack every option added after the original
 * release: the schedule's release when there is a schedule unit, else the one commands run with. Known only for
 * the original release itself; any other is checked when a change is sent (the commands queue asks it).
 */
export function cyclesLackNewOptions(refs: readonly ReleaseRef[]): boolean {
  const schedule = refs.find((ref) => ref.role === 'schedule')
  const commands = refs.find((ref) => ref.role === 'commands')
  const cycles = schedule?.path ? schedule : commands
  return cycles?.commit === BASELINE_COMMIT
}

/** The commit a release path names, or null. */
export function commitOf(path: string | null): string | null {
  return path === null ? null : (COMMIT_IN_PATH.exec(path)?.[1] ?? null)
}

/** The release directory whose `ratchet-gate` plugin a DSH worker overlay loads, or null when none. */
export function workerPluginPath(overlay: string | null): string | null {
  if (overlay === null) return null
  const match = /["']?(\/[^"'\s]*?)\/ratchet-gate(?:\/[^"'\s]*)?["']?/.exec(overlay)
  return match?.[1] ?? null
}

export interface ReleaseInputs {
  /** The schedule unit's entry point (registry), or null when the project has no schedule unit. */
  schedule: string | null
  /** The entry point this interface runs commands with (the project's one Ratchet); null when it runs none
   *  (observe-only). */
  commands: string | null
  /** A registered entry point that differs from the schedule's and so is not used; null when there is none. */
  unused: string | null
  /** The vendored entry point of this repository. */
  vendored: string
  /** The text of `<state>/dsh/worker.patch.yml`, or null when there is none. */
  overlay: string | null
}

export function releaseRefs(inputs: ReleaseInputs): ReleaseRef[] {
  const ref = (role: ReleaseRef['role'], path: string | null): ReleaseRef => ({
    role,
    path,
    commit: commitOf(path),
    // The worker path is a plugins directory. Compare its sibling CLI with the one bundled here.
    vendored:
      path !== null && (role === 'worker-plugin' ? join(path, 'ratchet/bin/ratchet.mjs') : path) === inputs.vendored,
  })
  return [
    ref('schedule', inputs.schedule),
    ref('commands', inputs.commands),
    ...(inputs.unused === null ? [] : [ref('registered', inputs.unused)]),
    ref('worker-plugin', workerPluginPath(inputs.overlay)),
  ]
}

/** Whether two releases are known to be the same (null: cannot tell). */
function same(a: ReleaseRef, b: ReleaseRef): boolean | null {
  if (a.path === null || b.path === null) return null
  if (a.vendored || b.vendored) return a.vendored && b.vendored
  if (a.commit !== null && b.commit !== null) return a.commit === b.commit
  return null
}

/**
 * The releases that differ from the schedule's: a registered entry the schedule's overrides, and the worker
 * plugin's. Nothing is flagged without a schedule to compare with. Commands run with the schedule's (ruling 41).
 */
export function releaseMismatches(refs: readonly ReleaseRef[]): ReleaseMismatch[] {
  const schedule = refs.find((ref) => ref.role === 'schedule')
  if (schedule === undefined || schedule.path === null) return []
  const out: ReleaseMismatch[] = []
  if (refs.some((ref) => ref.role === 'registered')) out.push('registered')
  const plugin = refs.find((ref) => ref.role === 'worker-plugin')
  if (plugin !== undefined && same(schedule, plugin) === false) out.push('worker-plugin')
  return out
}
