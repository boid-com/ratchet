/** Evidence classes in words (REV-2, ruling 20): how a preview came about, never blurred. */
import type { EvidenceClass, Preview, PreviewKind } from '@ratchet-ui/shared'
import type { Tone } from '../../lib/ui/tone.ts'

export const EVIDENCE_WORDS: Readonly<Record<EvidenceClass, { label: string; words: string; tone: Tone }>> = {
  check: {
    label: 'Automatic check',
    words: 'Made by an automatic check that ran without a display: proof it ran, not that it looks right.',
    tone: 'mute',
  },
  rendered: {
    label: 'Rendered here',
    words: 'Rendered on this machine by a real renderer or browser.',
    tone: 'wait',
  },
  person: {
    label: 'Seen by a person',
    words: 'A person acknowledged this work with it in view, in this interface or in a product review.',
    tone: 'ok',
  },
}

/** Words for a preview whose source claims nothing: the files of a commit, as they are. */
export const NO_EVIDENCE_WORDS = {
  label: 'Committed files',
  words: 'The files of this version, shown as they are: nothing built, ran or checked them to make this preview.',
  tone: 'mute' as Tone,
}

export const evidenceWords = (evidence: EvidenceClass | null) =>
  evidence === null ? NO_EVIDENCE_WORDS : EVIDENCE_WORDS[evidence]

/**
 * Kinds that are looked at as what they show (a picture, a clip, a page): their label is how they came
 * about. "Rendered here" is said of nothing else (F-FU1): a log a rendering check wrote is still a log.
 */
const SHOWN: ReadonlySet<PreviewKind> = new Set(['image', 'video', 'site'])

const TEXT_NAMES: Readonly<Record<string, string>> = {
  log: 'Log',
  json: 'JSON',
  csv: 'Table (CSV)',
  md: 'Markdown',
  txt: 'Text',
}

/** What a file is, in a word or two, by its kind and name (`godot.log` is a log). */
function fileName(preview: Preview): string {
  const extension = (preview.name ?? '').split('/').at(-1)?.split('.').at(-1)?.toLowerCase() ?? ''
  switch (preview.kind) {
    case 'text':
      return TEXT_NAMES[extension] ?? 'Text'
    case 'audio':
      return 'Sound'
    case 'document':
      return preview.mediaType === 'application/pdf' ? 'PDF' : 'Document'
    case 'build':
      return 'Build to download'
    default:
      return 'File'
  }
}

/** Where a file came from, for one that is not looked at as a picture, a clip or a page. */
function originWords(preview: Preview): string {
  const by =
    preview.source === 'check'
      ? `Written by the automatic check of ${preview.taskId ?? 'a task'}${preview.attempt ? `, try ${preview.attempt}` : ''}, and kept with its evidence.`
      : preview.source === 'recipe'
        ? 'Made by the capture recipe on this machine.'
        : preview.source === 'folder'
          ? 'From a folder registered as a source of previews.'
          : preview.source === 'export'
            ? 'A file of this version, as committed.'
            : 'From a discovery presentation.'
  return preview.evidence === 'person' ? `${by} A person acknowledged this work with it in view.` : by
}

/** The label and words a preview carries on its tile and in the viewer: true of what it is. */
export function previewWords(preview: Preview): { label: string; words: string; tone: Tone } {
  if (SHOWN.has(preview.kind)) return evidenceWords(preview.evidence)
  return { label: fileName(preview), words: originWords(preview), tone: 'mute' }
}
