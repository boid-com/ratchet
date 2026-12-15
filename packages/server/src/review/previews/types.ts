/** A preview as the server holds it: the wire entity plus where its bytes are (never sent to the browser). */
import type { EvidenceClass, Preview } from '@ratchet-ui/shared'

export type Locator =
  /** A file under the project's state directory, read through the read-only file layer and checked against its hash. */
  | { kind: 'project-file'; path: string; sha256: string; bytes: number }
  /** A file outside every project (a registered folder, a capture), read without writing. */
  | { kind: 'file'; path: string }
  /** A path of a commit, exported into this server's previews cache when first opened. */
  | { kind: 'export'; commit: string; root: string }

export interface PreviewRecord {
  preview: Preview
  locator: Locator
}

/** Renderers that draw on real hardware or in a real browser window (`hardware-amd`, `opengl`, `firefox`…). */
const REAL_RENDERER =
  /^(hardware(-[a-z0-9]+)*|gpu(-[a-z0-9]+)*|opengl|gles\d*|vulkan|metal|d3d\d*|chromium|chrome|firefox|webkit|safari)$/i
/** Words that make any renderer a stand-in, whatever else it says (`headless-chromium`, `software (no display)`). */
const STAND_IN = /headless|offscreen|software|llvmpipe|swiftshader|swrast|dummy|no display|xvfb|virtual|null|none|off$/i

/**
 * The evidence class of a check's output (ruling 20, PRODUCT §7 item 8): `rendered` only when its receipt
 * names a renderer known to draw for real; anything else, unknown strings included, is `check`.
 */
export function classOfContext(context: unknown): EvidenceClass {
  const renderer = (context as { renderer?: unknown } | null)?.renderer
  if (typeof renderer !== 'string') return 'check'
  const name = renderer.trim()
  return REAL_RENDERER.test(name) && !STAND_IN.test(name) ? 'rendered' : 'check'
}

/**
 * A person acknowledged the work a preview shows (ruling 20): previews of an acknowledged task that existed
 * when it was acknowledged become `person`. A site export claims nothing and stays so.
 */
export function withAcknowledgements(
  records: readonly PreviewRecord[],
  ackedAt: ReadonlyMap<string, string>,
): PreviewRecord[] {
  return records.map((record) => {
    const { preview } = record
    const at = preview.taskId ? ackedAt.get(preview.taskId) : undefined
    if (at === undefined || preview.evidence === null || preview.evidence === 'person' || preview.createdAt > at)
      return record
    return { ...record, preview: { ...preview, evidence: 'person' } }
  })
}
