/**
 * Find every agent run recorded on disk and the facts its row needs (ARCHITECTURE §6), reading only
 * through the project's read-only file layer. One `RunCandidate` per directory that holds a run's
 * captures. Content reads are small and cached by file signature: the first line of a stream, the header
 * and the last bytes of a Codex log, the run's result record.
 */
import { join } from 'node:path'
import type { RunRole } from '@ratchet-ui/shared'
import type { FileStat, ReadonlyFiles } from '../module.ts'
import { CANARY_VARIANTS, FILE_STEM_OF, RECORD_DIRS } from './layout.ts'

export interface FileInfo {
  path: string
  size: number
  mtimeMs: number
}

/** The first line of a stream copy (`worker.out`) or the header of a Codex log. */
export interface StreamHead {
  /** What wrote it. */
  source: 'dsh-json' | 'claude-stream' | 'codex-exec-text'
  sessionId: string | null
  cwd: string | null
  model: string | null
  /** The Codex log says `reasoning summaries: none`. */
  noReasoning: boolean
}

/** What a role's result record says about its run (`verify.json`, `result.json`, …), when it has one. */
export interface ResultRecord {
  outcome: string | null
  runner: string | null
  ended: string | null
  killReason: string | null
  exitCode: number | null
  ms: number | null
  toolCalls: number | null
  toolErrors: number | null
  usd: number | null
  tokens: {
    input: number | null
    output: number | null
    cacheRead: number | null
    cacheWrite: number | null
    total: number | null
  } | null
  at: string | null
}

export interface RunCandidate {
  role: RunRole
  purpose: string
  taskId: string | null
  attempt: number | null
  record: number | null
  variant: string | null
  dir: string
  /** `<stem>.prompt.md`, `.out`, `.err` (and `brief.md` for a worker) when present. */
  prompt: FileInfo | null
  out: FileInfo | null
  err: FileInfo | null
  head: StreamHead | null
  /** The total of a Codex log's `tokens used`. */
  tokensUsed: number | null
  result: ResultRecord | null
}

const HEAD_BYTES = 4096
/** Claude's init line lists every tool and skill: it can be far longer than `HEAD_BYTES`. */
const MAX_HEAD_BYTES = 256 * 1024
const TAIL_BYTES = 256

/** Reads that only change when the file does, cached by path, size and modification time. */
export class ContentCache {
  private readonly entries = new Map<string, { key: string; value: unknown }>()

  /** `what` names the read, so two different reads of one file are cached apart. */
  async get<T>(file: FileInfo, what: string, read: () => Promise<T>): Promise<T> {
    const slot = `${what}\u0000${file.path}`
    const key = `${file.size}:${file.mtimeMs}`
    const hit = this.entries.get(slot)
    if (hit !== undefined && hit.key === key) return hit.value as T
    const value = await read()
    this.entries.set(slot, { key, value })
    return value
  }

  /**
   * For a read of a file's beginning, which growth does not change: once it found something, it is kept
   * however the file grows; while it found nothing, it is tried again when the file changes.
   */
  async getStable<T>(file: FileInfo, what: string, read: () => Promise<T | null>): Promise<T | null> {
    const slot = `${what}\u0000${file.path}`
    const hit = this.entries.get(slot)
    if (hit !== undefined && (hit.key === 'found' || hit.key === `${file.size}:${file.mtimeMs}`))
      return hit.value as T | null
    const value = await read()
    this.entries.set(slot, { key: value === null ? `${file.size}:${file.mtimeMs}` : 'found', value })
    return value
  }

  /** Forget files that no longer exist. */
  retain(paths: Set<string>): void {
    for (const slot of this.entries.keys())
      if (!paths.has(slot.slice(slot.indexOf('\u0000') + 1))) this.entries.delete(slot)
  }
}

type Place = Omit<RunCandidate, 'prompt' | 'out' | 'err' | 'head' | 'tokensUsed' | 'result'>

/** One directory holding the captures of one or more runs (a testfix directory holds two). */
interface DirJob {
  dir: string
  runs: { place: Place; resultFile: string | null }[]
}

/**
 * What a scan keeps between calls. A directory whose modification time has not changed, and which holds
 * no live run, keeps its candidates: finished runs' files do not change in place, and a new file in a
 * directory changes the directory's time.
 */
export class ScanState {
  readonly content = new ContentCache()
  readonly dirs = new Map<string, { mtimeMs: number; candidates: RunCandidate[] }>()
}

/**
 * Every run directory of the project. `live(dir)` names directories whose files may be growing (running
 * runs, runs of unknown state); they are always looked at again.
 */
export async function scanRuns(
  files: ReadonlyFiles,
  stateDir: string,
  state: ScanState,
  live: (dir: string) => boolean = () => false,
): Promise<RunCandidate[]> {
  const jobs = await runDirectories(files, stateDir)
  const seen = new Set<string>()
  const results = await Promise.all(
    jobs.map(async (job) => {
      const stat = await files.stat(job.dir)
      if (stat === null || !stat.isDirectory) return []
      const cached = state.dirs.get(job.dir)
      if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && !live(job.dir)) {
        for (const candidate of cached.candidates)
          for (const file of [candidate.prompt, candidate.out, candidate.err]) if (file) seen.add(file.path)
        return cached.candidates
      }
      const names = new Set((await files.list(job.dir)) ?? [])
      const candidates: RunCandidate[] = []
      for (const { place, resultFile } of job.runs) {
        const candidate = await describe(files, state.content, place, names, resultFile, seen)
        if (candidate !== null) candidates.push(candidate)
      }
      state.dirs.set(job.dir, { mtimeMs: stat.mtimeMs, candidates })
      return candidates
    }),
  )
  const dirs = new Set(jobs.map((job) => job.dir))
  for (const dir of state.dirs.keys()) if (!dirs.has(dir)) state.dirs.delete(dir)
  state.content.retain(seen)
  return results.flat()
}

/** The directories that can hold run captures, and which runs each can hold. */
async function runDirectories(files: ReadonlyFiles, stateDir: string): Promise<DirJob[]> {
  const jobs: DirJob[] = []
  const evidence = join(stateDir, 'evidence')
  const taskIds = (await files.list(evidence)) ?? []
  const attemptLists = await Promise.all(
    taskIds.map(async (taskId) =>
      ((await files.list(join(evidence, taskId))) ?? []).map((name) => [taskId, name] as const),
    ),
  )
  const zeroLists: Promise<void>[] = []
  for (const [taskId, attemptName] of attemptLists.flat()) {
    if (!/^\d+$/.test(attemptName)) continue
    const attempt = Number(attemptName)
    const dir = join(evidence, taskId, attemptName)
    const base = { taskId, attempt, record: null, variant: null, dir }
    if (attempt > 0) {
      jobs.push({
        dir,
        runs: [
          { place: { ...base, role: 'worker', purpose: 'worker' }, resultFile: null },
          { place: { ...base, role: 'verify', purpose: 'verify' }, resultFile: 'verify.json' },
          { place: { ...base, role: 'coach', purpose: 'coach' }, resultFile: 'coach.json' },
        ],
      })
      continue
    }
    zeroLists.push(
      (async () => {
        for (const name of (await files.list(dir)) ?? []) {
          const sub = join(dir, name)
          const numbered = /^(checkreview|testfix)-(\d+)$/.exec(name)
          if (name === 'sizing') {
            jobs.push({
              dir: sub,
              runs: [{ place: { ...base, dir: sub, role: 'sizing', purpose: 'sizing' }, resultFile: 'result.json' }],
            })
          } else if (numbered) {
            const record = Number(numbered[2])
            const purpose = numbered[1] as 'checkreview' | 'testfix'
            const runs: DirJob['runs'] = [
              {
                place: { ...base, dir: sub, record, role: purpose, purpose },
                resultFile: purpose === 'testfix' ? 'testfix.json' : 'result.json',
              },
            ]
            if (purpose === 'testfix') {
              runs.push({
                place: { ...base, dir: sub, record, role: 'testfix-review', purpose: 'testfix-review' },
                resultFile: null,
              })
            }
            jobs.push({ dir: sub, runs })
          }
        }
      })(),
    )
  }
  await Promise.all(zeroLists)

  for (const { dir: recordDir, role, purpose } of RECORD_DIRS) {
    const root = join(stateDir, recordDir)
    for (const name of (await files.list(root)) ?? []) {
      if (!/^\d+$/.test(name)) continue
      const dir = join(root, name)
      jobs.push({
        dir,
        runs: [
          {
            place: { taskId: null, attempt: null, record: Number(name), variant: null, dir, role, purpose },
            resultFile: 'result.json',
          },
        ],
      })
    }
  }

  const canaryRoot = join(stateDir, 'canary')
  for (const name of (await files.list(canaryRoot)) ?? []) {
    if (!/^\d+$/.test(name)) continue
    for (const variant of CANARY_VARIANTS) {
      const dir = join(canaryRoot, name, variant)
      const place: Place = {
        taskId: 'CANARY',
        attempt: 0,
        record: Number(name),
        variant,
        dir,
        role: 'canary',
        purpose: 'verify',
      }
      jobs.push({ dir, runs: [{ place, resultFile: 'verify.json' }] })
    }
  }
  return jobs
}

async function describe(
  files: ReadonlyFiles,
  cache: ContentCache,
  place: Place,
  names: Set<string>,
  resultFile: string | null,
  seen: Set<string>,
): Promise<RunCandidate | null> {
  const stem = FILE_STEM_OF[place.role]
  const promptName = place.role === 'worker' ? 'brief.md' : `${stem}.prompt.md`
  const info = async (name: string): Promise<FileInfo | null> => {
    if (!names.has(name)) return null
    const path = join(place.dir, name)
    const stat: FileStat | null = await files.stat(path)
    if (stat === null || !stat.isFile) return null
    seen.add(path)
    return { path, size: stat.size, mtimeMs: stat.mtimeMs }
  }
  const [prompt, out, err] = await Promise.all([info(promptName), info(`${stem}.out`), info(`${stem}.err`)])
  // A run is recorded once its prompt or its output exists (a worker try that never started has neither).
  if (out === null && err === null) return null
  const result = resultFile === null ? null : await info(resultFile)
  const streamFirst =
    out === null ? null : await cache.get(out, 'head', async () => streamHead(await firstLine(files, out)))
  const codex =
    err === null
      ? null
      : await cache.get(err, 'head', async () => codexHead(await files.readRange(err.path, 0, HEAD_BYTES)))
  const tokensUsed =
    err === null || codex === null
      ? null
      : await cache.get(err, 'tokens', async () =>
          codexTokens(await files.readRange(err.path, Math.max(0, err.size - TAIL_BYTES), err.size)),
        )
  return {
    ...place,
    prompt,
    out,
    err,
    head: codex ?? streamFirst,
    tokensUsed,
    result:
      result === null
        ? null
        : await cache.get(result, 'result', async () => resultRecord(await files.readText(result.path))),
  }
}

/** The bytes up to the file's first newline (all of them when it has none), read in one go when short. */
async function firstLine(files: ReadonlyFiles, file: FileInfo): Promise<Buffer | null> {
  const head = await files.readRange(file.path, 0, HEAD_BYTES)
  if (head === null || head.includes(0x0a) || file.size <= HEAD_BYTES) return head
  return files.readRange(file.path, 0, Math.min(file.size, MAX_HEAD_BYTES))
}

/** Line 0 of a `dsh --json` copy names the session and its working directory; Claude's init line does too. */
export function streamHead(bytes: Buffer | null): StreamHead | null {
  if (bytes === null) return null
  const newline = bytes.indexOf(0x0a)
  if (newline < 0) return null
  try {
    const first = JSON.parse(bytes.subarray(0, newline).toString('utf8')) as Record<string, unknown>
    if (first.type === 'session') {
      return {
        source: 'dsh-json',
        sessionId: str(first.sessionId),
        cwd: str(first.cwd),
        model: null,
        noReasoning: false,
      }
    }
    if (first.type === 'system' && first.subtype === 'init') {
      return {
        source: 'claude-stream',
        sessionId: str(first.session_id),
        cwd: str(first.cwd),
        model: str(first.model),
        noReasoning: false,
      }
    }
  } catch {
    // Not a JSON stream (a text runner): no head.
  }
  return null
}

/** The header of a `codex exec` log: model, working directory, session id. */
export function codexHead(bytes: Buffer | null): StreamHead | null {
  if (bytes === null) return null
  const text = bytes.toString('utf8')
  if (!text.startsWith('OpenAI Codex')) return null
  const field = (name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(text)?.[1] ?? null
  return {
    source: 'codex-exec-text',
    sessionId: field('session id'),
    cwd: field('workdir'),
    model: field('model'),
    noReasoning: field('reasoning summaries') === 'none',
  }
}

/** The number after the last `tokens used` line of a Codex log. */
export function codexTokens(bytes: Buffer | null): number | null {
  if (bytes === null) return null
  const match = /\ntokens used\n([\d,]+)\s*$/.exec(bytes.toString('utf8'))
  return match ? Number((match[1] as string).replaceAll(',', '')) : null
}

/** Read the parts of a role's result record the run row needs. */
export function resultRecord(text: string | null): ResultRecord | null {
  if (text === null) return null
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (raw === null || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const run = record.run !== null && typeof record.run === 'object' ? (record.run as Record<string, unknown>) : {}
  const usage = run.usage !== null && typeof run.usage === 'object' ? (run.usage as Record<string, unknown>) : {}
  const tokens =
    usage.tokens !== null && typeof usage.tokens === 'object' ? (usage.tokens as Record<string, unknown>) : null
  return {
    outcome: str(record.decision) ?? str(record.result) ?? str(record.state) ?? str(record.verdict),
    runner: str(run.runner) ?? str(record.runner),
    ended: str(run.ended),
    killReason: str(run.killReason),
    exitCode: num(run.exitCode),
    ms: num(run.ms),
    toolCalls: num(run.toolCalls),
    toolErrors: num(run.toolErrors),
    usd: num(usage.usd),
    tokens:
      tokens === null
        ? null
        : {
            input: num(tokens.input),
            output: num(tokens.output),
            cacheRead: num(tokens.cacheRead),
            cacheWrite: num(tokens.cacheWrite),
            total: num(tokens.total),
          },
    at: str(record.at),
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}
