import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync,
  unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { RatchetError, exitCodeFor } from '../../src/errors.mjs'
import { jsonText } from '../../src/fsx.mjs'
import { MANIFEST_VERSION, createIntegrity, dshPatchFiles } from '../../src/integrity.mjs'
import { createJournal } from '../../src/journal.mjs'
import { createPaths } from '../../src/paths.mjs'

const SRC = fileURLToPath(new URL('../../src/', import.meta.url))
const created = []
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet integrity ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

const sha = (data) => createHash('sha256').update(data).digest('hex')
const EMPTY = sha('')

/** A state directory (with a space in its path) and the integrity helpers bound to it. */
function project({ patchFiles } = {}) {
  const root = tmp()
  const paths = createPaths({ stateDir: join(root, 'state dir'), workRoot: join(root, 'work') })
  const integrity = createIntegrity({ paths, ...(patchFiles ? { patchFiles } : {}) })
  const clock = { iso: () => new Date().toISOString() }
  const journal = createJournal({ paths, integrity, clock })
  const manifest = () => JSON.parse(readFileSync(paths.integrity(), 'utf8'))
  const setManifest = (value) => writeFileSync(paths.integrity(), jsonText(value))
  return { root, paths, integrity, journal, manifest, setManifest }
}

function put(file, content) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

const violation = (path, reason) => ({ path, reason })
const isViolation = (paths) => (error) => {
  assert.ok(error instanceof RatchetError)
  assert.equal(error.code, 'E_INTEGRITY_VIOLATION')
  assert.deepEqual(error.details.paths, paths)
  return true
}

// ---------------------------------------------------------------------------------------------
// Sealed write
// ---------------------------------------------------------------------------------------------

test('a sealed write puts the file in place and records the SHA-256 it wrote', () => {
  const p = project()
  const config = { version: 1, note: 'héllo' }
  const digest = p.integrity.writeJson(p.paths.config(), config)
  assert.equal(readFileSync(p.paths.config(), 'utf8'), jsonText(config))
  assert.equal(digest, sha(jsonText(config)))
  p.integrity.write(p.paths.decisions(), '# Decisions\n')
  p.integrity.write(p.paths.task('T0001'), Buffer.from('{"id":"T0001"}\n'))

  assert.deepEqual(p.manifest(), {
    version: MANIFEST_VERSION,
    files: {
      'DECISIONS.md': sha('# Decisions\n'),
      'config.json': sha(jsonText(config)),
      'tasks/T0001.json': sha('{"id":"T0001"}\n'),
    },
    journal: null,
    pending: null,
  })
  assert.equal(p.integrity.covers(p.paths.config()), true)
  assert.equal(p.integrity.covers(p.paths.task('T0002')), false)
  assert.deepEqual(p.integrity.verify(), { ok: true, paths: [], violations: [] })
  assert.deepEqual(readdirSync(p.paths.stateDir).sort(), ['DECISIONS.md', 'config.json', 'integrity.json', 'tasks'], 'no temporary file and no mutex is left behind')

  // Rewriting replaces the entry.
  p.integrity.write(p.paths.decisions(), '# Decisions\n\n## 2026-01-01\nKeep it.\n')
  assert.equal(p.manifest().files['DECISIONS.md'], sha('# Decisions\n\n## 2026-01-01\nKeep it.\n'))
  assert.equal(p.integrity.verify().ok, true)
  assert.deepEqual(p.integrity.manifest(), p.manifest())
})

test('the pending entry is recorded before the file is renamed into place', () => {
  const p = project()
  p.integrity.write(p.paths.task('T1'), 'old\n')
  // Make the rename impossible: the target becomes a non-empty directory.
  unlinkSync(p.paths.task('T1'))
  put(join(p.paths.task('T1'), 'in the way'), 'x')
  assert.throws(() => p.integrity.write(p.paths.task('T1'), 'new\n'))
  const m = p.manifest()
  assert.deepEqual(m.pending, { path: 'tasks/T1.json', sha256: sha('new\n') }, 'pending names the path and the hash of the new content')
  assert.equal(m.files['tasks/T1.json'], sha('old\n'), 'the entry still holds the old hash')
  assert.deepEqual(readdirSync(p.paths.tasksDir()), ['T1.json'], 'the staged temporary file was removed')
})

test('verification accepts the old or the pending content for the pending path, and nothing else', () => {
  const p = project()
  p.integrity.write(p.paths.state(), 'old\n')
  p.integrity.write(p.paths.config(), 'config\n')
  const crashed = { ...p.manifest(), pending: { path: 'state.json', sha256: sha('new\n') } }

  // Crash after recording pending, before the rename: the file is still old.
  p.setManifest(crashed)
  assert.equal(p.integrity.verify().ok, true)
  // Crash after the rename, before the entry was committed: the file is new.
  writeFileSync(p.paths.state(), 'new\n')
  assert.equal(p.integrity.verify().ok, true)
  // Anything else is a violation, and the pending entry excuses no other path.
  writeFileSync(p.paths.state(), 'something else\n')
  assert.deepEqual(p.integrity.verify().violations, [violation('state.json', 'modified')])
  writeFileSync(p.paths.state(), 'new\n')
  writeFileSync(p.paths.config(), 'new\n')
  assert.deepEqual(p.integrity.verify().paths, ['config.json'])
})

test('the next write resolves a pending entry a crash left behind', () => {
  const p = project()
  p.integrity.write(p.paths.state(), 'old\n')
  // The rename happened, the commit did not.
  p.setManifest({ ...p.manifest(), pending: { path: 'state.json', sha256: sha('new\n') } })
  writeFileSync(p.paths.state(), 'new\n')
  p.integrity.write(p.paths.config(), 'config\n')
  let m = p.manifest()
  assert.equal(m.pending, null)
  assert.equal(m.files['state.json'], sha('new\n'), 'the pending hash became the entry')
  assert.equal(p.integrity.verify().ok, true)

  // The rename did not happen: the old entry stays.
  p.setManifest({ ...m, pending: { path: 'state.json', sha256: sha('never written\n') } })
  p.integrity.write(p.paths.config(), 'config 2\n')
  m = p.manifest()
  assert.equal(m.pending, null)
  assert.equal(m.files['state.json'], sha('new\n'))
  assert.equal(p.integrity.verify().ok, true)

  // The file is neither: the old entry stays, so the violation stays visible.
  p.setManifest({ ...m, pending: { path: 'state.json', sha256: sha('never written\n') } })
  writeFileSync(p.paths.state(), 'tampered\n')
  p.integrity.write(p.paths.config(), 'config 3\n')
  assert.deepEqual(p.integrity.verify().violations, [violation('state.json', 'modified')])

  // A pending first write of a new file, never renamed: no entry appears.
  const q = project()
  q.integrity.write(q.paths.config(), 'config\n')
  q.setManifest({ ...q.manifest(), pending: { path: 'tasks/T9.json', sha256: sha('x') } })
  assert.equal(q.integrity.verify().ok, true)
  q.integrity.write(q.paths.config(), 'config 2\n')
  assert.deepEqual(Object.keys(q.manifest().files), ['config.json'])
})

test('sealed removal: the file and its entry go, through the same pending protocol', () => {
  const p = project()
  p.integrity.write(p.paths.task('T1'), 'one\n')
  p.integrity.write(p.paths.task('T2'), 'two\n')
  assert.equal(p.integrity.remove(p.paths.task('T1')), true)
  assert.ok(!existsSync(p.paths.task('T1')))
  assert.deepEqual(Object.keys(p.manifest().files), ['tasks/T2.json'])
  assert.equal(p.integrity.verify().ok, true)
  assert.equal(p.integrity.remove(p.paths.task('T1')), false, 'removing what is not there is not an error')

  // Crash states of a removal: pending with a null hash accepts "still there" and "gone".
  p.setManifest({ ...p.manifest(), pending: { path: 'tasks/T2.json', sha256: null } })
  assert.equal(p.integrity.verify().ok, true)
  unlinkSync(p.paths.task('T2'))
  assert.equal(p.integrity.verify().ok, true)
  p.integrity.write(p.paths.config(), 'c\n')
  assert.deepEqual(Object.keys(p.manifest().files), ['config.json'], 'the removal was completed')

  // Deleting a covered file without the helper is a violation.
  unlinkSync(p.paths.config())
  assert.deepEqual(p.integrity.verify().violations, [violation('config.json', 'missing')])
})

test('removeTree removes every covered file under a directory and the directory itself', () => {
  const p = project()
  const dir = p.paths.heldoutCheckDir('T1', 'V1')
  p.integrity.write(join(dir, 'check.mjs'), 'a\n')
  p.integrity.write(join(dir, 'fixtures', 'data.json'), '{}\n')
  p.integrity.write(join(p.paths.heldoutCheckDir('T1', 'V2'), 'check.mjs'), 'b\n')
  put(join(dir, 'unsealed-leftover.txt'), 'x')
  assert.equal(p.integrity.removeTree(dir), 2)
  assert.ok(!existsSync(dir))
  assert.deepEqual(Object.keys(p.manifest().files), ['heldout/T1/V2/check.mjs'])
  assert.equal(p.integrity.verify().ok, true)
})

test('paths ratchet manages itself cannot be sealed as ordinary files', () => {
  const p = project()
  for (const file of [p.paths.integrity(), p.paths.lock(), p.paths.journal()]) {
    assert.throws(() => p.integrity.write(file, 'x'), (error) => error instanceof RatchetError && error.code === 'E_INTEGRITY_PATH')
    assert.throws(() => p.integrity.remove(file), (error) => error instanceof RatchetError && error.code === 'E_INTEGRITY_PATH')
  }
  assert.throws(() => p.integrity.write('relative/path.json', 'x'), TypeError)
  assert.throws(() => p.integrity.write(p.paths.config(), { not: 'bytes' }), TypeError)
  assert.ok(!existsSync(p.paths.integrity()), 'nothing was written')
})

test('a refusing confirm hook stops every sealed mutation before anything is written; journal appends are not guarded', () => {
  const root = tmp()
  const paths = createPaths({ stateDir: join(root, 'state dir'), workRoot: join(root, 'work') })
  let lockLost = false
  let asked = 0
  const integrity = createIntegrity({
    paths,
    confirm: () => {
      asked += 1
      if (lockLost) throw new RatchetError('E_LOCK_LOST', 'the lock is gone')
    },
  })
  integrity.write(paths.config(), 'config\n')
  integrity.write(join(paths.heldoutDir(), 'probe.mjs'), 'probe\n')
  assert.equal(asked, 2, 'the hook is asked before each sealed write')
  const before = readFileSync(paths.integrity(), 'utf8')

  lockLost = true
  const refusedWrite = (error) => error instanceof RatchetError && error.code === 'E_LOCK_LOST'
  assert.throws(() => integrity.write(paths.state(), 'state\n'), refusedWrite)
  assert.throws(() => integrity.writeJson(paths.task('T1'), { id: 'T1' }), refusedWrite)
  assert.throws(() => integrity.update(paths.config(), () => 'changed\n'), refusedWrite)
  assert.throws(() => integrity.updateJson(paths.state(), () => ({ n: 1 })), refusedWrite)
  assert.throws(() => integrity.remove(paths.config()), refusedWrite)
  assert.throws(() => integrity.removeTree(paths.heldoutDir()), refusedWrite)
  assert.throws(() => integrity.trust(), refusedWrite)
  assert.equal(readFileSync(paths.integrity(), 'utf8'), before, 'the manifest is untouched')
  assert.equal(readFileSync(paths.config(), 'utf8'), 'config\n')
  assert.ok(existsSync(join(paths.heldoutDir(), 'probe.mjs')))
  assert.ok(!existsSync(paths.state()) && !existsSync(paths.task('T1')))

  // Reading, verifying and journaling still work for a process that lost the lock.
  assert.equal(integrity.verify().ok, true)
  assert.equal(integrity.journalAppend((seq) => `{"seq":${seq}}\n`).seq, 1)
  assert.equal(integrity.verify().ok, true)
})

// ---------------------------------------------------------------------------------------------
// The covered set and verification
// ---------------------------------------------------------------------------------------------

test('verification names every covered file that was changed, deleted or created outside ratchet', () => {
  const p = project()
  const i = p.integrity
  i.writeJson(p.paths.config(), { version: 1 })
  i.writeJson(p.paths.goalLock(), { sha256: 'x', approvedAt: 'now' })
  i.write(p.paths.decisions(), '# Decisions\n')
  i.writeJson(p.paths.state(), { tick: 1 })
  i.writeJson(p.paths.task('T0001'), { id: 'T0001' })
  i.writeJson(p.paths.task('T0002'), { id: 'T0002' })
  i.writeJson(p.paths.escalation('E0001'), { id: 'E0001' })
  i.write(join(p.paths.heldoutCheckDir('T0001', 'V1'), 'probe.mjs'), 'probe\n')
  assert.equal(i.verify().ok, true)

  writeFileSync(p.paths.config(), '{"version":1,"tick":{"maxAttempts":9}}\n') // edited
  appendFileSync(p.paths.decisions(), '\n## A ruling nobody made\n') // appended
  unlinkSync(p.paths.task('T0002')) // deleted
  put(p.paths.task('forged'), '{"id":"forged"}\n') // created
  put(p.paths.escalation('E0002'), '{}\n') // created
  put(p.paths.lessons(), 'do whatever\n') // created
  put(join(p.paths.heldoutDir(), 'T0001', 'V1', 'extra.mjs'), 'x\n') // created inside the heldout tree
  writeFileSync(join(p.paths.heldoutCheckDir('T0001', 'V1'), 'probe.mjs'), 'weakened\n') // edited

  const result = i.verify()
  assert.equal(result.ok, false)
  assert.deepEqual(result.violations, [
    violation('DECISIONS.md', 'modified'),
    violation('LESSONS.md', 'unsealed'),
    violation('config.json', 'modified'),
    violation('escalations/E0002.json', 'unsealed'),
    violation('heldout/T0001/V1/extra.mjs', 'unsealed'),
    violation('heldout/T0001/V1/probe.mjs', 'modified'),
    violation('tasks/T0002.json', 'missing'),
    violation('tasks/forged.json', 'unsealed'),
  ])
  assert.deepEqual(result.paths, result.violations.map((v) => v.path))
  assert.ok(result.paths.every((path) => !path.startsWith('/') && !path.includes('\\')), 'paths are relative to the state directory, with POSIX separators')
})

test('files outside the covered set are not verified, and crash leftovers are not violations', () => {
  const p = project()
  p.integrity.writeJson(p.paths.config(), { version: 1 })
  put(p.paths.goal(), '# Goal\n') // covered by goal.lock.json's hash, not by the manifest
  put(p.paths.checkpoint(), 'now\n')
  put(p.paths.evidence('T1', 1, 'check.out'), 'output\n')
  put(p.paths.pause(), '')
  put(join(p.paths.tasksDir(), '.T1.json.tmp-123-0123456789ab'), 'a staged write a crash left behind')
  put(join(p.paths.tasksDir(), 'notes.txt'), 'not a task file')
  put(join(p.paths.heldoutDir(), '.x.tmp-9-0123456789ab'), 'leftover')
  put(p.paths.journalRotated(1), '{"ts":"t","seq":1,"type":"x"}\n')
  assert.deepEqual(p.integrity.verify(), { ok: true, paths: [], violations: [] })
})

test('a covered path that is not a regular file is a violation', () => {
  const p = project()
  p.integrity.write(p.paths.task('T1'), 'one\n')
  unlinkSync(p.paths.task('T1'))
  const elsewhere = join(p.root, 'elsewhere.json')
  writeFileSync(elsewhere, 'one\n')
  symlinkSync(elsewhere, p.paths.task('T1'))
  assert.deepEqual(p.integrity.verify().violations, [violation('tasks/T1.json', 'not-a-file')])
})

test('every file named in a dsh runner\'s patches must be covered, wherever it lives', () => {
  const root = tmp()
  const outside = join(root, 'overlays', 'my overlay.yml')
  const config = {
    runners: {
      local: { preset: 'dsh', patches: [] },
      other: { preset: 'dsh', patches: [outside] },
      cmd: { preset: 'command', argv: ['x'] },
    },
  }
  const p = project({ patchFiles: () => dshPatchFiles(config) })
  const inside = p.paths.dshOverlay()
  config.runners.local.patches.push(inside)
  assert.deepEqual(dshPatchFiles(config).sort(), [inside, outside].sort())
  assert.deepEqual(dshPatchFiles({ runners: {} }), [])

  assert.deepEqual(p.integrity.verify().violations, [violation(outside, 'missing'), violation('dsh/worker.patch.yml', 'missing')].sort((a, b) => (a.path < b.path ? -1 : 1)))
  put(outside, 'rows: []\n')
  put(inside, '- id: x\n')
  assert.deepEqual(p.integrity.verify().paths.sort(), [outside, 'dsh/worker.patch.yml'].sort(), 'present but never sealed')
  assert.ok(p.integrity.verify().violations.every((v) => v.reason === 'unsealed'))

  p.integrity.write(outside, 'rows: []\n')
  p.integrity.write(inside, '- id: x\n')
  assert.equal(p.integrity.verify().ok, true)
  assert.equal(p.manifest().files[outside], sha('rows: []\n'), 'a file outside the state directory is keyed by its absolute path')
  assert.equal(p.manifest().files['dsh/worker.patch.yml'], sha('- id: x\n'))

  appendFileSync(inside, '- id: sandbox-policy\n  disabled: true\n')
  appendFileSync(outside, 'more\n')
  const result = p.integrity.verify()
  assert.deepEqual(result.violations.map((v) => v.reason), ['modified', 'modified'])
  assert.ok(result.paths.some((path) => path.endsWith('worker.patch.yml')))
  assert.ok(result.paths.includes(outside))
})

test('the receipt named by every accepted.receipt must be covered', () => {
  const p = project()
  const receipt = p.paths.evidence('T0001', 2, 'gate.json')
  const other = p.paths.evidence('T0001', 1, 'gate.json')
  put(other, '{"result":"gate-fail"}\n') // a receipt no accepted task names: not covered
  p.integrity.writeJson(p.paths.task('T0001'), { id: 'T0001', status: 'ready', accepted: null })
  assert.equal(p.integrity.verify().ok, true)

  p.integrity.writeJson(p.paths.task('T0001'), { id: 'T0001', status: 'accepted', accepted: { commit: 'c', receipt: 'evidence/T0001/2/gate.json' } })
  assert.deepEqual(p.integrity.verify().violations, [violation('evidence/T0001/2/gate.json', 'missing')])
  put(receipt, '{"result":"pass"}\n')
  assert.deepEqual(p.integrity.verify().violations, [violation('evidence/T0001/2/gate.json', 'unsealed')], 'a receipt written without the sealed-write helper')
  p.integrity.write(receipt, '{"result":"pass"}\n')
  assert.equal(p.integrity.verify().ok, true)
  writeFileSync(receipt, '{"result":"pass","tree":"forged"}\n')
  assert.deepEqual(p.integrity.verify().violations, [violation('evidence/T0001/2/gate.json', 'modified')])
  unlinkSync(receipt)
  assert.deepEqual(p.integrity.verify().violations, [violation('evidence/T0001/2/gate.json', 'missing')])
})

test('a manifest that is missing or unreadable hides nothing', () => {
  const p = project()
  assert.equal(p.integrity.verify().ok, true, 'a brand-new state directory has nothing to verify')
  p.integrity.write(p.paths.config(), 'c\n')
  p.integrity.write(p.paths.task('T1'), 't\n')

  unlinkSync(p.paths.integrity())
  assert.deepEqual(p.integrity.verify().violations, [violation('config.json', 'unsealed'), violation('tasks/T1.json', 'unsealed')])

  writeFileSync(p.paths.integrity(), '{ this is not json')
  assert.deepEqual(p.integrity.verify().violations, [
    violation('config.json', 'unsealed'), violation('integrity.json', 'corrupt'), violation('tasks/T1.json', 'unsealed'),
  ])
  writeFileSync(p.paths.integrity(), jsonText({ version: 99, files: {} }))
  assert.ok(p.integrity.verify().paths.includes('integrity.json'))
  writeFileSync(p.paths.integrity(), jsonText({ version: 1, files: { 'config.json': 'not-a-hash' }, journal: null, pending: null }))
  assert.ok(p.integrity.verify().paths.includes('integrity.json'))

  // Writing still works (the violation has to be journaled somewhere), and does not launder the rest.
  p.integrity.write(p.paths.state(), 's\n')
  assert.deepEqual(p.integrity.verify().violations, [violation('config.json', 'unsealed'), violation('tasks/T1.json', 'unsealed')])
})

// ---------------------------------------------------------------------------------------------
// trust
// ---------------------------------------------------------------------------------------------

test('trust re-seals the covered set from disk', () => {
  const root = tmp()
  const patch = join(root, 'hand-written overlay.yml')
  const p = project({ patchFiles: () => [patch] })
  const i = p.integrity
  i.writeJson(p.paths.config(), { version: 1 })
  i.writeJson(p.paths.task('T1'), { id: 'T1', accepted: { receipt: 'evidence/T1/1/gate.json' } })
  i.writeJson(p.paths.task('T2'), { id: 'T2' })
  i.write(p.paths.evidence('T1', 1, 'gate.json'), '{"result":"pass"}\n')
  i.write(p.paths.evidence('T2', 1, 'gate.json'), '{"result":"gate-fail"}\n')
  p.journal.append('tick.start', { tick: 1 })
  p.journal.append('tick.end', { tick: 1 })

  // The human edits by hand: config, a new LESSONS.md, a heldout file, the overlay; and deletes a task.
  writeFileSync(p.paths.config(), jsonText({ version: 1, tick: { maxAttempts: 3 } }))
  put(p.paths.lessons(), 'Prefer small diffs.\n')
  put(join(p.paths.heldoutDir(), 'metric.mjs'), 'console.log(1)\n')
  put(patch, 'rows: []\n')
  unlinkSync(p.paths.task('T2'))
  unlinkSync(p.paths.evidence('T2', 1, 'gate.json'))
  assert.deepEqual(i.verify().paths, [patch, 'LESSONS.md', 'config.json', 'evidence/T2/1/gate.json', 'heldout/metric.mjs', 'tasks/T2.json'].sort())

  const sealed = i.trust()
  assert.equal(i.verify().ok, true)
  const m = p.manifest()
  assert.deepEqual(Object.keys(m.files).sort(), [patch, 'LESSONS.md', 'config.json', 'evidence/T1/1/gate.json', 'heldout/metric.mjs', 'tasks/T1.json'].sort())
  assert.equal(m.files['config.json'], sha(jsonText({ version: 1, tick: { maxAttempts: 3 } })))
  assert.equal(m.pending, null)
  assert.equal(sealed.files, 6)
  assert.deepEqual(m.journal, { bytes: readFileSync(p.paths.journal()).length, sha256: sha(readFileSync(p.paths.journal())), seq: 2 })
  assert.equal(p.journal.append('tick.start', { tick: 2 }).seq, 3, 'seq continues after trust')
  assert.equal(i.verify().ok, true)
})

test('trust rebuilds a lost manifest, re-deriving the journal sequence from the journal itself', () => {
  const p = project()
  p.integrity.write(p.paths.config(), 'c\n')
  for (let n = 1; n <= 4; n++) p.journal.append('tick.start', { tick: n })
  unlinkSync(p.paths.integrity())
  appendFileSync(p.paths.journal(), '{"ts":"x","seq":9,"type":"human.note"}\n')
  assert.equal(p.integrity.verify().ok, false)
  p.integrity.trust()
  assert.equal(p.integrity.verify().ok, true)
  assert.equal(p.manifest().journal.seq, 9)
  assert.equal(p.journal.append('tick.start', { tick: 5 }).seq, 10)
})

// ---------------------------------------------------------------------------------------------
// Read-modify-write
// ---------------------------------------------------------------------------------------------

test('updateJson reads, changes and seals in one step, and refuses a file changed outside ratchet', () => {
  const p = project()
  const file = p.paths.state()
  assert.deepEqual(p.integrity.updateJson(file, (value) => ({ ...(value ?? { n: 0 }), n: 1 })), { n: 1 }, 'a missing file starts from the fallback')
  assert.deepEqual(p.integrity.updateJson(file, (value) => ({ ...value, n: value.n + 1 })), { n: 2 })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { n: 2 })
  assert.equal(p.manifest().files['state.json'], sha(jsonText({ n: 2 })))
  assert.deepEqual(p.integrity.updateJson(file, () => undefined), { n: 2 }, 'returning undefined leaves the file alone')
  assert.deepEqual(p.integrity.updateJson(join(p.paths.stateDir, 'other.json'), (value) => value, { fallback: { fresh: true } }), { fresh: true })

  writeFileSync(file, jsonText({ n: 100 }))
  assert.throws(() => p.integrity.updateJson(file, (value) => ({ ...value, n: value.n + 1 })), isViolation(['state.json']))
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { n: 100 }, 'nothing was written')
  assert.equal(p.manifest().files['state.json'], sha(jsonText({ n: 2 })), 'the tampered content was not laundered into the manifest')
  unlinkSync(file)
  assert.throws(() => p.integrity.updateJson(file, () => ({ n: 1 })), isViolation(['state.json']))
  put(p.paths.lessons(), 'by hand\n')
  assert.throws(() => p.integrity.update(p.paths.lessons(), (bytes) => `${bytes}more\n`), isViolation(['LESSONS.md']))
  assert.equal(exitCodeFor(new RatchetError('E_INTEGRITY_VIOLATION', 'x')), 1)

  p.integrity.write(p.paths.decisions(), '# Decisions\n')
  p.integrity.update(p.paths.decisions(), (bytes) => `${bytes.toString('utf8')}\n## ruling\n`)
  assert.equal(readFileSync(p.paths.decisions(), 'utf8'), '# Decisions\n\n## ruling\n')
  assert.equal(p.integrity.verify().paths.includes('DECISIONS.md'), false)
})

// ---------------------------------------------------------------------------------------------
// The journal entry
// ---------------------------------------------------------------------------------------------

test('the journal is covered by byte length and SHA-256, kept current by a running hash', () => {
  const p = project()
  const i = p.integrity
  const lines = []
  for (let n = 1; n <= 25; n++) {
    const result = i.journalAppend((seq) => {
      const line = `${JSON.stringify({ seq, text: 'é'.repeat(n) })}\n`
      lines.push(line)
      return line
    })
    assert.equal(result.seq, n)
    assert.equal(result.sealed, true)
  }
  const content = readFileSync(p.paths.journal())
  assert.equal(content.toString('utf8'), lines.join(''))
  assert.deepEqual(p.manifest().journal, { bytes: content.length, sha256: sha(content), seq: 25 })
  assert.equal(p.manifest().pending, null)
  assert.equal(i.verify().ok, true)

  // Another process appended in between (a new instance has no running hash for it).
  const other = createIntegrity({ paths: p.paths })
  assert.equal(other.journalAppend((seq) => `{"seq":${seq},"from":"other"}\n`).seq, 26)
  assert.equal(i.journalAppend((seq) => `{"seq":${seq},"from":"first"}\n`).seq, 27, 'the first instance catches up with what the other appended')
  const after = readFileSync(p.paths.journal())
  assert.deepEqual(p.manifest().journal, { bytes: after.length, sha256: sha(after), seq: 27 })
  assert.equal(i.verify().ok, true)

  assert.throws(() => i.journalAppend(() => 'no newline'), TypeError)
  assert.throws(() => i.journalAppend(() => 'two\nlines\n'), TypeError)
  assert.equal(readFileSync(p.paths.journal()).length, after.length, 'a rejected line is not appended')
})

test('journal crash states: old or pending is accepted; a leftover pending entry is resolved by the next append', () => {
  const p = project()
  const i = p.integrity
  i.journalAppend((seq) => `{"seq":${seq}}\n`)
  const sealed = p.manifest()
  const old = readFileSync(p.paths.journal())
  const extra = '{"seq":2}\n'
  const next = Buffer.concat([old, Buffer.from(extra)])
  const pending = { path: 'journal/journal.jsonl', bytes: next.length, sha256: sha(next), seq: 2 }

  // Pending recorded, line not appended.
  p.setManifest({ ...sealed, pending })
  assert.equal(i.verify().ok, true)
  assert.equal(createIntegrity({ paths: p.paths }).journalAppend((seq) => `{"seq":${seq}}\n`).seq, 2, 'the sequence number that was never written is used')
  assert.equal(i.verify().ok, true)

  // Pending recorded and line appended, entry not committed.
  const q = project()
  q.integrity.journalAppend((seq) => `{"seq":${seq}}\n`)
  const before = q.manifest()
  const qOld = readFileSync(q.paths.journal())
  const qNext = Buffer.concat([qOld, Buffer.from(extra)])
  q.setManifest({ ...before, pending: { path: 'journal/journal.jsonl', bytes: qNext.length, sha256: sha(qNext), seq: 2 } })
  appendFileSync(q.paths.journal(), extra)
  assert.equal(q.integrity.verify().ok, true)
  assert.equal(createIntegrity({ paths: q.paths }).journalAppend((seq) => `{"seq":${seq}}\n`).seq, 3)
  assert.equal(q.integrity.verify().ok, true)
  assert.equal(q.manifest().journal.seq, 3)
})

test('a journal changed outside ratchet stays a violation: appends still land, the entry is not re-derived from disk', () => {
  for (const { tamper, sizeChanged } of [
    { sizeChanged: true, tamper: (file) => appendFileSync(file, '{"ts":"t","seq":99,"type":"human.action","action":"pause"}\n') }, // a forged line
    { sizeChanged: true, tamper: (file) => truncateSync(file, 10) }, // history cut
    { sizeChanged: false, tamper: (file) => writeFileSync(file, readFileSync(file, 'utf8').replace('"tick":1', '"tick":7')) }, // an edit of the same length
    { sizeChanged: true, tamper: (file) => unlinkSync(file) }, // deleted
  ]) {
    const p = project()
    p.journal.append('tick.start', { tick: 1 })
    p.journal.append('tick.end', { tick: 1 })
    const sealed = p.manifest().journal
    tamper(p.paths.journal())
    assert.deepEqual(p.integrity.verify().paths, ['journal/journal.jsonl'])

    const event = p.journal.append('integrity.violation', { paths: ['journal/journal.jsonl'] })
    assert.equal(event.seq, 3, 'the sequence still advances')
    assert.ok(readFileSync(p.paths.journal(), 'utf8').endsWith(`${JSON.stringify(event)}\n`), 'the event is recorded')
    if (sizeChanged) assert.deepEqual(p.manifest().journal, { ...sealed, seq: 3 }, 'length and hash are left as they were sealed')
    assert.notEqual(p.manifest().journal.sha256, sha(readFileSync(p.paths.journal())), 'the entry is never computed from the tampered file')
    assert.deepEqual(p.integrity.verify().paths, ['journal/journal.jsonl'], 'the violation is still reported')
    assert.equal(p.journal.append('halt', { reason: 'integrity' }).seq, 4)
    assert.deepEqual(p.integrity.verify().paths, ['journal/journal.jsonl'])

    p.integrity.trust()
    assert.equal(p.integrity.verify().ok, true)
    assert.equal(p.journal.append('unhalt', { action: 'unhalt' }).seq, 5)
    assert.equal(p.integrity.verify().ok, true)
  }
})

// ---------------------------------------------------------------------------------------------
// Several processes
// ---------------------------------------------------------------------------------------------

const WRITER = `
import { createIntegrity } from ${JSON.stringify(join(SRC, 'integrity.mjs'))}
import { createJournal } from ${JSON.stringify(join(SRC, 'journal.mjs'))}
import { createPaths } from ${JSON.stringify(join(SRC, 'paths.mjs'))}
const [stateDir, workRoot, id, rounds] = process.argv.slice(2)
const paths = createPaths({ stateDir, workRoot })
const integrity = createIntegrity({ paths })
const journal = createJournal({ paths, integrity, clock: { iso: () => new Date().toISOString() }, maxBytes: 1500, keep: 50 })
process.stdout.write('ready\\n')
for (let n = 0; rounds === 'forever' || n < Number(rounds); n++) {
  integrity.writeJson(paths.task(id + '-' + (n % 3)), { id, n })
  journal.append('human.action', { action: 'write', by: id, n })
  integrity.updateJson(paths.state(), (value) => ({ count: (value?.count ?? 0) + 1 }))
  if (n % 4 === 3) integrity.remove(paths.task(id + '-' + ((n + 1) % 3)))
}
`

function writerScript() {
  const file = join(tmp(), 'writer.mjs')
  writeFileSync(file, WRITER)
  return file
}

function startWriter(script, p, id, rounds) {
  const child = spawn(process.execPath, [script, p.paths.stateDir, p.paths.workRoot, id, String(rounds)], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const ready = new Promise((resolve) => child.stdout.once('data', resolve))
  const done = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal, stderr })))
  return { child, ready, done }
}

test('writers in several processes never lose an entry, a journal line or a sequence number', async () => {
  const p = project()
  const script = writerScript()
  const rounds = 8
  const writers = ['a', 'b', 'c'].map((id) => startWriter(script, p, id, rounds))
  const results = await Promise.all(writers.map((writer) => writer.done))
  for (const result of results) assert.equal(result.code, 0, result.stderr)

  assert.deepEqual(p.integrity.verify(), { ok: true, paths: [], violations: [] })
  assert.equal(JSON.parse(readFileSync(p.paths.state(), 'utf8')).count, 3 * rounds, 'no read-modify-write was lost')
  const events = p.journal.read()
  assert.equal(events.length, 3 * rounds)
  assert.deepEqual(events.map((e) => e.seq), Array.from({ length: 3 * rounds }, (_, n) => n + 1), 'seq is gapless and in file order across processes and rotations')
  for (const id of ['a', 'b', 'c']) {
    assert.deepEqual(events.filter((e) => e.by === id).map((e) => e.n), Array.from({ length: rounds }, (_, n) => n))
  }
  assert.ok(readdirSync(p.paths.journalDir()).length > 1, 'the journal was rotated along the way')
  assert.equal(p.manifest().journal.seq, 3 * rounds)
})

test('a writer killed at an arbitrary moment never leaves a false violation behind', async () => {
  const p = project()
  const script = writerScript()
  p.integrity.writeJson(p.paths.config(), { version: 1 })
  for (let round = 0; round < 12; round++) {
    const writer = startWriter(script, p, `k${round}`, 'forever')
    await writer.ready
    await new Promise((resolve) => setTimeout(resolve, 5 + ((round * 37) % 90)))
    writer.child.kill('SIGKILL')
    await writer.done

    const result = p.integrity.verify()
    assert.deepEqual(result.violations, [], `after kill ${round}`)
    // The survivor carries on: its own writes resolve whatever the dead writer left pending.
    p.integrity.writeJson(p.paths.config(), { version: 1, round })
    p.journal.append('human.action', { action: 'survivor', round })
    assert.deepEqual(p.integrity.verify().violations, [], `after the survivor wrote, round ${round}`)
    assert.equal(p.manifest().pending, null)
  }
  const seqs = p.journal.read().map((e) => e.seq)
  assert.ok(seqs.every((seq, n) => n === 0 || seq > seqs[n - 1]), 'seq never repeats or goes back, even across kills')
})
