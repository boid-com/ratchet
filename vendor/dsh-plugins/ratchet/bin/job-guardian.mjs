#!/usr/bin/env node
// Runs inside a systemd cgroup. Exiting this guardian makes systemd reap even setsid descendants.
import { readFileSync, unlinkSync, rmdirSync } from 'node:fs'
import { dirname, basename, join } from 'node:path'
import { spawn } from 'node:child_process'
const specFile = process.argv[2]
const spec = JSON.parse(readFileSync(specFile, 'utf8'))
process.on('exit', () => {
  const dir = dirname(specFile)
  if (!basename(dir).startsWith('ratchet-job-') || spec.lease !== join(dir, 'lease')) return
  try { unlinkSync(specFile) } catch {}
  try { unlinkSync(spec.lease) } catch {}
  try { rmdirSync(dir) } catch {}
})
const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env: spec.env, stdio: 'inherit' })
let stopping = false
const stop = () => {
  if (stopping) return
  stopping = true
  child.kill('SIGTERM')
  setTimeout(() => process.exit(124), 500).unref()
}
const timer = setInterval(() => {
  try {
    const stamp = Number(readFileSync(spec.lease, 'utf8'))
    if (!Number.isFinite(stamp) || Date.now() - stamp > spec.leaseSeconds * 1000) stop()
  } catch { stop() }
}, Math.max(100, spec.leaseSeconds * 1000 / 4))
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
child.once('error', () => { clearInterval(timer); process.exitCode = 127 })
child.once('exit', (code) => { clearInterval(timer); process.exitCode = stopping ? 124 : code ?? 1 })
