import type { ReadonlyFiles } from '../module.ts'
import { RECORD_DIRS, RECORD_NUMBER, type RecordDirKind, type StateLayout } from '../ratchet/paths.ts'
import { readProblemOf } from '../ratchet/read/problems.ts'
import { recordNames } from '../ratchet/read/project.ts'

type Reader = Pick<ReadonlyFiles, 'list' | 'stat'>

/**
 * Watch events are hints. Periodic reconciliation compares the current files
 * with their signatures from immediately before the last read. A write racing
 * that read is therefore visible on the next pass, even without another event.
 */
export class StateSignatures {
  readonly #files: Reader
  readonly #single: Set<string>
  readonly #directories: Map<string, RegExp>
  readonly #trackChildren: Set<string>
  readonly #values = new Map<string, string>()

  constructor(files: Reader, layout: StateLayout) {
    this.#files = files
    this.#single = new Set([
      layout.config,
      layout.state,
      layout.lock,
      layout.activity,
      layout.pause,
      layout.halt,
      layout.notes,
      layout.decisions,
      layout.lessons,
      layout.discovery,
      layout.goalLock,
      layout.checkpoint,
      layout.integrity,
    ])
    this.#trackChildren = new Set([layout.tasksDir, layout.escalationsDir, layout.waitingDir])
    this.#directories = new Map([
      [layout.tasksDir, /\.json$/],
      [layout.escalationsDir, /\.json$/],
      [layout.waitingDir, /^\d+\.json$/],
      [layout.requestsDir, /\.json$/],
    ])
    for (const kind of Object.keys(RECORD_DIRS) as RecordDirKind[])
      this.#directories.set(layout.recordsDir(kind), RECORD_NUMBER)
  }

  #track(path: string): boolean {
    return (
      this.#single.has(path) ||
      this.#directories.has(path) ||
      this.#trackChildren.has(path.slice(0, path.lastIndexOf('/')))
    )
  }

  async #read(path: string): Promise<{ signature: string; names?: string[] }> {
    const pattern = this.#directories.get(path)
    try {
      if (pattern) {
        const names = await recordNames(this.#files, path, pattern)
        return { signature: names.join('\n'), names }
      }
      const info = await this.#files.stat(path)
      return { signature: info === null ? 'absent' : `${info.ino}:${info.size}:${info.mtimeMs}` }
    } catch (error) {
      const problem = readProblemOf(error)
      if (problem === null) throw error
      return { signature: `unreadable:${problem}` }
    }
  }

  /** A directory we cannot list may still have readable children. */
  #known(dir: string): string[] {
    const prefix = `${dir}/`
    return [...this.#values.keys()]
      .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
      .map((p) => p.slice(prefix.length))
  }

  async changed(paths?: ReadonlySet<string>): Promise<Set<string>> {
    const changed = new Set<string>()
    const observed = new Map<string, string>()
    const record = async (path: string) => {
      const { signature, names } = await this.#read(path)
      if (this.#values.get(path) !== signature) changed.add(path)
      observed.set(path, signature)
      return names
    }
    if (paths) {
      await Promise.all([...paths].filter((p) => this.#track(p)).map(record))
    } else {
      // One listing per directory supplies both its own fingerprint and
      // the files to stat. Do not rescan the whole plan for each task.
      const children = async (dir: string) => {
        const names = await record(dir)
        if (!this.#trackChildren.has(dir)) return
        await Promise.all((names ?? this.#known(dir)).map((name) => record(`${dir}/${name}`)))
      }
      await Promise.all([...[...this.#single].map(record), ...[...this.#directories.keys()].map(children)])
      // A complete pass replaces the old snapshot. Partial events never evict
      // unrelated records, and a failed read never publishes half a snapshot.
      this.#values.clear()
    }
    for (const [path, signature] of observed) this.#values.set(path, signature)
    return changed
  }
}
