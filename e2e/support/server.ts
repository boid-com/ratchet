/**
 * The real Ratchet UI server for one test: started on a free port of 127.0.0.1 (CLAUDE.md rule 7) with
 * its own temporary data directory, stopped and removed afterwards. Only the live SEC-1 test binds another
 * address, a host-only bridge one (ruling 34).
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const MAIN = join(REPO_ROOT, 'packages/server/src/main.ts')

export interface UiServer {
  url: string
  port: number
  dataDir: string
  pid: number
  /** Everything the server printed so far (stdout and stderr). */
  output(): string
  close(): Promise<void>
}

export interface StartOptions {
  /** The address to bind (default 127.0.0.1); anything else only as ruling 34 allows. */
  host?: string
  /** Extra command-line arguments for main.ts. */
  args?: string[]
  /** Arguments for node itself, before main.ts (for example `--import tools/safety/write-trap.mjs`). */
  nodeArgs?: string[]
  env?: Record<string, string>
  timeoutMs?: number
}

/** Start `packages/server/src/main.ts` on port 0 with a fresh data directory; resolves once it listens. */
export async function startUiServer(options: StartOptions = {}): Promise<UiServer> {
  const host = options.host ?? '127.0.0.1'
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet-ui-e2e-')))
  const child: ChildProcess = spawn(
    process.execPath,
    [...(options.nodeArgs ?? []), MAIN, '--host', host, '--port', '0', ...(options.args ?? [])],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, RATCHET_UI_DATA: dataDir, XDG_STATE_HOME: join(dataDir, 'state'), ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let output = ''
  const exited = new Promise<void>((settle) => child.once('exit', () => settle()))
  const url = await new Promise<string>((ready, fail) => {
    const timer = setTimeout(
      () => fail(new Error(`the server did not start in time:\n${output}`)),
      options.timeoutMs ?? 20_000,
    )
    const onData = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      const match = new RegExp(`listening on (http://${host.replaceAll('.', '\\.')}:\\d+)`).exec(output)
      if (match?.[1] !== undefined) {
        clearTimeout(timer)
        ready(match[1])
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('exit', (code) => {
      clearTimeout(timer)
      fail(new Error(`the server exited (${code}) before it listened:\n${output}`))
    })
  })
  const port = Number(new URL(url).port)
  return {
    url,
    port,
    dataDir,
    pid: child.pid ?? -1,
    output: () => output,
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        const force = setTimeout(() => child.kill('SIGKILL'), 5_000)
        await exited
        clearTimeout(force)
      }
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

/** Whether a process is still alive. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
