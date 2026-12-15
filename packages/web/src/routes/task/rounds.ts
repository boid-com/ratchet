/**
 * The round of each reviewer-added check (TSK-6): the try whose review added it. Only tries the journal says
 * were reviewed are asked, and their review is read only where the try's files list it, so a try without
 * a review, or whose records are gone, costs no failed request (task-page-requests-missing-verify-json).
 */
import { type JournalEvent, JournalPageSchema } from '@ratchet-ui/shared'
import { api } from '../../lib/live/api.ts'
import { fetchEvidenceJson, fetchEvidenceList } from './evidence.ts'
import { readVerdict } from './result.ts'

/** The tries of a task whose review ran (`verify.result` in the journal). */
async function reviewedTries(project: string, task: string, signal: AbortSignal): Promise<Set<number>> {
  const tries = new Set<number>()
  let after: number | null = 0
  while (after !== null) {
    const page: { events: JournalEvent[]; next: number | null } = await api.get(
      `/api/projects/${encodeURIComponent(project)}/journal?after=${after}&limit=1000&type=verify.result&task=${encodeURIComponent(task)}`,
      JournalPageSchema,
      signal,
    )
    for (const event of page.events) if (typeof event.attempt === 'number') tries.add(event.attempt)
    after = page.next
  }
  return tries
}

/** Check id → the try whose review added it, for the finished tries given. */
export async function checkRounds(
  project: string,
  task: string,
  finished: readonly number[],
  signal: AbortSignal,
): Promise<Map<string, number>> {
  const reviewed = await reviewedTries(project, task, signal)
  const answers = await Promise.all(
    finished
      .filter((n) => reviewed.has(n))
      .map(async (n) => {
        const listing = await fetchEvidenceList(project, task, n, signal)
        if (listing.names?.includes('verify.json') !== true) return { n, verdict: null }
        return { n, verdict: readVerdict(await fetchEvidenceJson(project, task, n, 'verify.json', signal)) }
      }),
  )
  const rounds = new Map<string, number>()
  for (const { n, verdict } of answers.sort((a, b) => a.n - b.n)) {
    for (const id of [...(verdict?.extraChecks ?? []), ...(verdict?.counterexamples.map((c) => c.checkId) ?? [])]) {
      if (id !== null && !rounds.has(id)) rounds.set(id, n)
    }
  }
  return rounds
}
