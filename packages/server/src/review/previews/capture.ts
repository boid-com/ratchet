/**
 * Capture recipes (PRODUCT REV-10, ARCHITECTURE §15, RULINGS 18; lane F, E8). A project in operate mode may
 * have one recipe: a shell command run on an exported copy of each commit the finished-work branch moves to
 * (after the recipe was saved), inside this server's previews cache. The files it writes to `$CAPTURE_OUT`
 * become `rendered` previews of that commit.
 *
 * Safety: the copy is made with read-only `git archive` into our own cache (RULINGS 4), never in the
 * project; the command runs there with a time limit and a minimal environment (no tokens, no project
 * paths), as its own process group, killed whole when the limit passes; it is given a screenshot tool that
 * opens local files only. Runs are one at a time per project and never block anything: a failure is
 * recorded on its commit and shown on the timeline entry.
 *
 * Layout under `<cache>/captures/`: `recipe.json`; per commit `<commit>/run.json`, `<commit>/out/…` (kept),
 * `<commit>/work/` (the export; removed after the run).
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type CaptureBrief,
  type CaptureRecipe,
  CaptureRecipeSchema,
  type CaptureRecipeUpdate,
  type CaptureRun,
  CaptureRunSchema,
  type IntegrationEntry,
  type Preview,
  parse,
} from '@ratchet-ui/shared'
import type { ReadonlyGit } from '../../git/readonly.ts'
import { redactText } from '../../redact.ts'
import { mediaOf } from './media.ts'
import type { PreviewRecord } from './types.ts'

/** The screenshot tool recipes may call (`$RATCHET_UI_SCREENSHOT`). */
export const SCREENSHOT_TOOL = resolve(
  fileURLToPath(new URL('../../../../../tools/capture/screenshot.mjs', import.meta.url)),
)

export const DEFAULT_TIMEOUT_SEC = 120
const MAX_FILES = 20
const MAX_FILE_BYTES = 32 * 1024 * 1024
const OUTPUT_TAIL = 4096
const KILL_GRACE_MS = 3000
/** Environment variables a recipe inherits; everything else (tokens, project settings) is left out. */
const PASSED_ENV = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'XDG_CACHE_HOME', 'PLAYWRIGHT_BROWSERS_PATH']

export interface CaptureRunnerOptions {
  /** `<previews cache of the project>/captures`. */
  dir: string
  git: Pick<ReadonlyGit, 'exportTree'>
  /** Recipes run only while the project is in operate mode. */
  operate: () => boolean
  /** Called when a run starts or ends (the timeline and previews are refreshed). */
  onChange: () => void
  now?: () => Date
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

const FULL = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
const iso = (ms: number) => new Date(ms).toISOString()

export class CaptureRunner {
  readonly #dir: string
  readonly #options: CaptureRunnerOptions
  readonly #now: () => Date
  #runs = new Map<string, CaptureRun & { sha?: Record<string, string> }>()
  #queue: { commit: string; taskId: string | null }[] = []
  #busy = false
  #child: ChildProcess | null = null
  #closed = false
  /** The last entries seen, so saving a recipe can run it on the current tip. */
  #entries: readonly IntegrationEntry[] = []

  constructor(options: CaptureRunnerOptions) {
    this.#dir = options.dir
    this.#options = options
    this.#now = options.now ?? (() => new Date())
    this.#load()
  }

  recipe(): CaptureRecipe | null {
    try {
      return parse(CaptureRecipeSchema, JSON.parse(readFileSync(join(this.#dir, 'recipe.json'), 'utf8')))
    } catch {
      return null
    }
  }

  /** Save the recipe (operate mode) and run it on the current tip of the finished-work branch. */
  setRecipe(update: CaptureRecipeUpdate, by: string): CaptureRecipe {
    const recipe: CaptureRecipe = {
      command: update.command,
      timeoutSec: update.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
      savedAt: this.#now().toISOString(),
      savedBy: by,
    }
    this.#write('recipe.json', recipe)
    this.runTip()
    return recipe
  }

  /** Run the recipe again on the branch's tip; false when the branch has not moved yet. */
  runTip(): boolean {
    const tip = this.#entries.at(-1)
    if (tip === undefined) return false
    this.run(tip.to, tip.taskId, true)
    return true
  }

  clearRecipe(): void {
    rmSync(join(this.#dir, 'recipe.json'), { force: true })
    this.#queue = []
  }

  /** Runs, newest first. */
  runs(): CaptureRun[] {
    return [...this.#runs.values()]
      .map(({ sha: _sha, ...run }) => run)
      .sort((a, b) => String(b.startedAt ?? '9').localeCompare(String(a.startedAt ?? '9')))
  }

  /** What a timeline entry shows about its commit's capture. */
  briefOf(commit: string): CaptureBrief | null {
    const run = this.#runs.get(commit)
    return run === undefined ? null : { state: run.state, message: run.message, files: run.files.length }
  }

  /** The branch moved: queue a run for every move after the recipe was saved that has none yet. */
  consider(entries: readonly IntegrationEntry[]): void {
    this.#entries = entries
    const recipe = this.recipe()
    if (recipe === null) return
    const since = Date.parse(recipe.savedAt)
    for (const entry of entries) if (Date.parse(entry.at) >= since) this.run(entry.to, entry.taskId, false)
  }

  /** Queue a run on `commit` (again when `force`, even if it has one). */
  run(commit: string, taskId: string | null, force: boolean): void {
    if (this.#closed || !FULL.test(commit) || this.recipe() === null || !this.#options.operate()) return
    if (!force && this.#runs.has(commit)) return
    if (this.#queue.some((item) => item.commit === commit)) return
    const queued: CaptureRun = {
      commit,
      taskId,
      state: 'queued',
      startedAt: null,
      endedAt: null,
      exitCode: null,
      message: null,
      files: [],
      output: '',
    }
    this.#runs.set(commit, queued)
    this.#queue.push({ commit, taskId })
    this.#options.onChange()
    void this.#next()
  }

  /** The previews a finished run produced. */
  records(): PreviewRecord[] {
    const out: PreviewRecord[] = []
    for (const run of this.#runs.values()) {
      if (run.state !== 'done') continue
      for (const name of run.files) {
        const media = mediaOf(name)
        const sha256 = run.sha?.[name] ?? null
        const preview: Preview = {
          id: `rcp-${run.commit.slice(0, 16)}-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`,
          source: 'recipe',
          kind: media.kind,
          label: name,
          evidence: 'rendered',
          commit: run.commit,
          taskId: run.taskId,
          attempt: null,
          name,
          mediaType: media.type,
          bytes: this.#size(run.commit, name),
          sha256,
          createdAt: run.endedAt ?? this.#now().toISOString(),
          discovery: null,
        }
        out.push({ preview, locator: { kind: 'file', path: join(this.#dir, run.commit, 'out', name) } })
      }
    }
    return out
  }

  close(): void {
    this.#closed = true
    this.#queue = []
    this.#kill()
  }

  // -------------------------------------------------------------------------------------------------------

  #load(): void {
    let names: string[] = []
    try {
      names = readdirSync(this.#dir)
    } catch {
      return
    }
    for (const name of names) {
      if (!FULL.test(name)) continue
      try {
        const raw = JSON.parse(readFileSync(join(this.#dir, name, 'run.json'), 'utf8')) as Record<string, unknown>
        const run = parse(CaptureRunSchema, raw)
        if (run === null) continue
        // A run the server was stopped in the middle of did not finish.
        const settled =
          run.state === 'running' || run.state === 'queued'
            ? { ...run, state: 'failed' as const, message: 'the server stopped while it ran' }
            : run
        // Masked again on reading: a record written before masking (SEC-5) shows no secret either.
        this.#runs.set(name, {
          ...settled,
          output: redactText(settled.output),
          message: settled.message === null ? null : redactText(settled.message),
          sha: (raw.sha as Record<string, string> | undefined) ?? {},
        })
      } catch {
        // No readable record: as if it never ran.
      }
    }
  }

  #write(name: string, value: unknown): void {
    mkdirSync(join(this.#dir, name, '..'), { recursive: true, mode: 0o700 })
    const temp = join(this.#dir, `${name}.tmp-${process.pid}`)
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`)
    renameSync(temp, join(this.#dir, name))
  }

  #save(run: CaptureRun & { sha?: Record<string, string> }): void {
    this.#runs.set(run.commit, run)
    this.#write(join(run.commit, 'run.json'), run)
    this.#options.onChange()
  }

  #size(commit: string, name: string): number | null {
    try {
      return lstatSync(join(this.#dir, commit, 'out', name)).size
    } catch {
      return null
    }
  }

  async #next(): Promise<void> {
    if (this.#busy || this.#closed) return
    const item = this.#queue.shift()
    if (item === undefined) return
    this.#busy = true
    try {
      await this.#execute(item.commit, item.taskId)
    } catch (error) {
      this.#options.log?.('error', `capture of ${item.commit.slice(0, 8)} failed: ${String(error)}`)
    } finally {
      this.#busy = false
      void this.#next()
    }
  }

  async #execute(commit: string, taskId: string | null): Promise<void> {
    const recipe = this.recipe()
    if (recipe === null || !this.#options.operate()) {
      this.#runs.delete(commit)
      this.#options.onChange()
      return
    }
    const base = join(this.#dir, commit)
    const work = join(base, 'work')
    const out = join(base, 'out')
    rmSync(work, { recursive: true, force: true })
    rmSync(out, { recursive: true, force: true })
    mkdirSync(work, { recursive: true, mode: 0o700 })
    mkdirSync(out, { recursive: true, mode: 0o700 })
    const started = this.#now().getTime()
    const run: CaptureRun & { sha?: Record<string, string> } = {
      commit,
      taskId,
      state: 'running',
      startedAt: iso(started),
      endedAt: null,
      exitCode: null,
      message: null,
      files: [],
      output: '',
    }
    this.#save(run)
    let result: { exitCode: number | null; message: string | null; output: string }
    try {
      await this.#options.git.exportTree(commit, work, [])
      result = await this.#spawn(recipe, work, out, commit)
    } catch (error) {
      result = { exitCode: null, message: `the commit could not be exported (${String(error)})`, output: '' }
    }
    rmSync(work, { recursive: true, force: true })
    const files = result.message === null ? this.#collect(out) : { names: [], sha: {} }
    const message = result.message ?? (files.names.length === 0 ? 'the recipe wrote no file to $CAPTURE_OUT' : null)
    this.#save({
      ...run,
      state: message === null ? 'done' : 'failed',
      endedAt: this.#now().toISOString(),
      exitCode: result.exitCode,
      // What a recipe printed can hold a secret (a token in its environment, a URL with a password): masked
      // before it is kept or shown (SEC-5).
      message: message === null ? null : redactText(message),
      files: files.names,
      sha: files.sha,
      output: redactText(result.output),
    })
  }

  #spawn(
    recipe: CaptureRecipe,
    cwd: string,
    out: string,
    commit: string,
  ): Promise<{ exitCode: number | null; message: string | null; output: string }> {
    const env: Record<string, string> = {}
    for (const name of PASSED_ENV) {
      const value = process.env[name]
      if (value !== undefined) env[name] = value
    }
    Object.assign(env, {
      CAPTURE_OUT: out,
      CAPTURE_COMMIT: commit,
      RATCHET_UI_SCREENSHOT: SCREENSHOT_TOOL,
      // Anything that would serve the site listens on this machine only.
      HOST: '127.0.0.1',
      CI: '1',
    })
    return new Promise((done) => {
      let output = ''
      const keep = (chunk: Buffer) => {
        output = (output + chunk.toString('utf8')).slice(-OUTPUT_TAIL)
      }
      const child = spawn('/bin/sh', ['-c', recipe.command], {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      this.#child = child
      child.stdout?.on('data', keep)
      child.stderr?.on('data', keep)
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        this.#kill()
      }, recipe.timeoutSec * 1000)
      child.once('error', (error) => {
        clearTimeout(timer)
        this.#child = null
        done({ exitCode: null, message: `the recipe could not start (${error.message})`, output })
      })
      child.once('close', (code, signal) => {
        clearTimeout(timer)
        this.#child = null
        const message = timedOut
          ? `stopped after ${recipe.timeoutSec} s (its time limit)`
          : code === 0
            ? null
            : code !== null
              ? `exited with code ${code}`
              : `ended by ${signal ?? 'a signal'}`
        done({ exitCode: code, message, output })
      })
    })
  }

  /** Stop the running recipe and everything it started (its process group). */
  #kill(): void {
    const child = this.#child
    if (child?.pid === undefined || child.exitCode !== null) return
    const group = -child.pid
    try {
      process.kill(group, 'SIGTERM')
    } catch {
      return
    }
    setTimeout(() => {
      try {
        process.kill(group, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }, KILL_GRACE_MS).unref()
  }

  /** The regular files the recipe wrote (no symlink followed), at most 20, each at most 32 MB. */
  #collect(out: string): { names: string[]; sha: Record<string, string> } {
    const names: string[] = []
    const sha: Record<string, string> = {}
    const walk = (dir: string, prefix: string) => {
      let entries: string[]
      try {
        entries = readdirSync(dir).sort()
      } catch {
        return
      }
      for (const name of entries) {
        if (names.length >= MAX_FILES) return
        const path = join(dir, name)
        const stat = lstatSync(path)
        if (stat.isSymbolicLink()) continue
        if (stat.isDirectory()) walk(path, `${prefix}${name}/`)
        else if (stat.isFile() && stat.size <= MAX_FILE_BYTES) {
          names.push(`${prefix}${name}`)
          sha[`${prefix}${name}`] = createHash('sha256').update(readFileSync(path)).digest('hex')
        }
      }
    }
    walk(out, '')
    return { names, sha }
  }
}
