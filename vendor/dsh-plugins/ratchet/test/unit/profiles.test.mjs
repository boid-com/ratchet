/**
 * Unit tests for src/profiles.mjs and the profile fields of the task record (docs/QUALITY.md section Q2).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RULES_TEXT, renderBrief, pluginTaskFile, taskView } from '../../src/brief.mjs'
import { DEFAULTS } from '../../src/config.mjs'
import { TASK_ORIGINS, normalizeTaskInput, validateTask } from '../../src/ledger.mjs'
import {
  DEFAULT_PROFILE, PROFILE_POLICY, REFACTORER_RULES, TASK_PROFILES, TEST_STEWARD_RULES, policyOf, profileOf, rulesFor,
  writableGlobs, writableProtected,
} from '../../src/profiles.mjs'

const NOW = '2026-11-19T00:00:00.000Z'
const INPUT = { title: 'Shorten calc', goal: 'at most 10 lines', check: { cmd: 'true' } }
const normalize = (extra) => normalizeTaskInput({ ...INPUT, ...extra }, { id: 'T0001', now: NOW })

test('the profiles are builder, refactorer and test-steward, and builder is the default', () => {
  assert.deepEqual([...TASK_PROFILES], ['builder', 'refactorer', 'test-steward'])
  assert.equal(DEFAULT_PROFILE, 'builder')
  assert.deepEqual(Object.keys(PROFILE_POLICY), [...TASK_PROFILES])
})

test('a record without a profile, or with one this version does not know, is a builder', () => {
  assert.equal(profileOf({}), 'builder')
  assert.equal(profileOf(null), 'builder')
  assert.equal(profileOf({ profile: 'wizard' }), 'builder')
  assert.equal(profileOf({ profile: 'refactorer' }), 'refactorer')
  assert.deepEqual(policyOf({}), { regression: 'schedule', writesTests: false, needsScope: false })
})

test('only the maintenance profiles face the suite in their own gate; only the steward writes tests', () => {
  assert.equal(policyOf({ profile: 'refactorer' }).regression, 'gate')
  assert.equal(policyOf({ profile: 'test-steward' }).regression, 'gate')
  assert.equal(policyOf({ profile: 'refactorer' }).writesTests, false)
  assert.equal(policyOf({ profile: 'test-steward' }).writesTests, true)
  assert.equal(policyOf({ profile: 'test-steward' }).needsScope, true)
})

test('rules: null for a builder, fixed texts under 1,200 characters for the others', () => {
  assert.equal(rulesFor('builder'), null)
  assert.equal(rulesFor('refactorer'), REFACTORER_RULES)
  assert.equal(rulesFor('test-steward'), TEST_STEWARD_RULES)
  for (const text of [REFACTORER_RULES, TEST_STEWARD_RULES]) assert.ok(text.length < 1200, String(text.length))
  assert.match(REFACTORER_RULES, /Do not edit, add or delete tests/)
  assert.match(TEST_STEWARD_RULES, /Do not change product code/)
})

test('writableProtected: nothing for a builder or a refactorer', () => {
  for (const profile of [undefined, 'builder', 'refactorer']) {
    const may = writableProtected({ profile, scope: ['test/**'], rewrites: ['test/a.test.mjs'] }, () => false)
    assert.equal(may('test/a.test.mjs'), false)
    assert.equal(may('test/new.test.mjs'), false)
  }
})

test('writableProtected: a steward may write its rewrites and new files inside its scope, nothing else', () => {
  const existing = new Set(['test/a.test.mjs', 'test/b.test.mjs', 'src/calc.mjs'])
  const may = writableProtected({ profile: 'test-steward', scope: ['test/**'], rewrites: ['test/a.test.mjs'] }, (path) => existing.has(path))
  assert.equal(may('test/a.test.mjs'), true, 'listed in rewrites')
  assert.equal(may('test/b.test.mjs'), false, 'an existing test it was not given')
  assert.equal(may('test/new.test.mjs'), true, 'new, inside the scope')
  assert.equal(may('package.json'), false, 'outside the scope')
  assert.equal(may('src/calc.mjs'), false)
})

test('writableGlobs: the scope and the rewrites of a steward; empty for everyone else', () => {
  assert.deepEqual(writableGlobs({ profile: 'test-steward', scope: ['test/**'], rewrites: ['spec/old.mjs'] }), ['spec/old.mjs', 'test/**'])
  assert.deepEqual(writableGlobs({ profile: 'refactorer', scope: ['src/**'] }), [])
  assert.deepEqual(writableGlobs({ scope: ['src/**'] }), [])
})

test('the task record: profile, finding and rewrites are optional and validated', () => {
  const plain = normalize({})
  assert.equal(plain.problems.length, 0)
  assert.equal(Object.hasOwn(plain.record, 'profile'), false, 'a task that names no profile stores none')
  assert.equal(Object.hasOwn(plain.record, 'finding'), false)

  const full = normalize({ profile: 'test-steward', scope: ['test/**'], rewrites: ['test/a.test.mjs'], finding: { kind: 'clone', key: 'clone:abc', paths: ['test/a.test.mjs'] } })
  assert.deepEqual(full.problems, [])
  assert.equal(full.record.profile, 'test-steward')
  assert.deepEqual(full.record.rewrites, ['test/a.test.mjs'])
  assert.deepEqual(full.record.finding, { kind: 'clone', key: 'clone:abc', paths: ['test/a.test.mjs'] })

  assert.match(normalize({ profile: 'wizard' }).problems[0].message, /must be one of builder, refactorer, test-steward/)
  assert.deepEqual(normalize({ profile: 'test-steward' }).problems.map((p) => p.path), ['scope'])
  assert.deepEqual(normalize({ profile: 'refactorer', rewrites: ['test/a.test.mjs'] }).problems.map((p) => p.path), ['rewrites'])
  assert.deepEqual(normalize({ rewrites: ['/abs/path'] }).problems.map((p) => p.path), ['rewrites[0]'])
  assert.deepEqual(normalize({ finding: 'oversize' }).problems.map((p) => p.path), ['finding'])
  assert.deepEqual(normalize({ finding: { kind: 'oversize', key: 'k', paths: [], extra: 1 } }).problems.map((p) => p.path), ['finding.extra'])
})

test('a stored record without the new fields is still a valid record, and so is one with them', () => {
  const stored = normalize({}).record
  assert.deepEqual(validateTask({ ...stored, status: 'proposed' }), [])
  const withFields = normalize({ profile: 'refactorer', finding: { kind: 'oversize', key: 'k', paths: ['src/calc.mjs'] } }).record
  assert.deepEqual(validateTask(withFields), [])
})

test('steward is a task origin', () => {
  assert.ok(TASK_ORIGINS.includes('steward'))
  assert.equal(normalizeTaskInput(INPUT, { id: 'T0001', origin: 'steward', now: NOW }).record.origin, 'steward')
})

const VIEW = taskView({ id: 'T0001', title: 't', goal: 'g', acceptance: [], check: { cmd: 'true' }, contract: { files: [] }, extraChecks: [], protected: [], scope: [] })
const BRIEF = { goal: 'GOAL', decisions: '', task: VIEW, commands: { setup: '', regression: 'npm test' } }

test('renderBrief: the builder rules by default, another profile\'s rules when given, and nothing else differs', () => {
  const builder = renderBrief(BRIEF)
  assert.ok(builder.includes(RULES_TEXT))
  const refactorer = renderBrief({ ...BRIEF, rules: REFACTORER_RULES })
  assert.ok(refactorer.includes(REFACTORER_RULES))
  assert.equal(refactorer.includes(RULES_TEXT), false)
  assert.equal(refactorer.replace(REFACTORER_RULES, RULES_TEXT), builder)
})

test('the plugin task file names what a steward may write, and nothing for other profiles', () => {
  const task = { id: 'T0001', check: { cmd: 'true', timeoutSec: 60 }, extraChecks: [], protected: [], scope: ['test/**'], contract: { files: [] } }
  const file = (extra) => pluginTaskFile({ config: DEFAULTS, task: { ...task, ...extra }, attempt: 1, cwd: '/w', reportFile: '/r' })
  assert.deepEqual(file({}).writable, [])
  assert.deepEqual(file({ profile: 'refactorer' }).writable, [])
  assert.deepEqual(file({ profile: 'test-steward', rewrites: ['test/old.test.mjs'] }).writable, ['test/old.test.mjs', 'test/**'])
})
