import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { initConfig, loadConfig } from '../../src/config.mjs'
import { createContext } from '../../src/context.mjs'
import {
  DEFAULT_SOURCE_PROFILE, DSH_RUNNER_NAME, GATE_KILL_GRACE_MS, WORKER_PROFILE, buildOverlay, dshHome, findRows, gatePluginFile, refreshDshPlugins, rowKeys, setupDsh, sliceRows,
} from '../../src/dshsetup.mjs'
import { exitCodeFor } from '../../src/errors.mjs'
import { cleanEnv, cleanup, makeProject } from '../helpers/unit-project.mjs'

const dirs = []
after(() => {
  cleanup()
  for (const dir of dirs.splice(0)) {
    try {
      chmodSync(join(dir, '.credentials.yaml'), 0o600)
    } catch {
      // not every temporary directory is a DSH home
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

function tmp(prefix = 'ratchet dsh ') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

const LLM_ROW = [
  '- id: llm-pi-ai',
  '  config:',
  '    providers:',
  '      local-route:',
  '        api: openai-completions',
  '        baseURL: http://127.0.0.1:18080/v1   # the worker model',
  '        apiKeyEnv: LOCAL_ROUTE_KEY',
  '        models:',
  '          - id: local-model',
  '            contextWindow: 131072',
  '          - { id: other-model, maxTokens: 8192 }',
].join('\n')

const MODEL_ROW = ['- id: agent-default-model', '  config:', '    provider: local-route', '    model: local-model'].join('\n')

const PROFILE = [
  '# written by the desktop app',
  '- id: theme-settings',
  '  config:',
  '    mode: dark',
  '',
  LLM_ROW,
  '',
  '# the default model',
  MODEL_ROW,
  '- { id: session-title, disabled: true }',
  '- insert:',
  '    - id: my-extra',
  '      name: /abs/extra/index.js',
  '',
].join('\n')

const PLUGIN = '/abs/path with space/ratchet-gate/index.js'

/** A fake DSH home holding `profiles/<name>/cordis.patch.yml`, plus a credentials store nobody may read. */
function fakeHome(profiles = { desktop: PROFILE }) {
  const home = tmp('ratchet dsh home ')
  for (const [name, text] of Object.entries(profiles)) {
    mkdirSync(join(home, 'profiles', name), { recursive: true })
    writeFileSync(join(home, 'profiles', name, 'cordis.patch.yml'), text)
  }
  writeFileSync(join(home, '.credentials.yaml'), 'version: 1\nrefs:\n  LOCAL_ROUTE_KEY: "ZZ-SECRET-KEY"\n')
  chmodSync(join(home, '.credentials.yaml'), 0o000)
  return home
}

/** A project whose config.json is on disk and sealed, as after `ratchet init`, opened with a fake DSH home. */
async function project({ home = fakeHome(), config = {} } = {}) {
  const made = await makeProject()
  const raw = { ...initConfig(), worktreeRoot: made.ctx.workRoot, project: { protected: ['test/**'] }, monitor: { killGraceSeconds: 1 }, ...config }
  made.ctx.integrity.writeJson(made.ctx.paths.config(), raw)
  const ctx = createContext({ repo: made.repo, stateDir: made.ctx.stateDir, config: raw, env: cleanEnv({ DSH_HOME: home }), log: () => {} })
  const plugin = join(tmp('ratchet gate '), 'ratchet-gate', 'index.js')
  mkdirSync(join(plugin, '..'), { recursive: true })
  writeFileSync(plugin, 'export const name = "ratchet-gate"\n')
  return { ...made, ctx, home, plugin, raw }
}

const refusal = (code) => (error) => {
  assert.equal(error.code, code)
  assert.equal(exitCodeFor(error), 3)
  return true
}

describe('dshsetup: slicing a profile patch without a YAML parser', () => {
  test('sliceRows cuts top-level items: from "-" in column 0 to the next such line', () => {
    const rows = sliceRows(PROFILE)
    assert.equal(rows.length, 5)
    assert.equal(rows[0], '- id: theme-settings\n  config:\n    mode: dark')
    assert.equal(rows[1], LLM_ROW, 'nested "- " lines stay inside their item; trailing blanks and the next item\'s comment are left out')
    assert.equal(rows[2], MODEL_ROW)
    assert.equal(rows[3], '- { id: session-title, disabled: true }')
    assert.equal(rows[4], '- insert:\n    - id: my-extra\n      name: /abs/extra/index.js')
  })

  test('sliceRows copes with CRLF line ends, a leading document marker and an empty file', () => {
    assert.deepEqual(sliceRows('---\r\n- id: a\r\n  disabled: true\r\n- id: b\r\n'), ['- id: a\n  disabled: true', '- id: b'])
    assert.deepEqual(sliceRows(''), [])
    assert.deepEqual(sliceRows('# only a comment\n'), [])
    assert.deepEqual(sliceRows('-\n  id: lonely\n'), ['-\n  id: lonely'])
  })

  test('rowKeys reads the id of block and flow items, and tells inserts from overrides', () => {
    assert.deepEqual(rowKeys('- id: llm-pi-ai\n  config:\n    providers: {}'), { id: 'llm-pi-ai', insert: false })
    assert.deepEqual(rowKeys('- id: "quoted-id"  # why'), { id: 'quoted-id', insert: false })
    assert.deepEqual(rowKeys("- id: 'single'"), { id: 'single', insert: false })
    assert.deepEqual(rowKeys('- name: \'@scope/pkg\'\n  id: second-line\n  config: {}'), { id: 'second-line', insert: false })
    assert.deepEqual(rowKeys('-\n  id: lonely'), { id: 'lonely', insert: false })
    assert.deepEqual(rowKeys('- { id: flow-id, disabled: true }'), { id: 'flow-id', insert: false })
    assert.deepEqual(rowKeys('- {id: "tight", config: { models: [ { id: inner } ] }}'), { id: 'tight', insert: false })
    assert.deepEqual(rowKeys('- { config: { a: "x, id: fake" }, id: last }'), { id: 'last', insert: false })
    assert.deepEqual(rowKeys('- insert:\n    - id: llm-pi-ai\n      name: x'), { id: null, insert: true })
    assert.deepEqual(rowKeys('- id: some-group\n  insert:\n    - { id: child, name: y }'), { id: 'some-group', insert: true })
    assert.deepEqual(rowKeys('- { insert: [ { id: child } ] }'), { id: null, insert: true })
  })

  test('rowKeys ignores an id that belongs to something nested in the item', () => {
    assert.deepEqual(rowKeys('- config:\n    id: nested\n  disabled: true'), { id: null, insert: false })
    assert.deepEqual(rowKeys(LLM_ROW), { id: 'llm-pi-ai', insert: false })
  })

  test('findRows returns the override rows of an id in file order, never an insert', () => {
    const rows = sliceRows(`${PROFILE}- id: llm-pi-ai\n  disabled: false\n- insert:\n    - id: llm-pi-ai\n      name: z\n`)
    assert.deepEqual(findRows(rows, 'llm-pi-ai'), [LLM_ROW, '- id: llm-pi-ai\n  disabled: false'])
    assert.deepEqual(findRows(rows, 'session-title'), ['- { id: session-title, disabled: true }'])
    assert.deepEqual(findRows(rows, 'my-extra'), [], 'a row that an insert adds is not an override')
    assert.deepEqual(findRows(rows, 'absent'), [])
  })
})

describe('dshsetup: the overlay (section 12.2)', () => {
  test('contains, in order: llm-pi-ai (verbatim), agent-default-model, credentials, the plugin insert, the headless-runner override', () => {
    const { text, modelSource, pluginRows } = buildOverlay({ profileText: PROFILE, profile: 'desktop', pluginFile: PLUGIN })
    assert.equal(modelSource, 'profile')
    assert.deepEqual(pluginRows, [])
    const rows = sliceRows(text)
    assert.deepEqual(rows, [
      LLM_ROW,
      MODEL_ROW,
      '- id: credentials\n  disabled: false',
      `- insert:\n    - id: ratchet-gate\n      name: ${JSON.stringify(PLUGIN)}\n      config:\n        enabled: true\n        killGraceMs: ${GATE_KILL_GRACE_MS}`,
      '- id: headless-runner\n  inject: [headlessStartup, ratchetGate]',
    ])
    assert.ok(text.includes(LLM_ROW), 'the provider row is copied byte for byte, comments included')
    assert.ok(!text.includes('theme-settings') && !text.includes('session-title') && !text.includes('my-extra'), 'no other row of the profile is copied')
    assert.ok(text.startsWith('# Generated by "ratchet dsh setup"'))
    assert.ok(text.endsWith('\n'))
  })

  test('--provider and --model write the agent-default-model row instead of copying it', () => {
    const { text, modelSource } = buildOverlay({ profileText: PROFILE, profile: 'desktop', provider: 'flag-route', model: 'flag "model"', pluginFile: PLUGIN })
    assert.equal(modelSource, 'flags')
    const rows = sliceRows(text)
    assert.equal(rows[0], LLM_ROW)
    assert.equal(rows[1], '- id: agent-default-model\n  config:\n    provider: "flag-route"\n    model: "flag \\"model\\""')
    assert.ok(!rows[1].includes('local-model'))
    assert.equal(rows.length, 5)
  })

  test('each --with-plugin path becomes its own insert row, after the headless-runner override, with a unique id', () => {
    const plugins = ['/plugins/extra-one/index.js', '/plugins/Extra One/index.js', '/other/extra-one/main.mjs']
    const { text, pluginRows } = buildOverlay({ profileText: PROFILE, profile: 'desktop', pluginFile: PLUGIN, plugins })
    assert.deepEqual(pluginRows.map((row) => row.id), ['ratchet-plugin-extra-one', 'ratchet-plugin-extra-one-2', 'ratchet-plugin-extra-one-3'])
    const rows = sliceRows(text)
    assert.equal(rows.length, 8)
    assert.ok(rows[4].startsWith('- id: headless-runner'))
    plugins.forEach((file, index) => {
      assert.equal(rows[5 + index], `- insert:\n    - id: ${pluginRows[index].id}\n      name: ${JSON.stringify(file)}`)
    })
  })

  test('killGraceMs is an integer within the range the plugin accepts', () => {
    const grace = (killGraceMs) => /killGraceMs: (\S+)/.exec(buildOverlay({ profileText: PROFILE, profile: 'desktop', pluginFile: PLUGIN, killGraceMs }).text)[1]
    assert.equal(grace(1500.4), '1500')
    assert.equal(grace(-5), '0')
    assert.equal(grace(999_999), '60000')
  })

  test('every override of the same id is copied, so a later row keeps overriding an earlier one', () => {
    const profile = `${PROFILE}- id: agent-default-model\n  config: { provider: later, model: later-model }\n`
    const rows = sliceRows(buildOverlay({ profileText: profile, profile: 'desktop', pluginFile: PLUGIN }).text)
    assert.equal(rows[1], MODEL_ROW)
    assert.equal(rows[2], '- id: agent-default-model\n  config: { provider: later, model: later-model }')
    assert.equal(rows[3], '- id: credentials\n  disabled: false')
  })

  test('a profile without an llm-pi-ai row, or without a default model and without flags, is refused', () => {
    assert.throws(() => buildOverlay({ profileText: '- id: theme-settings\n  config: {}\n', profile: 'desktop', pluginFile: PLUGIN }), refusal('E_PRECONDITION_DSH_PROFILE'))
    assert.throws(() => buildOverlay({ profileText: `${LLM_ROW}\n`, profile: 'work', pluginFile: PLUGIN }), (error) => refusal('E_PRECONDITION_DSH_PROFILE')(error) && error.message.includes('--provider'))
    assert.doesNotThrow(() => buildOverlay({ profileText: `${LLM_ROW}\n`, profile: 'work', provider: 'r', model: 'm', pluginFile: PLUGIN }))
  })
})

describe('dshsetup: DSH home', () => {
  test('DSH_HOME overrides the default ~/.dsh', () => {
    assert.equal(dshHome({ DSH_HOME: '/custom/dsh home' }), '/custom/dsh home')
    assert.equal(dshHome({ HOME: '/home/someone' }), '/home/someone/.dsh')
    assert.equal(dshHome({ DSH_HOME: '', HOME: '/home/someone' }), '/home/someone/.dsh')
    assert.equal(dshHome({}), join(homedir(), '.dsh'))
  })

  test('the plugin is ratchet-gate/index.js next to this checkout, by absolute path', () => {
    assert.ok(isAbsolute(gatePluginFile()))
    assert.ok(gatePluginFile().endsWith(join('ratchet-gate', 'index.js')))
    assert.equal(DEFAULT_SOURCE_PROFILE, 'desktop')
  })
})

describe('dshsetup: ratchet dsh setup (sections 12.2 and 9.6)', () => {
  test('writes .ratchet/dsh/worker.patch.yml, adds the runner "local" and keeps the manifest whole', async () => {
    const { ctx, plugin, raw } = await project({ config: { runners: { w: { preset: 'command', format: 'text', argv: ['true'] } }, roles: { ...initConfig().roles, worker: ['w'] } } })
    const done = setupDsh(ctx, { pluginFile: plugin })

    assert.equal(done.overlay, ctx.paths.dshOverlay())
    assert.ok(done.overlay.endsWith(join('.ratchet', 'dsh', 'worker.patch.yml')))
    assert.equal(done.runner, DSH_RUNNER_NAME)
    assert.equal(done.profile, 'desktop')
    assert.equal(done.modelSource, 'profile')
    assert.equal(done.configChanged, true)

    const overlay = readFileSync(done.overlay, 'utf8')
    const rows = sliceRows(overlay)
    assert.deepEqual(rows.map((row) => rowKeys(row)), [
      { id: 'llm-pi-ai', insert: false },
      { id: 'agent-default-model', insert: false },
      { id: 'credentials', insert: false },
      { id: null, insert: true },
      { id: 'headless-runner', insert: false },
    ])
    assert.ok(overlay.includes(LLM_ROW))
    assert.ok(rows[3].includes(JSON.stringify(plugin)), 'the plugin is inserted by the absolute path of its index.js')
    assert.match(rows[3], /killGraceMs: 1000\b/, 'never longer than the supervisor\'s own kill grace (monitor.killGraceSeconds is 1 here)')

    const config = JSON.parse(readFileSync(ctx.paths.config(), 'utf8'))
    assert.deepEqual(config.runners.local, { preset: 'dsh', profile: WORKER_PROFILE, patches: [done.overlay], followModel: 'desktop' })
    assert.deepEqual(config.runners.w, raw.runners.w, 'existing runners are kept')
    assert.deepEqual(config.roles, raw.roles, 'roles are not touched')
    assert.equal(config.mainBranch, raw.mainBranch)
    const loaded = loadConfig(ctx.paths.config())
    assert.equal(loaded.runners.local.format, 'dsh-json')
    assert.equal(loaded.runners.local.requireCleanStart, true)

    // The overlay and the new configuration are sealed, for this process and for the next one.
    assert.deepEqual(ctx.integrity.verify(), { ok: true, paths: [], violations: [] })
    assert.equal(ctx.integrity.covers(done.overlay), true)
    const next = createContext({ repo: ctx.repo, stateDir: ctx.stateDir, config: loaded, env: ctx.env, log: () => {} })
    assert.equal(next.integrity.verify().ok, true)
    writeFileSync(done.overlay, `${overlay}- id: sandbox-policy\n  disabled: true\n`)
    assert.deepEqual(next.integrity.verify().paths, ['dsh/worker.patch.yml'], 'an edited overlay is an integrity violation')
  })

  test('refreshing plugin paths preserves sealed provider rows, pinned model and the rest of the runner', async () => {
    const { ctx, plugin } = await project()
    const extra = join(tmp(), 'helper', 'index.js')
    const moved = join(tmp(), 'helper', 'index.js')
    for (const file of [extra, moved]) {
      mkdirSync(dirname(file))
      writeFileSync(file, '')
    }
    const { overlay } = setupDsh(ctx, { pluginFile: plugin, provider: 'fixed', model: 'keep', withPlugins: [extra] })
    const config = JSON.parse(readFileSync(ctx.paths.config(), 'utf8'))
    config.runners.local.followModel = null
    ctx.integrity.writeJson(ctx.paths.config(), config)
    const before = readFileSync(overlay, 'utf8')
    assert.throws(() => refreshDshPlugins(ctx, { withPlugins: [plugin] }), { code: 'E_PRECONDITION_DSH_OVERLAY' })
    assert.equal(readFileSync(overlay, 'utf8'), before)
    const done = refreshDshPlugins(ctx, { withPlugins: [dirname(moved)] })
    assert.equal(done.changed, true)
    assert.equal(readFileSync(overlay, 'utf8'), before.replace(plugin, gatePluginFile()).replace(extra, moved))
    assert.deepEqual(JSON.parse(readFileSync(ctx.paths.config(), 'utf8')), config)
    assert.equal(refreshDshPlugins(ctx).changed, false)
    assert.equal(ctx.integrity.verify().ok, true)
  })

  test('an absent or ambiguous overlay cannot be refreshed', async () => {
    const { ctx, plugin } = await project()
    assert.throws(() => refreshDshPlugins(ctx), { code: 'E_PRECONDITION_DSH_OVERLAY' })
    const { overlay } = setupDsh(ctx, { pluginFile: plugin })
    const duplicate = readFileSync(overlay, 'utf8').repeat(2)
    ctx.integrity.write(overlay, duplicate)
    assert.throws(() => refreshDshPlugins(ctx), { code: 'E_PRECONDITION_DSH_OVERLAY' })
    assert.equal(readFileSync(overlay, 'utf8'), duplicate)
  })

  test('never opens the credentials store and copies no secret', async () => {
    const { ctx, plugin, home } = await project()
    // The store is unreadable (mode 000): any attempt to open it would throw (except for root, who may read anything).
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) assert.throws(() => readFileSync(join(home, '.credentials.yaml')), { code: 'EACCES' })
    const done = setupDsh(ctx, { pluginFile: plugin })
    assert.ok(!readFileSync(done.overlay, 'utf8').includes('ZZ-SECRET-KEY'))
    assert.ok(!JSON.stringify(done).includes('ZZ-SECRET-KEY'))
  })

  test('--from-profile copies the rows of the named profile; --provider/--model replace the default model', async () => {
    const work = PROFILE.replaceAll('local-route', 'work-route').replaceAll('local-model', 'work-model')
    const { ctx, plugin } = await project({ home: fakeHome({ desktop: PROFILE, work }) })
    const done = setupDsh(ctx, { fromProfile: 'work', pluginFile: plugin })
    let overlay = readFileSync(done.overlay, 'utf8')
    assert.ok(overlay.includes('work-route') && !overlay.includes('local-route'))
    assert.ok(done.profileFile.endsWith(join('profiles', 'work', 'cordis.patch.yml')))

    const flagged = setupDsh(ctx, { provider: 'flag-route', model: 'flag-model', pluginFile: plugin })
    overlay = readFileSync(flagged.overlay, 'utf8')
    assert.equal(flagged.modelSource, 'flags')
    const model = findRows(sliceRows(overlay), 'agent-default-model')
    assert.equal(model.length, 1)
    assert.ok(model[0].includes('"flag-route"') && model[0].includes('"flag-model"') && !model[0].includes('local-model'))
    assert.ok(overlay.includes(LLM_ROW), 'the provider row still comes from the profile')
    assert.equal(ctx.integrity.verify().ok, true)
  })

  test('--with-plugin takes a file or a directory holding index.js, relative to the caller\'s directory', async () => {
    const { ctx, plugin } = await project()
    const dir = tmp('ratchet plugins ')
    for (const name of ['extra-one', 'extra-two']) {
      mkdirSync(join(dir, name))
      writeFileSync(join(dir, name, 'index.js'), 'export function apply() {}\n')
    }
    const done = setupDsh(ctx, { withPlugins: ['extra-one/index.js', join(dir, 'extra-two')], cwd: dir, pluginFile: plugin })
    assert.deepEqual(done.plugins, [
      { id: 'ratchet-plugin-extra-one', file: join(dir, 'extra-one', 'index.js') },
      { id: 'ratchet-plugin-extra-two', file: join(dir, 'extra-two', 'index.js') },
    ])
    const rows = sliceRows(readFileSync(done.overlay, 'utf8'))
    assert.equal(rows.length, 7)
    assert.ok(rows[4].startsWith('- id: headless-runner'))
    assert.ok(rows[5].includes(JSON.stringify(join(dir, 'extra-one', 'index.js'))))
    assert.ok(rows[6].includes(JSON.stringify(join(dir, 'extra-two', 'index.js'))))
  })

  test('running it again regenerates the overlay and leaves an unchanged configuration alone', async () => {
    const { ctx, plugin } = await project()
    const first = setupDsh(ctx, { pluginFile: plugin })
    const config = readFileSync(ctx.paths.config(), 'utf8')
    const again = createContext({ repo: ctx.repo, stateDir: ctx.stateDir, config: loadConfig(ctx.paths.config()), env: ctx.env, log: () => {} })
    const second = setupDsh(again, { provider: 'r', model: 'm', pluginFile: plugin })
    assert.equal(second.configChanged, false)
    assert.equal(readFileSync(ctx.paths.config(), 'utf8'), config)
    assert.ok(readFileSync(first.overlay, 'utf8').includes('provider: "r"'))
    assert.equal(again.integrity.verify().ok, true)
  })

  test('an existing dsh runner named local keeps its settings and gets the overlay added', async () => {
    const other = join(tmp(), 'other.patch.yml')
    writeFileSync(other, '- id: x\n  disabled: true\n')
    const { ctx, plugin } = await project({ config: { runners: { local: { preset: 'dsh', profile: 'my-headless', frontier: true, patches: [other] } } } })
    // The human's own patch file is sealed like every patch a dsh runner names.
    ctx.integrity.write(other, readFileSync(other, 'utf8'))
    const done = setupDsh(ctx, { pluginFile: plugin })
    const config = JSON.parse(readFileSync(ctx.paths.config(), 'utf8'))
    assert.deepEqual(config.runners.local, { preset: 'dsh', profile: 'my-headless', frontier: true, patches: [other, done.overlay], followModel: 'desktop' })
  })

  test('refusals leave the state directory untouched (exit 3)', async () => {
    const { ctx, plugin, home } = await project({ config: { runners: { local: { preset: 'command', format: 'text', argv: ['true'] } } } })
    const before = readFileSync(ctx.paths.config(), 'utf8')
    const untouched = () => {
      assert.equal(existsSync(ctx.paths.dshOverlay()), false)
      assert.equal(readFileSync(ctx.paths.config(), 'utf8'), before)
    }
    assert.throws(() => setupDsh(ctx, { pluginFile: plugin }), refusal('E_USAGE_DSH_RUNNER'))
    untouched()
    assert.throws(() => setupDsh(ctx, { provider: 'only-a-route', pluginFile: plugin }), refusal('E_USAGE_DSH'))
    assert.throws(() => setupDsh(ctx, { provider: 'r', model: '  ', pluginFile: plugin }), refusal('E_USAGE_DSH'))
    assert.throws(() => setupDsh(ctx, { fromProfile: 'nope', pluginFile: plugin }), (error) => refusal('E_NOT_FOUND_DSH_PROFILE')(error) && error.message.includes(home))
    assert.throws(() => setupDsh(ctx, { fromProfile: '../desktop', pluginFile: plugin }), refusal('E_USAGE_DSH_PROFILE'))
    assert.throws(() => setupDsh(ctx, { fromProfile: '.credentials.yaml/..', pluginFile: plugin }), refusal('E_USAGE_DSH_PROFILE'))
    untouched()
  })

  test('a missing ratchet-gate plugin or --with-plugin path is refused before anything is written', async () => {
    const { ctx, plugin } = await project()
    assert.throws(() => setupDsh(ctx, { pluginFile: join(tmp(), 'ratchet-gate', 'index.js') }), refusal('E_PRECONDITION_DSH_PLUGIN'))
    assert.throws(() => setupDsh(ctx, { withPlugins: ['/nowhere/plugin/index.js'], pluginFile: plugin }), refusal('E_NOT_FOUND_PLUGIN'))
    assert.throws(() => setupDsh(ctx, { withPlugins: [tmp()], pluginFile: plugin }), refusal('E_NOT_FOUND_PLUGIN'), 'a directory without index.js')
    assert.equal(existsSync(ctx.paths.dshOverlay()), false)
  })

  test('a profile patch without the rows it needs is refused', async () => {
    const { ctx, plugin } = await project({ home: fakeHome({ desktop: '- id: theme-settings\n  config: { mode: dark }\n' }) })
    assert.throws(() => setupDsh(ctx, { pluginFile: plugin }), refusal('E_PRECONDITION_DSH_PROFILE'))
    assert.equal(existsSync(ctx.paths.dshOverlay()), false)
  })
})
