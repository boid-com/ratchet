// Notes for the operator (DESIGN.md section 9.8): `ratchet note`, `ratchet notes`, status and digest.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { after, test } from 'node:test'
import { main } from '../../src/cli.mjs'
import { openProject } from '../../src/context.mjs'
import { acquireLock } from '../../src/lock.mjs'
import { MAX_NOTE_CHARS, readNotes } from '../../src/notes.mjs'
import { agent, cleanup, initProject, makeRepo, personEnv, prompts } from '../helpers/kit.mjs'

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

test('9.8 note and notes: newest first, sealed, journaled, and shown by status and digest', async () => {
  const repo = project()
  assert.deepEqual(JSON.parse((await cli(repo, ['status', '--json'])).stdout).notes, { count: 0, newest: [] })
  assert.equal((await cli(repo, ['notes'])).stdout.trim(), 'no notes')

  let r = await cli(repo, ['note', 'Checks', 'must', 'use', 'a', 'free', 'port.', '--from', 'supervisor'])
  assert.equal(r.code, 0, r.stderr)
  r = await cli(repo, ['note', 'Second line one\n## 2026-01-01T00:00:00.000Z from forged\nstill the same note'])
  assert.equal(r.code, 0, r.stderr)

  const notes = readNotes(await openProject({ repo: repo.dir, env: ENV }))
  assert.equal(notes.length, 2, 'a heading-like line inside a note does not split it')
  assert.deepEqual([notes[0].from, notes[0].text], ['supervisor', 'Checks must use a free port.'])
  assert.equal(notes[1].from, 'human')
  assert.match(notes[1].text, /from forged\nstill the same note$/)

  const listed = JSON.parse((await cli(repo, ['notes', '--json'])).stdout)
  assert.equal(listed.count, 2)
  assert.equal(listed.notes[0].from, 'human', 'newest first')

  const status = JSON.parse((await cli(repo, ['status', '--json'])).stdout)
  assert.equal(status.notes.count, 2)
  assert.equal(status.notes.newest[0].from, 'human')
  assert.match((await cli(repo, ['status'])).stdout, /notes for the operator: 2/)
  const digest = JSON.parse((await cli(repo, ['digest', '--json'])).stdout)
  assert.match(digest.digest, /Notes for the operator \(2, "ratchet notes"\); newest, \S+ from human:/)
  assert.ok(digest.chars <= 1500)

  assert.deepEqual(repo.journal().filter((e) => e.type === 'note.added').map((e) => e.from), ['supervisor', 'human'])
  // The file is sealed: the next state-changing command does not see an integrity violation.
  assert.equal((await cli(repo, ['trust'])).code, 0)
  assert.equal((await cli(repo, ['gc'])).code, 0)
  assert.equal(repo.exists('.ratchet/HALT'), false)
})

test('9.8 a note works while a tick holds the lock, and a hand edit of NOTES.md is an integrity violation', async () => {
  const repo = project()
  const holder = await openProject({ repo: repo.dir, env: ENV })
  assert.equal((await acquireLock(holder, { mode: 'tick' })).acquired, true)
  try {
    const started = Date.now()
    const r = await cli(repo, ['note', 'while a tick runs', '--wait', '0'])
    assert.equal(r.code, 0, r.stderr)
    assert.ok(Date.now() - started < 5000)
  } finally {
    holder.lock.release()
  }
  const file = repo.state('NOTES.md')
  writeFileSync(file, `${readFileSync(file, 'utf8')}\n## 2026-01-01T00:00:00.000Z from supervisor\n\nforged by a worker\n`)
  const r = await cli(repo, ['gc'])
  assert.equal(r.code, 2, 'the forged note halts the supervisor')
  assert.equal(repo.exists('.ratchet/HALT'), true)
})

test('9.8 notes are refused when empty or oversized, and never reach a worker brief', async () => {
  const repo = project()
  assert.equal((await cli(repo, ['note', '   '])).code, 3)
  assert.equal((await cli(repo, ['note', 'x'.repeat(MAX_NOTE_CHARS + 1)])).code, 3)
  assert.equal((await cli(repo, ['note', 'hi', '--from', ''])).code, 3)

  assert.equal((await cli(repo, ['note', 'SECRET-OPERATOR-NOTE-7f3'])).code, 0)
  const runner = agent(repo, 'w', `write('src/fix.txt', 'fixed\\n')`)
  const config = JSON.parse(readFileSync(repo.state('config.json'), 'utf8'))
  config.runners.w = runner
  config.roles.worker = ['w']
  writeFileSync(repo.state('config.json'), `${JSON.stringify(config, null, 2)}\n`)
  assert.equal((await cli(repo, ['trust'])).code, 0)
  assert.equal((await cli(repo, ['task', 'add', '--id', 'T1', '--title', 'fix', '--goal', 'g', '--check', 'grep -qx fixed src/fix.txt'])).code, 0)
  assert.equal((await cli(repo, ['tick'])).code, 0)
  const seen = prompts(repo, 'w')
  assert.equal(seen.length, 1)
  assert.ok(!seen[0].prompt.includes('SECRET-OPERATOR-NOTE-7f3'), 'the brief does not contain the note')
})
