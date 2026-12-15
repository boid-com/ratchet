/**
 * Unit tests for src/steps.mjs (docs/QUALITY.md section Q12): the step record of a worker run and the
 * attention measures. The measures are checked against hand counts of a scripted run.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { attentionOf, attentionSummary, callKind, checkRunIn, checkStateOf, createStepRecorder, echoedStatus, shellKind, shellParts, stepOf, targetOf, toolName } from '../../src/steps.mjs'

test('shellKind: a command that only looks, one that changes a file, and one that runs something', () => {
  for (const command of ['cat src/a.js', 'ls -la test', 'grep -rn foo src | head -20', 'cd game && find . -name "*.gd" | wc -l', 'git log --oneline -5', 'git status', 'sed -n 1,20p a.js', 'FOO=1 cat a.js', 'cat a.js 2>/dev/null', 'rg foo 2>&1 | tail -3', 'grep -n "a > b" src/a.js', 'git diff > /tmp/x.patch', 'ls src > "$RATCHET_SCRATCH/files.txt"', 'cat a.js >&2']) {
    assert.equal(shellKind(command), 'read', command)
  }
  for (const command of ['cat a.js > b.js', 'echo x >> notes.md', 'sed -i s/a/b/ a.js', 'perl -pi -e s/a/b/ a.js', 'git checkout .', 'rm -rf build', 'mv a.js b.js', 'ls && cp a.js b.js', 'node gen.mjs | tee out.txt', "cat > src/a.mjs <<'EOF'\nexport const a = 1; // not > a redirect\nEOF", 'printf x > "$RATCHET_REPORT_FILE"; rm src/a.js']) {
    assert.equal(shellKind(command), 'write', command)
  }
  for (const command of ['npm test', 'node test/a.mjs', 'git commit -m x', 'cat a.js && node b.js', 'godot --headless --import', 'node -e "if (a > b) process.exit(1)"', '']) {
    assert.equal(shellKind(command), 'run', command)
  }
  // The report written from the shell, as real Claude workers did it: by the variable, and by the path they had read from it.
  assert.equal(shellKind("cat > /io/report.json <<'EOF'\n{ \"status\": \"done\" }\nEOF\necho written", { reportFile: '/io/report.json' }), 'report')
  assert.equal(shellKind("cat > /io/report.json <<'EOF'\n{}\nEOF"), 'write', 'without knowing the report file it is a file like any other')
  assert.equal(shellKind(`if [ -n "$RATCHET_REPORT_FILE" ]; then printf '%s\n' '{"status":"done"}' > "$RATCHET_REPORT_FILE" && echo written; else echo "not set"; fi`), 'report')
})

test('shellParts: the commands of a line, with the operator in front of each', () => {
  assert.deepEqual(shellParts('a  b; c && d || e | f'), [
    { text: 'a b', before: null }, { text: 'c', before: ';' }, { text: 'd', before: '&&' }, { text: 'e', before: '||' }, { text: 'f', before: '|' },
  ])
  assert.deepEqual(shellParts('echo "a; b && c" 2>&1 &\nnext').map((part) => part.text), ['echo "a; b && c" 2>&1', 'next'], 'quotes and 2>&1 do not split; & and a line break do')
  assert.deepEqual(shellParts("echo 'it''s; fine'; x=$(a; b) ; (c; d)").map((part) => part.text), ["echo 'it''s; fine'", 'x=$(a; b)', '(c; d)'])
  assert.deepEqual(shellParts('a &&\n  b \\\n  c'), [{ text: 'a', before: null }, { text: 'b c', before: '&&' }], 'a line break after an operator, and a continued line')
  assert.deepEqual(shellParts("cat > f.txt <<'EOF'\nx; y && z\nEOF\nwc -l f.txt").map((part) => part.text), ["cat > f.txt <<'EOF'", 'wc -l f.txt'], 'the body of a here-document is content')
  assert.deepEqual(shellParts('cat <<A <<-B\none\nA\n\ttwo\n\tB\nlast').map((part) => part.text), ['cat <<A <<-B', 'last'])
  assert.deepEqual(shellParts('cat <<EOF\nnever closed; x'), [{ text: 'cat <<EOF', before: null }])
  assert.deepEqual(shellParts('grep x <<< "a;b"').map((part) => part.text), ['grep x <<< "a;b"'], 'a here-string is no here-document')
  assert.deepEqual(shellParts(' ;; \n'), [])
})

test('targetOf: the path, the pattern, the check id or the start of the command', () => {
  assert.equal(targetOf('read', { file_path: 'src/a.js' }), 'src/a.js')
  assert.equal(targetOf('edit', { path: 'src/b.js', old_string: 'x'.repeat(5000) }), 'src/b.js')
  assert.equal(targetOf('grep', { pattern: 'foo\n  bar' }), 'foo bar')
  assert.equal(targetOf('bash', { command: `echo ${'y'.repeat(500)}` }).length, 200)
  assert.equal(targetOf('ratchet_run_check', {}), 'check')
  assert.equal(targetOf('ratchet_run_check', { id: 'X1' }), 'X1')
  assert.equal(targetOf('read', null), null)
  assert.equal(targetOf('think', { thought: 'hmm' }), null)
})

test('targetOf: the body of a here-document is a file\'s content and is never kept; the commands around it are', () => {
  const command = "cat > src/secret.js <<'EOF'\nconst key = 'BODY-TOKEN'\nEOF\nnode src/secret.js && echo done"
  assert.equal(targetOf('bash', { command }), "cat > src/secret.js <<'EOF' ; node src/secret.js && echo done")
  assert.equal(targetOf('bash', { command: "python3 - <<EOF\nprint('BODY-TOKEN')\nEOF" }), 'python3 - <<EOF')
  assert.equal(targetOf('bash', { command: 'grep -c x <<< "a here-string"; ls' }), 'grep -c x <<< "a here-string"; ls', 'a command without a here-document is kept as it was')
})

test('callKind by tool, with shell commands sorted by what they do', () => {
  assert.equal(callKind('read', 'a.js'), 'read')
  assert.equal(callKind('apply_patch', null), 'write')
  assert.equal(callKind('bash', 'cat a.js'), 'read')
  assert.equal(callKind('bash', 'npm test'), 'run')
  assert.equal(callKind('bash', null), 'run')
  assert.equal(callKind('ratchet_run_check', 'check'), 'check')
  assert.equal(callKind('ratchet_report', null), 'report')
  assert.equal(callKind('think', null), 'other')
})

test('stepOf keeps which tool, on what and how it ended, and never content', () => {
  assert.deepEqual(stepOf({ type: 'tool_call', id: 'c1', name: 'Write', input: { file_path: 'src/a.js', content: 'SECRET-CONTENT' } }, 1234.6), { t: 1235, k: 'call', id: 'c1', name: 'write', kind: 'write', target: 'src/a.js' })
  assert.deepEqual(stepOf({ type: 'tool_result', id: 'c1', isError: false }, 1500), { t: 1500, k: 'result', id: 'c1', ok: true, check: null })
  assert.deepEqual(stepOf({ type: 'tool_result', id: 'c2', isError: true, errorText: 'boom' }, 10), { t: 10, k: 'result', id: 'c2', ok: false, check: null })
  assert.deepEqual(stepOf({ type: 'tool_result', id: 'c3', isError: false, checkState: 'pass' }, 10), { t: 10, k: 'result', id: 'c3', ok: true, check: 'pass' })
  assert.deepEqual(stepOf({ type: 'text', text: 'I will now read the file' }, 5), { t: 5, k: 'text', chars: 24 })
  assert.deepEqual(stepOf({ type: 'usage', tokens: { output: 321 } }, 5), { t: 5, k: 'usage', output: 321 })
  assert.deepEqual(stepOf({ type: 'final', completed: true, text: 'done' }, 9), { t: 9, k: 'final', completed: true })
  assert.deepEqual(stepOf({ type: 'error', message: 'x' }, 9), { t: 9, k: 'error' })
  assert.equal(stepOf({ type: 'session' }, 0), null)
  assert.equal(stepOf(null, 0), null)
  assert.equal(JSON.stringify(stepOf({ type: 'tool_call', id: 'c1', name: 'write', input: { file_path: 'a', content: 'SECRET-CONTENT' } }, 0)).includes('SECRET'), false)
})

test('toolName: lower case, and an MCP tool by its own name', () => {
  assert.equal(toolName('Read'), 'read')
  assert.equal(toolName('MultiEdit'), 'multiedit')
  assert.equal(toolName('mcp__ratchet-gate__ratchet_run_check'), 'ratchet_run_check')
  assert.equal(toolName('mcp__files__Read'), 'read')
  assert.equal(toolName(undefined), '')
  assert.equal(stepOf({ type: 'tool_call', id: 'c1', name: 'MultiEdit', input: { file_path: 'a.js' } }, 0).kind, 'write')
  assert.equal(stepOf({ type: 'tool_call', id: 'c1', name: 'mcp__gate__ratchet_run_check', input: { id: 'x1' } }, 0).kind, 'check')
})

const CHECKS = [{ id: 'check', cmd: 'node test/check.mjs' }, { id: 'x1', cmd: 'npm test -- --grep  add' }]
const ran = (command, checks = CHECKS) => {
  const run = checkRunIn(command, checks)
  return run === null ? null : [run.id, run.how, run.failKnown]
}

test('checkRunIn: a shell line that runs a check, and what it shows about the result', () => {
  assert.deepEqual(ran('node test/check.mjs'), ['check', 'exit', true])
  assert.deepEqual(ran('  node   test/check.mjs 2>&1 '), ['check', 'exit', true])
  assert.deepEqual(ran('node test/check.mjs >/dev/null 2>&1; echo "check exit=$?"; git status --short'), ['check', 'echo', true], 'the output dropped, the status echoed')
  assert.deepEqual(ran('node test/check.mjs 2> /dev/null'), ['check', 'exit', true])
  assert.deepEqual(ran('node test/check.mjs > /tmp/out.txt 2>&1; echo "check exit=$?"; tail -5 /tmp/out.txt'), ['check', 'echo', true], 'the output kept in a file')
  assert.equal(ran('node test/check.mjs > out.txt extra'), null)
  assert.deepEqual(ran('cd /work/t1 && node test/check.mjs'), ['check', 'exit', true])
  assert.deepEqual(ran('npm test -- --grep add'), ['x1', 'exit', true])
  assert.deepEqual(ran('ls; node test/check.mjs'), ['check', 'exit', true], 'the last command: the line ends as the check ends')
  assert.deepEqual(ran('npm run build && node test/check.mjs'), ['check', 'exit', false], 'a failure may be the build\'s')
  assert.deepEqual(ran('node test/check.mjs && git status'), ['check', 'chain', false])
  assert.deepEqual(ran('node test/check.mjs && git status; ls'), ['check', 'none', false])
  assert.deepEqual(ran('node test/check.mjs | tail -5'), ['check', 'none', false], 'the exit status of a pipe is not the check\'s')
  assert.deepEqual(ran('node test/check.mjs; echo done'), ['check', 'none', false])
  assert.deepEqual(ran('true || node test/check.mjs'), ['check', 'none', false], 'the check may not have run')
  assert.deepEqual(ran('true || node test/check.mjs; echo "exit $?"'), ['check', 'none', false])
  assert.deepEqual(ran('node test/check.mjs; echo "exit=$?"'), ['check', 'echo', true])
  assert.deepEqual(ran('npm run build && node test/check.mjs; echo "exit=$?"'), ['check', 'echo', false])
  assert.deepEqual(ran('node test/check.mjs; echo $?'), ['check', 'echo', true])
  assert.deepEqual(ran('node test/check.mjs; echo $?; ls'), ['check', 'none', false], 'a bare status is only trusted on the last line')
  assert.deepEqual(ran('node test/check.mjs 2>&1 | tail -5; echo "exit=${PIPESTATUS[0]}"'), ['check', 'echo', true], 'behind a pipe, the first command\'s status is the check\'s')
  assert.deepEqual(ran('node test/check.mjs | grep -v ok | tail -5; echo "exit=${PIPESTATUS[0]}"; ls'), ['check', 'echo', true])
  assert.deepEqual(ran('node test/check.mjs | tail -5; echo "exit=$?"'), ['check', 'none', false], 'behind a pipe, $? is the status of tail')
  assert.deepEqual(ran('node test/check.mjs; echo "exit=${PIPESTATUS[0]}"'), ['check', 'echo', true])
  assert.deepEqual(ran('ls; echo "exit=$?"; node test/check.mjs; echo "exit=$?"'), ['check', 'none', false], 'the same echo twice: which line is the check\'s is not known')
  assert.deepEqual(ran('node test/check.mjs; echo "exit=$? in $PWD"'), ['check', 'none', false], 'another expansion: the printed line is not known')
  assert.deepEqual(ran("node test/check.mjs; echo 'exit=$?'"), ['check', 'none', false])
  assert.equal(ran('node test/check.mjs --other'), null)
  assert.equal(ran('echo "node test/check.mjs"'), null)
  assert.equal(ran("cat > note.txt <<'EOF'\nnode test/check.mjs\nEOF"), null, 'the check\'s text inside a here-document is not a run')
  assert.equal(ran(undefined), null)
  assert.equal(ran('node test/check.mjs', []), null)
  // A check that is itself a list of commands is matched as that list.
  const compound = [{ id: 'check', cmd: 'cd game && node test.mjs' }]
  assert.deepEqual(ran('cd game && node test.mjs; echo "exit: $?"', compound), ['check', 'echo', true])
  assert.equal(ran('cd game; node test.mjs', compound), null)
  // Whether the rest of the line changes a file.
  assert.equal(checkRunIn('node test/check.mjs', CHECKS).wrote, false)
  assert.equal(checkRunIn('sed -i s/a/b/ src/a.js && node test/check.mjs', CHECKS).wrote, true)
})

test('checkRunIn and echoedStatus on the lines real Claude workers wrote', () => {
  // Haiku, a builder task: the check, its status, then the suite.
  const builder = checkRunIn(`node test/slugify.check.mjs; echo "check exit: $?"; node --test 'test/unit/*.test.mjs' >/dev/null 2>&1; echo "regression exit: $?"`, [{ id: 'check', cmd: 'node test/slugify.check.mjs' }])
  assert.deepEqual([builder.how, builder.failKnown, builder.wrote], ['echo', true, false])
  assert.equal(echoedStatus('slugify: ok\ncheck exit: 0\nregression exit: 0\n', builder.echo), 0)
  assert.equal(echoedStatus('Error: slugify is not implemented\ncheck exit: 1\nregression exit: 0\n', builder.echo), 1)

  // Haiku, the live-agent fixture: `exit=1` before the change, `exit=0` after it.
  const fixture = checkRunIn('node test/add.check.mjs; echo "exit=$?"', [{ id: 'check', cmd: 'node test/add.check.mjs' }])
  assert.equal(echoedStatus('    at async run (node:internal)\n\nNode.js v24.14.0\nexit=1', fixture.echo), 1)
  assert.equal(echoedStatus('add: ok\nexit=0', fixture.echo), 0)

  // Haiku, a refactoring: four files written with here-documents, then the check, its status, the suite.
  const check = 'node /opt/ratchet/bin/health-check.mjs max-lines 60 --max-tokens 525 src/stats.mjs'
  const refactoring = checkRunIn([
    "cd /work/scratch/T0001/src && cat > stats-check.mjs <<'EOF'",
    'export function assertNumbers(numbers) {',
    "  if (!Array.isArray(numbers)) throw new TypeError('expected an array'); // a; b && c",
    '}',
    'EOF',
    "cat > stats.mjs <<'EOF'",
    "import { assertNumbers } from './stats-check.mjs'",
    'EOF',
    `wc -l stats.mjs; cd .. && ${check}; echo "exit $?"; node --test 'test/unit/*.test.mjs' 2>&1 | tail -n 12`,
  ].join('\n'), [{ id: 'check', cmd: check }])
  assert.deepEqual([refactoring.id, refactoring.how, refactoring.failKnown, refactoring.wrote], ['check', 'echo', true, true])
  assert.equal(echoedStatus('30 stats.mjs\nok: src/stats.mjs has 30 lines and 525 tokens\nexit 0\n✔ normalize maps the list onto 0..1 (0.2ms)\nℹ tests 13\nℹ pass 13\nℹ fail 0', refactoring.echo), 0)

  // Haiku, a test task: the suite and the check each through `tail`, the check's status from PIPESTATUS.
  const caught = 'node /opt/ratchet/bin/protection-check.mjs caught --spec eyJtdXRhbnQiOnt9fQ'
  const tests = checkRunIn(`node --test 'test/unit/*.test.mjs' 2>&1 | tail -12; echo "exit=$?"; ${caught} 2>&1 | tail -15; echo "check exit=\${PIPESTATUS[0]}"`, [{ id: 'check', cmd: caught }])
  assert.deepEqual([tests.how, tests.failKnown, tests.wrote], ['echo', true, false])
  assert.equal(echoedStatus('ℹ pass 14\nℹ fail 0\nexit=0\n  }\nprotection-check: the tests notice the planted bug (src/text.mjs:5)\ncheck exit=0', tests.echo), 0)
})

test('echoedStatus: exactly one line that is the echo, or nothing', () => {
  const { echo } = checkRunIn('node test/check.mjs; echo "exit: $?"', CHECKS)
  assert.equal(echoedStatus('ok\nexit:   0\n', echo), 0)
  assert.equal(echoedStatus('exit: 127', echo), 127)
  assert.equal(echoedStatus('the process will exit: 0 later', echo), null, 'the whole line must be the echo')
  assert.equal(echoedStatus('exit: 0\nexit: 1', echo), null, 'two such lines: the check printed one of them')
  assert.equal(echoedStatus('', echo), null)
  assert.equal(echoedStatus(undefined, echo), null)
  const bare = checkRunIn('node test/check.mjs; echo $?', CHECKS).echo
  assert.equal(echoedStatus('3 tests\n0', bare), 0)
  assert.equal(echoedStatus('0\n3 tests', bare), null, 'a bare status is read from the last line only')
})

test('a result that never arrived says nothing about how its call ended', () => {
  assert.deepEqual(stepOf({ type: 'tool_result', id: 'c9', isError: false, lost: true }, 3), { t: 3, k: 'result', id: 'c9', ok: null, check: null })
})

test('createStepRecorder: a check run in the shell passes or fails by its exit status, where the stream reports one', () => {
  const checks = [{ id: 'check', cmd: 'node test/check.mjs' }]
  const run = (options, events) => { const record = createStepRecorder(options); return events.map((event, index) => record(event, index)) }
  const call = (id, command) => ({ type: 'tool_call', id, name: 'Bash', input: { command } })
  const result = (id, extra = {}) => ({ type: 'tool_result', id, isError: false, ...extra })
  const events = [call('a', 'node test/check.mjs'), result('a', { isError: true }), call('b', 'ls src'), result('b'), call('c', 'cd /w && node test/check.mjs 2>&1'), result('c'), call('d', 'node test/check.mjs'), result('d', { lost: true })]

  const reported = run({ checks, exitStatus: true }, events)
  assert.deepEqual(reported.filter((step) => step.k === 'call').map((step) => [step.kind, step.target]), [['check', 'check'], ['read', 'ls src'], ['check', 'check'], ['check', 'check']])
  assert.deepEqual(reported.filter((step) => step.k === 'result').map((step) => step.check), ['fail', null, 'pass', null])
  assert.equal(attentionOf(reported).firstPassAtCall, 3)

  const silent = run({ checks, exitStatus: false }, events)
  assert.deepEqual(silent.filter((step) => step.k === 'result').map((step) => step.check), [null, null, null, null], 'no exit status in the stream: counted as a check call, never as a pass')
  assert.equal(attentionOf(silent).checks, 3)
  assert.equal(attentionOf(silent).firstPassAtCall, null)

  const tool = run({ checks, exitStatus: false }, [{ type: 'tool_call', id: 'a', name: 'ratchet_run_check', input: {} }, result('a', { checkState: 'pass' })])
  assert.equal(tool[1].check, 'pass', 'what a check tool reports is kept as it is')
  assert.deepEqual(run({}, [call('a', 'node test/check.mjs')]).map((step) => step.kind), ['run'], 'without checks nothing is recognized')
})

test('createStepRecorder: an echoed exit status says how a shell-run check ended, in any stream', () => {
  const record = createStepRecorder({ checks: [{ id: 'check', cmd: 'node test/check.mjs' }], exitStatus: false, reportFile: '/io/report.json' })
  const line = 'node test/check.mjs; echo "exit=$?"'
  const steps = [
    { type: 'tool_call', id: 'a', name: 'Bash', input: { command: line } },
    { type: 'tool_result', id: 'a', isError: false, outputTail: 'boom\nexit=1' },
    { type: 'tool_call', id: 'b', name: 'Bash', input: { command: `cat > src/a.mjs <<'EOF'\nexport const a = 1\nEOF\n${line}` } },
    { type: 'tool_result', id: 'b', isError: false, outputTail: 'ok\nexit=0' },
    { type: 'tool_call', id: 'c', name: 'Write', input: { file_path: '/io/report.json', content: '{"status":"done"}' } },
    { type: 'tool_result', id: 'c', isError: false },
    { type: 'tool_call', id: 'd', name: 'Bash', input: { command: `${line}; printf '{}' > /io/report.json` } },
    { type: 'tool_result', id: 'd', isError: false, outputTail: 'the output was cut' },
    { type: 'tool_call', id: 'e', name: 'Bash', input: { command: `npm run build && ${line}` } },
    { type: 'tool_result', id: 'e', isError: false, outputTail: 'build failed\nexit=2' },
  ].map((event, index) => record(event, index))
  assert.deepEqual(steps.filter((step) => step.k === 'call').map((step) => [step.kind, step.wrote === true]), [['check', false], ['check', true], ['report', false], ['check', false], ['check', false]])
  assert.deepEqual(steps.filter((step) => step.k === 'result').map((step) => step.check), ['fail', 'pass', null, null, null], 'a failure after `build &&` may be the build\'s')
  assert.equal(JSON.stringify(steps).includes('exit='), false, 'the output is read and not kept')

  // The line that wrote the file and passed the check is the first write and the first pass; the report is no write.
  const attention = attentionOf(steps)
  assert.deepEqual(
    [attention.checks, attention.writes, attention.callsBeforeFirstWrite, attention.firstPassAtCall, attention.callsAfterFirstPass, attention.writesAfterFirstPass],
    [4, 1, 1, 2, 2, 0],
  )
})

test('checkStateOf reads the state a check tool reports', () => {
  assert.equal(checkStateOf('{"id":"check","state":"pass","exitCode":0}'), 'pass')
  assert.equal(checkStateOf('{"id":"check", "state" : "fail"}'), 'fail')
  assert.equal(checkStateOf('{"state":"undetermined"}'), 'undetermined')
  assert.equal(checkStateOf('ok'), null)
  assert.equal(checkStateOf(undefined), null)
})

// A scripted run, counted by hand:
//   1 read src/a.js   2 bash "cat src/b.js" (read)   3 read docs/notes.md (outside scope)   4 read src/a.js (repeat)
//   5 edit src/a.js   6 check -> fail   7 edit src/a.js (repeat of 5)   8 check -> pass (repeat of 6)
//   9 write docs/handoff.md   10 bash "npm test" (run)   11 report
let clock = 0
const call = (id, name, input) => ({ type: 'tool_call', id, name, input })
const result = (id, extra = {}) => ({ type: 'tool_result', id, isError: false, ...extra })
const RUN = [
  call('1', 'read', { file_path: 'src/a.js' }), result('1'),
  call('2', 'bash', { command: 'cat src/b.js' }), result('2'),
  call('3', 'read', { file_path: 'docs/notes.md' }), result('3'),
  call('4', 'read', { file_path: 'src/a.js' }), result('4'),
  call('5', 'edit', { file_path: 'src/a.js' }), result('5'),
  call('6', 'ratchet_run_check', {}), result('6', { checkState: 'fail' }),
  call('7', 'edit', { file_path: 'src/a.js' }), result('7', { isError: true }),
  call('8', 'ratchet_run_check', {}), result('8', { checkState: 'pass' }),
  call('9', 'write', { file_path: 'docs/handoff.md' }), result('9'),
  call('10', 'bash', { command: 'npm test' }), result('10'),
  call('11', 'ratchet_report', { status: 'done' }), result('11'),
  { type: 'final', completed: true },
].map((event) => stepOf(event, (clock += 1000)))

test('attentionOf matches the hand counts of a scripted run', () => {
  assert.deepEqual(attentionOf(RUN, { scope: ['src/**'] }), {
    calls: 11,
    reads: 4,
    writes: 3,
    runs: 1,
    checks: 2,
    errors: 1,
    callsBeforeFirstWrite: 4,
    firstPassAtCall: 8,
    callsAfterFirstPass: 2, // the write and the test run; the report is how a run ends, not work
    writesAfterFirstPass: 1,
    msToFirstPass: 16000,
    msAfterFirstPass: 7000,
    repeatedCalls: 3, // call 4 repeats 1, 7 repeats 5, 8 repeats 6
    longestReadRun: 4,
    readsOutsideScope: 1,
  })
})

test('attentionOf: a run that never passed a check, never wrote, or has no scope', () => {
  const noPass = attentionOf(RUN.filter((step) => step.check !== 'pass'))
  assert.deepEqual([noPass.firstPassAtCall, noPass.callsAfterFirstPass, noPass.msToFirstPass, noPass.msAfterFirstPass], [null, 0, null, 0])
  assert.equal(noPass.readsOutsideScope, 0, 'without a scope nothing is outside it')
  const readOnly = attentionOf(RUN.filter((step) => step.k !== 'call' || step.kind === 'read'))
  assert.equal(readOnly.callsBeforeFirstWrite, null)
  assert.deepEqual(attentionOf([]), {
    calls: 0, reads: 0, writes: 0, runs: 0, checks: 0, errors: 0, callsBeforeFirstWrite: null, firstPassAtCall: null, callsAfterFirstPass: 0,
    writesAfterFirstPass: 0, msToFirstPass: null, msAfterFirstPass: 0, repeatedCalls: 0, longestReadRun: 0, readsOutsideScope: 0,
  })
})

test('attentionOf: a search pattern or an absolute path is not counted as a read outside the scope', () => {
  const steps = [call('1', 'grep', { pattern: 'function foo' }), call('2', 'read', { file_path: '/etc/hosts' }), call('3', 'glob', { pattern: 'docs/**/*.md' }), call('4', 'read', { file_path: './lib/x.js' })].map((event) => stepOf(event, 0))
  assert.equal(attentionOf(steps, { scope: ['src/**'] }).readsOutsideScope, 1, 'only ./lib/x.js is a file of the checkout outside src/**')
  assert.equal(attentionOf(steps, { scope: ['src/**'], relative: () => 'src/inside.js' }).readsOutsideScope, 0, 'a caller can say how targets map into the checkout')
})

test('attentionSummary: medians per run, and the share of calls made after a passing check', () => {
  const runs = [attentionOf(RUN, { scope: ['src/**'] }), attentionOf(RUN.filter((step) => step.check !== 'pass'), { scope: ['src/**'] }), attentionOf([])]
  assert.deepEqual(attentionSummary(runs), {
    runs: 3,
    calls: 11,
    callsBeforeFirstWrite: 4,
    callsAfterFirstPass: 2,
    reachedPass: 1,
    wroteAfterPass: 1,
    afterPassShare: 0.091,
    repeatedCalls: 3,
    readsOutsideScope: 1,
  })
  assert.deepEqual(attentionSummary([]), { runs: 0, calls: null, callsBeforeFirstWrite: null, callsAfterFirstPass: null, reachedPass: 0, wroteAfterPass: 0, afterPassShare: null, repeatedCalls: null, readsOutsideScope: null })
})
