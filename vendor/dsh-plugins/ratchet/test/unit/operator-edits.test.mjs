// Operator files (section 9.6): config set/show, and the integrity escalation names the sealed command.
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { agent, cleanup, initProject, makeRepo } from '../helpers/kit.mjs'

after(cleanup)

function project(worker = '') {
  const repo = makeRepo({ files: { 'src/a.txt': 'a\n', 'tests/check.sh': 'test -f src/b.txt\n' } })
  initProject(repo, { config: { project: { protected: ['tests/**'] }, roles: { worker: ['w'] }, verification: { mode: 'off' }, runners: { w: agent(repo, 'w', worker) } } })
  return repo
}

test('9.6 config set changes one key, validated and sealed; config show reads it', () => {
  const repo = project()
  let r = repo.run(['config', 'set', 'limits.attemptSeconds', '1500'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(JSON.parse(readFileSync(join(repo.dir, '.ratchet/config.json'), 'utf8')).limits.attemptSeconds, 1500)
  assert.equal(repo.json(['config', 'show', 'limits.attemptSeconds']).value, 1500)
  assert.equal(repo.run(['status']).code, 0, 'no integrity violation')
  assert.equal(repo.json(['config', 'show', 'sizing.splitAfter']).effective, 2, 'a default not written in the file')

  r = repo.run(['config', 'set', 'roles.planner', 'nosuchrunner'])
  assert.equal(r.code, 3, 'the whole result is validated')
  assert.equal(JSON.parse(readFileSync(join(repo.dir, '.ratchet/config.json'), 'utf8')).roles.planner ?? null, null, 'nothing written')
  assert.equal(repo.run(['config', 'set', 'limits..x', '1']).code, 3)
  assert.ok(repo.journal().some((e) => e.type === 'human.action' && e.action === 'config' && e.key === 'limits.attemptSeconds'))

  // Section 9.6: a hand edit is set aside first (limits.onOperatorEdit "restore"), then the change applies.
  appendFileSync(join(repo.dir, '.ratchet/config.json'), '\n\n')
  r = repo.run(['config', 'set', 'limits.attemptSeconds', '1200'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(repo.json(['config', 'show', 'limits.attemptSeconds']).value, 1200)
  assert.ok(repo.journal().some((e) => e.type === 'operator.restored' && e.path === 'config.json'), 'the hand edit was set aside')
  assert.match(readFileSync(join(repo.dir, '.ratchet/NOTES.md'), 'utf8'), /ratchet config set --file/)

  // With limits.onOperatorEdit "halt" a hand edit is refused, not sealed.
  assert.equal(repo.run(['config', 'set', 'limits.onOperatorEdit', 'halt']).code, 0)
  appendFileSync(join(repo.dir, '.ratchet/config.json'), ' ')
  r = repo.run(['config', 'set', 'limits.attemptSeconds', '1100'])
  assert.equal(r.code, 3, 'a hand edit is refused, not sealed')
  assert.match(r.stderr + r.stdout, /ratchet trust/)
})

test('9.6 config set --file replaces config.json, validated; it applies a set-aside edit', () => {
  const repo = project()
  const file = join(repo.dir, '.ratchet/config.json')
  const edited = JSON.parse(readFileSync(file, 'utf8'))
  edited.limits = { ...edited.limits, attemptSeconds: 999 }
  writeFileSync(file, `${JSON.stringify(edited, null, 2)}\n`)
  assert.equal(repo.run(['status']).code, 0)
  assert.equal(repo.run(['gc']).code, 0, 'the edit is set aside; nothing halts')
  assert.notEqual(repo.json(['config', 'show', 'limits.attemptSeconds']).value, 999, 'the edit was not applied')
  const restored = repo.journal().find((e) => e.type === 'operator.restored')
  assert.ok(restored.setAside.startsWith('set-aside/config.json.'))
  let r = repo.run(['config', 'set', '--file', join(repo.dir, '.ratchet', restored.setAside)])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(repo.json(['config', 'show', 'limits.attemptSeconds']).value, 999, 'applied with the sealed command')
  writeFileSync(join(repo.aux, 'bad.json'), '{ "version": 1, "nonsense": true }\n')
  r = repo.run(['config', 'set', '--file', join(repo.aux, 'bad.json')])
  assert.equal(r.code, 3, 'an invalid file is refused')
  assert.equal(repo.json(['config', 'show', 'limits.attemptSeconds']).value, 999)
})

test('9.6 the integrity escalation for a hand-edited operator file names the sealed command (limits.onOperatorEdit "halt")', () => {
  const repo = project()
  repo.run(['lessons', 'add', 'first lesson'])
  assert.equal(repo.run(['config', 'set', 'limits.onOperatorEdit', 'halt']).code, 0)
  appendFileSync(join(repo.dir, '.ratchet/LESSONS.md'), '- edited by hand\n')
  appendFileSync(join(repo.dir, '.ratchet/config.json'), ' ')
  assert.equal(repo.run(['gc']).code, 2, 'halted')
  const escalation = repo.escalations().find((e) => e.kind === 'integrity')
  assert.match(escalation.recommendation, /LESSONS\.md with ratchet lessons add/)
  assert.match(escalation.recommendation, /config\.json with ratchet config set/)
  assert.ok(existsSync(join(repo.dir, '.ratchet/HALT')))
})

test('9.6 limits.operatorFilesReadOnly keeps the operator files read-only; the sealed commands still change them', () => {
  const repo = project()
  repo.run(['lessons', 'add', 'first lesson'])
  assert.equal(repo.run(['config', 'set', 'limits.operatorFilesReadOnly', 'true']).code, 0)
  const mode = (name) => statSync(join(repo.dir, '.ratchet', name)).mode & 0o777
  repo.run(['status'])
  assert.equal(mode('config.json'), 0o444, 'the operator files take the mode when the project is next opened')
  assert.equal(mode('LESSONS.md'), 0o444)
  assert.throws(() => writeFileSync(join(repo.dir, '.ratchet/LESSONS.md'), 'by hand\n'), (error) => error.code === 'EACCES')
  assert.equal(repo.run(['lessons', 'add', 'second lesson']).code, 0, 'the sealed command still writes')
  assert.match(readFileSync(join(repo.dir, '.ratchet/LESSONS.md'), 'utf8'), /second lesson/)
  assert.equal(mode('LESSONS.md'), 0o444)
  assert.equal(repo.run(['config', 'set', 'limits.attemptSeconds', '1200']).code, 0)
  assert.equal(repo.run(['status']).code, 0, 'no integrity violation')
  assert.equal(mode('config.json'), 0o444, 'a sealed config write keeps the mode')
  assert.equal(repo.run(['config', 'set', 'limits.operatorFilesReadOnly', 'false']).code, 0)
  assert.equal(repo.run(['lessons', 'add', 'third']).code, 0)
  assert.equal(mode('LESSONS.md') & 0o200, 0o200, 'turned off, the next sealed write leaves the file writable')
})
