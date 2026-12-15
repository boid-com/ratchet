/** Evidence files of a try, over REST (`GET …/tasks/:task/attempts/:n/files/:name`). */
import { type EvidenceFile, EvidenceFileSchema, type EvidenceList, EvidenceListSchema } from '@ratchet-ui/shared'
import { api } from '../../lib/live/api.ts'

export function evidenceUrl(project: string, task: string, attempt: number, name: string, from = 0): string {
  const base = `/api/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(task)}/attempts/${attempt}/files/${encodeURIComponent(name)}`
  return from > 0 ? `${base}?from=${from}` : base
}

export function fetchEvidence(
  project: string,
  task: string,
  attempt: number,
  name: string,
  signal?: AbortSignal,
  from = 0,
): Promise<EvidenceFile> {
  return api.get(evidenceUrl(project, task, attempt, name, from), EvidenceFileSchema, signal)
}

export function fetchEvidenceList(
  project: string,
  task: string,
  attempt: number,
  signal?: AbortSignal,
): Promise<EvidenceList> {
  const url = `/api/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(task)}/attempts/${attempt}/files`
  return api.get(url, EvidenceListSchema, signal)
}

/** An evidence file parsed as JSON, or null when it is missing or not JSON. */
export async function fetchEvidenceJson(
  project: string,
  task: string,
  attempt: number,
  name: string,
  signal?: AbortSignal,
): Promise<unknown | null> {
  try {
    return JSON.parse((await fetchEvidence(project, task, attempt, name, signal)).text) as unknown
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    return null
  }
}
