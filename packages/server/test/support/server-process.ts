/**
 * The server as its own process (`main.ts serve`), for tests that measure it from outside: loopback, a free
 * port, its own data and configuration directories. Its memory, open files and CPU are read from `/proc`.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const MAIN = resolve(import.meta.dirname, '..', '..', 'src', 'main.ts')
/** Clock ticks per second of `/proc/<pid>/stat` times. */
export const CLOCK_TICKS = 100

export interface Sample {
  at: number
  rssMb: number
  fds: number
  cpuTicks: number
}

export interface ServerProcess {
  url: string
  pid: number
  sample(): Sample
  /** CPU used between two samples, in percent of one core. */
  cpuPercent(from: Sample, to: Sample): number
  stop(): void
}

/** Start `ratchet-ui serve`; resolves once it listens. */
export async function startServerProcess(): Promise<ServerProcess> {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-process-'))
  const args = [MAIN, 'serve', '--host', '127.0.0.1', '--port', '0', '--data', join(dir, 'data')]
  const child: ChildProcess = spawn(process.execPath, args, {
    env: { ...process.env, XDG_CONFIG_HOME: join(dir, 'config'), XDG_STATE_HOME: join(dir, 'state') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stop = () => {
    child.kill('SIGTERM')
    rmSync(dir, { recursive: true, force: true })
  }
  let output = ''
  try {
    const url = await new Promise<string>((found, fail) => {
      const timer = setTimeout(() => fail(new Error(`the server did not start: ${output}`)), 30_000)
      const read = (chunk: Buffer) => {
        output += chunk
        const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)
        if (match?.[1]) {
          clearTimeout(timer)
          found(match[1])
        }
      }
      child.stdout?.on('data', read)
      child.stderr?.on('data', read)
      child.once('exit', (code) => fail(new Error(`the server exited (${code}): ${output}`)))
    })
    const pid = child.pid ?? 0
    return {
      url,
      pid,
      sample: () => sample(pid),
      cpuPercent: (from, to) => ((to.cpuTicks - from.cpuTicks) / CLOCK_TICKS / ((to.at - from.at) / 1000)) * 100,
      stop,
    }
  } catch (error) {
    stop()
    throw error
  }
}

/** A process's resident memory, open descriptors and CPU time, from `/proc`. */
export function sample(pid: number): Sample {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8')
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  return {
    at: Date.now(),
    rssMb: Number(/VmRSS:\s+(\d+)/.exec(status)?.[1]) / 1024,
    fds: readdirSync(`/proc/${pid}/fd`).length,
    cpuTicks: Number(fields[11]) + Number(fields[12]),
  }
}
