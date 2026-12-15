/** Load one evidence file of a try, or the try's listing, while a component shows it; follows changes. */
import type { EvidenceFile } from '@ratchet-ui/shared'
import { ApiError, errorWords } from '../../lib/live/api.ts'
import { fetchEvidence, fetchEvidenceList } from './evidence.ts'

export interface Loaded {
  readonly file: EvidenceFile | null
  readonly loading: boolean
  /** The file does not exist in this try. */
  readonly missing: boolean
  readonly problem: string | null
  /** Read it again (after a failure). */
  retry(): void
}

export function useEvidence(
  project: () => string,
  task: () => string,
  attempt: () => number | null,
  name: () => string | null,
): Loaded {
  let file = $state.raw<EvidenceFile | null>(null)
  let loading = $state(false)
  let missing = $state(false)
  let problem = $state<string | null>(null)
  let attempts = $state(0)
  // Derived first, so a new task snapshot with the same try and name does not read the file again.
  const n = $derived(attempt())
  const fileName = $derived(name())
  const p = $derived(project())
  const t = $derived(task())
  $effect(() => {
    void attempts
    file = null
    missing = false
    problem = null
    if (n === null || fileName === null) return
    loading = true
    const controller = new AbortController()
    fetchEvidence(p, t, n, fileName, controller.signal)
      .then((answer) => {
        file = answer
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') return
        if (error instanceof ApiError && error.status === 404) missing = true
        else problem = errorWords(error)
      })
      .finally(() => {
        loading = false
      })
    return () => controller.abort()
  })
  return {
    get file() {
      return file
    },
    get loading() {
      return loading
    },
    get missing() {
      return missing
    },
    get problem() {
      return problem
    },
    retry() {
      attempts++
    },
  }
}

export interface Listing {
  /** The names in the try's evidence directory; null while reading, after a failure, or when it is not there. */
  readonly names: readonly string[] | null
  readonly state: 'reading' | 'listed' | 'gone' | 'problem'
  readonly problem: string | null
  retry(): void
}

/** The files of a try's evidence directory (the task snapshot's list can lag behind or be empty at first). */
export function useEvidenceList(project: () => string, task: () => string, attempt: () => number | null): Listing {
  let names = $state.raw<readonly string[] | null>(null)
  let state = $state<Listing['state']>('reading')
  let problem = $state<string | null>(null)
  let attempts = $state(0)
  const n = $derived(attempt())
  const p = $derived(project())
  const t = $derived(task())
  $effect(() => {
    void attempts
    names = null
    problem = null
    state = 'reading'
    if (n === null) return
    const controller = new AbortController()
    fetchEvidenceList(p, t, n, controller.signal)
      .then((answer) => {
        names = answer.names
        state = answer.names === null ? 'gone' : 'listed'
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') return
        problem = errorWords(error)
        state = 'problem'
      })
    return () => controller.abort()
  })
  return {
    get names() {
      return names
    },
    get state() {
      return state
    },
    get problem() {
      return problem
    },
    retry() {
      attempts++
    },
  }
}
