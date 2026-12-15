import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import * as fsx from '../../src/fsx.mjs'

const created = []
/** A fresh directory whose name contains a space, as paths on real machines do. */
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet fsx ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) {
    try {
      fsx.removeRecursive(dir)
    } catch {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

const hex = (data) => createHash('sha256').update(data).digest('hex')

test('sha256 of strings and bytes', () => {
  assert.equal(fsx.sha256(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  assert.equal(fsx.sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(fsx.sha256(Buffer.from('abc')), fsx.sha256('abc'))
  assert.equal(fsx.sha256('héllo'), hex(Buffer.from('héllo', 'utf8')))
})

test('sha256File hashes content of any size and reports a missing file', () => {
  const dir = tmp()
  const small = join(dir, 'small.txt')
  writeFileSync(small, 'abc')
  assert.equal(fsx.sha256File(small), fsx.sha256('abc'))

  const empty = join(dir, 'empty')
  writeFileSync(empty, '')
  assert.equal(fsx.sha256File(empty), fsx.sha256(''))

  const big = join(dir, 'big.bin')
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 17)
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31 + 7) & 0xff
  writeFileSync(big, bytes)
  assert.equal(fsx.sha256File(big), hex(bytes))

  assert.throws(() => fsx.sha256File(join(dir, 'absent')), (e) => e instanceof RatchetError && e.code === 'E_FILE_MISSING')
})

test('writeAtomic writes, replaces, creates parent directories and leaves no temporary file', () => {
  const dir = tmp()
  const file = join(dir, 'a', 'b', 'state.json')
  fsx.writeAtomic(file, 'one')
  assert.equal(readFileSync(file, 'utf8'), 'one')
  fsx.writeAtomic(file, Buffer.from('two'))
  assert.equal(readFileSync(file, 'utf8'), 'two')
  assert.deepEqual(readdirSync(dirname(file)), ['state.json'])
  assert.equal(statSync(file).mode & 0o777, 0o644 & ~process.umask())
})

test('a staged write sits in the same directory, under a temp name, until committed', () => {
  const dir = tmp()
  const file = join(dir, 'T0001.json')
  writeFileSync(file, 'old')
  const staged = fsx.stageWrite(file, 'new')
  assert.equal(dirname(staged.temp), dir, 'the temporary file is beside the target')
  assert.equal(readFileSync(file, 'utf8'), 'old', 'the target is untouched before commit')
  assert.equal(readFileSync(staged.temp, 'utf8'), 'new', 'the temporary file already holds the full content')
  const tempName = staged.temp.slice(dir.length + 1)
  assert.equal(fsx.isTempName(tempName), true)
  assert.equal(tempName.endsWith('.json'), false, 'a temp file is never mistaken for a ledger file')
  fsx.commitWrite(staged)
  assert.equal(readFileSync(file, 'utf8'), 'new')
  assert.deepEqual(readdirSync(dir), ['T0001.json'])
})

test('a discarded staged write changes nothing', () => {
  const dir = tmp()
  const file = join(dir, 'config.json')
  writeFileSync(file, 'keep')
  const staged = fsx.stageWrite(file, 'drop')
  fsx.discardWrite(staged)
  assert.equal(readFileSync(file, 'utf8'), 'keep')
  assert.deepEqual(readdirSync(dir), ['config.json'])
  fsx.discardWrite(staged)
})

test('a failed atomic write leaves the old content and no temporary file', () => {
  const dir = tmp()
  const target = join(dir, 'target')
  mkdirSync(target)
  writeFileSync(join(target, 'inner'), 'x')
  // Renaming a file over a non-empty directory fails; the staged temp must be cleaned up.
  assert.throws(() => fsx.writeAtomic(target, 'data'))
  assert.deepEqual(readdirSync(dir), ['target'])
  assert.deepEqual(readdirSync(target), ['inner'])

  const blocker = join(dir, 'file')
  writeFileSync(blocker, 'plain file')
  assert.throws(() => fsx.writeAtomic(join(blocker, 'child.json'), 'data'), 'a parent that is a file')
  assert.equal(readFileSync(blocker, 'utf8'), 'plain file')
})

test('isTempName recognises only this module\'s temporary names', () => {
  assert.equal(fsx.isTempName('.T0001.json.tmp-123-0123456789ab'), true)
  assert.equal(fsx.isTempName('T0001.json'), false)
  assert.equal(fsx.isTempName('.gitignore'), false)
  assert.equal(fsx.isTempName('.x.tmp-12-zzzzzzzzzzzz'), false)
})

test('JSON round trip: two-space indentation, trailing newline, atomic', () => {
  const dir = tmp()
  const file = join(dir, 'tasks', 'T0001.json')
  const value = { id: 'T0001', nested: { list: [1, 2, 3], text: 'héllo "quoted"' }, nothing: null }
  fsx.writeJson(file, value)
  const text = readFileSync(file, 'utf8')
  assert.equal(text, `${JSON.stringify(value, null, 2)}\n`)
  assert.equal(text, fsx.jsonText(value))
  assert.deepEqual(fsx.readJson(file), value)
  assert.deepEqual(readdirSync(dirname(file)), ['T0001.json'])
  assert.throws(() => fsx.jsonText(undefined), TypeError)
})

test('readJson: a missing file and invalid JSON are RatchetErrors with distinct codes', () => {
  const dir = tmp()
  assert.throws(() => fsx.readJson(join(dir, 'absent.json')), (e) => e instanceof RatchetError && e.code === 'E_FILE_MISSING')
  const broken = join(dir, 'broken.json')
  writeFileSync(broken, '{ "a": ')
  assert.throws(
    () => fsx.readJson(broken),
    (e) => e instanceof RatchetError && e.code === 'E_JSON_INVALID' && e.message.includes(broken) && exitCodeFor(e) === 1,
  )
  const withBom = join(dir, 'bom.json')
  writeFileSync(withBom, '﻿{"a":1}')
  assert.deepEqual(fsx.readJson(withBom), { a: 1 })
})

test('readJsonIfExists and readTextIfExists return a fallback only for a missing file', () => {
  const dir = tmp()
  const absent = join(dir, 'absent.json')
  assert.equal(fsx.readJsonIfExists(absent), null)
  assert.deepEqual(fsx.readJsonIfExists(absent, { fresh: true }), { fresh: true })
  assert.equal(fsx.readTextIfExists(absent), null)
  assert.throws(() => fsx.readText(absent), (e) => e instanceof RatchetError && e.code === 'E_FILE_MISSING')

  const file = join(dir, 'present.json')
  writeFileSync(file, 'null')
  assert.equal(fsx.readJsonIfExists(file, 'fallback'), null, 'a stored null is not the fallback')
  writeFileSync(file, 'not json')
  assert.throws(() => fsx.readJsonIfExists(file), (e) => e.code === 'E_JSON_INVALID')
  assert.equal(fsx.readTextIfExists(file), 'not json')
  assert.equal(fsx.readText(file), 'not json')
})

test('createExclusive creates once and never overwrites', () => {
  const dir = tmp()
  const lock = join(dir, 'state', 'lock')
  assert.equal(fsx.createExclusive(lock, '{"token":"first"}'), true)
  assert.equal(readFileSync(lock, 'utf8'), '{"token":"first"}')
  assert.equal(fsx.createExclusive(lock, '{"token":"second"}'), false)
  assert.equal(readFileSync(lock, 'utf8'), '{"token":"first"}', 'the loser does not disturb the holder')
  assert.deepEqual(readdirSync(dirname(lock)), ['lock'], 'no temporary file is left by either call')

  const sentinel = join(dir, 'HALT')
  assert.equal(fsx.createExclusive(sentinel), true)
  assert.equal(readFileSync(sentinel, 'utf8'), '')
  assert.equal(fsx.createExclusive(sentinel), false)
})

test('createExclusive treats a dangling symlink and a directory as existing', () => {
  const dir = tmp()
  const link = join(dir, 'dangling')
  symlinkSync(join(dir, 'nowhere'), link)
  assert.equal(fsx.createExclusive(link, 'x'), false)
  assert.equal(existsSync(join(dir, 'nowhere')), false, 'nothing was written through the link')
  const sub = join(dir, 'sub')
  mkdirSync(sub)
  assert.equal(fsx.createExclusive(sub, 'x'), false)
})

test('exactly one of many racing processes wins an exclusive create', () => {
  const dir = tmp()
  const target = join(dir, 'lock')
  const script = `
    import { createExclusive } from ${JSON.stringify(new URL('../../src/fsx.mjs', import.meta.url).href)}
    const [target, until] = process.argv.slice(2)
    while (Date.now() < Number(until)) {}
    process.stdout.write(createExclusive(target, 'pid ' + process.pid) ? 'won' : 'lost')
  `
  const scriptFile = join(dir, 'race.mjs')
  writeFileSync(scriptFile, script)
  const runner = `
    import { spawn } from 'node:child_process'
    const until = String(Date.now() + 400)
    const results = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve) => {
      const child = spawn(process.execPath, [process.argv[1], process.argv[2], until], { stdio: ['ignore', 'pipe', 'inherit'] })
      let out = ''
      child.stdout.on('data', (d) => { out += d })
      child.on('close', () => resolve(out))
    })))
    console.log(JSON.stringify(results))
  `
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', runner, scriptFile, target], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  const results = JSON.parse(run.stdout)
  assert.equal(results.filter((r) => r === 'won').length, 1, JSON.stringify(results))
  assert.equal(results.filter((r) => r === 'lost').length, 5, JSON.stringify(results))
  assert.match(readFileSync(target, 'utf8'), /^pid \d+$/, 'the file holds one writer\'s complete content')
  assert.deepEqual(readdirSync(dir).sort(), ['lock', 'race.mjs'])
})

test('appendFile appends with single writes and creates the file', () => {
  const dir = tmp()
  const file = join(dir, 'journal', 'journal.jsonl')
  assert.equal(fsx.appendFile(file, '{"seq":1}\n'), 10)
  assert.equal(fsx.appendFile(file, Buffer.from('{"seq":2}\n'), { fsync: true }), 10)
  assert.equal(readFileSync(file, 'utf8'), '{"seq":1}\n{"seq":2}\n')
})

test('copyFile copies atomically, creating directories, and reports a missing source', () => {
  const dir = tmp()
  const source = join(dir, 'io', 'report.json')
  mkdirSync(dirname(source))
  writeFileSync(source, '{"status":"blocked"}')
  const destination = join(dir, 'evidence', 'T0001', '1', 'report.json')
  fsx.copyFile(source, destination)
  assert.equal(readFileSync(destination, 'utf8'), '{"status":"blocked"}')
  assert.deepEqual(readdirSync(dirname(destination)), ['report.json'])
  assert.throws(() => fsx.copyFile(join(dir, 'absent'), join(dir, 'x')), (e) => e instanceof RatchetError && e.code === 'E_FILE_MISSING')
  assert.equal(existsSync(join(dir, 'x')), false)
})

test('readFileLimited reads at most the limit and says when there was more', () => {
  const dir = tmp()
  const file = join(dir, 'report.json')
  writeFileSync(file, '0123456789')
  assert.deepEqual(fsx.readFileLimited(file, 100), { data: Buffer.from('0123456789'), size: 10, truncated: false })
  assert.deepEqual(fsx.readFileLimited(file, 10), { data: Buffer.from('0123456789'), size: 10, truncated: false })
  assert.deepEqual(fsx.readFileLimited(file, 4), { data: Buffer.from('0123'), size: 10, truncated: true })
  assert.deepEqual(fsx.readFileLimited(file, 0), { data: Buffer.alloc(0), size: 10, truncated: true })
  assert.equal(fsx.readFileLimited(join(dir, 'absent'), 10), null)
  assert.throws(() => fsx.readFileLimited(file, -1), TypeError)
  assert.equal(fsx.readFileLimited(file, 3, 4).data.toString(), '456')
  assert.equal(fsx.readFileLimited(file, 100, -3).data.toString(), '789')
  assert.equal(fsx.readFileLimited(file, 100, -100).data.toString(), '0123456789')
  assert.equal(fsx.readFileLimited(file, 100, 15).data.length, 0)
  assert.throws(() => fsx.readFileLimited(file, 4, 1.2), TypeError)
})

test('readFileLimited refuses anything that is not a plain file, without blocking', () => {
  const dir = tmp()
  const secret = join(dir, 'secret')
  writeFileSync(secret, 'held-out')
  const link = join(dir, 'report.json')
  symlinkSync(secret, link)
  assert.throws(() => fsx.readFileLimited(link, 100), (e) => e instanceof RatchetError && e.code === 'E_FILE_NOT_REGULAR')
  assert.throws(() => fsx.readFileLimited(dir, 100), (e) => e instanceof RatchetError && e.code === 'E_FILE_NOT_REGULAR')

  const fifo = join(dir, 'fifo.json')
  const made = spawnSync('mkfifo', [fifo])
  assert.equal(made.status, 0, 'mkfifo is available on macOS and Linux')
  const started = Date.now()
  assert.throws(() => fsx.readFileLimited(fifo, 100), (e) => e instanceof RatchetError && e.code === 'E_FILE_NOT_REGULAR')
  assert.ok(Date.now() - started < 2000, 'opening a FIFO must not wait for a writer')
})

test('fileType, exists, isFile and isDirectory do not follow a final symlink', () => {
  const dir = tmp()
  const file = join(dir, 'file')
  writeFileSync(file, 'x')
  const sub = join(dir, 'sub')
  mkdirSync(sub)
  const toFile = join(dir, 'to-file')
  symlinkSync(file, toFile)
  const dangling = join(dir, 'dangling')
  symlinkSync(join(dir, 'nowhere'), dangling)

  assert.equal(fsx.fileType(file), 'file')
  assert.equal(fsx.fileType(sub), 'dir')
  assert.equal(fsx.fileType(toFile), 'symlink')
  assert.equal(fsx.fileType(dangling), 'symlink')
  assert.equal(fsx.fileType(join(dir, 'absent')), null)
  assert.equal(fsx.fileType(join(file, 'below-a-file')), null)

  assert.equal(fsx.exists(file), true)
  assert.equal(fsx.exists(dangling), true, 'a dangling link is still a directory entry')
  assert.equal(fsx.exists(join(dir, 'absent')), false)
  assert.equal(fsx.isFile(file), true)
  assert.equal(fsx.isFile(toFile), false)
  assert.equal(fsx.isFile(sub), false)
  assert.equal(fsx.isDirectory(sub), true)
  assert.equal(fsx.isDirectory(file), false)
})

test('directory helpers: ensureDir, listDir, walkFiles, makeTempDir, emptyDir', () => {
  const dir = tmp()
  const deep = join(dir, 'a', 'b', 'c')
  assert.equal(fsx.ensureDir(deep), deep)
  assert.equal(fsx.ensureDir(deep), deep, 'idempotent')
  assert.equal(lstatSync(deep).isDirectory(), true)

  assert.deepEqual(fsx.listDir(join(dir, 'absent')), [])
  writeFileSync(join(dir, 'b.txt'), '')
  writeFileSync(join(dir, 'B.txt'), '')
  writeFileSync(join(dir, '.hidden'), '')
  const names = fsx.listDir(dir)
  assert.deepEqual(names, [...names].sort())
  assert.ok(names.includes('.hidden') && names.includes('a') && names.includes('b.txt'))

  const tree = join(dir, 'heldout')
  mkdirSync(join(tree, 'T1', 'V1'), { recursive: true })
  mkdirSync(join(tree, 'empty'), { recursive: true })
  writeFileSync(join(tree, 'T1', 'V1', 'check.mjs'), '')
  writeFileSync(join(tree, 'T1', 'a.txt'), '')
  writeFileSync(join(tree, 'z.txt'), '')
  symlinkSync(dir, join(tree, 'loop'))
  assert.deepEqual(fsx.walkFiles(tree), ['T1/V1/check.mjs', 'T1/a.txt', 'loop', 'z.txt'])
  assert.deepEqual(fsx.walkFiles(join(dir, 'absent')), [])

  const one = fsx.makeTempDir(join(dir, 'temps'), 'scratch-')
  const two = fsx.makeTempDir(join(dir, 'temps'), 'scratch-')
  assert.notEqual(one, two)
  assert.ok(one.startsWith(join(dir, 'temps', 'scratch-')))
  assert.equal(lstatSync(one).isDirectory(), true)

  assert.equal(fsx.emptyDir(tree), tree)
  assert.deepEqual(readdirSync(tree), [])
  assert.equal(existsSync(join(dir, 'b.txt')), true, 'emptying a tree does not follow its symlinks')
  const fresh = join(dir, 'fresh')
  fsx.emptyDir(fresh)
  assert.deepEqual(readdirSync(fresh), [])
})

test('removeFile removes one entry and says whether there was one', () => {
  const dir = tmp()
  const file = join(dir, 'PAUSE')
  writeFileSync(file, '')
  assert.equal(fsx.removeFile(file), true)
  assert.equal(fsx.removeFile(file), false)
})

test('removeRecursive removes a tree, tolerates a missing path, and never follows symlinks', () => {
  const dir = tmp()
  const outside = join(dir, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'precious.txt'), 'keep me')

  const tree = join(dir, 'work root', 'scratch')
  mkdirSync(join(tree, 'deep', 'er'), { recursive: true })
  writeFileSync(join(tree, 'deep', 'er', 'file'), 'x')
  symlinkSync(outside, join(tree, 'link-to-dir'))
  symlinkSync(join(outside, 'precious.txt'), join(tree, 'link-to-file'))

  fsx.removeRecursive(tree)
  assert.equal(existsSync(tree), false)
  assert.equal(readFileSync(join(outside, 'precious.txt'), 'utf8'), 'keep me')

  fsx.removeRecursive(tree)
  fsx.removeRecursive(join(dir, 'never', 'existed'))

  const single = join(dir, 'single-file')
  writeFileSync(single, 'x')
  fsx.removeRecursive(single)
  assert.equal(existsSync(single), false)
})

test('removeRecursive removes read-only directories, as agents and build tools leave them', () => {
  const dir = tmp()
  const tree = join(dir, 'scratch')
  const locked = join(tree, 'pkg', 'mod')
  mkdirSync(locked, { recursive: true })
  writeFileSync(join(locked, 'file.go'), 'x')
  chmodSync(join(locked, 'file.go'), 0o444)
  chmodSync(locked, 0o555)
  chmodSync(join(tree, 'pkg'), 0o555)
  // An unprivileged plain rm cannot remove this tree (root can remove anything, so nothing to show there).
  if (process.getuid() !== 0) assert.throws(() => rmSync(tree, { recursive: true, force: true }))
  fsx.removeRecursive(tree)
  assert.equal(existsSync(tree), false)
})

test('removeRecursive refuses paths that could not be a directory ratchet created', () => {
  const refused = (target) =>
    assert.throws(() => fsx.removeRecursive(target), (e) => e instanceof RatchetError && e.code === 'E_UNSAFE_REMOVE', String(target))
  refused('')
  refused('relative/path')
  refused('.')
  refused('/')
  refused('/tmp')
  refused('/Users')
  refused(homedir())
  refused(`${homedir()}/`)
  refused(undefined)
  assert.throws(() => fsx.emptyDir('/'), (e) => e.code === 'E_UNSAFE_REMOVE')
})

test('realpathAllowMissing resolves the existing part and keeps the missing rest', () => {
  const dir = tmp()
  const real = join(dir, 'real')
  mkdirSync(real)
  const link = join(dir, 'link')
  symlinkSync(real, link)
  assert.equal(fsx.realpathAllowMissing(real), real)
  assert.equal(fsx.realpathAllowMissing(link), real)
  assert.equal(fsx.realpathAllowMissing(join(link, 'not', 'yet')), join(real, 'not', 'yet'))
  assert.equal(fsx.realpathAllowMissing(join(dir, 'absent', 'x')), join(dir, 'absent', 'x'))
  // The system temp directory is itself behind a symlink on macOS (/var -> /private/var).
  assert.equal(fsx.realpathAllowMissing(join(tmpdir(), 'ratchet-missing-xyz')), join(realpathSync(tmpdir()), 'ratchet-missing-xyz'))
})
