import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { OVERDUE_GRACE_MS, acquireResourceLease } from '../../src/resources.mjs'
import { runProjectCommand } from '../../src/exec.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { createIo, removeIo, startRunner } from '../../src/runners.mjs'
after(cleanup)
test('two jobs cannot own the same display lease and cancellation does not steal it', async () => {
  const p = await makeProject()
  const cfg = { key: 'display', slots: 1, leaseRoot: p.root }
  const release = await acquireResourceLease(cfg)
  const controller = new AbortController()
  const waiting = acquireResourceLease(cfg, { signal: controller.signal })
  controller.abort()
  await assert.rejects(waiting, /cancelled/)
  release()
  const next = await acquireResourceLease(cfg); next()
})

test('resource admission failure is an undetermined job, not a supervisor crash', async () => {
  const p = await makeProject({ config: { execution: { key: 'display-replay', leaseRoot: '/tmp/ratchet-resource-replay-unused' } } })
  const cfg = { ...p.ctx.config.execution, leaseRoot: p.root }
  // RR-13: a pool is waited for while its holders are within their own time; this holder has no time left.
  const release = await acquireResourceLease(cfg, { holdSec: -OVERDUE_GRACE_MS / 1000 })
  try {
    const result = await runProjectCommand({ config: { ...p.ctx.config, execution: cfg }, env: process.env }, { cmd: 'true', cwd: p.repo, timeoutSec: 0.05 })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'resource')
  } finally { release() }
})
test('Linux cgroup runs a real job with a cleanup receipt', { skip: process.platform !== 'linux' }, async () => {
  const p = await makeProject({ config: { execution: { backend: 'systemd', memoryMiB: 128, maxProcesses: 32, leaseSeconds: 2 } } })
  const result = await runProjectCommand(p.ctx, { cmd: 'printf managed', cwd: p.repo, timeoutSec: 10 })
  assert.equal(result.state, 'pass', JSON.stringify(result))
  assert.equal(result.cleanup.gone, true)
  assert.match(result.tail, /managed/)
})
test('bounded allocation runaway fails and leaves no owned cgroup running', { skip: process.platform !== 'linux' }, async () => {
  const p = await makeProject({ config: { execution: { backend: 'systemd', memoryMiB: 96, maxProcesses: 64, leaseSeconds: 2 } } })
  const result = await runProjectCommand(p.ctx, { cmd: 'allocation fixture', argv: [process.execPath, '-e', 'const a=[]; setInterval(()=>a.push(Buffer.alloc(16*1024*1024,1)),20)'], cwd: p.repo, timeoutSec: 10 })
  assert.notEqual(result.state, 'pass')
  assert.equal(result.cleanup.gone, true)
})

test('supervisor loss expires the host lease and reaps a detached descendant', { skip: process.platform !== 'linux', timeout: 15000 }, async () => {
  const p = await makeProject()
  const marker = join(p.root, 'heartbeat'), pidFile = join(p.root, 'child.pid')
  const leaf = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>fs.appendFileSync(${JSON.stringify(marker)},'x'),50)`
  const parent = `const {spawn}=require('node:child_process');spawn(process.execPath,['-e',${JSON.stringify(leaf)}],{detached:true,stdio:'ignore'}).unref();setInterval(()=>{},1000)`
  const program = `import {runCommand} from ${JSON.stringify(new URL('../../src/exec.mjs', import.meta.url).href)}; await runCommand({cmd:'lease replay',argv:[process.execPath,'-e',${JSON.stringify(parent)}],cwd:${JSON.stringify(p.repo)},timeoutSec:10,resources:{backend:'systemd',memoryMiB:128,maxProcesses:64,cpuPercent:0,leaseSeconds:1}})`
  const supervisor = spawn(process.execPath, ['--input-type=module', '-e', program], { stdio: 'ignore' })
  try {
    for (let n = 0; n < 50 && !existsSync(marker); n++) await new Promise((r) => setTimeout(r, 50))
    assert.ok(existsSync(marker), 'fixture started')
    supervisor.kill('SIGKILL')
    await new Promise((r) => setTimeout(r, 2500))
    const first = readFileSync(marker, 'utf8').length
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(readFileSync(marker, 'utf8').length, first, 'detached child no longer runs')
    const pid = Number(readFileSync(pidFile, 'utf8'))
    let state = ''
    try { state = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0] } catch {}
    assert.ok(state === '' || state === 'Z', `descendant state ${state}`)
  } finally { supervisor.kill('SIGKILL') }
})

test('an unconfirmed cleanup faults a worker even if its program exits successfully', { skip: process.platform !== 'linux' }, async () => {
  const p = await makeProject({ config: {
    execution: { backend: 'systemd', memoryMiB: 128, maxProcesses: 32 },
    roles: { worker: ['w'] }, runners: { w: { preset: 'command', format: 'text', frontier: false, argv: [process.execPath, '-e', 'console.log("done")'] } },
  } })
  const fake = p.write('mock-bin/systemctl', '#!/bin/sh\nprintf "active\\n"\n')
  chmodSync(fake, 0o755)
  const before = process.env.PATH
  const io = createIo(p.ctx, { role: 'worker', taskId: 'T0001', attempt: 1 })
  try {
    process.env.PATH = join(p.repo, 'mock-bin') + ':' + before
    const r = await startRunner(p.ctx, { runner: 'w', role: 'worker', taskId: 'T0001', attempt: 1, cwd: p.repo, io, prompt: '', timeoutSec: 5 }).done
    assert.equal(r.fault, 'cleanup')
    assert.notEqual(r.ended, 'normal')
  } finally { process.env.PATH = before; removeIo(io) }
})
