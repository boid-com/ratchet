/**
 * CORE-5: `ratchet goal set --file PATH [--approve]` writes GOAL.md through the command line, so a client
 * never writes inside the state directory, with the rules of `goal approve`. Through `main()` in this
 * process, on repositories initialised with `ratchet init`.
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { CAPABILITIES, main } from '../../src/cli.mjs'
import { makeRepo, tmp } from '../helpers/kit.mjs'
import { cleanEnv, cleanup } from '../helpers/unit-tick.mjs'

after(() => cleanup())

/** Run the CLI in this process with its cache inside a temporary directory; `--json` output parsed. */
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

/** A repository with one commit on main, initialised by `ratchet init`. */
async function initialised() {
  const repo = Object.assign(makeRepo({ files: {} }), { cache: tmp('ratchet-cache-') })
  repo.write('README.md', '# A project\n')
  repo.commit('start')
  const init = await cli(repo, ['init', '--json'])
  assert.equal(init.code, 0, init.stdout + init.stderr)
  return repo
}

function goalFile(repo, text) {
  const file = join(repo.aux, 'goal.md')
  writeFileSync(file, text)
  return file
}

const GOAL = '# Goal\n\nA small library that adds and multiplies numbers, with tests.\n'

describe('CORE-5 goal set', () => {
  test('the capability is listed', () => {
    assert.ok(CAPABILITIES.includes('goal.set'))
  })

  test('--approve writes GOAL.md and pins it: goal show says approved, the journal records both actions', async () => {
    const repo = await initialised()
    const r = await cli(repo, ['goal', 'set', '--file', goalFile(repo, GOAL), '--approve', '--json'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.value.changed, true)
    assert.equal(r.value.chars, GOAL.length)
    assert.match(r.value.sha256, /^[0-9a-f]{64}$/)
    assert.equal(r.value.approved.changed, true)
    assert.equal(r.value.approved.sha256, r.value.sha256)
    assert.equal(repo.read('.ratchet/GOAL.md'), GOAL)
    const shown = await cli(repo, ['goal', 'show', '--json'])
    assert.equal(shown.value.state, 'approved')
    assert.equal(shown.value.approved.text, GOAL)
    const actions = repo
      .read('.ratchet/journal/journal.jsonl')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === 'human.action')
      .map((event) => event.action)
    assert.deepEqual(actions.slice(-2), ['goal.set', 'goal.approve'])
    assert.ok(!repo.read('.ratchet/journal/journal.jsonl').includes('adds and multiplies'), 'the journal holds no goal text')
  })

  test('without --approve the text waits for "goal approve", which then pins it', async () => {
    const repo = await initialised()
    const r = await cli(repo, ['goal', 'set', '--file', goalFile(repo, GOAL), '--json'])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.value.approved, null)
    assert.equal(repo.read('.ratchet/GOAL.md'), GOAL)
    assert.equal((await cli(repo, ['goal', 'approve', '--json'])).code, 0)
    assert.equal((await cli(repo, ['goal', 'show', '--json'])).value.state, 'approved')
  })

  test('setting the approved text again changes nothing', async () => {
    const repo = await initialised()
    const file = goalFile(repo, GOAL)
    await cli(repo, ['goal', 'set', '--file', file, '--approve', '--json'])
    const again = await cli(repo, ['goal', 'set', '--file', file, '--approve', '--json'])
    assert.equal(again.code, 0)
    assert.equal(again.value.changed, false)
    assert.equal(again.value.approved.changed, false)
  })

  test('refuses what goal approve refuses, and leaves GOAL.md as it was', async () => {
    const repo = await initialised()
    const template = repo.read('.ratchet/GOAL.md')
    const cases = [
      ['empty', '  \n', /is empty/],
      ['the template', template, /still the template/],
      ['too long', `# Goal\n\n${'x'.repeat(5000)}\n`, /more than brief\.goalMaxChars/],
    ]
    for (const [name, text, message] of cases) {
      const r = await cli(repo, ['goal', 'set', '--file', goalFile(repo, text), '--approve', '--json'])
      assert.equal(r.code, 3, name)
      assert.equal(r.value.error.code, 'E_USAGE_GOAL', name)
      assert.match(r.value.error.message, message, name)
    }
    const missing = await cli(repo, ['goal', 'set', '--file', join(repo.aux, 'nowhere.md'), '--json'])
    assert.equal(missing.code, 3)
    assert.equal(missing.value.error.code, 'E_USAGE_GOAL')
    const noFile = await cli(repo, ['goal', 'set', '--json'])
    assert.equal(noFile.code, 3)
    assert.match(noFile.value.error.message, /needs --file/)
    assert.equal(repo.read('.ratchet/GOAL.md'), template)
  })
})
