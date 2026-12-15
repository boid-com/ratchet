/**
 * The previews index of one project (ruling 18): every preview from the four sources, by id, with where
 * its bytes are. Rebuilt with the review state; cheap on repeat (receipts are re-read only for tasks that
 * changed, site roots and commit ids are cached forever: commits never change).
 */
import type { IntegrationEntry, PreviewFolder } from '@ratchet-ui/shared'
import type { ReadonlyGit } from '../../git/readonly.ts'
import type { ProjectContext } from '../../module.ts'
import type { CaptureRunner } from './capture.ts'
import { type CheckTask, checkPreviews } from './sources/checks.ts'
import { discoveryPreviews } from './sources/discovery.ts'
import { exportPreviews, materialise } from './sources/exports.ts'
import { type FolderRegistry, folderPreviews } from './sources/folders.ts'
import { type PreviewRecord, withAcknowledgements } from './types.ts'

export interface PreviewInputs {
  tasks: readonly (CheckTask & { updatedAt?: string | null })[]
  /** `discovery.json` as read (its `reviews`). */
  discovery: unknown
  entries: readonly IntegrationEntry[]
}

export interface PreviewIndex {
  refresh(inputs: PreviewInputs): Promise<void>
  list(): readonly PreviewRecord[]
  get(id: string): PreviewRecord | undefined
  /** Previews bound to each commit (for the timeline). */
  counts(): Map<string, number>
  /** The exported site directory of an `export` preview. */
  siteDir(record: PreviewRecord): Promise<string>
  readonly folders: FolderRegistry
  /** The project's capture recipe and its runs (lane F, E8); null without a previews cache. */
  readonly captures: CaptureRunner | null
}

const FULL = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

/** Registered folders are walked at most this often while nothing about them changed. */
const FOLDER_WALK_MS = 10_000
/** A `{commit}` git did not know is not asked about again for this long. */
const MISS_MS = 60_000

export function createPreviewIndex(options: {
  context: ProjectContext
  git: ReadonlyGit | null
  cacheDir: string
  folders: FolderRegistry
  /** Milliseconds since some epoch; tests pass their own clock. */
  clock?: () => number
  captures?: CaptureRunner | null
}): PreviewIndex {
  const { context, git, cacheDir, folders } = options
  const clock = options.clock ?? Date.now
  const captures = options.captures ?? null
  const byTask = new Map<string, { stamp: string; records: PreviewRecord[] }>()
  const siteRoots = new Map<string, string | null>()
  const commits = new Map<string, string | null>()
  /** Names git did not know, until when they are not asked about again. */
  const misses = new Map<string, number>()
  let walked = { key: '', at: Number.NEGATIVE_INFINITY, records: [] as PreviewRecord[] }
  let records: PreviewRecord[] = []
  let byId = new Map<string, PreviewRecord>()

  /** Commits the timeline knows: a folder's `{commit}` binds to one of them even when git cannot be read. */
  let known: readonly string[] = []

  async function resolveCommit(id: string): Promise<string | null> {
    if (commits.has(id)) return commits.get(id) ?? null
    let full: string | null = null
    if (git && (misses.get(id) ?? 0) <= clock()) {
      try {
        const out = (await git.text('rev-parse', ['--verify', '--quiet', `${id}^{commit}`])).trim()
        full = FULL.test(out) ? out : null
      } catch {
        full = null
      }
      if (full === null) misses.set(id, clock() + MISS_MS)
      else misses.delete(id)
    }
    if (full === null) {
      const matches = known.filter((commit) => commit.startsWith(id))
      full = matches.length === 1 ? (matches[0] as string) : null
    }
    // Only a found commit is remembered: one that appears later is looked up again.
    if (full !== null) commits.set(id, full)
    return full
  }

  return {
    folders,
    captures,
    async refresh(inputs) {
      known = inputs.entries.map((e) => e.to)
      // A new move of the branch gets its capture queued (it runs beside everything, blocking nothing).
      captures?.consider(inputs.entries)
      const fromChecks: PreviewRecord[] = []
      const live = new Set<string>()
      for (const task of inputs.tasks) {
        live.add(task.id)
        const stamp = `${task.updatedAt ?? ''}:${(task.attempts ?? []).length}`
        let cached = byTask.get(task.id)
        if (!cached || cached.stamp !== stamp) {
          cached = { stamp, records: await checkPreviews(context.files, context.project.stateDir, [task]) }
          byTask.set(task.id, cached)
        }
        fromChecks.push(...cached.records)
      }
      for (const id of byTask.keys()) if (!live.has(id)) byTask.delete(id)
      // A walk reads every registered folder: done again only when the folders or the branch changed, or
      // after a while (files appear in them without any change Ratchet records).
      const registered = folders.list() as PreviewFolder[]
      const key = `${JSON.stringify(registered)}|${known.at(-1) ?? ''}`
      if (key !== walked.key || clock() - walked.at >= FOLDER_WALK_MS) {
        const found: PreviewRecord[] = []
        for (const folder of registered) found.push(...(await folderPreviews(folder, resolveCommit)))
        walked = { key, at: clock(), records: found }
      }
      const fromFolders = walked.records
      const ackedAt = new Map<string, string>()
      for (const task of inputs.tasks) {
        const at = task.review?.ackedAt
        if (typeof at === 'string') ackedAt.set(task.id, at)
      }
      records = withAcknowledgements(
        [
          ...fromChecks,
          ...discoveryPreviews(context.project.stateDir, inputs.discovery),
          ...fromFolders,
          ...(git ? await exportPreviews(git, inputs.entries, siteRoots) : []),
          ...(captures?.records() ?? []),
        ],
        ackedAt,
      )
      byId = new Map(records.map((r) => [r.preview.id, r]))
    },
    list: () => records,
    get: (id) => byId.get(id),
    counts() {
      const counts = new Map<string, number>()
      for (const r of records)
        if (r.preview.commit) counts.set(r.preview.commit, (counts.get(r.preview.commit) ?? 0) + 1)
      return counts
    },
    async siteDir(record) {
      if (record.locator.kind !== 'export' || !git) throw new Error('not a site export')
      return materialise(git, cacheDir, record.locator.commit, record.locator.root)
    },
  }
}
