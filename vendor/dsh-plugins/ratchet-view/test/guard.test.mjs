/**
 * The guard (stage 1b), with made-up tool calls of the operator session: the hand edits of 19 to 21 November
 * (`var/night/flow/fl15-evidence.md`, `fl17-evidence.md`) are refused with the supported command named; reads are
 * never refused; only the registered operator session and its sub-agents are judged.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { CAPABILITIES } from '../../ratchet/src/cli.mjs'
import { checkOperatorCall, DENIAL_INFO, guardHook, isOperatorAgent } from '../guard.js'
import { UNKNOWN_RUN, wayOutLines } from '../remedies.js'

/** A run on the vendored release, which has every command the guard names; not stopped. */
/** The project's own Ratchet line, as the UI server gives it. */
const LINE = '/usr/bin/node /r/bin/ratchet.mjs --repo /home/operator/projects/sample-workspace --state /home/operator/projects/sample-workspace/.ratchet'
const RATCHET = { argv: LINE.split(' '), line: LINE }
const VENDORED = { ...UNKNOWN_RUN, capabilities: [...CAPABILITIES], ratchet: RATCHET }
/** A release with every command the guard names but FL-19's restore, whether or not the vendored one has it yet. */
const WITHOUT_RESTORE = CAPABILITIES.filter((name) => name !== 'records.restore-command')
const RESTORE = [...WITHOUT_RESTORE, 'records.restore-command']
const bash = (command, run = VENDORED) => checkOperatorCall('bash', { command }, { run })

describe('refused: the hand edits that stalled the run', () => {
  test('FL-17: config.json and task records edited with a Python one-liner; the refusal names config set and task priority', () => {
    const config = bash(
      `python3 -c "import json;p='.ratchet/config.json';c=json.load(open(p));c['parallel']['inFlight']=3;json.dump(c,open(p,'w'),indent=2)"`,
    )
    assert.equal(config.allow, false)
    assert.match(config.message, /- \/usr\/bin\/node \/r\/bin\/ratchet\.mjs --repo \S+ --state \S+ config set <key> <json>   \(one key, validated and sealed/)
    assert.match(config.message, /\.ratchet\/config\.json/)
    const task = bash(
      `cd /home/operator/projects/sample-workspace && python3 - <<'EOF'\nimport json\nfor n in range(132, 139):\n  p = f'.ratchet/tasks/T0{n}.json'\n  t = json.load(open(p)); t['priority'] = 1\n  open(p, 'w').write(json.dumps(t))\nEOF`,
    )
    assert.equal(task.allow, false)
    assert.match(task.message, /ratchet\.mjs --repo \S+ --state \S+ task priority <task> <n>/)
  })

  test('FL-17 and FL-15: the integration tip written into state.json; the refusal says what trust does and does not do', () => {
    const state = bash(`python3 -c "import json;s=json.load(open('.ratchet/state.json'));s['integration']='30612e76';json.dump(s,open('.ratchet/state.json','w'))"`)
    assert.equal(state.allow, false)
    assert.match(state.message, /"trust" is no way around this/)
    assert.match(state.message, /does not apply a change the way the command does and checks nothing of what it accepts/)
    // A script: refused with the script's own words (lane R, 1b-L1).
    assert.match(state.message, /this script names \.ratchet\/state\.json and also writes a file/)
    const edited = checkOperatorCall('edit', { file_path: '.ratchet/state.json', old_string: 'a', new_string: 'b' })
    assert.match(edited.message, /Reading these files is never refused\./)
  })

  test('FL-15: test files committed by hand and the branch moved with git branch -f; the refusal names task contract and integration adopt', () => {
    const moved = bash(
      'cd /home/operator/runs/example-run/wt-main && git add test/contracts && git commit -m "re-seed contract checks" && git branch -f ratchet/integration HEAD',
    )
    assert.equal(moved.allow, false)
    assert.match(moved.message, /task contract <task> --contract-ref <ref>/)
    assert.match(moved.message, /ratchet\.mjs --repo \S+ --state \S+ integration adopt <commit>/)
    assert.match(moved.message, /Reading these branches is never refused\./)
  })

  test('other ways to change a sealed file or a ratchet branch by hand', () => {
    for (const command of [
      'echo 3 > .ratchet/config.json',
      'echo "- a lesson" >> /repo/.ratchet/LESSONS.md',
      'sed -i "s/inFlight\\": 2/inFlight\\": 3/" .ratchet/config.json',
      'cp /tmp/config.json .ratchet/config.json',
      'mv .ratchet/HALT /tmp/HALT',
      'rm -f .ratchet/HALT',
      'jq ".priority = 1" .ratchet/tasks/T0132.json | tee .ratchet/tasks/T0132.json',
      'node -e "require(\'fs\').writeFileSync(\'.ratchet/state.json\', \'{}\')"',
      'git update-ref refs/heads/ratchet/integration 30612e76',
      'git push . HEAD:ratchet/integration',
      'git fetch . wt-main:ratchet/integration',
      'git checkout ratchet/integration',
      'git switch -C ratchet/integration 30612e76',
      'git checkout -b ratchet/hotfix',
      'git branch ratchet/hotfix',
      'GIT_OPTIONAL_LOCKS=0 git branch -D ratchet/old',
      'git -C /repo worktree add /tmp/w ratchet/integration',
      'git rebase main ratchet/integration',
      'git symbolic-ref HEAD refs/heads/ratchet/integration',
    ]) {
      assert.equal(bash(command).allow, false, command)
    }
    for (const [name, args] of [
      ['write', { file_path: '/repo/.ratchet/config.json', content: '{}' }],
      ['edit', { file_path: '.ratchet/tasks/T0132.json', old_string: '2', new_string: '1' }],
      ['apply_patch', { input: '*** Begin Patch\n*** Update File: .ratchet/DECISIONS.md\n@@\n-old\n+new\n*** End Patch' }],
    ]) {
      assert.equal(checkOperatorCall(name, args).allow, false, name)
    }
  })

  test('a script that reads a sealed file and writes elsewhere is refused with its own words: why, how to read, the command (lane R, 1b-L1)', () => {
    const refusal = bash("python3 - <<'EOF'\nimport json\ns = json.load(open('.ratchet/state.json'))\nopen('/tmp/x.json', 'w').write(json.dumps(s))\nEOF")
    assert.equal(refusal.allow, false)
    assert.match(refusal.message, /where a script writes cannot be told from its words/)
    assert.match(refusal.message, /To read the file: cat or jq/)
    assert.match(refusal.message, /in a separate step/)
    assert.doesNotMatch(refusal.message, /never refused/)
  })

  test('the advice follows the file: decisions, lessons, goal, notes and questions each name their own command', () => {
    const write = (path) => checkOperatorCall('write', { file_path: `/repo/.ratchet/${path}`, content: '' }, { run: VENDORED }).message
    assert.match(write('DECISIONS.md'), /decisions set --file <file>/)
    assert.match(write('LESSONS.md'), /lessons add "<text>"/)
    assert.match(write('GOAL.md'), /goal set --file <file>/)
    assert.match(write('NOTES.md'), /note "<text>"/)
    assert.match(write('escalations/E0076.json'), /decide <question> "<answer>"/)
    assert.match(write('HALT'), /ratchet\.mjs --repo \S+ --state \S+ unhalt/)
  })
})

describe('never refused: reads, and the supported commands', () => {
  test('reading files under .ratchet/ and the ratchet branches, in every common form', () => {
    for (const command of [
      'cat .ratchet/state.json',
      'jq .parallel .ratchet/config.json',
      'tail -n 50 .ratchet/journal/journal.jsonl | grep halt',
      'ls -la .ratchet/tasks',
      'cp .ratchet/state.json /tmp/state-copy.json',
      'cat .ratchet/state.json > /tmp/state.json',
      'python3 -c "import json;print(json.load(open(\'.ratchet/state.json\'))[\'halted\'])"',
      'wc -l .ratchet/journal/journal.jsonl 2>/dev/null',
      'git log --oneline -20 ratchet/integration',
      'git show ratchet/integration:test/display-1080p.test.mjs',
      'git diff main ratchet/integration --stat',
      'git checkout --detach ratchet/integration',
      'git checkout ratchet/integration -- test/a.test.mjs',
      "git branch --list 'ratchet/*'",
      'git branch -a --contains 30612e76',
      'git merge-base main ratchet/integration',
      'git push origin main',
      'git worktree add --detach /tmp/look ratchet/integration',
    ]) {
      assert.equal(bash(command).allow, true, command)
    }
  })

  test('the supported ratchet commands, which are how the state changes, and other tools', () => {
    for (const command of [
      'ratchet config set parallel.inFlight 3',
      'ratchet task priority T0132 1 && ratchet trust',
      'node ~/apps/ratchet-releases/x/bin/ratchet.mjs task contract T0132 --contract-ref 519db6c',
      'ratchet integration adopt 30612e76',
      'RATCHET_STATE=.ratchet ratchet status --json > /tmp/status.json',
    ]) {
      assert.equal(bash(command).allow, true, command)
    }
    assert.equal(checkOperatorCall('read', { file_path: '/repo/.ratchet/state.json' }).allow, true)
    assert.equal(checkOperatorCall('write', { file_path: '/repo/src/game.js', content: '' }).allow, true)
    assert.equal(checkOperatorCall('bash', null).allow, true)
  })
})

describe('only the registered operator session', () => {
  const OP = 'session-operator'
  const session = (id, header = {}) => ({ id, session: { header: { id, ...header } } })
  const registry = new Map([
    [OP, session(OP)],
    ['sub-1', session('sub-1', { origin: 'subagent', parentSession: OP })],
    ['sub-2', session('sub-2', { origin: 'subagent', parentSession: 'sub-1' })],
    ['worker', session('worker')],
    ['fork', session('fork', { parentSession: OP })],
  ])
  const get = (id) => registry.get(id)

  test('the operator session and its sub-agents, however deep; a worker, another session, or a fork of the operator are not', () => {
    assert.equal(isOperatorAgent(get(OP), OP, get), true)
    assert.equal(isOperatorAgent(get('sub-1'), OP, get), true)
    assert.equal(isOperatorAgent(get('sub-2'), OP, get), true)
    assert.equal(isOperatorAgent(get('worker'), OP, get), false)
    assert.equal(isOperatorAgent(get('fork'), OP, get), false, 'a fork is a session of its own')
    assert.equal(isOperatorAgent(undefined, OP, get), false)
  })

  test('the hook refuses in the operator session with the denial DSH expects, and passes everything else on', async () => {
    const logs = []
    const hook = guardHook({ operatorSession: OP, getAgent: get, log: (message) => logs.push(message), run: async () => VENDORED })
    const next = async () => 'next'
    const call = (agent, command) => hook({ agent, name: 'bash', arguments: { command } }, next)
    const denied = await call(get('sub-1'), 'git branch -f ratchet/integration HEAD')
    assert.deepEqual([denied.kind, denied.info], ['deny', { ...DENIAL_INFO }])
    assert.match(denied.reason, /integration adopt <commit>/)
    assert.equal(await call(get('worker'), 'git branch -f ratchet/integration HEAD'), 'next', 'a worker is ratchet-gate’s')
    assert.equal(await call(get(OP), 'cat .ratchet/state.json'), 'next')
    assert.deepEqual(logs, ['guard: refused a bash call in the operator session'])
  })

  test('a fault in the guard lets the call through and is logged', async () => {
    const logs = []
    const hook = guardHook({
      operatorSession: OP,
      getAgent: () => {
        throw new Error('registry gone')
      },
      log: (message) => logs.push(message),
    })
    const result = await hook({ agent: session('x', { origin: 'subagent', parentSession: 'y' }), name: 'bash', arguments: { command: 'rm .ratchet/HALT' } }, async () => 'next')
    assert.equal(result, 'next')
    assert.deepEqual(logs, ['guard: skipped a call it could not judge: registry gone'])
  })
})

describe('the remedies fit the run in view (lane R and lane F, 21 November)', () => {
  const STOPPED = { ...VENDORED, halted: { reason: 'the operator stopped it' } }
  const MOVED = {
    repo: '/home/operator/projects/sample-workspace',
    halted: { reason: 'integrity: refs/heads/ratchet/integration' },
    integration: '350d589',
    capabilities: WITHOUT_RESTORE,
    ratchet: RATCHET,
  }
  const GATED = /task priority|task edit|task hold|task contract|integration adopt|goal set|onOutsideEdit/

  test('a release that lists no capabilities (da327fb), or one the guard cannot read, gets only what every release has', () => {
    for (const run of [UNKNOWN_RUN, { ...UNKNOWN_RUN, capabilities: [] }]) {
      for (const message of [
        checkOperatorCall('write', { file_path: '.ratchet/tasks/T0132.json' }, { run }).message,
        checkOperatorCall('write', { file_path: '.ratchet/GOAL.md' }, { run }).message,
        bash('git branch -f ratchet/integration HEAD', run).message,
      ]) {
        assert.doesNotMatch(message, GATED)
      }
      assert.match(bash('git branch -f ratchet/integration HEAD', run).message, /task add --title "<title>" --goal "<goal>" --check "<check>" --contract-ref <ref>/)
      assert.match(checkOperatorCall('write', { file_path: '.ratchet/tasks/T0132.json' }, { run }).message, /task retry <task>/)
    }
  })

  test('while the run is stopped, the commands that refuse until it is restarted are not named', () => {
    const message = bash('git branch -f ratchet/integration HEAD', STOPPED).message
    assert.doesNotMatch(message, /task contract|integration adopt| sync /)
    assert.match(message, /none of the supported commands for this works while the run is stopped/)
    assert.match(checkOperatorCall('write', { file_path: '.ratchet/config.json' }, { run: STOPPED }).message, /config set <key> <json>/)
  })

  test('stopped for a branch moved by hand: the truth, the steps outside the conversation, and Ratchet’s own way when the release has it', () => {
    const message = bash('git update-ref refs/heads/ratchet/integration 350d589', MOVED).message
    assert.match(message, /This release of Ratchet has no command that puts it back while the run is stopped/)
    assert.match(message, /1\. git -C \/home\/operator\/projects\/sample-workspace branch outside\/moved-\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d ratchet\/integration/)
    assert.match(message, /2\. git -C \S+ update-ref refs\/heads\/ratchet\/integration 350d589/)
    assert.match(message, /3\. \/usr\/bin\/node \/r\/bin\/ratchet\.mjs --repo \S+ --state \S+ unhalt/)
    assert.match(message, /4\. \S+ \S+ --repo \S+ --state \S+ integration adopt <commit>/)
    assert.match(message, /Or let Ratchet do it:\n- \S+ \S+ --repo \S+ --state \S+ config set limits.onOutsideEdit '"restore"'   \(from now on Ratchet puts what is changed outside it back itself, until this is set back to "halt"\)/)
    assert.match(message, /- \S+ \S+ --repo \S+ --state \S+ unhalt   \(the next cycle[^)]*\)\n- \S+ \S+ --repo \S+ --state \S+ integration adopt <commit>   \(then brings each commit/)
    // Every refusal of that state ends with the way out, a file's too.
    assert.match(checkOperatorCall('write', { file_path: '.ratchet/state.json' }, { run: MOVED }).message, /has no command that puts it back/)
    // On da327fb: no adopt, no restore; the hand commit's test files go to a new task.
    const old = bash('git update-ref refs/heads/ratchet/integration 350d589', { ...MOVED, capabilities: [] }).message
    assert.doesNotMatch(old, /integration adopt|onOutsideEdit|Or let Ratchet do it/)
    assert.match(old, /4\. \S+ \S+ --repo \S+ --state \S+ task add --title "<title>" --goal "<goal>" --check "<check>" --contract-ref <commit>/)
    // A hand commit that changes more than test files: through the main branch and sync, which every release has.
    assert.match(old, /5\. \S+ \S+ --repo \S+ --state \S+ sync   \(once a commit [^)]* that changes other files is on the main branch/)
  })

  test('a release with ratchet restore (FL-19): its own way, from this conversation: restore, unhalt, then adopt or contract', () => {
    const restore = { ...MOVED, capabilities: RESTORE }
    const message = bash('git update-ref refs/heads/ratchet/integration 350d589', restore).message
    assert.match(message, /The branch is moved only by Ratchet: "restore" puts it back where Ratchet recorded it/)
    assert.match(message, /1\. \S+ \S+ --repo \S+ --state \S+ restore   \(puts ratchet\/integration back where Ratchet recorded it, and keeps the commits it was moved to, if any, on ratchet\/foreign\/<stamp>; it exits 4 when it leaves something\)/)
    // FL-19 as landed: what restore leaves, and that its own output names what comes next.
    assert.match(message, /If restore exits 4, it names what it left, why, and what to run next, in order: run that\./)
    assert.match(message, /It leaves ratchet\/integration where it is when moving it could undo Ratchet's own work \(a commit Ratchet made or accepted after the recorded tip; "doctor" shows the refs and the ledger\), or when it is checked out in a worktree\./)
    assert.match(message, /During an integration in flight it puts ratchet\/integration at whichever end of that integration the branch holds\. If it holds neither, restore names the end to put it at: a move by hand, from a terminal outside this conversation, then unhalt\./)
    assert.doesNotMatch(message, /It leaves for "trust"|second "restore"/)
    assert.match(message, /2\. \S+ \S+ --repo \S+ --state \S+ unhalt/)
    assert.match(message, /3\. \S+ \S+ --repo \S+ --state \S+ integration adopt <commit>/)
    assert.match(message, /4\. \S+ \S+ --repo \S+ --state \S+ task contract <task> --contract-ref <commit>/)
    // Where the person finds the commit (lane R's LOW on cf4b6222).
    assert.match(message, /integration adopt <commit>   \(brings each kept commit in through the gate; restore's output names the kept commits, and git log on the ratchet\/foreign\/ branch lists them\)/)
    // No steps for a terminal outside (only the in-flight case names a move by hand, for restore to name the end).
    assert.doesNotMatch(message, /From a terminal outside this conversation:|update-ref refs|has no command/)
    // Restore comes before trust, in a stop for a file and the branch alike.
    const file = checkOperatorCall('write', { file_path: '.ratchet/state.json' }, { run: restore }).message
    assert.ok(file.indexOf(`${LINE} restore`) < file.indexOf('"trust" is no way around this'), file)
  })

  describe('stopped for a sealed file changed by hand: a way out (lane R, G-M1)', () => {
    const DA327FB = { ...MOVED, capabilities: [], halted: { reason: 'integrity: state.json' } }
    const STATE = { ...MOVED, halted: { reason: 'integrity: state.json' } }
    const WITH_RESTORE = { ...STATE, capabilities: RESTORE }
    const write = (run, file = '.ratchet/state.json') => checkOperatorCall('write', { file_path: `/home/operator/projects/sample-workspace/${file}` }, { run }).message
    const DIR = '/home/operator/projects/sample-workspace/.ratchet'
    /** The numbered steps of a refusal, as printed. */
    const steps = (message) => message.split('\n').filter((line) => /^\d+\. /.test(line))

    test('without restore (da327fb): no command puts it back, and trust accepts it as it is, unchecked, a moved branch included', () => {
      const message = write(DA327FB)
      assert.match(message, /The run is stopped because state\.json was changed outside Ratchet\. Until it is put back or accepted, Ratchet refuses the commands that change the state\./)
      assert.match(message, /This release of Ratchet has no command that puts it back, and "trust" accepts it as it is, unchecked: for state\.json that is whatever it now records, a moved branch included \(that is how the branch moved by hand on 20 November was taken in\)/)
      // da327fb keeps no sealed copy of state.json: it is looked at as it is.
      assert.ok(message.includes(`Look first at what it now records: cat ${DIR}/state.json (this release keeps no sealed copy to compare it with)`), message)
      assert.deepEqual(steps(message), [
        `1. ${LINE} trust   (accepts state.json as it is, unchecked: only once you have looked and the change is right)`,
        `2. ${LINE} unhalt   (lets the run work again)`,
      ])
      // Trust is the way on here, so the paragraph that calls it no way around does not contradict it.
      assert.doesNotMatch(message, /"trust" is no way around this/)
      assert.doesNotMatch(message, GATED)
      assert.doesNotMatch(message, / restore\b/)
      // Capabilities unknown: nothing is claimed about the copy.
      assert.ok(write({ ...DA327FB, capabilities: null }).includes(`Look first at what it now records: cat ${DIR}/state.json\n`))
    })

    test('the commands for what was meant come after the way out, never before it: every one would refuse until then', () => {
      for (const run of [DA327FB, STATE, WITH_RESTORE]) {
        const message = write(run, '.ratchet/config.json')
        const head = message.indexOf('The run is stopped because')
        assert.ok(head > 0, message)
        assert.doesNotMatch(message.slice(0, head), /^- /m, message)
        const after = message.indexOf('A change you meant: make it once the run works again, with its command:')
        assert.ok(after > message.lastIndexOf(`${LINE} unhalt   (lets the run work again)`), message)
        assert.ok(message.indexOf(`- ${LINE} config set <key> <json>`) > after, message)
        // unhalt is named once, at its step.
        assert.equal(message.split(`${LINE} unhalt`).length - 1, 1, message)
      }
    })

    test('without restore, on a release that keeps a sealed copy of state.json: compare first; no Ratchet way, since config set refuses too', () => {
      const message = write(STATE)
      assert.ok(message.includes(`Look first at what changed: diff ${DIR}/sealed/state.json ${DIR}/state.json`), message)
      assert.doesNotMatch(message, /Or let Ratchet do it|onOutsideEdit|update-ref/)
      assert.equal(steps(message).length, 2)
      // A task record: nothing to compare it with, the same two steps.
      const task = write({ ...STATE, halted: { reason: 'integrity: tasks/T0132.json' } }, '.ratchet/tasks/T0132.json')
      assert.match(task, /no command that puts it back, and "trust" accepts it as it is, unchecked\.\n/)
      assert.doesNotMatch(task, /Look first/)
      assert.deepEqual(steps(task).map((line) => line.split('   (')[0]), [`1. ${LINE} trust`, `2. ${LINE} unhalt`])
    })

    test('with restore (FL-19): restore puts the records back, then unhalt; a change meant, afterwards with its command; before trust', () => {
      const message = write({ ...WITH_RESTORE, halted: { reason: 'integrity: config.json, state.json, tasks/T0132.json' } })
      assert.match(message, /Until they are put back, Ratchet refuses the commands that change the state\. "restore" puts back what Ratchet sealed, where it can:/)
      assert.deepEqual(steps(message), [
        `1. ${LINE} restore   (puts config.json, state.json and tasks/T0132.json back as Ratchet sealed them; it exits 4 when it leaves something)`,
        `2. ${LINE} unhalt   (lets the run work again)`,
      ])
      assert.match(message, /If restore exits 4, it names what it left, why, and what to run next, in order: run that\./)
      assert.match(message, /It leaves for "trust", which accepts a file as it is, unchecked, if it is right: a file it has no trustworthy copy of \(a task record keeps one only with limits\.onOutsideEdit "restore"\), and config\.json, LESSONS\.md or DECISIONS\.md under limits\.onOperatorEdit "halt"\./)
      assert.doesNotMatch(message, /It leaves ratchet\/integration|second "restore"/)
      // state.json named: the branch it may have been edited to follow is put back too, and adopt brings its commits in.
      assert.ok(
        message.includes(
          `If state.json had been edited to follow a branch moved by hand, as on 20 November, restore puts the branch back too and keeps the commits it was moved to on ratchet/foreign/<stamp>. Once the run works again:\n- ${LINE} integration adopt <commit>   (brings a kept commit in through the gate; restore's output names the kept commits, and git log on the ratchet/foreign/ branch lists them)`,
        ),
        message,
      )
      assert.ok(message.indexOf(`${LINE} restore`) < message.indexOf('"trust" is no way around this'), message)
      assert.doesNotMatch(message, /no command that puts|Look first/)
      // No adopt step: the branch is not named; adopt comes only in the note on a followed branch, above.
      assert.doesNotMatch(message, /^\d+\. .* integration adopt/m)
    })

    test('mixed, records and a branch: one restore covers both; without it, trust first, and the branch by hand only when state.json is not named', () => {
      const MIXED = 'integrity: state.json, refs/heads/ratchet/integration'
      const restore = bash('git branch -f ratchet/integration HEAD', { ...WITH_RESTORE, halted: { reason: MIXED } }).message
      assert.match(restore, /because state\.json and ratchet\/integration were changed outside Ratchet\..*"restore" puts back what Ratchet sealed, where it can, and the branch:/)
      assert.deepEqual(steps(restore).map((line) => line.split('   (')[0]), [
        `1. ${LINE} restore`,
        `2. ${LINE} unhalt`,
        `3. ${LINE} integration adopt <commit>`,
        `4. ${LINE} task contract <task> --contract-ref <commit>`,
      ])
      assert.match(steps(restore)[0], /puts state\.json back as Ratchet sealed it and ratchet\/integration back where Ratchet recorded it, and keeps the commits it was moved to, if any, on ratchet\/foreign\/<stamp>/)
      assert.match(restore, /It leaves for "trust".*\nIt leaves ratchet\/integration where it is/)
      // FL-19: when config.json is among the files it puts back, the branch waits for a second restore.
      const config = bash('git branch -f ratchet/integration HEAD', { ...WITH_RESTORE, halted: { reason: 'integrity: config.json, refs/heads/ratchet/integration' } }).message
      assert.match(config, /When it puts config\.json back, it leaves ratchet\/integration for a second "restore"\./)
      // Without restore, a hand-edited state.json may record the moved tip: the tip the UI read is then not the sealed
      // one, so no update-ref is offered, and the text says how far trust takes the move in.
      const state = bash('git branch -f ratchet/integration HEAD', { ...STATE, halted: { reason: MIXED } }).message
      assert.deepEqual(steps(state).map((line) => line.split('   (')[0]), [`1. ${LINE} trust`, `2. ${LINE} unhalt`])
      assert.match(state, /"trust" takes in the move of ratchet\/integration only if state\.json records it \("integration" is the commit the branch was moved to\); if not, the run stops again for ratchet\/integration alone/)
      assert.match(state, /no command that puts state\.json back/)
      assert.doesNotMatch(state, /update-ref|Or let Ratchet do it/)
      // A task record and the branch: state.json still holds the sealed tip, so the branch goes back by hand after trust.
      const task = bash('git branch -f ratchet/integration HEAD', { ...STATE, halted: { reason: 'integrity: tasks/T0132.json, refs/heads/ratchet/integration' } }).message
      assert.match(task, /If you accept that, from a terminal outside this conversation \(nothing in it may move the branch\):/)
      assert.deepEqual(steps(task).map((line) => line.split('   (')[0].replace(/moved-[\d-]+/, 'moved-<stamp>')), [
        `1. ${LINE} trust`,
        '2. git -C /home/operator/projects/sample-workspace branch outside/moved-<stamp> ratchet/integration',
        '3. git -C /home/operator/projects/sample-workspace update-ref refs/heads/ratchet/integration 350d589',
        `4. ${LINE} unhalt`,
        `5. ${LINE} integration adopt <commit>`,
      ])
    })

    test('with the sealed tip from the status route (lane F), what the edit of state.json did is said for certain (lane R’s LOW on cf4b6222)', () => {
      const EDITED = '6c247e6aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      const SEALED = '350d589bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      const at = (run, integration, sealedIntegration) => ({ ...run, integration, sealedIntegration })
      // With restore: the followed branch named, with both tips, and no "if"; nothing about it when the tip was kept.
      const moved = write(at(WITH_RESTORE, EDITED, SEALED))
      assert.ok(
        moved.includes(
          `state.json was edited to follow a branch moved by hand, as on 20 November: it records 6c247e6aaaaa where Ratchet sealed 350d589bbbbb. restore puts the branch back to 350d589bbbbb too and keeps the commits it was moved to on ratchet/foreign/<stamp>. Once the run works again:\n- ${LINE} integration adopt <commit>`,
        ),
        moved,
      )
      assert.doesNotMatch(moved, /If state\.json had been edited/)
      const kept = write(at(WITH_RESTORE, SEALED, SEALED))
      assert.doesNotMatch(kept, /edited to follow a branch|integration adopt/)
      // Without restore: what trust would take in, said plainly.
      assert.match(
        write(at(STATE, EDITED, SEALED)),
        /unchecked: here state\.json records the integration tip 6c247e6aaaaa where Ratchet sealed 350d589bbbbb, so trust would take in a move of the branch that no gate checked/,
      )
      assert.match(write(at(STATE, SEALED, SEALED)), /unchecked: here state\.json still records the integration tip Ratchet sealed\./)
      // Mixed, the tip kept: the tip the UI read is the sealed one, so the branch goes back by hand after trust.
      const MIXED = { halted: { reason: 'integrity: state.json, refs/heads/ratchet/integration' } }
      const mixedKept = bash('git branch -f ratchet/integration HEAD', { ...at(STATE, SEALED, SEALED), ...MIXED }).message
      assert.deepEqual(
        steps(mixedKept).map((line) => line.split('   (')[0].replace(/moved-[\d-]+/, 'moved-<stamp>')),
        [
          `1. ${LINE} trust`,
          '2. git -C /home/operator/projects/sample-workspace branch outside/moved-<stamp> ratchet/integration',
          `3. git -C /home/operator/projects/sample-workspace update-ref refs/heads/ratchet/integration ${SEALED}`,
          `4. ${LINE} unhalt`,
          `5. ${LINE} integration adopt <commit>`,
        ],
      )
      assert.doesNotMatch(mixedKept, /only if state\.json records it/)
      // Mixed, the tip moved: no update-ref, and the note says what trust takes in.
      const mixedMoved = bash('git branch -f ratchet/integration HEAD', { ...at(STATE, EDITED, SEALED), ...MIXED }).message
      assert.doesNotMatch(mixedMoved, /update-ref/)
      assert.match(
        mixedMoved,
        /state\.json records the integration tip 6c247e6aaaaa where Ratchet sealed 350d589bbbbb: "trust" takes that move in, unchecked\. If ratchet\/integration is not at 6c247e6aaaaa, the run then stops again for it alone/,
      )
      // Unknown (no sealed copy, as on da327fb, or an older server): the "if", as before.
      assert.match(write(at(WITH_RESTORE, EDITED, null)), /If state\.json had been edited to follow a branch moved by hand/)
    })

    test('unhalt alone is named in a plain stop only: in a stop for an outside change the way out names it at its step', () => {
      assert.match(write(STOPPED, '.ratchet/HALT'), new RegExp(`- ${LINE.replace(/[./]/g, '\\$&')} unhalt   \\(restarts a stopped run`))
      for (const run of [MOVED, STATE, DA327FB]) assert.doesNotMatch(write(run, '.ratchet/HALT'), /unhalt   \(restarts a stopped run/)
    })
  })

  test('a set-aside branch (ratchet/foreign/) is settled through Ratchet: discard where the release has it (FL-20), adopt, or nothing', () => {
    const BRANCH = 'ratchet/foreign/2026-11-21-07-49-05'
    // Whether or not the vendored release has FL-20 yet: one without discard, and one with it.
    const BEFORE = { ...VENDORED, capabilities: CAPABILITIES.filter((name) => name !== 'integration.discard') }
    const DISCARD = { ...BEFORE, capabilities: [...BEFORE.capabilities, 'integration.discard'] }
    const discard = `- ${LINE} integration discard ${BRANCH}   (records that this set-aside work is not wanted; with --delete Ratchet also removes the branch, recorded)`
    const adopt = `- ${LINE} integration adopt <commit>   (brings a commit of ${BRANCH} in, behind the full test suite)`
    for (const command of [`git branch -D ${BRANCH}`, `git update-ref -d refs/heads/${BRANCH}`, `git push origin :${BRANCH}`, `git branch -f ${BRANCH} HEAD`]) {
      const message = bash(command, DISCARD).message
      assert.match(message, /^ratchet-view: ratchet\/foreign\/2026-11-21-07-49-05 is set-aside work: commits Ratchet kept aside, which it never deletes by itself and "status" lists\./, command)
      assert.ok(message.includes(`${discard}\n${adopt}`), message)
      assert.doesNotMatch(message, /folded into the next task|task contract|sync/)
    }
    // Before FL-20: adopt only. Stopped: discard (allowed while halted) and not adopt. Neither: nothing needs doing.
    assert.ok(!bash(`git branch -D ${BRANCH}`, BEFORE).message.includes('integration discard'))
    assert.ok(bash(`git branch -D ${BRANCH}`, BEFORE).message.includes(adopt))
    const stopped = bash(`git branch -D ${BRANCH}`, { ...DISCARD, halted: { reason: 'the operator stopped it' } }).message
    assert.ok(stopped.includes(discard) && !stopped.includes('integration adopt'), stopped)
    assert.match(bash(`git branch -D ${BRANCH}`, { ...VENDORED, capabilities: [] }).message, /- nothing needs doing: set-aside work left as it is costs nothing/)
    // A command that changes another ratchet branch too gets the general refusal.
    assert.match(bash(`git branch -D ${BRANCH} ratchet/integration`, DISCARD).message, /the ratchet\/\* branches move only through Ratchet/)
    // Reading one is never refused.
    assert.equal(bash(`git log --oneline ${BRANCH}`, DISCARD).allow, true)
  })

  test('the branch that keeps the hand commits is stamped, so one left from an earlier time is not in the way', () => {
    const lines = (at) => wayOutLines(MOVED, new Date(at)).join('\n')
    assert.match(lines('2026-11-21T07:49:05Z'), /branch outside\/moved-2026-11-21-07-49-05 ratchet\/integration/)
    assert.doesNotMatch(lines('2026-11-22T01:00:00Z'), /outside\/moved-2026-11-21/)
    // With the halt's time known, its time: the same at every look, and the name the website's standing gives (lane F).
    const halted = { ...MOVED, halted: { ...MOVED.halted, at: '2026-11-20T15:46:45.120Z' } }
    for (const now of ['2026-11-21T07:49:05Z', '2026-11-22T01:00:00Z']) {
      const text = wayOutLines(halted, new Date(now)).join('\n')
      assert.match(text, /1\. git -C \S+ branch outside\/moved-2026-11-20-15-46-45 ratchet\/integration/)
      assert.match(text, /git log --oneline 350d589\.\.outside\/moved-2026-11-20-15-46-45/)
    }
    // A halt time that is not one falls back to now.
    assert.match(wayOutLines({ ...MOVED, halted: { ...MOVED.halted, at: 'soon' } }, new Date('2026-11-21T07:49:05Z')).join('\n'), /outside\/moved-2026-11-21-07-49-05/)
  })

  test('without the project’s Ratchet line the guard says so plainly, and never writes a bare ratchet (lane R, RS-CMD)', () => {
    const message = checkOperatorCall('write', { file_path: '.ratchet/config.json' }, { run: { ...VENDORED, ratchet: null } }).message
    assert.match(message, /- <this project's ratchet> config set <key> <json>/)
    assert.match(message, /<this project's ratchet>: the Ratchet UI server did not give this project's Ratchet command line here/)
    for (const run of [VENDORED, { ...VENDORED, ratchet: null }, MOVED, { ...MOVED, ratchet: null }]) {
      const text = bash('git branch -f ratchet/integration HEAD', run).message + checkOperatorCall('write', { file_path: '.ratchet/HALT' }, { run }).message
      assert.doesNotMatch(text, /(^|[\s(-])ratchet (config|task|decide|unhalt|resume|help|sync|integration|restore|note|lessons|decisions|goal)\b/m, text)
    }
  })

  test('the hook asks for the run’s facts only when it refuses', async () => {
    let asked = 0
    const hook = guardHook({
      operatorSession: 'op',
      getAgent: () => undefined,
      log: () => {},
      run: async () => {
        asked += 1
        return MOVED
      },
    })
    const agent = { id: 'op', session: { header: { id: 'op' } } }
    assert.equal(await hook({ agent, name: 'bash', arguments: { command: 'cat .ratchet/state.json' } }, async () => 'next'), 'next')
    assert.equal(asked, 0)
    const denied = await hook({ agent, name: 'bash', arguments: { command: 'git branch -f ratchet/integration HEAD' } }, async () => 'next')
    assert.match(denied.reason, /has no command that puts it back/)
    assert.equal(asked, 1)
  })
})

describe("the commands Ratchet refuses to an agent are named as the owner's (vouch.person, NX-21 and NX-24)", () => {
  const OWNERS = /— the owner's: Ratchet refuses it to an agent, so ask the owner to run it \(in their own terminal, or on the project's web page where it offers it\)/
  const MOVED = {
    repo: '/home/operator/projects/sample-workspace',
    halted: { reason: 'integrity: refs/heads/ratchet/integration' },
    integration: '350d589',
    ratchet: RATCHET,
  }
  const lineOf = (message, words) => message.split('\n').find((line) => line.includes(` ${words}   (`)) ?? ''

  test("a release with vouch.person: integration adopt is the owner's, restore, unhalt and task contract are not", () => {
    const message = bash('git update-ref refs/heads/ratchet/integration 350d589', { ...MOVED, capabilities: RESTORE }).message
    assert.match(lineOf(message, 'integration adopt <commit>'), OWNERS)
    for (const words of ['restore', 'unhalt', 'task contract <task> --contract-ref <commit>']) assert.doesNotMatch(lineOf(message, words), /the owner's/, words)
    const remedies = bash('git branch -f ratchet/integration 350d589', { ...VENDORED }).message
    assert.match(lineOf(remedies, 'integration adopt <commit>'), OWNERS)
    assert.doesNotMatch(lineOf(remedies, 'task contract <task> --contract-ref <ref>'), /the owner's/)
  })

  test("trust's step, where a release without restore has it as the way out", () => {
    const trusted = { ...MOVED, halted: { reason: 'integrity: state.json' }, capabilities: [...WITHOUT_RESTORE.filter((name) => name !== 'vouch.person'), 'vouch.person'] }
    const lines = wayOutLines(trusted)
    assert.match(lines.find((line) => /^\d+\. \S+ \S+ --repo \S+ --state \S+ trust   \(/.test(line)) ?? '', OWNERS)
  })

  test("replacing standing decisions is the owner's, including with rulings off", () => {
    const message = bash('echo a-rule > .ratchet/DECISIONS.md', { ...VENDORED }).message
    assert.match(lineOf(message, 'decisions set --file <file>'), OWNERS)
  })

  test("the 20 November stop for state.json: the followed branch's adopt line and restore's word on trust carry the mark too (lane R)", () => {
    const stop = { ...MOVED, halted: { reason: 'integrity: state.json' }, integration: '30612e76', sealedIntegration: '350d589', capabilities: RESTORE }
    const lines = wayOutLines(stop)
    assert.match(lines.find((line) => line.startsWith('- ') && line.includes(' integration adopt <commit>   (brings a kept commit in')) ?? '', OWNERS)
    assert.match(lines.find((line) => line.startsWith('It leaves for "trust"')) ?? '', /"trust" is the owner's: Ratchet refuses it to an agent, so ask the owner to run it\./)
    const without = wayOutLines({ ...stop, capabilities: RESTORE.filter((name) => name !== 'vouch.person') })
    assert.doesNotMatch(without.join('\n'), /the owner's/)
  })

  test('a release without vouch.person: the advice is as it was', () => {
    const without = RESTORE.filter((name) => name !== 'vouch.person')
    const message = bash('git update-ref refs/heads/ratchet/integration 350d589', { ...MOVED, capabilities: without }).message
    assert.match(lineOf(message, 'integration adopt <commit>'), /\)$/)
    assert.doesNotMatch(message, /the owner's/)
  })
})
