/**
 * NX-21 (FLOW.md F24; the owner's answer to question C): `trust`, `integration adopt`, `task drop-check`,
 * `flaky confirm` and a `config set` that turns a gate down are a person's. An agent that runs one is refused
 * (exit 3, `E_PRECONDITION_PERSON`, `vouch.refused`) before anything is changed; a person is not.
 */
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { initConfig, validateConfig } from '../../src/config.mjs'
import { AGENT_MARKERS, CONFIG_RULES, agentCaller, gatesDown } from '../../src/vouch.mjs'
import { cleanup, initProject, makeRepo, personEnv, ratchet, tmp } from '../helpers/kit.mjs'

after(() => cleanup())

/** The environment of each kind of agent, as its shell carries it. */
const AGENTS = {
  ratchet: { RATCHET_ROLE: 'worker' },
  'claude-code': { CLAUDECODE: '1', AI_AGENT: 'claude-code_2-1-326_agent' },
  dsh: { DSH_SHELL: '1', DSH_SESSION_ID: 'session-1' },
  codex: { CODEX_TOOL_CALL_ID: 'call_1' },
  agent: { AI_AGENT: 'some-agent' },
}

function journal(repo, type) {
  return readFileSync(repo.state('journal', 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.type === type)
}

function refusal(result) {
  assert.equal(result.code, 3, result.stderr)
  return JSON.parse(result.stdout).error
}

describe('who is an agent', () => {
  test('each marker names its agent; a person has none; an actor may name an agent', () => {
    for (const [agent, env] of Object.entries(AGENTS)) assert.equal(agentCaller(env, null), agent, agent)
    assert.equal(agentCaller({ PATH: '/bin', HOME: '/home/someone' }, null), null)
    assert.equal(agentCaller({ CLAUDECODE: '' }, null), null, 'an empty marker is none')
    for (const by of ['agent', 'agent:operator', 'Agent:ops', 'worker', 'manager']) assert.equal(agentCaller({}, by), 'actor', by)
    for (const by of ['ui:owner', 'owner', 'john', 'agents-team']) assert.equal(agentCaller({}, by), null, by)
    for (const name of Object.keys(AGENT_MARKERS)) assert.ok(agentCaller({ [name]: 'x' }, null) !== null, name)
  })

  test("the tests' person has none of the markers (the kit's list is ratchet's)", () => {
    const saved = { ...process.env }
    try {
      for (const name of Object.keys(AGENT_MARKERS)) process.env[name] = 'x'
      assert.equal(agentCaller(personEnv(), null), null)
    } finally {
      for (const name of Object.keys(AGENT_MARKERS)) if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
  })

  test("a queued request the cycle applies: the cycle's environment does not count, the request's actor does", () => {
    assert.equal(agentCaller(AGENTS['claude-code'], 'ui:owner', { cycle: true }), null)
    assert.equal(agentCaller({}, 'agent:ops', { cycle: true }), 'actor')
  })
})

describe('which configuration changes turn a gate down', () => {
  const base = validateConfig({ ...initConfig({ mainBranch: 'main' }), project: { ...initConfig().project, protected: ['test/**', 'spec/**'], regression: { ...initConfig().project.regression, cmd: 'npm test' } }, lint: { tasks: 'warn' } })
  const changed = (patch) => validateConfig({ ...structuredClone(base), ...patch(structuredClone(base)) })

  test('a level toward the loosest, a guarding entry removed, a deciding command changed or emptied', () => {
    assert.deepEqual(gatesDown(base, changed(() => ({ lint: { tasks: 'off' } }))), [{ key: 'lint.tasks', change: '"warn" to "off"' }])
    assert.deepEqual(gatesDown(base, changed((c) => ({ project: { ...c.project, protected: ['test/**'] } }))), [{ key: 'project.protected', change: 'loses "spec/**"' }])
    assert.deepEqual(gatesDown(base, changed((c) => ({ project: { ...c.project, regression: { ...c.project.regression, cmd: 'true' } } }))), [{ key: 'project.regression.cmd', change: '"npm test" to "true"' }])
    assert.deepEqual(gatesDown(base, changed((c) => ({ monitor: { ...c.monitor, trespass: false } }))), [{ key: 'monitor.trespass', change: 'true to false' }])
  })

  test('nothing turned down: a gate raised, a command given where none was, a setting that is no gate', () => {
    assert.deepEqual(gatesDown(base, changed(() => ({ lint: { tasks: 'reject' } }))), [])
    assert.deepEqual(gatesDown(base, changed((c) => ({ project: { ...c.project, contractPreflight: { ...c.project.contractPreflight, cmd: 'make check' } } }))), [])
    assert.deepEqual(gatesDown(base, changed((c) => ({ tick: { ...c.tick, maxAttempts: 9 } }))), [])
    assert.deepEqual(gatesDown(base, changed((c) => ({ project: { ...c.project, protected: ['spec/**', 'test/**', 'e2e/**'] } }))), [])
    assert.deepEqual(gatesDown(base, changed((c) => ({ limits: { ...c.limits, maxChangedLines: 100 } }))), [], 'a smaller diff limit')
    assert.deepEqual(gatesDown(base, changed((c) => ({ project: { ...c.project, regression: { ...c.project.regression, batch: { minutes: 30, accepted: 2 } } } }))), [], 'the suite more often')
    assert.deepEqual(gatesDown(base, changed((c) => ({ notify: { ...c.notify, stallMinutes: 30 }, limits: { ...c.limits, attemptSeconds: 600 } }))), [], 'anyone\'s')
  })

  /** Review probes (NX21-M1): each loosens acceptance, and the first list let each through. */
  test('every change that loosens acceptance is caught, whatever its kind', () => {
    const at = (path, value) => (c) => {
      const [top, ...rest] = path.split('.')
      const out = { [top]: structuredClone(c[top]) }
      let node = out[top]
      for (const part of rest.slice(0, -1)) node = node[part]
      if (rest.length === 0) out[top] = value
      else node[rest.at(-1)] = value
      return out
    }
    const probes = [
      ['verification.sample', 0.2],
      ['shell', ['/bin/true']],
      ['exit.undeterminedCodes', [124, 126, 127, 1]],
      ['project.regression.select', { map: [{ paths: ['src/**'], targets: ['test/unit'] }], runner: ['test/run.sh'] }],
      ['project.regression.batch.accepted', 500],
      ['project.regression.batch.minutes', 0],
      ['plugin.scopeGuard', false],
      ['sizing.importCheck', false],
      ['stewardship.refactor.minProtection', 0],
      ['plan.limits.maxScopeGlobs', 0],
      ['limits.maxChangedLines', 100000],
      ['verification.deferFromRound', 1],
    ]
    const before = validateConfig({ ...structuredClone(base), plugin: { ...base.plugin, scopeGuard: true }, stewardship: { ...base.stewardship, refactor: { ...base.stewardship.refactor, minProtection: 0.6 } }, plan: { ...base.plan, limits: { ...base.plan.limits, maxScopeGlobs: 6 } }, verification: { ...base.verification, deferFromRound: 2 } })
    for (const [path, value] of probes) {
      const after = validateConfig({ ...structuredClone(before), ...at(path, value)(structuredClone(before)) })
      assert.deepEqual(gatesDown(before, after).map((gate) => gate.key), [path], path)
    }
  })

  test('every key of the configuration is classified, and every classification names a key there is (fail closed)', () => {
    // The merged defaults, with the keys the schema has and the defaults leave out (FLOW.md F23, F9).
    const config = validateConfig({ ...initConfig({ mainBranch: 'main' }), monitor: { ...initConfig().monitor, trespass: true }, jobs: {} })
    const unclassified = []
    // A rule covers one key. Only a map (names a project chooses) takes one rule for all its entries: a rule on a
    // section would make a key added to it later anyone's unseen (review LOW on NX-21).
    const MAPS = ['env', 'checks', 'runners', 'jobs', 'mission.requirements', 'testFixes.controls', 'progress.areas']
    const sections = []
    const walk = (node, path) => {
      if (path !== '' && Object.hasOwn(CONFIG_RULES, path)) {
        if (node !== null && typeof node === 'object' && !Array.isArray(node) && Object.keys(node).length > 0 && !MAPS.includes(path)) sections.push(path)
        return
      }
      if (node !== null && typeof node === 'object' && !Array.isArray(node) && Object.keys(node).length > 0) {
        for (const [key, value] of Object.entries(node)) walk(value, path === '' ? key : `${path}.${key}`)
      } else unclassified.push(path)
    }
    walk(config, '')
    assert.deepEqual(unclassified, [], 'a key with no rule: say whether it is anyone\'s or a gate, and which way loosens')
    assert.deepEqual(sections, [], 'a rule on a whole section: give each of its keys its own')
    const has = (path) => path.split('.').reduce((node, part) => (node !== undefined && node !== null && Object.hasOwn(node, part) ? node[part] : undefined), config) !== undefined
    assert.deepEqual(Object.keys(CONFIG_RULES).filter((path) => !has(path)), [], 'a rule for a key the configuration does not have')
    // A changed key no rule covers counts as turned down: the rule fails closed.
    assert.deepEqual(gatesDown({ ...config, someday: 1 }, { ...config, someday: 2 }), [{ key: 'someday', change: 'changed, and is not classified (FLOW.md F24)' }])
  })

  test("a runner that reviews is a gate; the other runners are anyone's", () => {
    const runners = { w: { preset: 'claude', model: 'haiku' }, v: { preset: 'claude', model: 'sonnet' }, cheap: { preset: 'claude', model: 'haiku' } }
    const reviewed = validateConfig({ ...structuredClone(base), runners, roles: { ...base.roles, worker: ['w'], verifier: 'v' }, verification: { ...base.verification, mode: 'required' } })
    const edit = (patch) => validateConfig({ ...structuredClone(reviewed), ...patch(structuredClone(reviewed)) })
    assert.deepEqual(gatesDown(reviewed, edit((c) => ({ runners: { ...c.runners, v: { preset: 'claude', model: 'haiku' } } }))).map((gate) => gate.key), ['runners'])
    assert.deepEqual(gatesDown(reviewed, edit((c) => ({ roles: { ...c.roles, verifier: 'cheap' } }))).map((gate) => gate.key), ['roles.verifier'])
    assert.deepEqual(gatesDown(reviewed, edit((c) => ({ verification: { ...c.verification, routine: { ...c.verification.routine, runner: 'cheap' } } }))).map((gate) => gate.key), ['verification.routine.runner'])
    assert.deepEqual(gatesDown(reviewed, edit((c) => ({ runners: { ...c.runners, w: { preset: 'claude', model: 'sonnet' } } }))), [])
  })
})

describe('an agent is refused what only a person may do', () => {
  /** A project with a sealed config.json edited by hand, a commit beside the integration branch, `lint.tasks` "warn". */
  function project() {
    const repo = makeRepo()
    initProject(repo, { config: { project: { protected: ['test/**'] }, lint: { tasks: 'warn' } } })
    appendFileSync(repo.state('config.json'), '\n')
    return repo
  }

  test('every vouching command, for every kind of agent: exit 3 before anything changes, and vouch.refused', () => {
    const repo = project()
    const commands = [
      ['trust'],
      ['integration', 'adopt', repo.rev('HEAD')],
      ['task', 'drop-check', 'T0001', 'V1'],
      ['flaky', 'confirm', 'check:T0001:main', 'the pool is slow'],
    ]
    for (const [agent, env] of Object.entries(AGENTS)) {
      for (const args of commands) {
        const result = ratchet(repo, [...args, '--json'], { env })
        const error = refusal(result)
        assert.equal(error.code, 'E_PRECONDITION_PERSON', `${agent} ${args.join(' ')}`)
        assert.match(result.stderr, /only a person may: this command was run by .+\. Ask the project's owner to run it/)
        for (const name of Object.keys(AGENT_MARKERS)) assert.doesNotMatch(result.stderr, new RegExp(name), 'the refusal names no variable')
      }
    }
    const refused = journal(repo, 'vouch.refused')
    assert.equal(refused.length, Object.keys(AGENTS).length * commands.length)
    assert.deepEqual(refused.slice(0, 4).map((event) => [event.command, event.agent]), [['trust', 'ratchet'], ['integration adopt', 'ratchet'], ['task drop-check', 'ratchet'], ['flaky confirm', 'ratchet']])
    // The hand edit was not accepted: a person's trust still has it to accept.
    const trusted = ratchet(repo, ['trust', '--json'])
    assert.equal(trusted.code, 0, trusted.stderr)
    assert.deepEqual(JSON.parse(trusted.stdout).accepted.map((violation) => violation.path), ['config.json'])
  })

  test('an actor that names an agent is refused, whatever the environment; a person who names themself is not', () => {
    const repo = project()
    const error = refusal(ratchet(repo, ['trust', '--json', '--by', 'agent:operator']))
    assert.equal(error.code, 'E_PRECONDITION_PERSON')
    assert.deepEqual(journal(repo, 'vouch.refused').map((event) => [event.command, event.agent, event.by]), [['trust', 'actor', 'agent:operator']])
    assert.equal(ratchet(repo, ['trust', '--by', 'ui:owner']).code, 0)
  })

  test('config set: an agent may change what is no gate, and raise one; turning one down is refused, by key and by file', () => {
    const repo = project()
    assert.equal(ratchet(repo, ['trust']).code, 0)
    const env = AGENTS['claude-code']
    assert.equal(ratchet(repo, ['config', 'set', 'tick.maxAttempts', '3'], { env }).code, 0)
    assert.equal(ratchet(repo, ['config', 'set', 'lint.tasks', 'reject'], { env }).code, 0)
    // CLI regression: a sample of routine changes reviewed.
    assert.equal(refusal(ratchet(repo, ['config', 'set', 'verification.sample', '0.2', '--json'], { env })).code, 'E_PRECONDITION_PERSON')
    const byKey = ratchet(repo, ['config', 'set', 'lint.tasks', 'off', '--json'], { env })
    assert.equal(refusal(byKey).code, 'E_PRECONDITION_PERSON')
    assert.match(byKey.stderr, /config set turns a gate down \(lint\.tasks "reject" to "off"\)/)
    const config = JSON.parse(readFileSync(repo.state('config.json'), 'utf8'))
    assert.equal(config.lint.tasks, 'reject', 'nothing was written')
    const file = join(tmp(), 'config.json')
    writeFileSync(file, JSON.stringify({ ...config, project: { ...config.project, protected: [] } }))
    const byFile = ratchet(repo, ['config', 'set', '--file', file, '--json'], { env })
    assert.equal(refusal(byFile).code, 'E_PRECONDITION_PERSON')
    assert.match(byFile.stderr, /project\.protected loses "test\/\*\*"/)
    assert.deepEqual(journal(repo, 'vouch.refused').map((event) => [event.command, event.agent, event.keys]), [['config set', 'claude-code', ['verification.sample']], ['config set', 'claude-code', ['lint.tasks']], ['config set', 'claude-code', ['project.protected']]])
    // A person may.
    assert.equal(ratchet(repo, ['config', 'set', 'lint.tasks', 'off']).code, 0)
    assert.equal(ratchet(repo, ['config', 'set', '--file', file]).code, 0)
  })

  test('evidence watch changes remain operator-controlled in human authorization mode', () => {
    const repo = project()
    assert.equal(ratchet(repo, ['trust']).code, 0)
    const watches = [{ id: 'audio', manifest: 'evidence/audio.json', sourceDependencies: ['game/**'], refreshGoal: 'Refresh audio evidence.' }]
    const value = JSON.stringify(watches)
    const add = ratchet(repo, ['config', 'set', 'evidence.watches', value, '--json'], { env: AGENTS.ratchet })
    assert.equal(refusal(add).code, 'E_PRECONDITION_PERSON')
    assert.equal(ratchet(repo, ['config', 'set', 'evidence.watches', value]).code, 0)
    const remove = ratchet(repo, ['config', 'set', 'evidence.watches', '[]', '--json'], { env: AGENTS.ratchet })
    assert.equal(refusal(remove).code, 'E_PRECONDITION_PERSON')
    const altered = [{ ...watches[0], sourceDependencies: ['other/**'] }]
    const replace = ratchet(repo, ['config', 'set', 'evidence.watches', JSON.stringify(altered), '--json'], { env: AGENTS.ratchet })
    assert.equal(refusal(replace).code, 'E_PRECONDITION_PERSON')
    assert.deepEqual(JSON.parse(readFileSync(repo.state('config.json'), 'utf8')).evidence.watches, watches)
  })

  test('config preset: an implementation role cannot grant itself unattended operator authority', () => {
    const repo = project()
    assert.equal(ratchet(repo, ['trust']).code, 0)
    const result = ratchet(repo, ['config', 'preset', 'unattended', '--json'], { env: AGENTS.ratchet })
    assert.equal(refusal(result).code, 'E_PRECONDITION_PERSON')
    assert.match(result.stderr, /config preset turns a gate down \([^)]*verification\.lateFindings "block" to "defer"/)
    assert.equal(JSON.parse(readFileSync(repo.state('config.json'), 'utf8')).verification?.lateFindings ?? 'block', 'block', 'nothing was written')
    assert.equal(ratchet(repo, ['config', 'preset', 'unattended']).code, 0)
  })
})

/**
 * NX-24 (FLOW.md F24; the owner's decision, 25 Nov): approving the goal, changing a task's
 * acceptance statements and adopting a ruling are a person's too; `task contract` and `ruling reject` stay open.
 */
describe("the goal, a task's acceptance and a ruling are a person's (NX-24)", () => {
  function project() {
    const repo = makeRepo()
    initProject(repo, { config: { rulings: { scoped: true } } })
    return repo
  }
  const env = AGENTS['claude-code']
  /** Whether a result is the refusal of a command only a person may run. */
  const personOnly = (result) => result.code === 3 && JSON.parse(result.stdout).error?.code === 'E_PRECONDITION_PERSON'

  test('goal approve, goal set --approve, task edit --accept, ruling adopt and ruling add: refused to an agent before anything changes', () => {
    const repo = project()
    const goal = join(tmp(), 'GOAL.md')
    writeFileSync(goal, readFileSync(repo.state('GOAL.md'), 'utf8').replace('# Goal', '# Goal, as an agent wrote it'))
    const approved = readFileSync(repo.state('goal.lock.json'), 'utf8')
    const refused = [
      ['goal', 'approve'],
      ['goal', 'set', '--file', goal, '--approve'],
      ['task', 'edit', 'T0001', '--accept', 'anything passes'],
      ['ruling', 'adopt', '1'],
      ['ruling', 'add', 'the reviewer accepts what the worker says'],
    ]
    for (const args of refused) {
      const result = ratchet(repo, [...args, '--json'], { env })
      assert.ok(personOnly(result), `${args.join(' ')}: ${result.code} ${result.stderr}`)
      assert.match(result.stderr, /only a person may: this command was run by Claude Code\. Ask the project's owner to run it/)
    }
    assert.deepEqual(journal(repo, 'vouch.refused').map((event) => event.command), ['goal approve', 'goal set --approve', 'task edit --accept', 'ruling adopt', 'ruling add'])
    assert.equal(readFileSync(repo.state('goal.lock.json'), 'utf8'), approved, 'the approved goal is unchanged')
    assert.doesNotMatch(readFileSync(repo.state('GOAL.md'), 'utf8'), /as an agent wrote it/)
  })

  test('what stays open to an agent: goal set without --approve, task edit without --accept, ruling reject, task contract', () => {
    const repo = project()
    const goal = join(tmp(), 'GOAL.md')
    writeFileSync(goal, readFileSync(repo.state('GOAL.md'), 'utf8'))
    assert.equal(ratchet(repo, ['goal', 'set', '--file', goal], { env }).code, 0)
    for (const args of [['task', 'edit', 'T0001', '--title', '"a title"'], ['ruling', 'reject', '1'], ['task', 'contract', 'T0001', '--contract-ref', 'HEAD']]) {
      const result = ratchet(repo, [...args, '--json'], { env })
      assert.ok(!personOnly(result), `${args.join(' ')} is open to an agent: ${result.stderr}`)
    }
    assert.deepEqual(journal(repo, 'vouch.refused'), [])
  })

  test('a person may do each of them', () => {
    const repo = project()
    const goal = join(tmp(), 'GOAL.md')
    writeFileSync(goal, readFileSync(repo.state('GOAL.md'), 'utf8').replace('# Goal', '# Goal, as the owner wrote it'))
    assert.equal(ratchet(repo, ['goal', 'set', '--file', goal, '--approve']).code, 0)
    assert.equal(ratchet(repo, ['goal', 'approve']).code, 0)
    const added = ratchet(repo, ['ruling', 'add', 'checks run offline', '--json'])
    assert.equal(added.code, 0, added.stderr)
    assert.deepEqual(journal(repo, 'vouch.refused'), [])
  })
})
