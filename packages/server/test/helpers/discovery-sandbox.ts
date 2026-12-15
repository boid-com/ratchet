/**
 * A discovery project on a sandbox, by hand (what the discovery agent and the owner would do): answers, a
 * plan of one element, its approval, and a preview of the element presented for the owner's review on the
 * starting point. Only the sandbox's own Ratchet CLI writes state.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Sandbox } from '../../../../tools/sandbox/index.ts'

export interface Presented {
  /** The presentation's hash (`discovery show`'s `presentation`). */
  presentation: string
  /** The commit the preview was made on: the starting point, which has no timeline entry. */
  commit: string
}

export function presentForReview(s: Sandbox): Presented {
  const cli = (args: string[]) => {
    const result = s.ratchet(args)
    if (result.code !== 0) throw new Error(`${args.join(' ')}: ${result.stderr}`)
  }
  type View = { revision: string | null; questions: { id: string }[]; elements: { presentation: string | null }[] }
  const view = () => s.json<View>(['discovery', 'show'])
  // This fixture deliberately exercises the optional client-review workflow.
  cli(['config', 'set', 'authorization.mode', 'human'])
  cli(['discovery', 'start'])
  // A requirement's source must quote the brief or an answer exactly.
  for (const q of view().questions) cli(['discovery', 'answer', q.id, 'Small text files appear.'])
  const draft = {
    finalReview: 'files',
    summary: 'One element: the text files.',
    requirements: [
      { id: 'files', source: 'Small text files appear.', disposition: 'required', acceptance: ['A file per task'] },
    ],
    elements: [
      {
        id: 'files',
        title: 'Text files',
        outcome: 'Text files',
        isolation: 'A listing of src/ alone.',
        requirements: ['files'],
        dependsOn: [],
        scope: ['src/**'],
        criteria: ['Each task has its file'],
        reviewSteps: ['Open the listing.'],
        checks: [],
        required: true,
      },
    ],
  }
  const scratch = mkdtempSync(join(tmpdir(), 'ratchet-ui-discovery-'))
  try {
    writeFileSync(join(scratch, 'draft.json'), JSON.stringify({ draft, questions: [] }))
    cli(['discovery', 'import', join(scratch, 'draft.json')])
    cli(['discovery', 'approve', '--revision', view().revision as string, '--confirm', 'I approve this plan.'])
    writeFileSync(join(scratch, 'listing.txt'), 'src/A.txt\n')
    const commit = s.json<{ integration: string }>(['status']).integration
    const artifacts = [{ path: join(scratch, 'listing.txt'), label: 'Listing of src/', kind: 'document' }]
    writeFileSync(join(scratch, 'preview.json'), JSON.stringify({ commit, artifacts }))
    cli(['discovery', 'present', 'files', '--file', join(scratch, 'preview.json')])
    return { presentation: view().elements[0]?.presentation as string, commit }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
