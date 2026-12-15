/**
 * Previews from discovery presentations (ruling 18): the artifacts a `discovery present` preserved under
 * `discovery-artifacts/<presentation>/<sha256>.<ext>`, recorded in `discovery.json` → `reviews`. An element
 * the client accepted is `person` evidence; otherwise the producer's receipt decides, as for checks.
 */
import { join } from 'node:path'
import type { Preview } from '@ratchet-ui/shared'
import { mediaOf } from '../media.ts'
import { classOfContext, type PreviewRecord } from '../types.ts'

const HEX64 = /^[0-9a-f]{64}$/
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
const STORED = /^discovery-artifacts\/[A-Za-z0-9-]+\/[0-9a-f]{64}\.[A-Za-z0-9]+$/

export function discoveryPreviews(stateDir: string, record: unknown): PreviewRecord[] {
  const reviews = (record as { reviews?: unknown } | null)?.reviews
  if (reviews === null || typeof reviews !== 'object') return []
  const records: PreviewRecord[] = []
  for (const [element, raw] of Object.entries(reviews as Record<string, unknown>)) {
    const review = raw as {
      presentation?: unknown
      commit?: unknown
      at?: unknown
      decision?: unknown
      acceptedBy?: unknown
      artifacts?: unknown
      producer?: { evidence?: { context?: unknown } } | null
    }
    if (typeof review.presentation !== 'string' || !HEX64.test(review.presentation) || !Array.isArray(review.artifacts))
      continue
    const byPerson = review.decision === 'accepted' && review.acceptedBy === 'client'
    const evidence = byPerson ? 'person' : classOfContext(review.producer?.evidence?.context)
    for (const a of review.artifacts) {
      const artifact = a as { label?: unknown; kind?: unknown; stored?: unknown; sha256?: unknown; bytes?: unknown }
      if (typeof artifact.stored !== 'string' || !STORED.test(artifact.stored)) continue
      if (typeof artifact.sha256 !== 'string' || !HEX64.test(artifact.sha256) || typeof artifact.bytes !== 'number')
        continue
      const media = mediaOf(artifact.stored)
      const preview: Preview = {
        id: `dsc-${review.presentation.slice(0, 12)}-${artifact.sha256.slice(0, 16)}`,
        source: 'discovery',
        kind: artifact.kind === 'build' ? 'build' : media.kind,
        label: typeof artifact.label === 'string' && artifact.label.trim() ? artifact.label : element,
        evidence,
        commit: typeof review.commit === 'string' && COMMIT.test(review.commit) ? review.commit : null,
        taskId: null,
        attempt: null,
        name: null,
        mediaType: media.type,
        bytes: artifact.bytes,
        sha256: artifact.sha256,
        createdAt: typeof review.at === 'string' ? review.at : new Date(0).toISOString(),
        discovery: { element, presentation: review.presentation },
      }
      records.push({
        preview,
        locator: {
          kind: 'project-file',
          path: join(stateDir, artifact.stored),
          sha256: artifact.sha256,
          bytes: artifact.bytes,
        },
      })
    }
  }
  return records
}
