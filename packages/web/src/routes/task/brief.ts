import { diffLinePairs } from '../../lib/format/diff.ts'
/**
 * A worker's brief in sections, and what changed between two tries' briefs (TSK-5): only the sections
 * that are new, gone or different, each with a line diff. Pure.
 */

export interface BriefSection {
  /** The heading line without its `#`s; "Start" for text before the first heading. */
  title: string
  level: number
  body: string
}

const HEADING = /^(#{1,3})\s+(.*)$/

export function briefSections(text: string): BriefSection[] {
  const sections: BriefSection[] = []
  let current: BriefSection = { title: 'Start', level: 0, body: '' }
  const lines: string[] = []
  const flush = () => {
    current.body = lines.join('\n').trim()
    if (current.body !== '' || current.level > 0) sections.push(current)
    lines.length = 0
  }
  let fence = false
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) fence = !fence
    const heading = fence ? null : HEADING.exec(line)
    if (heading) {
      flush()
      current = { title: (heading[2] as string).trim(), level: (heading[1] as string).length, body: '' }
    } else {
      lines.push(line)
    }
  }
  flush()
  return sections
}

export type LineChange = { kind: 'same' | 'added' | 'removed'; text: string }

export interface SectionChange {
  title: string
  kind: 'added' | 'removed' | 'changed'
  lines: LineChange[]
}

/** The sections of `after` that differ from `before`, matched by title (the nth of a repeated title). */
export function briefChanges(before: string, after: string): SectionChange[] {
  const keyed = (sections: BriefSection[]) => {
    const seen = new Map<string, number>()
    return sections.map((section) => {
      const n = (seen.get(section.title) ?? 0) + 1
      seen.set(section.title, n)
      return { key: `${section.title}\u0000${n}`, section }
    })
  }
  const old = keyed(briefSections(before))
  const fresh = keyed(briefSections(after))
  const oldByKey = new Map(old.map((entry) => [entry.key, entry.section]))
  const freshKeys = new Set(fresh.map((entry) => entry.key))
  const changes: SectionChange[] = []
  for (const { key, section } of fresh) {
    const previous = oldByKey.get(key)
    if (previous === undefined) {
      changes.push({ title: section.title, kind: 'added', lines: lines(section.body, 'added') })
    } else if (previous.body !== section.body) {
      changes.push({ title: section.title, kind: 'changed', lines: diffLines(previous.body, section.body) })
    }
  }
  for (const { key, section } of old) {
    if (!freshKeys.has(key))
      changes.push({ title: section.title, kind: 'removed', lines: lines(section.body, 'removed') })
  }
  return changes
}

function lines(text: string, kind: 'added' | 'removed'): LineChange[] {
  return text.split('\n').map((line) => ({ kind, text: line }))
}

/** Lines that stay before and after a change, as context. */
const CONTEXT = 2

/** Keep two unchanged lines on either side. Adjacent changes share their context. */
export function diffLines(before: string, after: string): LineChange[] {
  const full = diffLinePairs(before.split('\n'), after.split('\n'))
  const result: LineChange[] = []
  let next = 0
  for (const [index, line] of full.entries()) {
    if (line.op === 'same') continue
    const end = Math.min(index + CONTEXT + 1, full.length)
    next = Math.max(next, index - CONTEXT)
    while (next < end) {
      const item = full[next++]
      if (item)
        result.push({ kind: item.op === 'del' ? 'removed' : item.op === 'add' ? 'added' : 'same', text: item.text })
    }
  }
  return result
}
