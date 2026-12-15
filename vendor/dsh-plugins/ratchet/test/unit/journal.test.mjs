import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { createManualClock } from '../../src/clock.mjs'
import { createIntegrity } from '../../src/integrity.mjs'
import * as journalModule from '../../src/journal.mjs'
import { EVENT_FIELDS, createJournal, journalFiles, lastJournalSeq, readJournal } from '../../src/journal.mjs'
import { createPaths } from '../../src/paths.mjs'

const created = []
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet journal ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

const sha = (data) => createHash('sha256').update(data).digest('hex')

function project(options = {}) {
  const root = tmp()
  const paths = createPaths({ stateDir: join(root, 'state dir'), workRoot: join(root, 'work') })
  const clock = createManualClock({ now: '2026-05-06T07:08:09.000Z' })
  const logged = []
  const open = (extra = {}) => {
    const integrity = createIntegrity({ paths })
    const journal = createJournal({ paths, integrity, clock, log: (level, message) => logged.push([level, message]), ...options, ...extra })
    return { integrity, journal }
  }
  return { paths, clock, logged, open, ...open() }
}

/** The journal as an outside reader sees it: rotated files from the highest number down, then the current file. */
function readLikeTheKit(paths) {
  const dir = paths.journalDir()
  if (!existsSync(dir)) return []
  const rotated = readdirSync(dir)
    .map((name) => ({ name, match: name.match(/^journal\.(\d+)\.jsonl$/) }))
    .filter((entry) => entry.match)
    .sort((a, b) => Number(b.match[1]) - Number(a.match[1]))
    .map((entry) => entry.name)
  return [...rotated, 'journal.jsonl']
    .filter((name) => existsSync(join(dir, name)))
    .flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)))
}

test('EVENT_FIELDS is exactly the event table of DESIGN.md section 5.4', () => {
  const design = readFileSync(fileURLToPath(new URL('../../docs/DESIGN.md', import.meta.url)), 'utf8')
  const section = design.slice(design.indexOf('### 5.4 Journal'), design.indexOf('### 5.5 Evidence'))
  const documented = {}
  for (const line of section.split('\n')) {
    if (!line.startsWith('| `')) continue
    const [, typesCell, fieldsCell] = line.split('|')
    const required = fieldsCell.split(';')[0]
    const names = required.split(',').map((part) => /`([A-Za-z]+)`/.exec(part.replace(/\(.*?\)/g, '').split(':')[0])?.[1]).filter(Boolean)
    for (const [, type] of typesCell.matchAll(/`([a-z.]+)`/g)) documented[type] = names
  }
  // 34 types, and five of sections 11.4 and 11.5 (task.edited, task.told, guidance.*).
  assert.equal(Object.keys(documented).length, 39, 'the table was parsed')
  assert.deepEqual(documented['guidance.delivered'], ['taskId', 'attempt', 'guidanceId', 'at', 'via'])
  assert.deepEqual(documented['attempt.end'], ['taskId', 'attempt', 'outcome', 'ended', 'claimedDone'])
  assert.deepEqual(documented['tick.skipped'], ['reason'])
  assert.deepEqual(documented['task.contract'], ['taskId', 'result'])
  assert.deepEqual({ ...EVENT_FIELDS }, documented)
})

test('append writes one JSON line with ts, seq and type, then the fields', () => {
  const p = project()
  const first = p.journal.append('tick.start', { tick: 1 })
  assert.deepEqual(first, { ts: '2026-05-06T07:08:09.000Z', seq: 1, type: 'tick.start', tick: 1 })
  p.clock.advance(1500)
  const second = p.journal.append('task.status', { taskId: 'T0001', from: 'ready', to: 'running', reason: '', note: 'line\nbreak "quoted" é' })
  assert.equal(second.seq, 2)
  assert.equal(second.ts, '2026-05-06T07:08:10.500Z')

  const text = readFileSync(p.paths.journal(), 'utf8')
  const lines = text.split('\n')
  assert.equal(lines.length, 3)
  assert.equal(lines[2], '', 'every line ends with a newline')
  assert.equal(lines[0], '{"ts":"2026-05-06T07:08:09.000Z","seq":1,"type":"tick.start","tick":1}')
  assert.deepEqual(JSON.parse(lines[1]), second)
  assert.deepEqual(Object.keys(JSON.parse(lines[1])).slice(0, 3), ['ts', 'seq', 'type'])
  assert.deepEqual(p.journal.read(), [first, second])
  assert.equal(p.journal.append('custom.note').seq, 3, 'a type outside the table needs no particular field')
})

test('append refuses a malformed event before anything is written', () => {
  const p = project()
  const bad = (type, fields, pattern) => assert.throws(() => p.journal.append(type, fields), (error) => error instanceof TypeError && pattern.test(error.message), `${type} ${JSON.stringify(fields)}`)
  bad('attempt.start', { taskId: 'T1', attempt: 1, tier: 0, runner: 'w' }, /attempt\.start requires the field base/)
  bad('tick.start', {}, /requires the field tick/)
  bad('escalation.open', { id: 'E1', kind: 'infra' }, /requires the field taskId/)
  bad('tick.start', { tick: 1, seq: 5 }, /reserved field seq/)
  bad('tick.start', { tick: 1, ts: 'x' }, /reserved field ts/)
  bad('tick.start', { tick: 1, type: 'x' }, /reserved field type/)
  bad('Tick.Start', { tick: 1 }, /invalid event type/)
  bad('', {}, /invalid event type/)
  bad('tick start', {}, /invalid event type/)
  bad('tick.start', [1], /plain object/)
  bad('tick.start', 'tick', /plain object/)
  assert.ok(!existsSync(p.paths.journal()))
  // A required field may be null: it has to be stated, not truthy.
  const event = p.journal.append('escalation.open', { id: 'E0001', kind: 'integrity', taskId: null })
  assert.equal(event.taskId, null)
  assert.equal(p.journal.append('attempt.end', { taskId: 'T1', attempt: 1, outcome: 'infra', ended: null, claimedDone: false }).ended, null)
})

test('migration journal events require their candidate and reconciliation evidence', () => {
  const p = project()
  const proof = { state: 'pass', candidate: 'a'.repeat(40), baseline: 'b'.repeat(40), anchor: 'b'.repeat(40), configSha256: null, discoverySha256: 'c'.repeat(64), manifests: [] }
  const transition = { by: 'operator', from: null, to: 'b'.repeat(40), disabled: false, retired: null, enrolled: 'test/x.migration.json', commit: 'a'.repeat(40) }
  for (const [type, value, missing] of [
    ['test-migration.validated', proof, 'candidate'],
    ['test-migration.reconcile-requested', transition, 'by'],
    ['test-migration.reconciled', { ...transition, discoverySha256: proof.discoverySha256 }, 'discoverySha256'],
  ]) {
    const incomplete = { ...value }
    delete incomplete[missing]
    assert.throws(() => p.journal.append(type, incomplete), new RegExp('requires the field ' + missing))
    const event = p.journal.append(type, value)
    assert.equal(event.type, type)
  }
  assert.equal(p.journal.read().length, 3)
})

test('seq continues across process restarts', () => {
  const p = project()
  p.journal.append('tick.start', { tick: 1 })
  p.journal.append('tick.end', { tick: 1 })
  const restarted = p.open()
  assert.equal(restarted.journal.append('tick.start', { tick: 2 }).seq, 3)
  assert.equal(p.open().journal.append('tick.end', { tick: 2 }).seq, 4)
  assert.equal(p.journal.append('tick.start', { tick: 3 }).seq, 5, 'an older instance sees what the others appended')
  assert.deepEqual(p.journal.read().map((e) => e.seq), [1, 2, 3, 4, 5])
  assert.equal(p.integrity.verify().ok, true)
})

test('rotation: journal.1.jsonl is the newest rotated file, at most keep files are kept, seq keeps counting', () => {
  const keep = 3
  const p = project({ maxBytes: 300, keep })
  const all = []
  for (let n = 1; n <= 60; n++) {
    all.push(p.journal.append('tick.idle', { tick: n, pad: 'x'.repeat(40) }))
    const names = readdirSync(p.paths.journalDir()).sort()
    const rotated = names.filter((name) => /^journal\.\d+\.jsonl$/.test(name))
    assert.ok(rotated.length <= keep, `at most ${keep} rotated files after ${n} appends: ${names}`)
    assert.ok(rotated.every((name) => ['journal.1.jsonl', 'journal.2.jsonl', 'journal.3.jsonl'].includes(name)), names.join())
    if (existsSync(p.paths.journal())) assert.ok(readFileSync(p.paths.journal()).length <= 300, 'the current file never stays above maxBytes')
    assert.equal(p.integrity.verify().ok, true, `rotation is not an integrity violation (append ${n})`)
  }
  assert.deepEqual(all.map((e) => e.seq), Array.from({ length: 60 }, (_, n) => n + 1))
  assert.deepEqual(readdirSync(p.paths.journalDir()).filter((name) => name.startsWith('journal.')).sort().slice(0, 3), ['journal.1.jsonl', 'journal.2.jsonl', 'journal.3.jsonl'])

  const kept = p.journal.read()
  assert.deepEqual(kept, readLikeTheKit(p.paths), 'read() returns the same events an outside reader finds, in the same order')
  assert.ok(kept.length > 0 && kept.length < 60, 'older events were dropped with their files')
  assert.deepEqual(kept, all.slice(all.length - kept.length), 'what is kept is the most recent run of events, in order')
  for (let n = 1; n < kept.length; n++) assert.equal(kept[n].seq, kept[n - 1].seq + 1)

  // journal.1.jsonl holds newer events than journal.2.jsonl.
  const lastOf = (n) => JSON.parse(readFileSync(p.paths.journalRotated(n), 'utf8').trim().split('\n').at(-1)).seq
  assert.ok(lastOf(1) > lastOf(2) && lastOf(2) > lastOf(3))

  // The sequence survives a restart right after a rotation, when there may be no current file at all.
  assert.equal(p.open({ maxBytes: 300, keep }).journal.append('tick.idle', { tick: 61 }).seq, 61)
  assert.deepEqual(journalFiles(p.paths).at(-1), p.paths.journal())
  assert.equal(lastJournalSeq(p.paths), 61)
})

test('the manifest entry of the journal is kept current through appends and rotations', () => {
  const p = project({ maxBytes: 250, keep: 2 })
  for (let n = 1; n <= 12; n++) {
    p.journal.append('hold', { kind: 'review-queue', n })
    const entry = p.integrity.manifest().journal
    const content = existsSync(p.paths.journal()) ? readFileSync(p.paths.journal()) : Buffer.alloc(0)
    assert.deepEqual(entry, { bytes: content.length, sha256: sha(content), seq: n })
    assert.equal(p.integrity.manifest().pending, null)
  }
})

test('keep 0 discards the journal at rotation and still counts on', () => {
  const p = project({ maxBytes: 150, keep: 0 })
  for (let n = 1; n <= 10; n++) p.journal.append('tick.idle', { tick: n, pad: 'x'.repeat(30) })
  assert.deepEqual(readdirSync(p.paths.journalDir()).filter((name) => /^journal\.\d+\.jsonl$/.test(name)), [])
  assert.equal(p.journal.append('tick.idle', { tick: 11 }).seq, 11)
  assert.equal(p.integrity.verify().ok, true)
})

test('rotation copes with gaps a crashed rotation left in the numbering', () => {
  const p = project({ maxBytes: 200, keep: 3 })
  for (let n = 1; n <= 12; n++) p.journal.append('tick.idle', { tick: n, pad: 'x'.repeat(40) })
  // A rotation that died after moving 1 -> 2 but before the current file became 1.
  if (existsSync(p.paths.journalRotated(2))) renameSync(p.paths.journalRotated(2), p.paths.journalRotated(3))
  renameSync(p.paths.journalRotated(1), p.paths.journalRotated(2))
  const before = p.journal.read().map((e) => e.seq)
  for (let n = 13; n <= 24; n++) p.journal.append('tick.idle', { tick: n, pad: 'x'.repeat(40) })
  const seqs = p.journal.read().map((e) => e.seq)
  assert.ok(seqs.every((seq, n) => n === 0 || seq > seqs[n - 1]), `events stay in order: ${seqs}`)
  assert.equal(seqs.at(-1), 24)
  assert.ok(before.length > 0)
  assert.ok(readdirSync(p.paths.journalDir()).filter((name) => /^journal\.\d+\.jsonl$/.test(name)).length <= 3)
  assert.equal(p.integrity.verify().ok, true)
})

test('read skips lines that are not JSON objects and says so on the log', () => {
  const p = project()
  p.journal.append('tick.start', { tick: 1 })
  appendFileSync(p.paths.journal(), 'not json at all\n[1,2,3]\n\n{"ts":"t","seq":2,"type":"by.hand"}\n{"torn":')
  const events = p.journal.read()
  assert.deepEqual(events.map((e) => e.type), ['tick.start', 'by.hand'])
  assert.deepEqual(readJournal(p.paths).malformed, 3)
  assert.equal(p.logged.length, 1)
  assert.equal(p.logged[0][0], 'warn')
  assert.match(p.logged[0][1], /3 line/)
})

test('an empty project has an empty journal', () => {
  const p = project()
  assert.deepEqual(p.journal.read(), [])
  assert.deepEqual(journalFiles(p.paths), [])
  assert.equal(lastJournalSeq(p.paths), 0)
  assert.deepEqual(p.logged, [])
  assert.throws(() => createJournal({ paths: p.paths, integrity: p.integrity, clock: p.clock, maxBytes: 0 }), TypeError)
  assert.throws(() => createJournal({ paths: p.paths, integrity: p.integrity, clock: p.clock, keep: -1 }), TypeError)
})

test('NX-12: the quality packages\' events are checked as every other table\'s: one missing field is refused', () => {
  const p = project()
  const bad = (type, fields, field) => assert.throws(() => p.journal.append(type, fields), (error) => error instanceof TypeError && error.message.includes(`${type} requires the field ${field}`), type)
  bad('suite.measured', { commit: 'c', state: 'pass', ms: 1 }, 'passCount')
  bad('health.measured', { commit: 'c', files: 1, lines: 1, duplicatedLines: 0, oversize: 0 }, 'clones')
  bad('protection.measured', { path: 'src/a.mjs', commit: 'c', state: 'measured' }, 'score')
  bad('steward.task', { kind: 'oversize', key: 'k', profile: 'refactorer', admitted: true, result: 'admitted' }, 'taskId')
  bad('steward.result', { commit: 'c', findings: 0, minted: [] }, 'skipped')
  bad('task.deferred', { taskId: 'T1' }, 'followUp')
  bad('task.teeth', { taskId: 'T1', state: 'measured' }, 'score')
})

test('NX-12: every event type the code appends is in a field table, but da327fb\'s own that never were', () => {
  // The upstream release's events outside section 5.4's table, as it shipped them: not ours to register here.
  const UPSTREAM = ['batch.result', 'budget.settle', 'checkreview.result', 'coach.result', 'decisions.changed', 'discovery.presented', 'gate.flaky', 'gate.strays', 'gate.tamper', 'goal.check', 'hold.probe', 'lessons.changed', 'manager.action', 'manager.result', 'mission.check', 'note.added', 'notify', 'readmit.reused', 'sentinel.unexplained', 'sizing.result', 'sync.result', 'task.entry', 'testfix.applied', 'testfix.result', 'tick.stopped', 'trespass']
  const tables = Object.values(journalModule).filter((value) => value !== EVENT_FIELDS && value !== null && typeof value === 'object' && Object.isFrozen(value) && /_EVENT_FIELDS$/.test(Object.keys(journalModule).find((key) => journalModule[key] === value) ?? ''))
  const known = new Set([...Object.keys(EVENT_FIELDS), ...tables.flatMap((table) => Object.keys(table))])
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const appended = new Set()
  for (const dir of ['src', 'bin']) {
    for (const name of readdirSync(join(root, dir)).filter((file) => file.endsWith('.mjs'))) {
      for (const match of readFileSync(join(root, dir, name), 'utf8').matchAll(/journal\.append\('([a-z][a-z0-9.-]*)'/g)) appended.add(match[1])
    }
  }
  assert.deepEqual([...appended].filter((type) => !known.has(type) && !UPSTREAM.includes(type)).sort(), [])
  // No type is in two tables.
  const all = [EVENT_FIELDS, ...tables].flatMap((table) => Object.keys(table))
  assert.equal(new Set(all).size, all.length)
})

test('a filtered page has a next cursor only for additional matches and keeps the global high water mark', () => {
  const p = project({ maxBytes: 120, keep: 20 })
  for (let i = 1; i <= 6; i++) {
    p.journal.append('tick.start', { tick: i })
    p.journal.append('tick.idle', { tick: i })
  }
  const events = readLikeTheKit(p.paths).filter((event) => event.type === 'tick.start')
  const first = journalModule.journalPage(p.paths, { since: 0, limit: 3, types: ['tick.start'] })
  assert.deepEqual(first, { events: events.slice(0, 3), next: 5, last: 12 })
  const second = journalModule.journalPage(p.paths, { since: first.next, limit: 3, types: ['tick.start'] })
  assert.deepEqual(second, { events: events.slice(3), next: null, last: 12 })
  assert.deepEqual(journalModule.journalPage(p.paths, { since: 12, limit: 1 }), { events: [], next: null, last: 12 })
})
