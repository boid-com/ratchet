import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { createClock } from '../../src/clock.mjs'

const moduleUrl = process.env.RATCHET_LOCK_MODULE
  ? pathToFileURL(process.env.RATCHET_LOCK_MODULE)
  : new URL('../../src/lock.mjs', import.meta.url)
const { acquireLock, withFileMutex, processInfo } = await import(moduleUrl.href)
const linux = process.platform === 'linux'
const namespace = () => linux ? readlinkSync('/proc/self/ns/pid') : null
function context(file) {
  return { paths: { lock: () => file }, config: { monitor: { pollSeconds: 0.05, killGraceSeconds: 0.1 } }, clock: createClock({}), log() {}, lock: null }
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-pidns-'))
  return { dir, file: join(dir, 'lock'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}
function plant(file, overrides = {}) {
  const record = { pid: 2147483647, pidStartedAt: 'ticks:1', pidNamespace: 'pid:[999999999]', host: hostname(), token: 'foreign', startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), children: [], childStarts: {}, ...overrides }
  writeFileSync(file, JSON.stringify(record))
  return record
}

test('foreign PID namespace cannot make a fresh live supervisor look abandoned', { skip: !linux }, async () => {
  const f = fixture()
  try {
    const before = plant(f.file)
    const result = await acquireLock(context(f.file), { mode: 'cli' })
    assert.equal(result.acquired, false)
    assert.deepEqual(JSON.parse(readFileSync(f.file)), before)
  } finally { f.cleanup() }
})

test('legacy Linux owner without namespace is heartbeat-only, not inferred dead', { skip: !linux }, async () => {
  const f = fixture()
  try {
    plant(f.file, { pidNamespace: null })
    assert.equal((await acquireLock(context(f.file), { mode: 'cli' })).acquired, false)
  } finally { f.cleanup() }
})

test('foreign namespace PID collision cannot steal an in-use file mutex', { skip: !linux }, () => {
  const f = fixture()
  try {
    const text = `${process.pid} foreign ${hostname()} pid:[999999999]\n`
    writeFileSync(f.file, text)
    assert.throws(() => withFileMutex(f.file, () => assert.fail('entered foreign mutex'), { waitMs: 30, staleMs: 1000 }), e => e.code === 'E_MUTEX_BUSY')
    assert.equal(readFileSync(f.file, 'utf8'), text)
  } finally { f.cleanup() }
})

test('real bubblewrap console preserves the host supervisor lock', { skip: !linux, timeout: 10000 }, async t => {
  if (spawnSync('bwrap', ['--version'], { stdio: 'ignore' }).status !== 0) return t.skip('bubblewrap unavailable')
  const f = fixture(), ctx = context(f.file)
  const holder = await acquireLock(ctx, { mode: 'tick' })
  try {
    const script = `import { acquireLock } from ${JSON.stringify(moduleUrl.href)};
      import { createClock } from ${JSON.stringify(new URL('../../src/clock.mjs', import.meta.url).href)};
      import { readlinkSync } from 'node:fs';
      const ctx={paths:{lock:()=>${JSON.stringify(f.file)}},config:{monitor:{pollSeconds:.05,killGraceSeconds:.1}},clock:createClock({}),log(){},lock:null};
      const result=await acquireLock(ctx,{mode:'cli'});
      console.log(JSON.stringify({acquired:result.acquired,namespace:readlinkSync('/proc/self/ns/pid')}));
      if(result.acquired) result.lock.release();`
    const child = spawn('bwrap', ['--ro-bind', '/', '/', '--bind', f.dir, f.dir, '--proc', '/proc', '--dev', '/dev', '--unshare-pid', '--die-with-parent', '--', process.execPath, '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', b => { out += b })
    child.stderr.on('data', b => { err += b })
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000)
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
    clearTimeout(timer)
    assert.equal(code, 0, err)
    const result = JSON.parse(out.trim())
    assert.notEqual(result.namespace, namespace(), 'the replay really crosses PID namespaces')
    assert.equal(result.acquired, false, 'console must wait, not steal the live lock')
    assert.equal(holder.lock.confirm(), true)
  } finally {
    try { holder.lock.release() } catch {}
    f.cleanup()
  }
})


test('reclaiming a stale foreign namespace never signals local processes with matching IDs', { skip: !linux }, async () => {
  const f = fixture()
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true, stdio: 'ignore' })
  let holder
  try {
    plant(f.file, { pid: process.pid, pidStartedAt: processInfo(process.pid).startToken,
      heartbeatAt: new Date(0).toISOString(), children: [child.pid], childStarts: { [child.pid]: processInfo(child.pid).startToken } })
    holder = await acquireLock(context(f.file), { mode: 'tick' })
    assert.equal(holder.acquired, true)
    assert.equal(processInfo(child.pid).alive, true, 'foreign numeric IDs must never authorize local signals')
  } finally {
    try { holder?.lock?.release() } catch {}
    child.kill('SIGKILL')
    f.cleanup()
  }
})
