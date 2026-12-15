/**
 * Previews of one project in the browser (REV-2): the list for a commit, and short-lived addresses on the
 * preview origin (ruling 19), cached until shortly before they expire and then asked for again.
 */
import {
  type Preview,
  type PreviewAccess,
  PreviewAccessSchema,
  type PreviewExcerpt,
  PreviewExcerptSchema,
  PreviewListSchema,
  type PreviewText,
  PreviewTextSchema,
  parse,
} from '@ratchet-ui/shared'
import { previewReach } from './reach.svelte.ts'

const MARGIN_MS = 60_000

export class PreviewsStore {
  readonly project: string
  readonly #fetch: typeof fetch
  previews = $state.raw<Preview[]>([])
  status = $state<'idle' | 'loading' | 'ready' | 'error'>('idle')
  error = $state<string | null>(null)
  #access = new Map<string, PreviewAccess>()
  #excerpts = new Map<string, Promise<PreviewExcerpt>>()
  #sequence = 0

  constructor(project: string, fetcher: typeof fetch = (input, init) => fetch(input, init)) {
    this.project = project
    this.#fetch = fetcher
  }

  #path(rest: string): string {
    return `/api/projects/${encodeURIComponent(this.project)}${rest}`
  }

  /** Load the previews bound to `commit` and/or `task` (all previews when both are null). */
  async load(commit: string | null, task: string | null = null): Promise<void> {
    // When versions are stepped through quickly, an older answer may arrive last: only the newest counts.
    const sequence = ++this.#sequence
    this.status = 'loading'
    try {
      const query = new URLSearchParams()
      if (commit) query.set('commit', commit)
      if (task) query.set('task', task)
      const response = await this.#fetch(this.#path(`/previews${query.size ? `?${query}` : ''}`))
      if (!response.ok) throw new Error(`the server answered ${response.status}`)
      const list = parse(PreviewListSchema, await response.json())
      if (!list) throw new Error('the server’s answer could not be read (is this page older than the server?)')
      if (sequence !== this.#sequence) return
      this.previews = list.previews
      this.status = 'ready'
      this.error = null
    } catch (error) {
      if (sequence !== this.#sequence) return
      this.status = 'error'
      this.error = `The previews could not be loaded: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  /** A working address for a preview: a cached one while it has a minute left (unless `fresh`), else a new one. */
  async access(id: string, now = Date.now(), fresh = false): Promise<PreviewAccess> {
    const cached = this.#access.get(id)
    if (!fresh && cached && Date.parse(cached.expiresAt) - now > MARGIN_MS) return cached
    const response = await this.#fetch(this.#path(`/previews/${encodeURIComponent(id)}/access`))
    if (!response.ok) throw new Error(`no address for preview ${id} (the server answered ${response.status})`)
    const access = parse(PreviewAccessSchema, await response.json())
    if (!access) throw new Error(`no address for preview ${id} (the server’s answer could not be read)`)
    this.#access.set(id, access)
    previewReach.saw(access.url)
    return access
  }

  /** The first lines of a text preview, masked by the server (SEC-5); read once per preview. */
  excerpt(id: string): Promise<PreviewExcerpt> {
    let excerpt = this.#excerpts.get(id)
    if (!excerpt) {
      excerpt = this.#fetch(this.#path(`/previews/${encodeURIComponent(id)}/excerpt`)).then(async (response) => {
        if (!response.ok) throw new Error(`the server answered ${response.status}`)
        const read = parse(PreviewExcerptSchema, await response.json())
        if (!read) throw new Error('the server’s answer could not be read')
        return read
      })
      // A failure is not kept: the next tile that asks tries again.
      excerpt.catch(() => this.#excerpts.delete(id))
      this.#excerpts.set(id, excerpt)
    }
    return excerpt
  }

  /** What the viewer shows of a text preview: its text, masked by the server (SEC-5). */
  async text(id: string): Promise<PreviewText> {
    const response = await this.#fetch(this.#path(`/previews/${encodeURIComponent(id)}/text`))
    if (!response.ok) throw new Error(`the server answered ${response.status}`)
    const read = parse(PreviewTextSchema, await response.json())
    if (!read) throw new Error('the server’s answer could not be read')
    return read
  }
}
