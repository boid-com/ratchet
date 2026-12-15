import type { Activity, RunRole } from '@ratchet-ui/shared'
import type { RunFacts } from './build.ts'
import type { RunCandidate } from './scan.ts'

/** Activity kinds and the run role each one is. */
const ROLE_OF_ACTIVITY: Record<string, RunRole[]> = {
  worker: ['worker'],
  verify: ['verify', 'testfix-review'],
  coach: ['coach'],
  plan: ['plan', 'testfix'],
  split: ['plan'],
  sizing: ['sizing', 'checkreview'],
  audit: ['audit'],
  manager: ['manager'],
  canary: ['canary'],
}

/**
 * Some activities identify an exact try, others name just a task while
 * a project-level role works on it. A side review has its own record number.
 * Never let the newest unrelated session win just because it has more output.
 */
function affinity(activity: Activity, candidate: RunCandidate) {
  if (activity.taskId === null || candidate.taskId === null) return 1
  if (candidate.taskId !== activity.taskId) return 0
  if (activity.attempt === null || candidate.attempt === activity.attempt) return 3
  return candidate.record !== null ? 2 : 1
}

/** Prefer an open run, then its record number and prompt time. A tie keeps
 * the first candidate in scan order, just as a stable sort would. */
function preferred(a: RunCandidate, b: RunCandidate) {
  if ((a.result === null) !== (b.result === null)) return a.result === null
  if ((a.record ?? 0) !== (b.record ?? 0)) return (a.record ?? 0) > (b.record ?? 0)
  return (a.prompt?.mtimeMs ?? 0) > (b.prompt?.mtimeMs ?? 0)
}

/** Select a live activity's transcript without sorting or copying its history. */
export function runningCandidates(facts: Pick<RunFacts, 'activities' | 'candidates'>): Set<RunCandidate> {
  const running = new Set<RunCandidate>()
  for (const activity of facts.activities) {
    const roles = ROLE_OF_ACTIVITY[activity.kind]
    if (!roles) continue
    let best: RunCandidate | undefined
    let rank = 0
    for (const candidate of facts.candidates) {
      if (!roles.includes(candidate.role)) continue
      const next = affinity(activity, candidate)
      if (next === 0 || next < rank) continue
      if (!best || next > rank || preferred(candidate, best)) {
        best = candidate
        rank = next
      }
    }
    if (best && (activity.kind === 'worker' || rank > 1 || best.result === null)) running.add(best)
  }
  return running
}
