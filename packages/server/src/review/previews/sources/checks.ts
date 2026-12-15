/**
 * Previews from structured checks (ruling 18): the artifacts a check declared and Ratchet preserved by hash
 * beside the try's evidence (`evidence/<task>/<n>/<step>.out.artifacts/<sha256>.<ext>`), named in the step's
 * receipt (`gate.json`, `gate-replay.json`). The receipt's absolute `storedPath` is not trusted: the file is
 * located from the receipt's own directory and its content hash.
 */
import { join } from 'node:path'
import type { Preview } from '@ratchet-ui/shared'
import type { ReadonlyFiles } from '../../../module.ts'
import { mediaOf } from '../media.ts'
import { classOfContext, type PreviewRecord } from '../types.ts'

export interface CheckTask {
  id: string
  /** Set by `ratchet review ack` (`review.ackedAt`). */
  review?: { ackedAt?: unknown } | null
  attempts?: readonly { n: number; outcome?: string | null; commit?: string | null; endedAt?: string | null }[] | null
}

interface StepEvidence {
  context?: unknown
  artifacts?: unknown
}

const HEX64 = /^[0-9a-f]{64}$/
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
const ARCHIVE_DIR = /^[A-Za-z0-9_.-]+\.out\.artifacts$/
const STORED_NAME = /^[0-9a-f]{64}(?:\.[A-Za-z0-9]+)?$/

function stepsOf(receipt: Record<string, unknown>): { name: string; evidence: StepEvidence }[] {
  const steps: { name: string; evidence: StepEvidence }[] = []
  const add = (name: string, step: unknown) => {
    const evidence = (step as { evidence?: unknown } | null)?.evidence
    if (evidence !== null && typeof evidence === 'object') steps.push({ name, evidence: evidence as StepEvidence })
  }
  add('check', receipt.check)
  add('regression', receipt.regression)
  if (Array.isArray(receipt.extraChecks)) {
    for (const extra of receipt.extraChecks) add(`extra ${(extra as { id?: unknown })?.id ?? ''}`.trim(), extra)
  }
  return steps
}

export async function checkPreviews(
  files: ReadonlyFiles,
  stateDir: string,
  tasks: readonly CheckTask[],
): Promise<PreviewRecord[]> {
  const records: PreviewRecord[] = []
  const seen = new Set<string>()
  for (const task of tasks) {
    for (const attempt of task.attempts ?? []) {
      if (!Number.isInteger(attempt.n) || attempt.n < 1) continue
      const dir = join(stateDir, 'evidence', task.id, String(attempt.n))
      for (const name of ['gate.json', 'gate-replay.json']) {
        const text = await files.readText(join(dir, name))
        if (text === null) continue
        let receipt: Record<string, unknown>
        try {
          receipt = JSON.parse(text) as Record<string, unknown>
        } catch {
          continue // an unreadable receipt is skipped, never fatal
        }
        for (const step of stepsOf(receipt)) {
          if (!Array.isArray(step.evidence.artifacts)) continue
          for (const raw of step.evidence.artifacts) {
            const artifact = raw as { path?: unknown; bytes?: unknown; sha256?: unknown; storedPath?: unknown }
            if (typeof artifact.sha256 !== 'string' || !HEX64.test(artifact.sha256)) continue
            if (typeof artifact.bytes !== 'number' || typeof artifact.path !== 'string') continue
            if (typeof artifact.storedPath !== 'string') continue
            const parts = artifact.storedPath.split('/')
            const stored = parts.at(-1) ?? ''
            const archive = parts.at(-2) ?? ''
            if (!ARCHIVE_DIR.test(archive) || !STORED_NAME.test(stored) || !stored.startsWith(artifact.sha256)) continue
            const key = `${task.id}/${attempt.n}/${artifact.sha256}`
            if (seen.has(key)) continue
            seen.add(key)
            const media = mediaOf(artifact.path)
            const accepted =
              attempt.outcome === 'accepted' && typeof attempt.commit === 'string' && COMMIT.test(attempt.commit)
            const preview: Preview = {
              id: `chk-${task.id}-${attempt.n}-${artifact.sha256.slice(0, 16)}`,
              source: 'check',
              kind: media.kind,
              label: `${artifact.path.split('/').at(-1)} (${step.name})`,
              evidence: classOfContext(step.evidence.context),
              commit: accepted ? (attempt.commit as string) : null,
              taskId: task.id,
              attempt: attempt.n,
              name: artifact.path,
              mediaType: media.type,
              bytes: artifact.bytes,
              sha256: artifact.sha256,
              createdAt:
                typeof receipt.endedAt === 'string' ? receipt.endedAt : (attempt.endedAt ?? new Date(0).toISOString()),
              discovery: null,
            }
            records.push({
              preview,
              locator: {
                kind: 'project-file',
                path: join(dir, archive, stored),
                sha256: artifact.sha256,
                bytes: artifact.bytes,
              },
            })
          }
        }
      }
    }
  }
  return records
}
