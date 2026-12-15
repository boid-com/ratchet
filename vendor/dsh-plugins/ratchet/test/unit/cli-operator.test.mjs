/**
 * Additions to the command line for clients that drive ratchet (DESIGN.md sections 11.1 to 11.3): the
 * version and capabilities, who did an operator action, and machine-readable reads. Through `main()` in
 * this process against projects built by the unit kit.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { CAPABILITIES, lockSummary, main, printableDetails, releaseCommit, USAGE } from '../../src/cli.mjs'
import { presentElement } from '../../src/discovery-runner.mjs'
import { openEscalation } from '../../src/escalations.mjs'
import { refreshApprovedCopy } from '../../src/goal.mjs'
import { createTask } from '../../src/ledger.mjs'
import { acquireLock } from '../../src/lock.mjs'
import { BRIEF, DRAFT } from '../helpers/discovery-project.mjs'
import { tmp } from '../helpers/kit.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'
import { versionSnapshot } from '../helpers/version-snapshot.mjs'

after(() => cleanup())

/** Run the CLI in this process; `--json` output parsed into `value` when there is one. */
async function cli(args, { repo = null, env = {} } = {}) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, ...(repo === null ? [] : ['--repo', repo.dir])], {
    env: cleanEnv(env),
    cwd: repo?.dir ?? process.cwd(),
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

describe('11.1 version and capabilities', () => {
  test('version --json names the package version, the snapshot release commit and the capabilities', async () => {
    const expected = versionSnapshot()
    const r = await cli(['version', '--json'])
    assert.equal(r.code, 0)
    assert.equal(r.value.version, expected.version)
    assert.equal(r.value.commit, expected.commit)
    assert.ok(r.value.capabilities.includes('capabilities'))
    assert.deepEqual(r.value.capabilities, [...CAPABILITIES])
    assert.equal(new Set(r.value.capabilities).size, r.value.capabilities.length, 'each name once')
    const text = await cli(['version'])
    assert.equal(text.code, 0)
    assert.equal(text.stdout, expected.text)
  })

  test('the real CLI reports its own package version with and without a release marker', () => {
    const release = tmp('ratchet-version-release-')
    for (const path of ['src', 'bin', 'package.json']) {
      cpSync(new URL(`../../${path}`, import.meta.url), join(release, path), { recursive: true })
    }
    const pkg = JSON.parse(readFileSync(join(release, 'package.json'), 'utf8'))
    writeFileSync(join(release, 'package.json'), JSON.stringify({ ...pkg, version: '9.8.7' }))
    // Neither the caller's working directory nor the source checkout identifies this copied release.
    const cwd = tmp('ratchet-version-caller-')
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '2.3.4' }))
    writeFileSync(join(cwd, 'RELEASE'), 'abcdef0\n')
    for (const commit of [null, '0123456789abcdef0123456789abcdef01234567']) {
      if (commit !== null) writeFileSync(join(release, 'RELEASE'), `${commit}\nignored deployment note\n`)
      for (const json of [false, true]) {
        const r = spawnSync(process.execPath, [join(release, 'bin/ratchet.mjs'), 'version', ...(json ? ['--json'] : [])], {
          cwd, env: cleanEnv(), encoding: 'utf8', timeout: 10_000,
        })
        assert.ifError(r.error)
        assert.equal(r.status, 0, r.stderr)
        assert.equal(r.stderr, '')
        if (json) assert.deepEqual(JSON.parse(r.stdout), { version: '9.8.7', commit, capabilities: [...CAPABILITIES] })
        else assert.equal(r.stdout, commit === null ? '9.8.7\n' : `9.8.7 (${commit})\n`)
      }
    }
    assert.equal(existsSync(join(cwd, '.ratchet')), false, 'version needs no project and takes no lock')
  })

  test('NX-12: the quality packages and the tests block say they are there', () => {
    for (const name of ['quality.measures', 'quality.profiles', 'quality.steward', 'brief.focused', 'tasks.lint', 'plugin.focus', 'review.defer', 'tests.brief']) assert.ok(CAPABILITIES.includes(name), name)
  })

  test('the commit is the first line of RELEASE only when it is 7 to 40 lowercase hex characters', () => {
    const dir = tmp('ratchet-release-')
    const file = join(dir, 'RELEASE')
    assert.equal(releaseCommit(file), null, 'no file')
    writeFileSync(file, 'da327fb72a2adcbede8506535d95a68c99e79843\nbuilt 2026-11-18\n')
    assert.equal(releaseCommit(file), 'da327fb72a2adcbede8506535d95a68c99e79843')
    for (const bad of ['main\n', 'DA327FB\n', 'abc12\n', `${'a'.repeat(41)}\n`, '\n']) {
      writeFileSync(file, bad)
      assert.equal(releaseCommit(file), null, JSON.stringify(bad))
    }
    assert.equal(releaseCommit(dir), null, 'a directory is not a release file')
  })
})

describe('11.2 who did it', () => {
  /** The journal events after `seq`, of one type. */
  const since = (repo, seq, type) => repo.journal().filter((event) => event.seq > seq && event.type === type)
  const lastSeq = (repo) => repo.journal().at(-1)?.seq ?? 0

  test('--by and --request are recorded on every kind of event an operator change journals', async () => {
    const repo = await startProject()
    const actor = ['--by', 'ui:owner', '--request', 'req-1']
    let seq = lastSeq(repo)
    assert.equal((await cli(['pause', ...actor], { repo })).code, 0)
    assert.deepEqual(since(repo, seq, 'human.action').map(({ action, by, request }) => ({ action, by, request })), [{ action: 'pause', by: 'ui:owner', request: 'req-1' }])
    assert.equal((await cli(['resume', '--by', 'ui:owner', '--request', 'req-2'], { repo })).code, 0)
    assert.equal(since(repo, seq, 'human.action').at(-1).request, 'req-2')

    seq = lastSeq(repo)
    assert.equal((await cli(['halt', 'looking at it', '--by', 'lead', '--request', 'h-1'], { repo })).code, 0)
    assert.equal((await cli(['unhalt', '--by', 'lead', '--request', 'h-2'], { repo })).code, 0)
    assert.deepEqual(since(repo, seq, 'halt').map(({ by, request }) => ({ by, request })), [{ by: 'lead', request: 'h-1' }])
    assert.deepEqual(since(repo, seq, 'unhalt').map(({ by, request }) => ({ by, request })), [{ by: 'lead', request: 'h-2' }])

    seq = lastSeq(repo)
    assert.equal((await cli(['note', 'from the interface', ...actor], { repo })).code, 0)
    assert.equal((await cli(['note', 'signed', '--from', 'reviewer', '--by', 'ui:owner'], { repo })).code, 0)
    const notes = since(repo, seq, 'note.added')
    assert.deepEqual(notes.map(({ from, by, request }) => ({ from, by, request })), [
      { from: 'ui:owner', by: 'ui:owner', request: 'req-1' },
      { from: 'reviewer', by: 'ui:owner', request: undefined },
    ], '--from wins for the note author; the actor is recorded beside it')

    seq = lastSeq(repo)
    assert.equal((await cli(['lessons', 'add', 'prefer small diffs', ...actor], { repo })).code, 0)
    const file = join(repo.aux, 'decisions.md')
    writeFileSync(file, '# Decisions\n\nShip the route first.\n')
    assert.equal((await cli(['decisions', 'set', '--file', file, '--by', 'ui:owner', '--request', 'd-1'], { repo })).code, 0)
    assert.deepEqual(since(repo, seq, 'lessons.changed').map(({ by, request }) => ({ by, request })), [{ by: 'ui:owner', request: 'req-1' }])
    assert.deepEqual(since(repo, seq, 'decisions.changed').map(({ by, request }) => ({ by, request })), [{ by: 'ui:owner', request: 'd-1' }])

    const question = await openEscalation(repo.ctx, { kind: 'infra', taskId: null, question: 'Is the model server up?', recommendation: 'Start it.', context: {} })
    seq = lastSeq(repo)
    assert.equal((await cli(['decide', question.id, 'it is up now', '--by', 'ui:owner', '--request', 'q-1'], { repo })).code, 0)
    assert.equal(repo.readState('escalations', `${question.id}.json`).resolvedBy, 'ui:owner')
    assert.deepEqual(since(repo, seq, 'human.action').map(({ action, by, request }) => ({ action, by, request })), [{ action: 'decide', by: 'ui:owner', request: 'q-1' }])
  })

  test('the client\'s decisions in discovery say who recorded them, for which request', async () => {
    const repo = await startProject({ goal: BRIEF })
    const actor = (request) => ['--by', 'ui:owner', '--request', request]
    const signed = (type) => repo.journal().filter((event) => event.type === type).map(({ by, request }) => ({ by, request }))
    assert.equal((await cli(['discovery', 'start', ...actor('s-1')], { repo })).code, 0)
    const questions = (await cli(['discovery', 'show', '--json'], { repo })).value.questions
    const [first, ...rest] = questions
    assert.equal((await cli(['discovery', 'answer', first.id, 'As the brief says.', ...actor('a-1')], { repo })).code, 0)
    for (const question of rest) assert.equal((await cli(['discovery', 'answer', question.id, 'As the brief says.'], { repo })).code, 0)
    const file = repo.write('plan.json', JSON.stringify({ draft: DRAFT, questions: [] }))
    assert.equal((await cli(['discovery', 'import', file, ...actor('i-1')], { repo })).code, 0)
    const { revision } = (await cli(['discovery', 'show', '--json'], { repo })).value
    assert.equal((await cli(['discovery', 'approve', '--revision', revision, '--confirm', 'I approve this plan.', ...actor('p-1')], { repo })).code, 0)
    const preview = repo.write('preview.txt', 'the hero, front and side')
    const shown = await presentElement(repo.ctx, 'design', { commit: repo.rev('ratchet/integration'), artifacts: [{ path: preview, label: 'Character sheet', kind: 'document' }] })
    assert.equal((await cli(['discovery', 'feedback', 'design', '--presentation', shown.presentation, '--feedback', 'Make the bill wider.', ...actor('f-1')], { repo })).code, 0)

    assert.deepEqual(signed('discovery.started'), [{ by: 'ui:owner', request: 's-1' }])
    assert.deepEqual(signed('discovery.answered'), [{ by: 'ui:owner', request: 'a-1' }, ...rest.map(() => ({ by: undefined, request: undefined }))])
    assert.deepEqual(signed('discovery.proposed'), [{ by: 'ui:owner', request: 'i-1' }])
    assert.deepEqual(signed('discovery.approved'), [{ by: 'ui:owner', request: 'p-1' }])
    assert.deepEqual(signed('discovery.reviewed'), [{ by: 'ui:owner', request: 'f-1' }])
    // Without the options the event is exactly as before.
    assert.deepEqual(Object.keys(repo.journal().filter((event) => event.type === 'discovery.answered').at(-1)).sort(), ['id', 'seq', 'ts', 'type'])
  })

  test('RATCHET_ACTOR names the actor when --by is not given; --by wins', async () => {
    const repo = await startProject()
    const seq = lastSeq(repo)
    assert.equal((await cli(['pause'], { repo, env: { RATCHET_ACTOR: 'console agent' } })).code, 0)
    assert.equal((await cli(['resume', '--by', 'ui:owner'], { repo, env: { RATCHET_ACTOR: 'console agent' } })).code, 0)
    assert.deepEqual(since(repo, seq, 'human.action').map((event) => event.by), ['console agent', 'ui:owner'])
  })

  test('without --by and --request, events and records are exactly as before', async () => {
    const repo = await startProject()
    const seq = lastSeq(repo)
    assert.equal((await cli(['pause'], { repo })).code, 0)
    assert.equal((await cli(['note', 'plain'], { repo })).code, 0)
    const [pause] = since(repo, seq, 'human.action')
    assert.deepEqual(Object.keys(pause).sort(), ['action', 'seq', 'ts', 'type'])
    const [note] = since(repo, seq, 'note.added')
    assert.deepEqual(Object.keys(note).sort(), ['chars', 'from', 'seq', 'ts', 'type'])
    assert.equal(note.from, 'human')
    const question = await openEscalation(repo.ctx, { kind: 'infra', taskId: null, question: 'q', recommendation: 'r', context: {} })
    assert.equal((await cli(['decide', question.id, 'fine'], { repo })).code, 0)
    assert.equal('resolvedBy' in repo.readState('escalations', `${question.id}.json`), false)
  })

  test('an actor or request id outside the rules is refused before anything happens', async () => {
    const repo = await startProject()
    const before = repo.journal().length
    for (const [args, code] of [
      [['--by', 'evil\nname'], 'E_USAGE_ACTOR'],
      [['--by', ''], 'E_USAGE_ACTOR'],
      [['--by', 'x'.repeat(65)], 'E_USAGE_ACTOR'],
      [['--request', 'has space'], 'E_USAGE_REQUEST'],
      [['--request', 'r/1'], 'E_USAGE_REQUEST'],
    ]) {
      const r = await cli(['pause', '--json', ...args], { repo })
      assert.equal(r.code, 3, JSON.stringify(args))
      assert.equal(r.value.error.code, code)
    }
    const r = await cli(['pause', '--json'], { repo, env: { RATCHET_ACTOR: 'semi;colon' } })
    assert.equal(r.value.error.code, 'E_USAGE_ACTOR')
    assert.equal(repo.journal().length, before, 'nothing was journaled')
    assert.equal(repo.exists('.ratchet/PAUSE'), false)
  })

  test('status --json names the lock holder, mode and times, never the token', async () => {
    const repo = await startProject()
    assert.equal((await cli(['status', '--json'], { repo })).value.lock, null)
    const held = await acquireLock(repo.ctx, { mode: 'cli' })
    assert.equal(held.acquired, true)
    try {
      const { lock } = (await cli(['status', '--json'], { repo })).value
      assert.deepEqual(Object.keys(lock).sort(), ['heartbeatAt', 'holder', 'mode', 'since'])
      assert.equal(lock.holder, process.pid)
      assert.equal(lock.mode, 'cli')
      assert.ok(Date.parse(lock.since) > 0 && Date.parse(lock.heartbeatAt) > 0)
      assert.ok(!JSON.stringify(lock).includes(held.lock.token))
    } finally {
      repo.ctx.lock.release()
    }
    assert.equal(lockSummary({ pid: 'x', mode: 7, token: 'secret' }).holder, null)
  })
})

describe('11.3 machine-readable reads', () => {
  test('discovery show --json prints null when there is no discovery', async () => {
    const repo = await startProject()
    const r = await cli(['discovery', 'show', '--json'], { repo })
    assert.equal(r.code, 0)
    assert.equal(r.stdout, 'null\n')
  })

  test('a refusal carries its details, never a lock token', async () => {
    const repo = await startProject()
    const missing = await cli(['task', 'retry', 'NOPE', '--json'], { repo })
    assert.equal(missing.code, 3)
    assert.deepEqual(missing.value.error, { code: 'E_NOT_FOUND_TASK', message: 'no task with id "NOPE"', details: { taskId: 'NOPE' } })
    createTask(repo.ctx, { id: 'A', title: 'a', goal: 'g', check: { cmd: 'false' } })
    const held = await acquireLock(repo.ctx, { mode: 'cli' })
    try {
      const busy = await cli(['task', 'reject', 'A', '--wait', '0', '--json'], { repo })
      assert.equal(busy.value.error.code, 'E_LOCK_BUSY')
      assert.equal(busy.value.error.details.holderPid, process.pid)
      assert.equal(busy.value.error.details.holder.pid, process.pid)
      assert.ok(!busy.stdout.includes(held.lock.token), 'the token is not printed')
      assert.ok(!/"(token|lockToken)"/.test(busy.stdout))
    } finally {
      repo.ctx.lock.release()
    }
  })

  test('printableDetails drops tokens at any depth, empty details and what JSON cannot print', () => {
    assert.deepEqual(printableDetails({ a: 1, token: 's', nested: [{ lockToken: 't', b: 2 }] }), { a: 1, nested: [{ b: 2 }] })
    assert.equal(printableDetails({}), undefined)
    assert.equal(printableDetails(null), undefined)
    assert.equal(printableDetails('text'), undefined)
    const cycle = {}
    cycle.self = cycle
    assert.equal(printableDetails(cycle), undefined)
    assert.equal(printableDetails({ n: 10n }), undefined)
  })

  test('task list --json --full prints whole records; without --full the summary is unchanged', async () => {
    const repo = await startProject()
    createTask(repo.ctx, { id: 'A', title: 'a', goal: 'the goal of A', check: { cmd: 'false' }, acceptance: ['one'], priority: 5 })
    const full = await cli(['task', 'list', '--json', '--full'], { repo })
    assert.deepEqual(full.value.tasks, [repo.task('A')])
    const summary = await cli(['task', 'list', '--json'], { repo })
    assert.deepEqual(Object.keys(summary.value.tasks[0]).sort(), ['attemptCount', 'deps', 'flags', 'id', 'kind', 'origin', 'priority', 'status', 'statusReason', 'tier', 'title'])
  })

  test('decisions show prints the file and its size against the limit', async () => {
    const repo = await startProject()
    const none = await cli(['decisions', 'show', '--json'], { repo })
    assert.deepEqual(none.value, { text: '', chars: 0, limit: repo.ctx.config.brief.decisionsMaxChars, overLimit: false })
    const file = join(repo.aux, 'd.md')
    writeFileSync(file, '# Decisions\n\nGameplay first.\n')
    assert.equal((await cli(['decisions', 'set', '--file', file], { repo })).code, 0)
    const some = await cli(['decisions', 'show', '--json'], { repo })
    assert.equal(some.value.text, '# Decisions\n\nGameplay first.\n')
    assert.equal(some.value.chars, some.value.text.length)
    assert.match((await cli(['decisions', 'show'], { repo })).stdout, /Gameplay first\.\n\n\(\d+ of \d+ characters\)\n$/)
  })

  test('goal show prints the approved goal and an edited GOAL.md that waits for approval', async () => {
    const repo = await startProject()
    // Tick step 3 keeps the approved copy that lets work go on under it after an edit (section 6.1).
    assert.equal(refreshApprovedCopy(repo.ctx), true)
    const approved = await cli(['goal', 'show', '--json'], { repo })
    assert.equal(approved.value.state, 'approved')
    assert.equal(approved.value.pending, null)
    assert.equal(approved.value.approved.text, repo.read('.ratchet/GOAL.md'))
    assert.match(approved.value.approved.sha256, /^[0-9a-f]{64}$/)
    assert.ok(Date.parse(approved.value.approved.approvedAt) > 0)
    repo.write('.ratchet/GOAL.md', '# Goal\n\nA new goal.\n')
    const edited = await cli(['goal', 'show', '--json'], { repo })
    assert.equal(edited.value.state, 'edited')
    assert.equal(edited.value.approved.text, approved.value.approved.text, 'work goes on under the approved text')
    assert.deepEqual(edited.value.pending.text, '# Goal\n\nA new goal.\n')
  })

  test('journal pages events after a sequence number, across rotated files, filtered by type', async () => {
    const repo = await startProject({ config: { journal: { maxBytes: 600, keep: 20 } } })
    for (let i = 0; i < 12; i++) repo.ctx.journal.append('note.added', { from: 'test', chars: i })
    assert.ok(repo.exists('.ratchet/journal/journal.1.jsonl'), 'the journal rotated')
    const all = repo.journal()
    const first = await cli(['journal', '--json', '--limit', '5'], { repo })
    assert.deepEqual(first.value.events, all.slice(0, 5))
    assert.equal(first.value.next, all[4].seq)
    assert.equal(first.value.last, all.at(-1).seq)
    const rest = await cli(['journal', '--json', '--since', String(first.value.next), '--limit', '5000'], { repo })
    assert.deepEqual(rest.value.events, all.slice(5))
    assert.equal(rest.value.next, null)
    const notes = await cli(['journal', '--json', '--type', 'note.added', '--since', '0'], { repo })
    assert.equal(notes.value.events.length, 12)
    assert.ok(notes.value.events.every((event) => event.type === 'note.added'))
    for (const bad of [['--limit', '0'], ['--limit', '5001'], ['--since', '-1'], ['--since', 'x']]) {
      assert.equal((await cli(['journal', '--json', ...bad], { repo })).code, 3, bad.join(' '))
    }
    assert.equal((await cli(['journal'], { repo })).stdout.trim().split('\n').length, Math.min(all.length, 500))
  })

  test('version --json lists the capabilities of 11.2 and 11.3', async () => {
    const r = await cli(['version', '--json'])
    for (const name of ['actor', 'json.v2']) assert.ok(r.value.capabilities.includes(name), name)
  })
})

describe('every supported operator command is in the usage text and in the skill', () => {
  test('the commands and options the series added are named in --help and in skills/ratchet/SKILL.md', () => {
    const skill = readFileSync(new URL('../../skills/ratchet/SKILL.md', import.meta.url), 'utf8')
    // As each spells it: the usage text gives the options in brackets.
    const added = [
      ['version --json', 'version --json'], ['task priority', 'task priority'], ['task edit', 'task edit'],
      ['task hold', 'task hold'], ['task tell', 'task tell'], ['task cancel', 'task cancel'], ['goal set', 'goal set'],
      ['goal show', 'goal show'], ['decisions show', 'decisions show'], ['journal [--since', 'journal --since'],
      ['plan [--guidance', 'plan --guidance'], ['manager [--now', 'manager --now'], ['--announce-lock', '--announce-lock'],
      ['--by <name>', '--by <name>'], ['pause [--for', 'pause --for'],
    ]
    for (const [usage, inSkill] of added) {
      assert.ok(USAGE.includes(usage), `--help names ${usage}`)
      assert.ok(skill.includes(inSkill), `SKILL.md names ${inSkill}`)
    }
  })
})
