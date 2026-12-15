// Section 12.2, followModel: a dsh runner uses the model of a DSH profile as it is at each start, so a
// worker never makes a one-model host swap away from the operator's chat model.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createManualClock } from '../../src/clock.mjs'
import { initConfig, validateConfig } from '../../src/config.mjs'
import { createContext } from '../../src/context.mjs'
import { modelOfRows } from '../../src/dshsetup.mjs'
import { FOLLOW_MODEL_PATCH, buildInvocation, createIo } from '../../src/runners.mjs'

const created = []
after(() => { for (const dir of created) rmSync(dir, { recursive: true, force: true }) })

function setup({ profileText = null, ...rest } = {}) {
  const followModel = Object.hasOwn(rest, 'followModel') ? rest.followModel : 'desktop'
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet follow-model ')))
  created.push(root)
  const home = join(root, 'dsh home')
  if (profileText !== null) {
    mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(home, 'profiles', 'desktop', 'cordis.patch.yml'), profileText)
  }
  const repo = join(root, 'repo')
  const cwd = join(root, 'work', 'scratch', 'dir')
  mkdirSync(join(repo, '.ratchet'), { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const logs = []
  const runner = { preset: 'dsh', profile: 'headless', dshBin: '/bin/dsh', patches: ['/abs/overlay.yml'], ...(followModel === undefined ? {} : { followModel }) }
  const ctx = createContext({
    repo,
    stateDir: join(repo, '.ratchet'),
    config: { ...initConfig(), worktreeRoot: join(root, 'work'), runners: { local: runner } },
    env: { PATH: process.env.PATH, HOME: root, DSH_HOME: home },
    clock: createManualClock(),
    log: (level, message) => logs.push([level, message]),
  })
  const io = createIo(ctx, { role: 'worker', taskId: 'T0001', attempt: 1 })
  const invocation = () => buildInvocation(ctx, { runner: 'local', role: 'worker', cwd, io, prompt: 'brief', taskId: 'T0001', attempt: 1 })
  return { ctx, io, logs, home, invocation }
}

const PROFILE = [
  '- id: llm-pi-ai',
  '  config:',
  '    providers: {}',
  '- id: agent-default-model',
  '  name: "@deepseek-ai/dsh-agent-default-model"',
  '  config:',
  '    provider: sample',
  '    model: local-instruct-small',
  '- id: credentials',
  '  disabled: false',
  '',
].join('\n')

const patchArgs = (argv) => argv.flatMap((token, i) => (argv[i - 1] === '--patch' ? [token] : []))

test('12.2 followModel: the profile\'s model row is written for this run and given after the configured patches', () => {
  const { io, invocation, logs } = setup({ profileText: PROFILE })
  const argv = invocation().argv
  const file = join(io.dir, FOLLOW_MODEL_PATCH)
  assert.deepEqual(patchArgs(argv), ['/abs/overlay.yml', file], 'it comes last, so it wins')
  const text = readFileSync(file, 'utf8')
  assert.match(text, /- id: agent-default-model\n {2}name: "@deepseek-ai\/dsh-agent-default-model"\n {2}config:\n {4}provider: sample\n {4}model: local-instruct-small\n$/)
  assert.doesNotMatch(text, /llm-pi-ai|credentials/, 'only the model row is copied')
  assert.deepEqual(logs, [])
})

test('12.2 followModel: a change of the chat\'s model reaches the next run without regenerating anything', () => {
  const { io, invocation, home } = setup({ profileText: PROFILE })
  invocation()
  writeFileSync(join(home, 'profiles', 'desktop', 'cordis.patch.yml'), PROFILE.replace('local-instruct-small', 'local-instruct-large'))
  invocation()
  assert.match(readFileSync(join(io.dir, FOLLOW_MODEL_PATCH), 'utf8'), /model: local-instruct-large/)
})

test('12.2 followModel: a missing profile or a profile without a model row falls back to the configured patches with a warning', () => {
  let s = setup({ profileText: null })
  assert.deepEqual(patchArgs(s.invocation().argv), ['/abs/overlay.yml'])
  assert.equal(s.logs.length, 1)
  assert.match(s.logs[0][1], /could not be read/)

  s = setup({ profileText: '- id: llm-pi-ai\n  config: {}\n' })
  assert.deepEqual(patchArgs(s.invocation().argv), ['/abs/overlay.yml'])
  assert.match(s.logs[0][1], /no agent-default-model row/)
})

test('12.2 followModel null (the default) passes the configured patches only', () => {
  for (const followModel of [null, undefined]) {
    const { invocation, logs } = setup({ profileText: PROFILE, followModel })
    assert.deepEqual(patchArgs(invocation().argv), ['/abs/overlay.yml'])
    assert.deepEqual(logs, [])
  }
})

test('12.2 followModel is validated: a profile name string or null', () => {
  const base = initConfig()
  const runner = (followModel) => ({ ...base, runners: { local: { preset: 'dsh', profile: 'headless', followModel } } })
  validateConfig(runner('desktop'))
  validateConfig(runner(null))
  assert.throws(() => validateConfig(runner('')), (error) => error.code === 'E_CONFIG')
  assert.throws(() => validateConfig(runner(3)), (error) => error.code === 'E_CONFIG')
})

test('12.2 modelOfRows names the model of the last row that has one', () => {
  assert.equal(modelOfRows([]), null)
  assert.equal(modelOfRows(['- id: agent-default-model\n  config:\n    model: "a"', '- id: agent-default-model\n  config:\n    model: b']), 'b')
})
