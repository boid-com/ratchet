/**
 * NX-23: two supported configurations, the defaults and the preset "unattended" (QUALITY.md, "Two supported
 * configurations"). The preset validates over what `ratchet init` writes, with a regression command and without
 * one; `ratchet init --preset unattended` writes it; `ratchet config preset` merges it into an existing project and
 * keeps the project's own values; `ratchet doctor` finds no fault in it and names each experimental key that is
 * set. The commands run through `main()` in this process, on repositories of their own.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { CAPABILITIES, main } from '../../src/cli.mjs'
import { DEFAULTS, initConfig, mergePreset, validateConfig } from '../../src/config.mjs'
import { jsonText } from '../../src/fsx.mjs'
import { PRESETS, experimentalKeys } from '../../src/presets.mjs'
import { makeRepo, tmp } from '../helpers/kit.mjs'
import { cleanEnv, cleanup } from '../helpers/unit-tick.mjs'

after(() => cleanup())

const NODE = process.execPath
const UNATTENDED = PRESETS.unattended

/** Every leaf of a block as [dotted key, value]; an array is a leaf. */
function leaves(block, prefix = '') {
  return Object.entries(block).flatMap(([key, value]) => {
    const path = prefix === '' ? key : `${prefix}.${key}`
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? leaves(value, path) : [[path, value]]
  })
}

/** The value at a dotted key, or undefined. */
const valueAt = (object, key) => key.split('.').reduce((node, part) => node?.[part], object)

function deep(base, extra) {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return extra
  const out = base !== null && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(extra)) out[key] = deep(out[key], value)
  return out
}

/** What a project of its own adds to the file init writes: runners and roles, protected paths, a counted suite. */
const OWN = {
  runners: {
    w: { preset: 'command', format: 'text', argv: [NODE, '-e', ''] },
    judge: { preset: 'command', format: 'text', argv: [NODE, '-e', ''] },
  },
  roles: { worker: ['w'], planner: 'judge', verifier: 'judge' },
  verification: { mode: 'required' },
  project: { protected: ['test/**'], regression: { cmd: 'node test/run.mjs', format: 'count', passCountRegex: '(\\d+) passed' } },
}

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

/** A repository with one commit on main, not initialised. */
function repository() {
  const repo = Object.assign(makeRepo({ files: {} }), { cache: tmp('ratchet-cache-') })
  repo.write('README.md', '# A project\n')
  repo.commit('start')
  return repo
}

async function expectOk(repo, args) {
  const r = await cli(repo, args)
  assert.equal(r.code, 0, `ratchet ${args.join(' ')} exited ${r.code}\n${r.stdout}\n${r.stderr}`)
  return r
}

const configText = (repo) => readFileSync(repo.state('config.json'), 'utf8')
const actions = (repo, action) => repo.journal().filter((event) => event.type === 'human.action' && event.action === action)
const check = (report, id) => report.checks.find((entry) => entry.id === id)
const failedIds = (report) => report.checks.filter((entry) => entry.status === 'fail').map((entry) => entry.id)

describe('NX-23 the preset "unattended"', () => {
  test('project initiation and the unattended preset delegate protected fixes to independent review', () => {
    assert.equal(initConfig().authorization.mode, 'project')
    assert.equal(initConfig({ preset: 'unattended' }).testFixes.approval, 'reviewer')
    assert.equal(mergePreset(initConfig({ authorization: 'human' }), 'unattended').config.testFixes.approval, 'reviewer')
    assert.equal(initConfig({ authorization: 'human' }).testFixes.approval, 'human')
  })

  test('it validates over the defaults, with a regression command and without one, and sets nothing project-specific', () => {
    const fresh = initConfig()
    const merged = mergePreset(fresh, 'unattended')
    // Every key of the preset differs from its default, so a new project takes each one.
    assert.deepEqual(merged.set.map((entry) => entry.key), leaves(UNATTENDED).filter(([key, value]) => valueAt(fresh, key) !== value).map(([key]) => key))
    assert.deepEqual(merged.kept, [])
    const valid = validateConfig(merged.config)
    for (const [key, value] of leaves(UNATTENDED)) assert.deepEqual(valueAt(valid, key), value, key)
    assert.equal(valid.project.regression.cmd, '', 'without a regression command')
    assert.deepEqual(experimentalKeys(valid), [], 'no experimental key is in the preset')
    assert.deepEqual(initConfig({ preset: 'unattended' }), merged.config, 'init with the preset writes the same file')
    assert.deepEqual(fresh, initConfig(), 'the merge leaves its input as it was')

    // With a regression command, a planner and a verifier; and under the batched schedule.
    const own = deep(initConfig(), OWN)
    validateConfig(mergePreset(own, 'unattended').config)
    validateConfig(mergePreset(deep(own, { project: { regression: { schedule: 'batched' } } }), 'unattended').config)

    // What only the project can choose stays the project's.
    for (const key of ['roles', 'runners', 'budget', 'notify.cmd', 'project.budgets', 'project.regression.cmd', 'project.regression.schedule', 'verification.mode', 'stewardship', 'requirementAudit', 'mission', 'jobs']) {
      assert.equal(valueAt(UNATTENDED, key), undefined, key)
    }
  })

  test('experimentalKeys names each experimental key that is set, and nothing else', () => {
    assert.deepEqual(experimentalKeys(validateConfig(initConfig())), [])
    const cases = [
      ['reportGaps.reviewer', { reportGaps: { reviewer: true } }],
      ['jobs', { jobs: { build: { kind: 'command', on: ['demand'], cmd: 'true' } } }],
      ['tests.brief.block', { tests: { brief: { block: 'on' } } }],
      ['verification.observations', { verification: { observations: 'block-on-high' } }],
      ['project.budgets', { project: { budgets: [{ id: 'size', cmd: 'true', on: ['demand'], measurements: [{ name: 'kb', bound: 10, worse: 'above' }] }] } }],
    ]
    for (const [key, over] of cases) {
      const found = experimentalKeys(validateConfig(deep(initConfig(), over)))
      assert.deepEqual(found.map((entry) => entry.key), [key], key)
      assert.ok(found[0].why.length > 0, `${key} says why`)
    }
    const all = cases.reduce((config, [, over]) => deep(config, over), initConfig())
    assert.deepEqual(experimentalKeys(validateConfig(all)).map((entry) => entry.key), cases.map(([key]) => key))
    // Their neighbours are supported: the preset's observations, the brief's report gaps, an empty jobs block.
    assert.deepEqual(experimentalKeys(validateConfig(deep(initConfig(), { verification: { observations: 'advise' }, reportGaps: { brief: true }, jobs: {} }))), [])
  })

  test('the capability is listed', () => {
    assert.ok(CAPABILITIES.includes('config.presets'))
  })
})

describe('NX-23 ratchet init --preset', () => {
  test('init --preset unattended writes the preset\'s keys, and the file validates', async () => {
    const repo = repository()
    const r = await expectOk(repo, ['init', '--preset', 'unattended', '--json'])
    assert.equal(r.value.preset, 'unattended')
    const written = JSON.parse(configText(repo))
    for (const [key, value] of leaves(UNATTENDED)) assert.deepEqual(valueAt(written, key), value, key)
    assert.equal(configText(repo), jsonText(initConfig({ preset: 'unattended' })))
    // A command that opens the project validates the file.
    assert.equal((await expectOk(repo, ['config', 'show', 'lint.tasks', '--json'])).value.value, 'warn')
    assert.equal(actions(repo, 'init')[0].preset, 'unattended')
  })

  test('init without --preset records project authorization; --preset on a project made without it changes nothing', async () => {
    const repo = repository()
    const r = await expectOk(repo, ['init', '--json'])
    const expected = initConfig()
    assert.equal(configText(repo), jsonText(expected))
    assert.equal(Object.hasOwn(r.value, 'preset'), false)
    assert.equal(Object.hasOwn(actions(repo, 'init')[0], 'preset'), false)

    const again = await expectOk(repo, ['init', '--preset', 'unattended', '--json'])
    assert.deepEqual(again.value.created, [])
    assert.equal(configText(repo), jsonText(expected), 'init never rewrites an existing config.json')
    assert.match(again.stderr, /--preset unattended is ignored.*ratchet config preset unattended/)
  })

  test('an unknown preset is refused before anything is created, by init and by config preset', async () => {
    const repo = repository()
    const r = await cli(repo, ['init', '--preset', 'fast', '--json'])
    assert.equal(r.code, 3, r.stdout + r.stderr)
    assert.equal(r.value.error.code, 'E_USAGE_PRESET')
    assert.match(r.value.error.message, /"fast".*"unattended"/)
    assert.equal(existsSync(repo.state()), false, 'no state directory')
    assert.equal(repo.rev('ratchet/integration'), null, 'no integration branch')

    await expectOk(repo, ['init'])
    const before = configText(repo)
    for (const args of [['config', 'preset', 'fast'], ['config', 'preset', 'fast', '--print']]) {
      const refused = await cli(repo, [...args, '--json'])
      assert.equal(refused.code, 3, args.join(' '))
      assert.equal(refused.value.error.code, 'E_USAGE_PRESET', args.join(' '))
    }
    assert.equal(configText(repo), before)
  })
})

describe('NX-23 ratchet config preset', () => {
  test('the merge keeps a project\'s own keys and adds the preset\'s; a second merge changes nothing', async () => {
    const repo = repository()
    await expectOk(repo, ['init'])
    // The project's own settings, two of them keys the preset names, each set to a stricter value of its own.
    const own = deep(JSON.parse(configText(repo)), { ...OWN, lint: { tasks: 'reject' }, tests: { fullSuiteCheck: 'refuse' } })
    const file = join(repo.aux, 'config.json')
    writeFileSync(file, jsonText(own))
    await expectOk(repo, ['config', 'set', '--file', file])

    const r = await expectOk(repo, ['config', 'preset', 'unattended', '--json'])
    const merged = JSON.parse(configText(repo))
    const ownKeys = ['lint.tasks', 'tests.fullSuiteCheck']
    assert.deepEqual(r.value.kept.map((entry) => entry.key), leaves(UNATTENDED).map(([key]) => key).filter((key) => ownKeys.includes(key)))
    assert.deepEqual(r.value.kept.find((entry) => entry.key === 'lint.tasks'), { key: 'lint.tasks', value: 'reject', preset: 'warn' })
    assert.deepEqual(r.value.set.find((entry) => entry.key === 'limits.onOutsideEdit'), { key: 'limits.onOutsideEdit', before: 'halt', value: 'restore' })
    // The file is the project's with every other key of the preset added, and nothing else changed.
    const expected = structuredClone(own)
    for (const [key, value] of leaves(UNATTENDED)) {
      if (ownKeys.includes(key)) continue
      const parts = key.split('.')
      const parent = parts.slice(0, -1).reduce((node, part) => node[part], expected)
      parent[parts.at(-1)] = value
    }
    assert.deepEqual(merged, expected)
    assert.deepEqual(r.value.set.map((entry) => entry.key), leaves(UNATTENDED).map(([key]) => key).filter((key) => !ownKeys.includes(key) && valueAt(own, key) !== valueAt(UNATTENDED, key)))

    const [action] = actions(repo, 'config').filter((event) => event.preset === 'unattended')
    assert.deepEqual(action.set, r.value.set.map((entry) => entry.key))
    assert.deepEqual(action.kept, ownKeys)
    // Written through the sealed record: the integrity manifest describes it.
    const doctor = await cli(repo, ['doctor', '--json'])
    assert.equal(check(doctor.value, 'integrity').status, 'pass', check(doctor.value, 'integrity').detail)

    const text = configText(repo)
    const journalled = repo.journal().length
    const again = await expectOk(repo, ['config', 'preset', 'unattended', '--json'])
    assert.deepEqual(again.value.set, [])
    assert.deepEqual(again.value.kept.map((entry) => entry.key), ownKeys)
    assert.equal(configText(repo), text)
    assert.equal(repo.journal().length, journalled, 'nothing to change is no action')
  })

  test('config preset names the one-way keys it sets, and says to take them last on a running project', async () => {
    const repo = repository()
    await expectOk(repo, ['init'])
    const words = await expectOk(repo, ['config', 'preset', 'unattended'])
    assert.match(words.stdout, /one-way: verification\.lateFindings, flaky\.mode\b/)
    assert.match(words.stdout, /one key at a time with "ratchet config set", a green batch between them, these last/)
    const other = repository()
    await expectOk(other, ['init'])
    const json = await expectOk(other, ['config', 'preset', 'unattended', '--json'])
    assert.deepEqual(json.value.oneWay, ['verification.lateFindings', 'flaky.mode'])
    // Set already, or kept as the project's own: nothing one-way is set, and nothing is said.
    const again = await expectOk(other, ['config', 'preset', 'unattended'])
    assert.doesNotMatch(again.stdout, /one-way/)
  })

  test('--print prints the block and needs no project', async () => {
    const repo = repository()
    const r = await expectOk(repo, ['config', 'preset', 'unattended', '--print'])
    assert.deepEqual(JSON.parse(r.stdout), UNATTENDED)
    assert.equal(existsSync(repo.state()), false)
  })
})

describe('NX-23 ratchet doctor', () => {
  test('a project made with the preset fails no check one made without it passes; experimental warns only for an experimental key', async () => {
    const plain = repository()
    await expectOk(plain, ['init'])
    const preset = repository()
    await expectOk(preset, ['init', '--preset', 'unattended'])
    const without = (await cli(plain, ['doctor', '--json'])).value
    const withPreset = (await cli(preset, ['doctor', '--json'])).value
    // A new project fails for what it has not set yet (its goal, roles, protected paths, suite), never for the preset.
    assert.deepEqual(failedIds(withPreset), failedIds(without))
    assert.equal(check(without, 'experimental').status, 'pass')
    assert.equal(check(withPreset, 'experimental').status, 'pass')

    await expectOk(preset, ['config', 'set', 'reportGaps.reviewer', 'true'])
    await expectOk(preset, ['config', 'set', 'tests.brief.block', 'on'])
    const report = (await cli(preset, ['doctor', '--json'])).value
    const experimental = check(report, 'experimental')
    assert.equal(experimental.status, 'warn')
    assert.match(experimental.detail, /reportGaps\.reviewer/)
    assert.match(experimental.detail, /tests\.brief\.block/)
    assert.doesNotMatch(experimental.detail, /verification\.observations|project\.budgets|\bjobs\b/)
    assert.deepEqual(failedIds(report), failedIds(without))
  })
})
