#!/usr/bin/env node
/** Host-side entrypoint for project dispatchers. Routing remains the dispatcher's responsibility. */
import { runProjectCommand } from '../src/exec.mjs'
import { initConfig, validateConfig } from '../src/config.mjs'
const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('job-run.mjs --timeout SEC --memory-mib MiB [--key RESOURCE --slots N --memory-budget-mib MiB] -- PROGRAM [ARGS...]\nRun on the Linux execution host through your normal dispatcher. Uses a systemd cgroup, bounded lease and verified cleanup. No shell interpretation.')
} else {
  const split = args.indexOf('--')
  if (split < 0 || split === args.length - 1) throw new Error('expected -- PROGRAM [ARGS...]')
  const options = {}
  for (let i = 0; i < split; i += 2) {
    if (!['--timeout', '--memory-mib', '--key', '--slots', '--memory-budget-mib'].includes(args[i]) || i + 1 >= split) throw new Error('invalid job-run option; use --help')
    options[args[i]] = args[i + 1]
  }
  const timeoutSec = Number(options['--timeout']), memoryMiB = Number(options['--memory-mib'])
  if (!(timeoutSec > 0 && memoryMiB > 0)) throw new Error('positive timeout and memory limit required')
  const config = validateConfig({ ...initConfig(), execution: { backend: 'systemd', memoryMiB, maxProcesses: 256,
    key: options['--key'] ?? '', slots: Number(options['--slots'] ?? 1), memoryBudgetMiB: Number(options['--memory-budget-mib'] ?? 0) } })
  const control = new AbortController()
  for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(event, () => control.abort())
  const result = await runProjectCommand({ config, env: process.env }, { cmd: 'managed host job', argv: args.slice(split + 1), cwd: process.cwd(), timeoutSec, signal: control.signal, onData: (chunk) => process.stdout.write(chunk) })
  console.error(JSON.stringify({ type: 'ratchet-job-result', state: result.state, exitCode: result.exitCode, timedOut: result.timedOut, cleanup: result.cleanup ?? null }))
  process.exitCode = result.state === 'pass' ? 0 : result.timedOut || result.aborted ? 124 : 1
}
