/**
 * FL-7, scoped rulings (FLOW.md F7): rulings as sealed records, the scope that says whom each concerns, what a
 * prompt carries within `brief.decisionsMaxChars`, and `DECISIONS.md` generated from the records so that every
 * reader of it keeps working. The acceptance criteria of the brief are marked "criterion n".
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test as runTest } from 'node:test'
import { workerBrief } from '../../src/brief.mjs'
import { CAPABILITIES, main } from '../../src/cli.mjs'
import { createContext, openProject } from '../../src/context.mjs'
import { decide, openEscalation } from '../../src/escalations.mjs'
import { setDecisions } from '../../src/lessons.mjs'
import {
  concerns, consolidateDecisions, decisionsFromRulings, decisionsFor, emptyScope, loadRuling, loadRulings, makeRuling, proposeRuling,
  renderRulings, rulingsInForce, rulingsWithPending, scopeFromOptions, settleRuling,
} from '../../src/rulings.mjs'
import { makeRepo, tmp } from '../helpers/kit.mjs'
import { cleanEnv as projectEnv, cleanup, makeProject } from '../helpers/unit-project.mjs'
import { cleanEnv, cleanup as cleanupTick } from '../helpers/unit-tick.mjs'

after(() => {
  cleanup()
  cleanupTick()
})
const collected = []
const test = (name, fn) => collected.push([name, fn])

const ON = { rulings: { scoped: true } }
const refused = (code) => (error) => {
  assert.equal(error.code, code)
  return true
}

/** A ruling record as `makeRuling` writes it, for the pure functions. */
function ruling(n, text, { scope = {}, replaces = [], state = 'adopted', reason = null, about = null, verbatim = false, source = null } = {}) {
  return {
    n, state, at: `2026-11-19T0${n % 10}:00:00.000Z`, by: 'human', text, reason, about,
    scope: { ...emptyScope(), ...scope }, replaces, source, verbatim, decidedAt: null, decidedBy: null,
  }
}

/** About 220 characters: what a real ruling in the build was like. */
function realistic(n, topic) {
  return `${topic} number ${n}: keep each change to one behaviour and say in the report which check proves it; a change that touches two areas is split before it starts, and the split is named in both tasks' notes so nobody does it twice.`
}

// ---------------------------------------------------------------------------------------------
// The scope: whom a ruling concerns
// ---------------------------------------------------------------------------------------------

test('criterion 1: a task in area A gets in full the rulings scoped to A and the unscoped ones, and only a line for one scoped to B', () => {
  const rulings = [
    ruling(1, 'UNSCOPED-TOKEN every answer cites its source.'),
    ruling(2, 'AREA-A-TOKEN dates are written day first.', { scope: { areas: ['A'] } }),
    ruling(3, 'AREA-B-TOKEN dates are written year first.', { scope: { areas: ['B'] }, about: 'how dates are written in B' }),
  ]
  const brief = renderRulings({ rulings, task: { id: 'T1', area: 'A', scope: ['src/a/**'] }, role: 'worker', maxChars: 6000 })
  assert.ok(brief.text.includes('UNSCOPED-TOKEN'))
  assert.ok(brief.text.includes('AREA-A-TOKEN'))
  assert.ok(!brief.text.includes('AREA-B-TOKEN'), 'the other area\'s ruling is not told')
  assert.ok(brief.text.includes('Ruling 3, about how dates are written in B: for area B; it does not apply here.'))
  assert.deepEqual([brief.full, brief.lines], [[2, 1], [3]], 'in full newest first, then the line')
  // A task with no area (FL-3 off) is concerned by no area-scoped ruling.
  const none = renderRulings({ rulings, task: { id: 'T2', scope: [] }, role: 'worker', maxChars: 6000 })
  assert.deepEqual(none.full, [1])
})

test('the scope: within a list any value matches, across lists every list must; paths overlap like batching; taskless roles see their rulings', () => {
  const task = { id: 'T7', area: 'web', scope: ['src/web/**'], requirements: ['R2'] }
  const is = (scope, role = 'worker', t = task) => concerns(ruling(9, 'x', { scope }), { task: t, role })
  assert.equal(is({}), true, 'an empty scope concerns everyone')
  assert.equal(is({ areas: ['api', 'web'] }), true)
  assert.equal(is({ paths: ['src/web/page.svelte'] }), true, 'a glob inside the task\'s scope overlaps it')
  assert.equal(is({ paths: ['src/api/**'] }), false)
  assert.equal(is({ paths: ['src/**'] }, 'worker', { ...task, scope: [] }), true, 'an empty task scope means anything')
  assert.equal(is({ requirements: ['R1', 'R2'] }), true)
  assert.equal(is({ tasks: ['T8'] }), false)
  assert.equal(is({ roles: ['coach'] }), false)
  assert.equal(is({ roles: ['coach'] }, 'coach'), true)
  assert.equal(is({ areas: ['web'], roles: ['coach'] }), false, 'every list it fills must match')
  assert.equal(is({ areas: ['web'], tasks: ['T7'] }), true)
  // The planner, the manager and the auditor work across the project: every ruling for their role concerns them.
  assert.equal(concerns(ruling(9, 'x', { scope: { areas: ['web'] } }), { task: null, role: 'planner' }), true)
  assert.equal(concerns(ruling(9, 'x', { scope: { roles: ['worker'] } }), { task: null, role: 'planner' }), false)
})

test('criterion 2: a replaced ruling is not included; its replacement says what it replaces', () => {
  const rulings = [
    ruling(1, 'OLD-TOKEN the suite runs every hour.'),
    ruling(2, 'NEW-TOKEN the suite runs every two hours.', { replaces: [1] }),
    ruling(3, 'PROPOSED-TOKEN the suite runs at night.', { state: 'proposed' }),
    ruling(4, 'REJECTED-TOKEN never run the suite.', { state: 'rejected' }),
  ]
  const brief = renderRulings({ rulings, task: { id: 'T1', scope: [] }, role: 'worker', maxChars: 6000 })
  assert.ok(!brief.text.includes('OLD-TOKEN'))
  assert.ok(brief.text.includes('Ruling 2 (replaces ruling 1): NEW-TOKEN'))
  assert.ok(!brief.text.includes('PROPOSED-TOKEN') && !brief.text.includes('REJECTED-TOKEN'), 'only adopted rulings reach a brief')
  assert.deepEqual(rulingsInForce(rulings).map((r) => r.n), [2])
  assert.ok(!decisionsFromRulings(rulings).includes('OLD-TOKEN'), 'nor DECISIONS.md')
})

test('criterion 3: with 40 rulings of realistic length, a brief stays inside brief.decisionsMaxChars and carries every ruling in scope', () => {
  const rulings = []
  for (let n = 1; n <= 40; n++) {
    const area = n % 8 === 0 ? 'A' : ['B', 'C', 'D'][n % 3]
    rulings.push(ruling(n, realistic(n, `RULING-${n}`), { scope: { areas: [area] }, reason: 'it ended an argument in the build', about: `topic ${n}` }))
  }
  const all = rulings.map((r) => r.text).join('\n').length
  assert.ok(all > 6000 * 1.4, `the test is real: ${all} characters of rulings`)
  const brief = renderRulings({ rulings, task: { id: 'T1', area: 'A', scope: [] }, role: 'worker', maxChars: 6000 })
  assert.ok(brief.chars <= 6000, `${brief.chars} characters`)
  assert.equal(brief.text.length, brief.chars)
  for (const n of [8, 16, 24, 32, 40]) assert.ok(brief.text.includes(`RULING-${n} number`), `ruling ${n} is in full`)
  assert.deepEqual(brief.full, [40, 32, 24, 16, 8])
  assert.deepEqual([brief.lines.length, brief.omitted], [35, 0], 'at 6,000 characters every other ruling is named')
  assert.equal(brief.overLimit, false)
  // A tighter limit: the lines give way from the oldest, and the last line counts them.
  const tighter = renderRulings({ rulings, task: { id: 'T1', area: 'A', scope: [] }, role: 'worker', maxChars: 2500 })
  assert.ok(tighter.chars <= 2500, `${tighter.chars} characters`)
  assert.deepEqual(tighter.full, [40, 32, 24, 16, 8])
  assert.ok(tighter.lines.length > 0 && tighter.omitted > 0, 'some named, the rest counted')
  assert.equal(tighter.lines.length + tighter.omitted, 35)
  assert.equal(tighter.lines[0], 39, 'the newest are named first')
  assert.ok(tighter.text.endsWith(`- … and ${tighter.omitted} more rulings for other work.`))
  // The rulings in full are never cut: over the limit they are all there, and it says so.
  const tight = renderRulings({ rulings, task: { id: 'T1', area: 'A', scope: [] }, role: 'worker', maxChars: 500 })
  assert.equal(tight.overLimit, true)
  assert.deepEqual(tight.full, [40, 32, 24, 16, 8])
  assert.deepEqual(tight.lines, [])
})

test('the budget holds whenever the rulings in full fit: a heading and a count that do not fit are left out', () => {
  const rulings = [
    ruling(1, 'MINE-TOKEN short.', { scope: { tasks: ['T1'] } }),
    ...Array.from({ length: 6 }, (_, i) => ruling(i + 2, `other ${i}`, { scope: { tasks: ['T9'] } })),
  ]
  const full = renderRulings({ rulings, task: { id: 'T1', scope: [] }, role: 'worker', maxChars: 1000 }).text
  assert.equal(full.startsWith('Ruling 1 (for task T1): MINE-TOKEN short.'), true)
  for (const maxChars of [41, 60, 100, 140]) {
    const brief = renderRulings({ rulings, task: { id: 'T1', scope: [] }, role: 'worker', maxChars })
    assert.ok(brief.chars <= maxChars, `${brief.chars} of ${maxChars}`)
    assert.equal(brief.overLimit, false)
    assert.equal(brief.lines.length + brief.omitted, 6)
    assert.ok(brief.text.includes('MINE-TOKEN'))
  }
})

test('scope options from the command line: kinds, checks, duplicates', () => {
  assert.deepEqual(scopeFromOptions(['area:web', 'role:worker', 'area:web', 'path:src/**', 'requirement:R4', 'task:T0012']), {
    areas: ['web'], paths: ['src/**'], requirements: ['R4'], tasks: ['T0012'], roles: ['worker'],
  })
  for (const bad of ['web', 'colour:red', 'area:', 'role:boss', 'path:/etc/**', 'requirement:R 4']) {
    assert.throws(() => scopeFromOptions([bad]), refused('E_USAGE_RULINGS'), bad)
  }
})

// ---------------------------------------------------------------------------------------------
// Records in a project
// ---------------------------------------------------------------------------------------------

test('criterion 4: DECISIONS.md generated from unscoped rulings made by decide is byte for byte what decide writes today, before text included', async () => {
  const before = '# Decisions\n\n- Prefer small tasks.\n'
  const today = await makeProject()
  const records = await makeProject()
  // The earlier text is written before rulings are records; then the same project is opened with them on.
  for (const { ctx } of [today, records]) setDecisions(ctx, { text: before, by: 'human' })
  const on = createContext({
    repo: records.ctx.repo,
    stateDir: records.ctx.stateDir,
    config: { ...records.ctx.config, rulings: { scoped: true } },
    env: projectEnv(),
    log: () => {},
  })
  for (const ctx of [today.ctx, on]) {
    await openEscalation(ctx, { kind: 'task-blocked', taskId: 'T1', question: 'which rounding?', recommendation: '' })
    await openEscalation(ctx, { kind: 'infra', taskId: null, question: 'which runner?', recommendation: '' })
    decide(ctx, 'E0001', '  Round half away from zero.  ')
    decide(ctx, 'E0002', 'Use the local runner.')
  }
  const text = (ctx) => readFileSync(ctx.paths.decisions(), 'utf8')
  assert.equal(text(on), text(today.ctx))
  // The text that was there became ruling 1, verbatim; each answer a ruling with its escalation.
  const made = loadRulings(on)
  assert.deepEqual(made.map((r) => [r.n, r.verbatim, r.source]), [
    [1, true, { imported: 'DECISIONS.md' }],
    [2, false, { escalation: 'E0001', kind: 'task-blocked', taskId: 'T1', action: null }],
    [3, false, { escalation: 'E0002', kind: 'infra', taskId: null, action: null }],
  ])
  assert.equal(on.integrity.verify().ok, true)
})

/** The same project opened with `rulings.scoped` set to `on`. */
function withRulings(project, on) {
  return createContext({
    repo: project.ctx.repo,
    stateDir: project.ctx.stateDir,
    config: { ...project.ctx.config, rulings: { scoped: on } },
    env: projectEnv(),
    log: () => {},
  })
}

test('a ruling decided while the option is off is never lost when it is on again (off, decide, on)', async () => {
  const project = await makeProject({ config: ON })
  const on = project.ctx
  makeRuling(on, { text: 'EVERYONE-TOKEN cite sources.', by: 'human', state: 'adopted' })
  makeRuling(on, { text: 'WEB-TOKEN dates day first.', scope: { paths: ['src/**'] }, by: 'human', state: 'adopted' })
  // The option goes off; a question is answered as before rulings were records: appended to DECISIONS.md.
  const off = withRulings(project, false)
  await openEscalation(off, { kind: 'infra', taskId: null, question: 'which runner?', recommendation: '' })
  decide(off, 'E0001', 'OFF-TOKEN use the local runner.')
  const appended = readFileSync(off.paths.decisions(), 'utf8')
  assert.ok(appended.includes('OFF-TOKEN'))
  // The option comes back on: every prompt carries the answer at once, before anything is written.
  const again = withRulings(project, true)
  const task = { id: 'T1', scope: ['src/value.txt'] }
  for (const role of ['worker', 'planner']) assert.ok(decisionsFor(again, { task: role === 'worker' ? task : null, role }).text.includes('OFF-TOKEN'), role)
  const pending = rulingsWithPending(again).at(-1)
  assert.deepEqual([pending.n, pending.pending, pending.source], [3, true, { imported: 'DECISIONS.md', outside: true }])
  // The next write records it first; DECISIONS.md loses nothing.
  makeRuling(again, { text: 'NEXT-TOKEN after.', scope: { paths: ['docs/**'] }, by: 'human', state: 'adopted' })
  const made = loadRulings(again)
  assert.deepEqual(made.map((r) => [r.n, r.by, r.verbatim]), [[1, 'human', false], [2, 'human', false], [3, 'ratchet', true], [4, 'human', false]])
  assert.equal(made[2].text.includes('OFF-TOKEN'), true)
  assert.equal(readFileSync(again.paths.decisions(), 'utf8'), appended, 'the file reads as it did')
  assert.ok(decisionsFor(again, { task, role: 'worker' }).text.includes('OFF-TOKEN'))
  assert.deepEqual(project.journal('ruling.adopted').at(-2), { ...project.journal('ruling.adopted').at(-2), n: 3, by: 'ratchet' })
  assert.equal(again.integrity.verify().ok, true)
})

test('a DECISIONS.md replaced while the option is off, or edited by hand and trusted, replaces the unscoped rulings; scoped ones stay', async () => {
  const project = await makeProject({ config: ON })
  makeRuling(project.ctx, { text: 'OLD-TOKEN for everyone.', by: 'human', state: 'adopted' })
  makeRuling(project.ctx, { text: 'SCOPED-TOKEN for src.', scope: { paths: ['src/**'] }, by: 'human', state: 'adopted' })
  const text = '# Decisions\n\n- SET-TOKEN said again, shorter.\n'
  setDecisions(withRulings(project, false), { text, by: 'human' })
  const again = withRulings(project, true)
  const brief = decisionsFor(again, { task: { id: 'T1', scope: ['src/a.txt'] }, role: 'worker' }).text
  assert.ok(brief.includes('SET-TOKEN') && brief.includes('SCOPED-TOKEN') && !brief.includes('OLD-TOKEN'))
  proposeRuling(again, { text: 'later', source: null, by: 'manager' })
  assert.deepEqual(loadRuling(again, 3).replaces, [1])
  assert.equal(readFileSync(again.paths.decisions(), 'utf8'), text)

  // A hand edit, trusted, is taken in the same way.
  const edited = `${text}- HAND-TOKEN added by hand.\n`
  writeFileSync(again.paths.decisions(), edited)
  again.integrity.trust()
  assert.ok(decisionsFor(again, { task: { id: 'T1', scope: [] }, role: 'worker' }).text.includes('HAND-TOKEN'))
  makeRuling(again, { text: 'x', scope: { tasks: ['T9'] }, by: 'human', state: 'adopted' })
  assert.equal(readFileSync(again.paths.decisions(), 'utf8'), edited)
})

test('with rulings off nothing changes: no record, a scope refused, and the ruling commands refuse', async () => {
  const project = await makeProject()
  const { ctx } = project
  await openEscalation(ctx, { kind: 'infra', taskId: null, question: 'q', recommendation: '' })
  assert.throws(() => decide(ctx, 'E0001', 'scoped', { scope: { roles: ['worker'] } }), refused('E_USAGE_RULINGS'))
  const done = decide(ctx, 'E0001', 'as today')
  assert.equal(done.ruling, null)
  assert.deepEqual(loadRulings(ctx), [])
  assert.throws(() => proposeRuling(ctx, { text: 'x', source: null, by: 'manager' }), refused('E_USAGE_RULINGS'))
  assert.equal(decisionsFor(ctx, { role: 'worker' }).scoped, false)
})

test('a ruling is a sealed record: changed or added outside ratchet, the integrity check says so', async () => {
  const project = await makeProject({ config: ON })
  const { ctx } = project
  makeRuling(ctx, { text: 'Keep the jump arc.', by: 'human', state: 'adopted' })
  assert.equal(ctx.integrity.verify().ok, true)
  const file = ctx.paths.ruling(1)
  writeFileSync(file, readFileSync(file, 'utf8').replace('Keep the jump arc.', 'Change the jump arc.'))
  assert.equal(ctx.integrity.verify().ok, false, 'an edited ruling')

  const other = await makeProject({ config: ON })
  makeRuling(other.ctx, { text: 'One.', by: 'human', state: 'adopted' })
  writeFileSync(join(other.ctx.paths.rulingsDir(), '2.json'), readFileSync(other.ctx.paths.ruling(1), 'utf8'))
  assert.equal(other.ctx.integrity.verify().ok, false, 'a ruling ratchet did not write')
})

test('proposed rulings wait for a person: adopt puts one in force, reject never; journal events with their fields', async () => {
  const project = await makeProject({ config: ON })
  const { ctx } = project
  const proposed = proposeRuling(ctx, { text: 'PROPOSAL-TOKEN reset nothing on interaction.', reason: 'the owner\'s remark', scope: { roles: ['worker'] }, source: { feedback: 'F0003' }, by: 'manager' })
  assert.deepEqual(proposed, { n: 1, state: 'proposed' })
  assert.ok(!decisionsFor(ctx, { task: { id: 'T1', scope: [] }, role: 'worker' }).text.includes('PROPOSAL-TOKEN'))
  settleRuling(ctx, 1, 'adopt', { by: 'ui:owner' })
  assert.ok(decisionsFor(ctx, { task: { id: 'T1', scope: [] }, role: 'worker' }).text.includes('PROPOSAL-TOKEN'))
  assert.deepEqual([loadRuling(ctx, 1).state, loadRuling(ctx, 1).decidedBy], ['adopted', 'ui:owner'])
  assert.throws(() => settleRuling(ctx, 1, 'reject', { by: 'human' }), refused('E_USAGE_RULINGS'), 'only a proposed ruling is settled')

  proposeRuling(ctx, { text: 'Never mind.', source: null, by: 'manager' })
  settleRuling(ctx, 2, 'reject', { by: 'human' })
  assert.equal(loadRuling(ctx, 2).state, 'rejected')
  assert.deepEqual(project.journal('ruling.proposed').map((e) => [e.n, e.by, e.source]), [[1, 'manager', { feedback: 'F0003' }], [2, 'manager', null]])
  assert.deepEqual(project.journal('ruling.adopted').map((e) => [e.n, e.by]), [[1, 'ui:owner']])
  assert.deepEqual(project.journal('ruling.rejected').map((e) => [e.n, e.by]), [[2, 'human']])
  assert.throws(() => makeRuling(ctx, { text: 'x', replaces: [2], by: 'human', state: 'adopted' }), refused('E_USAGE_RULINGS'), 'a rejected ruling cannot be replaced')
})

test('decisions set with rulings on consolidates: DECISIONS.md reads exactly as the text, scoped rulings stay', async () => {
  const project = await makeProject({ config: ON })
  const { ctx } = project
  makeRuling(ctx, { text: 'Unscoped one.', by: 'human', state: 'adopted' })
  makeRuling(ctx, { text: 'SCOPED-TOKEN for the web area.', scope: { areas: ['web'] }, by: 'human', state: 'adopted' })
  makeRuling(ctx, { text: 'Unscoped two.', by: 'human', state: 'adopted' })
  const text = '# Decisions\n\n- One and two, said once.\n'
  const done = setDecisions(ctx, { text, by: 'ui:owner', request: 'req-1' })
  assert.equal(done.ruling, 4)
  assert.equal(readFileSync(ctx.paths.decisions(), 'utf8'), text)
  assert.deepEqual(loadRuling(ctx, 4).replaces, [1, 3])
  assert.deepEqual(rulingsInForce(loadRulings(ctx)).map((r) => r.n), [2, 4])
  assert.deepEqual(project.journal('decisions.changed').at(-1), { ...project.journal('decisions.changed').at(-1), change: 'set', request: 'req-1', by: 'ui:owner' })
  // And consolidating again replaces the consolidation.
  consolidateDecisions(ctx, { text: '# Decisions\n\n- Shorter.\n', by: 'human' })
  assert.deepEqual(rulingsInForce(loadRulings(ctx)).map((r) => r.n), [2, 5])
})

test('the worker brief carries the rulings that concern its task in full and names the others; the coach and planner get theirs', async () => {
  const project = await makeProject({ config: ON })
  const { ctx } = project
  makeRuling(ctx, { text: 'MINE-TOKEN dates day first.', scope: { paths: ['src/**'] }, by: 'human', state: 'adopted' })
  makeRuling(ctx, { text: 'THEIRS-TOKEN dates year first.', scope: { paths: ['docs/**'] }, about: 'dates in the docs', by: 'human', state: 'adopted' })
  makeRuling(ctx, { text: 'COACH-TOKEN be brief.', scope: { roles: ['coach'] }, by: 'human', state: 'adopted' })
  const task = project.task({ id: 'T1', scope: ['src/value.txt'] })
  const brief = workerBrief(ctx, { task })
  assert.ok(brief.includes('MINE-TOKEN'))
  assert.ok(!brief.includes('THEIRS-TOKEN') && !brief.includes('COACH-TOKEN'))
  assert.ok(brief.includes('Ruling 2, about dates in the docs: for path docs/**; it does not apply here.'))
  assert.ok(brief.includes('Each ruling given in full holds for this task'), 'the brief says not every ruling holds for it')
  assert.ok(decisionsFor(ctx, { task, role: 'coach' }).text.includes('COACH-TOKEN'))
  const planner = decisionsFor(ctx, { role: 'planner' }).text
  assert.ok(planner.includes('MINE-TOKEN') && planner.includes('THEIRS-TOKEN') && !planner.includes('COACH-TOKEN'))
  // DECISIONS.md holds only what everyone is told: no ruling here concerns everyone, so there is none.
  assert.equal(existsSync(ctx.paths.decisions()), false)
})

// ---------------------------------------------------------------------------------------------
// The command line (criterion 5)
// ---------------------------------------------------------------------------------------------

async function cli(repo, args) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', repo.dir], {
    env: cleanEnv({ XDG_CACHE_HOME: repo.cache }),
    cwd: repo.dir,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
  })
  let value
  try {
    value = JSON.parse(stdout)
  } catch {
    value = undefined
  }
  return { code, stdout, stderr, value }
}

test('criterion 5: capability rulings.scoped; ruling add|list|show with --scope and JSON; refused while the option is off', async () => {
  assert.ok(CAPABILITIES.includes('rulings.scoped'))
  const repo = Object.assign(makeRepo({ files: {} }), { cache: tmp('ratchet-cache-') })
  repo.write('README.md', '# A project\n')
  repo.commit('start')
  assert.equal((await cli(repo, ['init', '--json'])).code, 0)
  const off = await cli(repo, ['ruling', 'add', 'Something.', '--json'])
  assert.equal(off.code, 3, off.stdout + off.stderr)
  assert.match(off.stdout + off.stderr, /rulings\.scoped/)
  assert.equal((await cli(repo, ['config', 'set', 'rulings.scoped', 'true', '--json'])).code, 0)

  const added = await cli(repo, ['ruling', 'add', 'Dates are written day first.', '--reason', 'the client reads them so', '--scope', 'area:web', '--scope', 'role:worker', '--json'])
  assert.equal(added.code, 0, added.stdout + added.stderr)
  assert.deepEqual([added.value.n, added.value.state, added.value.scope, added.value.inForce], [1, 'adopted', { areas: ['web'], paths: [], requirements: [], tasks: [], roles: ['worker'] }, true])
  const second = await cli(repo, ['ruling', 'add', 'Dates are ISO.', '--replaces', '1', '--json'])
  assert.deepEqual([second.value.n, second.value.replaces], [2, [1]])

  const list = await cli(repo, ['ruling', 'list', '--json'])
  assert.deepEqual(list.value.rulings.map((r) => [r.n, r.inForce, r.replacedBy]), [[2, true, null], [1, false, 2]])
  const shown = await cli(repo, ['ruling', 'show', '1', '--json'])
  assert.deepEqual([shown.value.text, shown.value.reason, shown.value.replacedBy], ['Dates are written day first.', 'the client reads them so', 2])
  assert.equal((await cli(repo, ['ruling', 'show', '9', '--json'])).code, 3)
  const bad = await cli(repo, ['ruling', 'add', 'x', '--scope', 'colour:red', '--json'])
  assert.equal(bad.code, 3)

  // an area scope while no task names an area reaches no worker yet, and the answer says so.
  const area = await cli(repo, ['ruling', 'add', 'Web dates day first.', '--scope', 'area:web', '--json'])
  assert.equal(area.code, 0)
  assert.match(area.value.warning, /No task names an area yet/)
  // turning the option off says how many scoped rulings stop reaching agents.
  const offAgain = await cli(repo, ['config', 'set', 'rulings.scoped', 'false', '--json'])
  assert.match(offAgain.value.warning, /^1 scoped ruling stops reaching agents/)
  // a scope with the option off is refused before anything happens, --apply included.
  for (const args of [['decide', 'E0001', 'x', '--scope', 'role:worker'], ['decide', 'E0001', 'x', '--apply', '--scope', 'role:worker']]) {
    const refusedScope = await cli(repo, [...args, '--json'])
    assert.equal(refusedScope.code, 3, refusedScope.stdout + refusedScope.stderr)
    assert.match(refusedScope.stdout + refusedScope.stderr, /rulings\.scoped/)
  }
  // with the option off, decide's JSON is as before: no ruling field.
  const ctx = await openProject({ repo: repo.dir, env: cleanEnv({ XDG_CACHE_HOME: repo.cache }), log: () => {} })
  await openEscalation(ctx, { kind: 'infra', taskId: null, question: 'q', recommendation: '' })
  const decided = await cli(repo, ['decide', 'E0001', 'As before.', '--json'])
  assert.equal(decided.code, 0, decided.stdout + decided.stderr)
  assert.equal(Object.hasOwn(decided.value, 'ruling'), false)
})

describe('rulings (FL-7)', { concurrency: 6 }, () => {
  for (const [name, fn] of collected) runTest(name, fn)
})
