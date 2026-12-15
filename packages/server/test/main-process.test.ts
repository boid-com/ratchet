import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// A7 on the real platformer run: glibc kept ~120 MB of freed native memory (session logs decode in 2 MB
// windows); FU2 on the demo's three projects: V8 let its heap grow to 450 MB around 50 MB of live data.
// `main.ts` starts the server again as the same process with V8 told to keep its heap small and the malloc
// thresholds fixed.

const MAIN = resolve(import.meta.dirname, '..', 'src', 'main.ts')
const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

/** Start `main.ts serve` as `node <flags> main.ts …`; resolves with its pid once it listens. */
async function serve(nodeFlags: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-ui-main-'))
  const child = spawn(
    process.execPath,
    [...nodeFlags, MAIN, 'serve', '--host', '127.0.0.1', '--port', '0', '--data', join(dir, 'data')],
    { env: { ...env, XDG_CONFIG_HOME: join(dir, 'config'), XDG_STATE_HOME: join(dir, 'state') }, stdio: 'pipe' },
  )
  stops.push(() => {
    child.kill('SIGTERM')
    rmSync(dir, { recursive: true, force: true })
  })
  let output = ''
  await new Promise<void>((listening, fail) => {
    const timer = setTimeout(() => fail(new Error(`no start: ${output}`)), 30_000)
    const read = (chunk: Buffer) => {
      output += chunk
      if (/listening on http:\/\/127\.0\.0\.1:\d+/.test(output)) {
        clearTimeout(timer)
        listening()
      }
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.once('exit', (code) => fail(new Error(`exited ${code}: ${output}`)))
  })
  expect(output).not.toMatch(/Warning/)
  return child.pid as number
}

const environ = (pid: number) => readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
const cmdline = (pid: number) => readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')

describe.runIf(process.platform === 'linux')('the server process (main.ts)', () => {
  it('runs with a small V8 heap and glibc’s malloc thresholds fixed, as the same process, with its flags and arguments', async () => {
    const env = { ...process.env }
    delete env.MALLOC_TRIM_THRESHOLD_
    const pid = await serve(['--max-old-space-size=512'], env)
    expect(environ(pid)).toContain('MALLOC_TRIM_THRESHOLD_=131072')
    const args = cmdline(pid)
    expect(args.filter((arg) => arg === '--optimize-for-size')).toHaveLength(1)
    expect(args).toContain('--max-old-space-size=512')
    expect(args.slice(-8, -2)).toEqual(['serve', '--host', '127.0.0.1', '--port', '0', '--data'])
  })

  it('leaves a setting the caller made alone', async () => {
    const pid = await serve(['--no-optimize-for-size'], { ...process.env, MALLOC_TRIM_THRESHOLD_: '65536' })
    expect(environ(pid)).toContain('MALLOC_TRIM_THRESHOLD_=65536')
    // V8 takes the last of two opposite flags: the caller's.
    const args = cmdline(pid)
    expect(args.indexOf('--no-optimize-for-size')).toBeGreaterThan(args.indexOf('--optimize-for-size'))
  })

  it('starts itself again with the heap flag also when the malloc setting is the caller’s', async () => {
    const pid = await serve([], { ...process.env, MALLOC_TRIM_THRESHOLD_: '131072' })
    expect(cmdline(pid)).toContain('--optimize-for-size')
  })
})
