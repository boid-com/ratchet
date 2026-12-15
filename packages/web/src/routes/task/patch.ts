/** A unified diff (`git diff` output, Ratchet's `diff.patch`) as files and hunks, for reading (TSK-4). Pure. */

export interface PatchLine {
  kind: 'context' | 'added' | 'removed' | 'note'
  text: string
  /** Line numbers in the old and new file, when the line has one. */
  old: number | null
  new: number | null
}

export interface PatchFile {
  /** The path after the change (before it, for a deleted file). */
  path: string
  status: 'added' | 'deleted' | 'modified' | 'renamed' | 'binary'
  added: number
  removed: number
  hunks: { header: string; lines: PatchLine[] }[]
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/

export function parsePatch(text: string): PatchFile[] {
  const files: PatchFile[] = []
  let file: PatchFile | null = null
  let hunk: PatchFile['hunks'][number] | null = null
  let oldLine = 0
  let newLine = 0
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.*) b\/(.*)$/.exec(line)
      file = { path: match?.[2] ?? line.slice(11), status: 'modified', added: 0, removed: 0, hunks: [] }
      files.push(file)
      hunk = null
      continue
    }
    if (file === null) continue
    if (hunk === null) {
      if (line.startsWith('new file mode')) file.status = 'added'
      else if (line.startsWith('deleted file mode')) file.status = 'deleted'
      else if (line.startsWith('rename to ')) {
        file.status = 'renamed'
        file.path = line.slice('rename to '.length)
      } else if (line.startsWith('Binary files')) file.status = 'binary'
    }
    const header = HUNK.exec(line)
    if (header) {
      oldLine = Number(header[1])
      newLine = Number(header[2])
      hunk = { header: line, lines: [] }
      file.hunks.push(hunk)
      continue
    }
    if (hunk === null) continue
    if (line.startsWith('+')) {
      hunk.lines.push({ kind: 'added', text: line.slice(1), old: null, new: newLine++ })
      file.added++
    } else if (line.startsWith('-')) {
      hunk.lines.push({ kind: 'removed', text: line.slice(1), old: oldLine++, new: null })
      file.removed++
    } else if (line.startsWith(' ')) {
      hunk.lines.push({ kind: 'context', text: line.slice(1), old: oldLine++, new: newLine++ })
    } else if (line.startsWith('\\')) {
      hunk.lines.push({ kind: 'note', text: line.slice(2), old: null, new: null })
    }
  }
  return files
}
