/** Preview listings and access descriptors. */
import * as v from 'valibot'
import { CommitIdSchema, Count, TimeSchema, TryNumber } from './review-common.ts'

// ---------------------------------------------------------------------------------------------------------
// Previews (REV-2, REV-3, rulings 18–20).
// ---------------------------------------------------------------------------------------------------------
export const PreviewKindSchema = v.picklist(['image', 'video', 'audio', 'document', 'text', 'build', 'site', 'other'])

export type PreviewKind = v.InferOutput<typeof PreviewKindSchema>

/** Where a preview came from (ruling 18). */
export const PreviewSourceSchema = v.picklist(['discovery', 'check', 'folder', 'export', 'recipe'])

export type PreviewSource = v.InferOutput<typeof PreviewSourceSchema>

/**
 * How it was verified (ruling 20): `check` produced by an automatic check with no display; `rendered`
 * produced on this machine by a real renderer or browser; `person` a person acknowledged it here or in a
 * discovery review.
 */
export const EvidenceClassSchema = v.picklist(['check', 'rendered', 'person'])

export type EvidenceClass = v.InferOutput<typeof EvidenceClassSchema>

export const PreviewSchema = v.object({
  /** Stable id: derived from source, binding and content hash. */
  id: v.string(),
  source: PreviewSourceSchema,
  kind: PreviewKindSchema,
  label: v.string(),
  /**
   * How it was verified. Null when its source makes no claim: the files of a commit shown as they are (a site
   * export), which nothing built, ran or looked at.
   */
  evidence: v.nullable(EvidenceClassSchema),
  /** The commit it shows. Null when it is bound only to a try whose candidate never joined the branch. */
  commit: v.nullable(CommitIdSchema),
  taskId: v.nullable(v.string()),
  attempt: v.nullable(TryNumber),
  /** The file's original name where one is known (`test-output/m00-desktop/before.png`). */
  name: v.nullable(v.string()),
  mediaType: v.string(),
  bytes: v.nullable(Count),
  /** Content hash of the bytes served; null for an exported site (a directory). */
  sha256: v.nullable(v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/))),
  createdAt: TimeSchema,
  /** For `discovery`: the element and presentation hash. */
  discovery: v.nullable(v.object({ element: v.string(), presentation: v.string() })),
})

export type Preview = v.InferOutput<typeof PreviewSchema>

/** `GET /api/projects/:p/previews[?commit=]`. */
export const PreviewListSchema = v.object({ previews: v.array(PreviewSchema) })

export type PreviewList = v.InferOutput<typeof PreviewListSchema>

/**
 * An external folder the user registered as a preview source (ARCHITECTURE §15): files found under `path`
 * whose relative path matches `pattern`. Pattern segments are literal names, `*`, `{commit}` (a full or
 * abbreviated commit id that binds the file to that commit), `{task}` and `{try}`. A folder may instead bind
 * every file to one task and try (`task`, `attempt`). How the files were made is stated by the user (`evidence`).
 */
export const PreviewFolderSchema = v.object({
  id: v.string(),
  path: v.string(),
  pattern: v.string(),
  label: v.string(),
  evidence: v.picklist(['check', 'rendered']),
  task: v.nullable(v.string()),
  attempt: v.nullable(TryNumber),
  createdAt: TimeSchema,
})

export type PreviewFolder = v.InferOutput<typeof PreviewFolderSchema>

/** `POST /api/projects/:p/previews/folders`. */
export const PreviewFolderCreateSchema = v.strictObject({
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(1024), v.startsWith('/', 'must be an absolute path')),
  pattern: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  label: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200)),
  evidence: v.picklist(['check', 'rendered']),
  task: v.optional(v.nullable(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,64}$/)))),
  attempt: v.optional(v.nullable(TryNumber)),
})

export type PreviewFolderCreate = v.InferOutput<typeof PreviewFolderCreateSchema>

/** `GET /api/projects/:p/previews/folders`. */
export const PreviewFolderListSchema = v.object({ folders: v.array(PreviewFolderSchema) })

export type PreviewFolderList = v.InferOutput<typeof PreviewFolderListSchema>

/**
 * `GET /api/projects/:p/previews/:id/excerpt`: the first lines of a text preview (a log, a JSON or text file)
 * for its tile, bounded and masked (SEC-5). `more`: the file goes on after them.
 */
export const PreviewExcerptSchema = v.object({
  previewId: v.string(),
  lines: v.array(v.string()),
  more: v.boolean(),
})

export type PreviewExcerpt = v.InferOutput<typeof PreviewExcerptSchema>

/**
 * `GET /api/projects/:p/previews/:id/text`: what the viewer shows of a text preview, masked like every other
 * text (SEC-5), whole lines of its first 512 KB. `bytes` is the size of the file as written, `shownBytes`
 * how much of it `text` covers; the file as written is a separate download from the preview origin.
 */
export const PreviewTextSchema = v.object({
  previewId: v.string(),
  text: v.string(),
  bytes: v.number(),
  shownBytes: v.number(),
})

export type PreviewText = v.InferOutput<typeof PreviewTextSchema>

/** A short-lived signed address on the preview origin (ruling 19). */
export const PreviewAccessSchema = v.object({
  previewId: v.string(),
  url: v.pipe(v.string(), v.url()),
  expiresAt: TimeSchema,
})

export type PreviewAccess = v.InferOutput<typeof PreviewAccessSchema>
