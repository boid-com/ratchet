// Lessons for workers (DESIGN.md section 9.9): `ratchet lessons show|add|set`, sealed, lockless, refused on a
// hand edit that was not trusted, and included in the next brief.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { LESSONS_MAX_CHARS, projectTexts } from '../../src/brief.mjs'
import { main } from '../../src/cli.mjs'
import { openProject } from '../../src/context.mjs'
import { MAX_LESSONS_CHARS } from '../../src/lessons.mjs'
import { acquireLock } from '../../src/lock.mjs'
import { cleanup, initProject, makeRepo, personEnv } from '../helpers/kit.mjs'

after(cleanup)

const ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }

async function cli(repo, args) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', repo.dir], {
    env: { ...personEnv(), ...ENV },
    cwd: repo.dir,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
  })
  return { code, stdout, stderr }
}

function project() {
  const repo = makeRepo({ files: { 'src/fix.txt': 'broken\n', 'test/keep.txt': 'x\n' } })
  initProject(repo, { config: { project: { protected: ['test/**'] } } })
  return repo
}

const open = (repo) => openProject({ repo: repo.dir, env: ENV })

test('9.9 lessons add appends bullets with a sealed write and journals it', async () => {
  const repo = project()
  assert.match((await cli(repo, ['lessons', 'show'])).stdout, /no lessons/)

  let r = await cli(repo, ['lessons', 'add', 'Tests', 'must', 'use', 'a', 'free', 'port.'])
  assert.equal(r.code, 0, r.stderr)
  r = await cli(repo, ['lessons', 'add', 'Two lines\nsecond line'])
  assert.equal(r.code, 0, r.stderr)

  const ctx = await open(repo)
  const text = readFileSync(ctx.paths.lessons(), 'utf8')
  assert.equal(text, '- Tests must use a free port.\n- Two lines\n  second line\n')
  assert.equal(ctx.integrity.verify().ok, true, 'the manifest covers the new content')
  assert.deepEqual(repo.journal().filter((e) => e.type === 'lessons.changed').map((e) => e.change), ['add', 'add'])

  const shown = JSON.parse((await cli(repo, ['lessons', 'show', '--json'])).stdout)
  assert.equal(shown.text, text)
  assert.equal(shown.cut, false)
  assert.equal(projectTexts(ctx).lessons, text, 'the next brief reads the sealed text')
})

test('9.9 lessons set replaces the file, and an empty file clears it', async () => {
  const repo = project()
  await cli(repo, ['lessons', 'add', 'old'])
  const file = join(repo.dir, 'new-lessons.md')
  writeFileSync(file, '# Lessons\n\n- new one\n\n\n')
  let r = await cli(repo, ['lessons', 'set', '--file', 'new-lessons.md'])
  assert.equal(r.code, 0, r.stderr)
  const ctx = await open(repo)
  assert.equal(readFileSync(ctx.paths.lessons(), 'utf8'), '# Lessons\n\n- new one\n')

  writeFileSync(file, '  \n')
  r = await cli(repo, ['lessons', 'set', '--file', file])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(readFileSync(ctx.paths.lessons(), 'utf8'), '')
  assert.equal(ctx.integrity.verify().ok, true)

  assert.equal((await cli(repo, ['lessons', 'set'])).code, 3, 'needs --file')
  assert.equal((await cli(repo, ['lessons', 'set', '--file', 'missing.md'])).code, 3)
})

test('9.9 lessons add works while another process holds the supervisor lock', async () => {
  const repo = project()
  const holder = await open(repo)
  assert.equal((await acquireLock(holder, { mode: 'tick' })).acquired, true)
  try {
    const r = await cli(repo, ['lessons', 'add', 'added during a tick', '--wait', '0'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(holder.integrity.verify().ok, true, 'the tick\'s next manifest check passes')
  } finally {
    holder.lock.release()
  }
})

test('9.9 a hand edit that was not trusted is set aside first (limits.onOperatorEdit "restore"); the sealed command then applies to the sealed file', async () => {
  const repo = project()
  await cli(repo, ['lessons', 'add', 'sealed'])
  const ctx = await open(repo)
  writeFileSync(ctx.paths.lessons(), '- edited by hand\n')
  const r = await cli(repo, ['lessons', 'add', 'more'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(readFileSync(ctx.paths.lessons(), 'utf8'), '- sealed\n- more\n', 'the hand edit was set aside')
  const restored = repo.journal().find((e) => e.type === 'operator.restored')
  assert.equal(readFileSync(join(ctx.stateDir, restored.setAside), 'utf8'), '- edited by hand\n')
  assert.equal(ctx.integrity.verify().ok, true)
  assert.equal(repo.journal().some((e) => e.type === 'halt'), false)
})

test('9.9 a hand edit that was not trusted is refused, not sealed, and nothing halts (limits.onOperatorEdit "halt")', async () => {
  const repo = project()
  assert.equal((await cli(repo, ['config', 'set', 'limits.onOperatorEdit', 'halt'])).code, 0)
  await cli(repo, ['lessons', 'add', 'sealed'])
  const ctx = await open(repo)
  writeFileSync(ctx.paths.lessons(), '- edited by hand\n')
  const r = await cli(repo, ['lessons', 'add', 'more'])
  assert.equal(r.code, 3)
  assert.match(r.stderr + r.stdout, /ratchet trust/)
  assert.equal(readFileSync(ctx.paths.lessons(), 'utf8'), '- edited by hand\n', 'the file is left as it was')
  assert.equal(ctx.integrity.verify().ok, false, 'still a violation for the next manifest check')
  assert.equal(repo.journal().some((e) => e.type === 'halt'), false)

  assert.equal((await cli(repo, ['trust'])).code, 0)
  assert.equal((await cli(repo, ['lessons', 'add', 'more'])).code, 0)
  assert.equal(readFileSync(ctx.paths.lessons(), 'utf8'), '- edited by hand\n- more\n')
})

test('9.9 limits: empty lessons are refused, oversized files are refused, long files are reported cut', async () => {
  const repo = project()
  assert.equal((await cli(repo, ['lessons', 'add', '   '])).code, 3)
  assert.equal((await cli(repo, ['lessons', 'add'])).code, 3, 'needs text')
  const big = join(repo.dir, 'big.md')
  writeFileSync(big, 'x'.repeat(MAX_LESSONS_CHARS + 1))
  assert.equal((await cli(repo, ['lessons', 'set', '--file', big])).code, 3)

  writeFileSync(big, 'y'.repeat(LESSONS_MAX_CHARS + 10))
  const r = JSON.parse((await cli(repo, ['lessons', 'set', '--file', big, '--json'])).stdout)
  assert.deepEqual(r, { chars: LESSONS_MAX_CHARS + 11, inBriefs: LESSONS_MAX_CHARS, cut: true })
  assert.match((await cli(repo, ['lessons', 'show'])).stdout, new RegExp(`briefs include only the first ${LESSONS_MAX_CHARS}`))
})

test('9.7 decisions set replaces DECISIONS.md sealed, refuses an empty file and a hand edit (limits.onOperatorEdit "halt")', async () => {
  const repo = project()
  assert.equal((await cli(repo, ['config', 'set', 'limits.onOperatorEdit', 'halt'])).code, 0)
  const file = join(repo.dir, 'consolidated.md')
  writeFileSync(file, '# Decisions\n\n- Level 1 keeps its lane defaults.\n')
  let r = await cli(repo, ['decisions', 'set', '--file', 'consolidated.md'])
  assert.equal(r.code, 0, r.stderr)
  const ctx = await open(repo)
  assert.equal(readFileSync(ctx.paths.decisions(), 'utf8'), '# Decisions\n\n- Level 1 keeps its lane defaults.\n')
  assert.equal(ctx.integrity.verify().ok, true)
  assert.equal(repo.journal().filter((e) => e.type === 'decisions.changed').length, 1)

  writeFileSync(file, '   \n')
  assert.equal((await cli(repo, ['decisions', 'set', '--file', file])).code, 3, 'an empty file would lose the rulings')

  writeFileSync(ctx.paths.decisions(), 'edited by hand\n')
  writeFileSync(file, '# Decisions\n')
  r = await cli(repo, ['decisions', 'set', '--file', file])
  assert.equal(r.code, 3)
  assert.match(r.stderr + r.stdout, /ratchet trust/)
})
