/**
 * FL-4 (FLOW.md F4.4, F4.8): `ratchet audit requirements` makes a sealed run under the supervisor lock,
 * `--show` prints one without the lock, and `status` and `digest` start with the last run's line. Through
 * `main()` in this process.
 */
import assert from 'node:assert/strict'
import { after, describe, test } from 'node:test'
import { CAPABILITIES, main } from '../../src/cli.mjs'
import { tmp } from '../helpers/kit.mjs'
import { cleanEnv, cleanup, startProject } from '../helpers/unit-tick.mjs'

after(() => cleanup())

async function cli(p, args) {
  let stdout = ''
  let stderr = ''
  const code = await main([...args, '--repo', p.dir], {
    env: cleanEnv({ XDG_CACHE_HOME: p.cache }),
    cwd: p.dir,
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

const requirement = (acceptance) => ({ source: 'GOAL', disposition: 'required', acceptance, checks: [], terms: [] })

describe('ratchet audit requirements (FL-4)', () => {
  test('the capability is listed', () => {
    assert.ok(CAPABILITIES.includes('audit.requirements'))
  })

  test('--show before any run says so; a run under the lock prints the table and is journaled; --show prints it; digest starts with it', async () => {
    const p = await startProject({
      files: { 'src/a.txt': 'broken\n', 'test/keep.txt': 'kept\n' },
      agents: { w: "write('src/a.txt', 'fixed\\n')" },
      config: { mission: { enforce: false, minimumHours: 0, requirements: { RA: requirement(['RA one', 'RA two']), RB: requirement(['RB one']) } } },
    })
    p.cache = tmp('ratchet-cache-')
    await p.addTask({ id: 'A', requirements: ['RA'], acceptance: ['RA one'], check: { cmd: 'grep -qx fixed src/a.txt', timeoutSec: 10 } })
    assert.equal(await p.tick(), 0, p.logs.join('\n'))

    const none = await cli(p, ['audit', 'requirements', '--show', '--json'])
    assert.equal(none.code, 4, none.stdout + none.stderr)
    assert.deepEqual(none.value, { run: null })

    const made = await cli(p, ['audit', 'requirements', '--json', '--by', 'ui:owner'])
    assert.equal(made.code, 0, made.stdout + made.stderr)
    assert.equal(made.value.n, 1)
    assert.equal(made.value.trigger, 'command')
    assert.deepEqual(made.value.counts, { works: 0, partly: 1, open: 0, wrong: 0, noTask: 1 })
    const action = p.journal().filter((event) => event.type === 'human.action' && event.action === 'audit.requirements')
    assert.deepEqual(action.map((event) => [event.n, event.by]), [[1, 'ui:owner']])
    assert.equal(p.journal().filter((event) => event.type === 'audit.requirements').length, 1)

    const shown = await cli(p, ['audit', 'requirements', '--show', '1'])
    assert.equal(shown.code, 0, shown.stderr)
    assert.match(shown.stdout, /^requirement audit 1 on [0-9a-f]{12}: 0 works, 1 partly, 0 open, 0 wrong, 1 no task yet$/m)
    assert.match(shown.stdout, /^RA partly: 1 of 2 statements proven; #2 unclaimed$/m)
    assert.match(shown.stdout, /^RB no task yet: 0 of 1 statements proven; #1 unclaimed$/m)
    assert.match(shown.stdout, /^flakiness: not recorded$/m)
    assert.equal((await cli(p, ['audit', 'requirements', '--show', '2'])).code, 4)

    const digest = await cli(p, ['digest'])
    assert.equal(digest.code, 0, digest.stderr)
    assert.match(digest.stdout, /^Requirements \(audit 1, 0 min ago\): 0 works, 1 partly, 0 open, 0 wrong, 1 no task yet\.$/m)

    // Arguments it does not take are refused (exit 3) before anything runs.
    assert.equal((await cli(p, ['audit', 'requirements', '3'])).code, 3)
    assert.equal((await cli(p, ['audit', 'requirements', '--show', 'first'])).code, 3)
    assert.equal(p.journal().filter((event) => event.type === 'audit.requirements').length, 1)
  })
})
