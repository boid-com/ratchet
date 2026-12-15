import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { repoPathProblem } from '../../src/ledger.mjs'
import {
  MAX_AGENT_PATH_BYTES, MAX_AGENT_SEGMENT_BYTES, MAX_STRUCTURED_BYTES, STRUCTURED_NAMES, agentPathProblem, lastJsonBlock, readStructured, validateStructured,
} from '../../src/structured.mjs'

const created = []
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet structured test ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

const FENCE = '```'
const fenced = (value, info = 'json') => `${FENCE}${info}\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n${FENCE}`

/** An I/O directory with an empty out/. */
function outDir() {
  const dir = join(tmp(), 'io dir', 'out')
  mkdirSync(dir, { recursive: true })
  return dir
}

/** A checkout with a few files, one directory symlink and one file symlink. */
function checkout() {
  const dir = join(tmp(), 'check out')
  mkdirSync(join(dir, 'src', 'deep'), { recursive: true })
  mkdirSync(join(dir, 'test'), { recursive: true })
  writeFileSync(join(dir, 'src', 'a.mjs'), 'export const a = 1\n')
  writeFileSync(join(dir, 'test', 'a.test.mjs'), '// test\n')
  symlinkSync(join(dir, 'src'), join(dir, 'linked-dir'))
  symlinkSync('/etc/hosts', join(dir, 'src', 'linked-file'))
  symlinkSync('nowhere', join(dir, 'dangling'))
  return dir
}

const PASS = { verdict: 'pass', counterexamples: [], ambiguities: [] }
const CE = { title: 'negative operands', acceptance: 1, cmd: 'node probe.mjs', timeoutSec: 30, files: { 'probe.mjs': 'process.exit(1)\n' } }
const TASK = { title: 'add alpha', goal: 'src/alpha.txt exists', acceptance: ['src/alpha.txt exists'], check: { cmd: 'sh test/alpha.check.sh', timeoutSec: 30 }, contractFiles: ['test/alpha.check.sh'], protected: [], scope: ['src/**'], deps: [], priority: 40 }
const AUDIT = {
  verdict: 'escalate',
  findings: [{ severity: 'critical', claim: 'add is wrong', evidence: [{ type: 'cmd', cmd: 'node check.mjs', expect: 'fail' }, { type: 'file', path: 'src/add.mjs' }] }],
  questions: ['is add correct?'],
}

describe('agent-supplied paths (section 3)', () => {
  test('a relative, normalized path is accepted', () => {
    for (const path of ['a', 'src/a.mjs', 'test/new-thing.test.mjs', 'deep/er/and/deeper.txt', '.github/workflows/ci.yml', 'a..b/c', '...', 'src/.gitignore', 'git/.gitkeep', 'my file.txt']) {
      assert.equal(agentPathProblem(path), null, path)
    }
  })

  test('absolute paths, ".." segments and paths that are not normalized are refused', () => {
    assert.match(agentPathProblem('/etc/passwd'), /relative/)
    assert.match(agentPathProblem('../escape.check.sh'), /"\.\."/)
    assert.match(agentPathProblem('test/../test/dotdot.check.sh'), /"\.\."/)
    assert.match(agentPathProblem('a/b/..'), /"\.\."/)
    for (const path of ['./a', 'a/./b', 'a//b', 'a/', 'a/b/', '.']) assert.match(agentPathProblem(path), /normalized/, path)
    assert.match(agentPathProblem('a\\..\\b'), /backslash/)
    assert.match(agentPathProblem('a\0b'), /NUL/)
    for (const path of ['', null, undefined, 7, ['a'], {}]) assert.match(agentPathProblem(path), /non-empty string/, String(path))
  })

  test('.git and anything under a .git directory is refused, in any letter case', () => {
    for (const path of ['.git', '.git/config', '.git/hooks/pre-commit', '.GIT/hooks/x', 'sub/.git/config', 'sub/.Git']) {
      assert.match(agentPathProblem(path), /\.git/, path)
    }
  })

  test('with a checkout, a path through a symbolic link is refused; paths that do not exist yet are fine', () => {
    const dir = checkout()
    assert.equal(agentPathProblem('src/a.mjs', { checkout: dir }), null)
    assert.equal(agentPathProblem('src/new-file.mjs', { checkout: dir }), null)
    assert.equal(agentPathProblem('brand/new/dir/file.mjs', { checkout: dir }), null)
    assert.equal(agentPathProblem('src/a.mjs/below-a-file', { checkout: dir }), null, 'not a symbolic link; writing it fails on its own')
    assert.match(agentPathProblem('linked-dir/a.mjs', { checkout: dir }), /symbolic link/)
    assert.match(agentPathProblem('linked-dir/new.mjs', { checkout: dir }), /symbolic link/)
    assert.match(agentPathProblem('linked-dir', { checkout: dir }), /symbolic link/)
    assert.match(agentPathProblem('src/linked-file', { checkout: dir }), /symbolic link/, 'the last component counts too')
    assert.match(agentPathProblem('dangling/x', { checkout: dir }), /symbolic link/)
    assert.equal(agentPathProblem('linked-dir/a.mjs'), null, 'without a checkout only the text is checked')
  })

  test('a name the supervisor could not write everywhere is refused: control characters, invalid Unicode, temporary-file names', () => {
    for (const path of ['probe\tedge.mjs', 'probe\nedge.mjs', 'probe\redge.mjs', 'probe\x01edge.mjs', 'probe\x7fedge.mjs', 'dir\x1b/probe.mjs']) {
      assert.match(agentPathProblem(path), /control character/, JSON.stringify(path))
    }
    assert.match(agentPathProblem('a\0b'), /NUL/, 'NUL keeps its own reason')
    assert.match(agentPathProblem('probe-\ud800.mjs'), /Unicode/)
    assert.match(agentPathProblem('dir/.probe.mjs.tmp-123-0123456789ab'), /temporary/)
    assert.equal(agentPathProblem('probe-é-✓.mjs'), null, 'other non-ASCII names are fine')
  })

  test('a segment longer than NAME_MAX or a path longer than MAX_AGENT_PATH_BYTES is refused before the disk is touched', () => {
    const dir = checkout()
    const longSegment = `${'p'.repeat(MAX_AGENT_SEGMENT_BYTES + 1)}.mjs`
    for (const options of [{}, { checkout: dir }]) {
      assert.match(agentPathProblem(longSegment, options), /segment of the path is longer than 255 bytes/)
      assert.match(agentPathProblem(`test/${longSegment}`, options), /longer than 255 bytes/)
    }
    assert.match(agentPathProblem('é'.repeat(128)), /longer than 255 bytes/, 'the limit counts UTF-8 bytes, not characters')
    assert.equal(agentPathProblem('p'.repeat(MAX_AGENT_SEGMENT_BYTES)), null, 'exactly NAME_MAX is fine')
    const shortSegments = Array.from({ length: 12 }, (_, i) => `${String(i).padStart(2, '0')}${'a'.repeat(118)}`).join('/')
    assert.match(agentPathProblem(shortSegments, { checkout: dir }), new RegExp(`longer than ${MAX_AGENT_PATH_BYTES} bytes`))
    const atLimit = `${'b'.repeat(200)}/${'c'.repeat(200)}/${'d'.repeat(MAX_AGENT_PATH_BYTES - 402)}`
    assert.equal(Buffer.byteLength(atLimit), MAX_AGENT_PATH_BYTES)
    assert.equal(agentPathProblem(atLimit, { checkout: dir }), null)
  })

  test('with a checkout, a path the operating system cannot look up is refused; agentPathProblem never throws', () => {
    // The checkout itself is so long that every lookup below it fails (ENAMETOOLONG on macOS and Linux).
    const deep = join(tmp(), ...Array.from({ length: 20 }, (_, i) => `${i}${'x'.repeat(240)}`))
    let why
    assert.doesNotThrow(() => {
      why = agentPathProblem('probe.mjs', { checkout: deep })
    })
    assert.match(why, /cannot be looked up in the checkout \(ENAMETOOLONG\)/)
    if (process.getuid?.() === 0) return // root reads through permissions
    const dir = checkout()
    mkdirSync(join(dir, 'closed'))
    chmodSync(join(dir, 'closed'), 0o000)
    try {
      assert.match(agentPathProblem('closed/probe.mjs', { checkout: dir }), /cannot be looked up in the checkout \(EACCES\)/)
    } finally {
      chmodSync(join(dir, 'closed'), 0o755)
    }
  })

  test('every path accepted here is also accepted by the rule the gate writes held-out files with (ledger.repoPathProblem)', () => {
    const names = ['a', 'src/a.mjs', '.github/x.yml', 'my file.txt', 'a..b/c', 'probe\tedge.mjs', 'x\x7f', 'dir\x1b/p.mjs', 'a\\b', 'a//b', '.git/x', 'é/ü.mjs']
    for (const name of names) {
      if (agentPathProblem(name) === null) assert.equal(repoPathProblem(name), null, JSON.stringify(name))
    }
  })
})

describe('the last fenced json block', () => {
  test('the last json block is taken, not the first and not a later block of another language', () => {
    const text = `A first thought:\n\n${fenced({ verdict: 'fail' })}\n\nAfter running the checks:\n\n${fenced(PASS)}\n\nAnd some code:\n\n${fenced('const x = 1', 'js')}\n`
    assert.deepEqual(JSON.parse(lastJsonBlock(text)), PASS)
  })

  test('no fenced json block gives null', () => {
    assert.equal(lastJsonBlock(JSON.stringify(PASS)), null, 'bare JSON is not a fenced block')
    assert.equal(lastJsonBlock(`text\n${fenced('{"a":1}', '')}\n`), null, 'a fence without the json info string')
    assert.equal(lastJsonBlock(`${fenced('{"a":1}', 'jsonc')}`), null)
    assert.equal(lastJsonBlock('inline ```json {"a":1}``` is not a block'), null)
    assert.equal(lastJsonBlock(''), null)
    assert.equal(lastJsonBlock(null), null)
    assert.equal(lastJsonBlock(undefined), null)
  })

  test('the block is returned as written, even when it does not parse', () => {
    const text = `${fenced(PASS)}\n\nCorrection:\n\n${fenced('{ "verdict": "pass", ')}\n`
    assert.equal(lastJsonBlock(text), '{ "verdict": "pass", ')
  })

  test('info string: any letter case, extra words, leading indentation, CRLF line ends', () => {
    assert.equal(lastJsonBlock('```JSON\n{"a":1}\n```'), '{"a":1}')
    assert.equal(lastJsonBlock('``` json title="verdict"\n{"a":2}\n```'), '{"a":2}')
    assert.equal(lastJsonBlock('  - item\n    ```json\n    {"a":3}\n    ```\n'), '    {"a":3}')
    assert.equal(lastJsonBlock('```json\r\n{"a":4}\r\n```\r\n'), '{"a":4}')
  })

  test('a longer fence can hold backticks; a json line inside another block does not count', () => {
    assert.equal(lastJsonBlock('````json\n{"code":"```"}\n````'), '{"code":"```"}')
    const inside = '```markdown\nExample:\n```json\n{"example":true}\n```\n'
    assert.equal(lastJsonBlock(inside), null, 'the ```json line is content of the markdown block, whose fence then closes')
  })

  test('a block that is never closed runs to the end of the text', () => {
    assert.equal(lastJsonBlock('Here it is:\n```json\n{"verdict":"pass"}'), '{"verdict":"pass"}')
    assert.equal(lastJsonBlock(`${fenced(PASS)}\n\`\`\`json\n{"verdict": `), '{"verdict": ')
  })
})

describe('reading a structured output (section 8.3)', () => {
  test('the output file is read first and wins over a fenced block in the final text', () => {
    const out = outDir()
    writeFileSync(join(out, 'verdict.json'), JSON.stringify(PASS))
    const result = readStructured({ name: 'verdict', outDir: out, finalText: `On second thought:\n\n${fenced({ verdict: 'fail', counterexamples: [], ambiguities: [] })}\n` })
    assert.equal(result.state, 'ok')
    assert.equal(result.source, 'file')
    assert.deepEqual(result.value, PASS)
    assert.equal(result.text, JSON.stringify(PASS))
    assert.deepEqual(result.problems, [])
  })

  test('without the file, the last fenced json block of the final text is taken', () => {
    const text = `A first thought:\n\n${fenced({ verdict: 'fail', counterexamples: [], ambiguities: [] })}\n\nAfter running the checks:\n\n${fenced(PASS)}\n`
    const result = readStructured({ name: 'verdict', outDir: outDir(), finalText: text })
    assert.equal(result.state, 'ok')
    assert.equal(result.source, 'text')
    assert.equal(result.value.verdict, 'pass')
  })

  test('the last fenced block is the one taken even when it does not parse and an earlier one would', () => {
    const text = `${fenced(PASS)}\n\nCorrection:\n\n${fenced('{ "verdict": "pass", ')}\n`
    const result = readStructured({ name: 'verdict', outDir: outDir(), finalText: text })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'unparseable')
    assert.equal(result.source, 'text')
    assert.equal(result.value, null)
  })

  test('neither a file nor a fenced block: undetermined, also for bare JSON in the final text', () => {
    for (const finalText of ['', 'I looked around and wrote no verdict.', JSON.stringify(PASS), undefined]) {
      const result = readStructured({ name: 'verdict', outDir: outDir(), finalText })
      assert.equal(result.state, 'undetermined')
      assert.equal(result.reason, 'missing')
      assert.equal(result.source, null)
    }
    const gone = readStructured({ name: 'plan', outDir: join(tmp(), 'never created'), finalText: '' })
    assert.equal(gone.reason, 'missing')
  })

  test('a file that is present but unusable is undetermined: there is no falling back to the text', () => {
    const good = `${fenced(PASS)}\n`
    const cases = [
      ['not JSON', 'verdict: pass (but this is not JSON)', 'unparseable'],
      ['empty', '', 'unparseable'],
      ['truncated JSON', '{ "verdict": "pass", ', 'unparseable'],
      ['a JSON array', '[1, 2]', 'invalid'],
      ['a JSON string', '"pass"', 'invalid'],
      ['null', 'null', 'invalid'],
      ['wrong shape', JSON.stringify({ counterexamples: [], ambiguities: [] }), 'invalid'],
    ]
    for (const [label, content, reason] of cases) {
      const out = outDir()
      writeFileSync(join(out, 'verdict.json'), content)
      const result = readStructured({ name: 'verdict', outDir: out, finalText: good })
      assert.equal(result.state, 'undetermined', label)
      assert.equal(result.reason, reason, label)
      assert.equal(result.source, 'file', label)
      assert.equal(result.text, content, 'what was read is kept for evidence')
    }
  })

  test('a byte-order mark is tolerated', () => {
    const out = outDir()
    writeFileSync(join(out, 'audit.json'), `﻿${JSON.stringify({ verdict: 'continue', findings: [], questions: [] })}`)
    assert.equal(readStructured({ name: 'audit', outDir: out }).state, 'ok')
  })

  test('a symbolic link, a directory or a FIFO in place of the file is undetermined and nothing is read through it', () => {
    const real = join(tmp(), 'elsewhere.json')
    writeFileSync(real, JSON.stringify(PASS))
    const linked = outDir()
    symlinkSync(real, join(linked, 'verdict.json'))
    const viaLink = readStructured({ name: 'verdict', outDir: linked, finalText: fenced(PASS) })
    assert.equal(viaLink.state, 'undetermined')
    assert.equal(viaLink.reason, 'unreadable')

    const dangling = outDir()
    symlinkSync(join(dangling, 'nowhere'), join(dangling, 'verdict.json'))
    assert.equal(readStructured({ name: 'verdict', outDir: dangling, finalText: fenced(PASS) }).reason, 'unreadable')

    const asDir = outDir()
    mkdirSync(join(asDir, 'verdict.json'))
    assert.equal(readStructured({ name: 'verdict', outDir: asDir, finalText: fenced(PASS) }).reason, 'unreadable')

    const fifo = outDir()
    assert.equal(spawnSync('mkfifo', [join(fifo, 'verdict.json')]).status, 0)
    const viaFifo = readStructured({ name: 'verdict', outDir: fifo, finalText: fenced(PASS) })
    assert.equal(viaFifo.reason, 'unreadable', 'and the read did not block')
  })

  test('an output directory that was replaced by a symbolic link or a file is undetermined', () => {
    const elsewhere = outDir()
    writeFileSync(join(elsewhere, 'verdict.json'), JSON.stringify(PASS))
    const io = join(tmp(), 'io')
    mkdirSync(io)
    symlinkSync(elsewhere, join(io, 'out'))
    const viaLink = readStructured({ name: 'verdict', outDir: join(io, 'out'), finalText: fenced(PASS) })
    assert.equal(viaLink.state, 'undetermined')
    assert.equal(viaLink.reason, 'unreadable')

    const io2 = join(tmp(), 'io')
    mkdirSync(io2)
    writeFileSync(join(io2, 'out'), 'not a directory')
    assert.equal(readStructured({ name: 'verdict', outDir: join(io2, 'out'), finalText: fenced(PASS) }).reason, 'unreadable')
  })

  test('an output directory the role made unsearchable is undetermined (unreadable), never a supervisor error', (t) => {
    if (process.getuid?.() === 0) return t.skip('root reads through permissions')
    const out = outDir()
    writeFileSync(join(out, 'verdict.json'), JSON.stringify(PASS))
    chmodSync(out, 0o000)
    try {
      let result
      assert.doesNotThrow(() => {
        result = readStructured({ name: 'verdict', outDir: out, finalText: fenced(PASS) })
      })
      assert.deepEqual([result.state, result.reason, result.source], ['undetermined', 'unreadable', 'file'])
      assert.match(result.detail, /EACCES/)
    } finally {
      chmodSync(out, 0o755)
    }
  })

  test('a counterexample, a contract file or an evidence path too long for the file system makes that item invalid; reading never throws', () => {
    const dir = checkout()
    const long = `${'p'.repeat(300)}.mjs`
    const out = outDir()
    writeFileSync(join(out, 'verdict.json'), JSON.stringify({ verdict: 'fail', counterexamples: [{ ...CE, files: { [long]: 'x' } }, CE] }))
    const verdict = readStructured({ name: 'verdict', outDir: out, checkout: dir, acceptanceCount: 3 })
    assert.equal(verdict.state, 'ok')
    assert.deepEqual(verdict.value.counterexamples.map((item) => item.valid), [false, true])
    assert.match(verdict.value.counterexamples[0].problems[0], /longer than 255 bytes/)
    writeFileSync(join(out, 'plan.json'), JSON.stringify({ tasks: [{ ...TASK, contractFiles: [`test/${long}`] }] }))
    assert.equal(readStructured({ name: 'plan', outDir: out, checkout: dir }).value.tasks[0].valid, false)
    writeFileSync(join(out, 'audit.json'), JSON.stringify({ verdict: 'continue', findings: [{ severity: 'minor', claim: 'c', evidence: [{ type: 'file', path: long }] }] }))
    assert.equal(readStructured({ name: 'audit', outDir: out, checkout: dir }).value.findings[0].evidence[0].valid, false)
  })

  test('a file larger than the cap is undetermined', () => {
    const out = outDir()
    writeFileSync(join(out, 'verdict.json'), JSON.stringify({ ...PASS, padding: 'x'.repeat(5000) }))
    const result = readStructured({ name: 'verdict', outDir: out, maxBytes: 1000 })
    assert.equal(result.state, 'undetermined')
    assert.equal(result.reason, 'too-large')
    assert.equal(MAX_STRUCTURED_BYTES, 4 * 1024 * 1024)
  })

  test('each name reads its own file: plan.json, verdict.json, audit.json', () => {
    const out = outDir()
    writeFileSync(join(out, 'plan.json'), JSON.stringify({ tasks: [TASK] }))
    writeFileSync(join(out, 'verdict.json'), JSON.stringify(PASS))
    writeFileSync(join(out, 'audit.json'), JSON.stringify(AUDIT))
    assert.equal(readStructured({ name: 'plan', outDir: out }).value.tasks.length, 1)
    assert.equal(readStructured({ name: 'verdict', outDir: out }).value.verdict, 'pass')
    assert.equal(readStructured({ name: 'audit', outDir: out }).value.verdict, 'escalate')
    assert.deepEqual([...STRUCTURED_NAMES], ['plan', 'verdict', 'audit', 'sizing', 'checkreview', 'testfix', 'testfix-review', 'coach', 'manager', 'discovery'])
    assert.throws(() => readStructured({ name: 'report', outDir: out }), TypeError)
    assert.throws(() => readStructured({ name: 'plan' }), TypeError)
    assert.throws(() => validateStructured('report', {}), TypeError)
  })

  test('the checkout and the acceptance count reach validation', () => {
    const dir = checkout()
    const out = outDir()
    writeFileSync(join(out, 'verdict.json'), JSON.stringify({ verdict: 'fail', counterexamples: [{ ...CE, files: { 'linked-dir/probe.mjs': 'x' } }] }))
    const viaLink = readStructured({ name: 'verdict', outDir: out, checkout: dir, acceptanceCount: 3 })
    assert.equal(viaLink.state, 'ok')
    assert.equal(viaLink.value.counterexamples[0].valid, false)
    const outOfRange = readStructured({ name: 'verdict', outDir: out, checkout: dir, acceptanceCount: 1 })
    assert.equal(outOfRange.state, 'undetermined')
    assert.equal(outOfRange.reason, 'invalid')
    assert.match(outOfRange.detail, /acceptance/)
  })
})

describe('verdict (section 7.4)', () => {
  const valid = (raw, options) => {
    const result = validateStructured('verdict', raw, options)
    assert.equal(result.ok, true, result.problems.join('; '))
    return result.value
  }
  const invalid = (raw, pattern, options) => {
    const result = validateStructured('verdict', raw, options)
    assert.equal(result.ok, false, `expected a shape problem for ${JSON.stringify(raw)}`)
    assert.equal(result.value, null)
    assert.ok(result.problems.some((problem) => pattern.test(problem)), `${result.problems.join('; ')} does not match ${pattern}`)
  }

  test('a full verdict is returned in normalized form', () => {
    const value = valid({ verdict: 'fail', counterexamples: [CE], ambiguities: ['is add(NaN, 1) specified?'] }, { acceptanceCount: 3 })
    assert.deepEqual(value, {
      verdict: 'fail',
      counterexamples: [{ index: 0, title: 'negative operands', acceptance: 1, cmd: 'node probe.mjs', timeoutSec: 30, files: { 'probe.mjs': 'process.exit(1)\n' }, valid: true, problems: [] }],
      ambiguities: ['is add(NaN, 1) specified?'],
    })
  })

  test('unknown fields are ignored, at every level', () => {
    const value = valid({ ...PASS, confidence: 0.9, notes: { anything: true }, counterexamples: [{ ...CE, severity: 'high', files: { 'probe.mjs': 'x' } }] })
    assert.deepEqual(Object.keys(value), ['verdict', 'counterexamples', 'ambiguities'])
    assert.deepEqual(Object.keys(value.counterexamples[0]), ['index', 'title', 'acceptance', 'cmd', 'timeoutSec', 'files', 'valid', 'problems'])
  })

  test('verdict is required and is "pass" or "fail"', () => {
    invalid({ counterexamples: [], ambiguities: [] }, /^verdict:/)
    invalid({ verdict: 'maybe' }, /^verdict:/)
    invalid({ verdict: 'PASS' }, /^verdict:/)
    invalid({ verdict: true }, /^verdict:/)
    invalid([], /JSON object/)
    invalid('pass', /JSON object/)
    invalid(null, /JSON object/)
  })

  test('counterexamples and ambiguities may be absent; a fail without counterexamples is a valid verdict', () => {
    assert.deepEqual(valid({ verdict: 'pass' }), PASS)
    assert.deepEqual(valid({ verdict: 'fail', counterexamples: null }), { verdict: 'fail', counterexamples: [], ambiguities: [] })
    invalid({ verdict: 'fail', counterexamples: 'none' }, /^counterexamples:/)
    invalid({ verdict: 'fail', counterexamples: {} }, /^counterexamples:/)
    invalid({ verdict: 'pass', ambiguities: 'none' }, /^ambiguities:/)
    invalid({ verdict: 'pass', ambiguities: [1] }, /^ambiguities\[0\]:/)
  })

  test('a counterexample needs acceptance, cmd and timeoutSec; title and files are optional', () => {
    const bare = valid({ verdict: 'fail', counterexamples: [{ acceptance: 0, cmd: 'sh probe.sh', timeoutSec: 60 }] })
    assert.deepEqual(bare.counterexamples[0], { index: 0, title: '', acceptance: 0, cmd: 'sh probe.sh', timeoutSec: 60, files: {}, valid: true, problems: [] })
    const without = (key) => {
      const item = { ...CE }
      delete item[key]
      return { verdict: 'fail', counterexamples: [item] }
    }
    invalid(without('acceptance'), /counterexamples\[0\]\.acceptance/)
    invalid(without('cmd'), /counterexamples\[0\]\.cmd/)
    invalid(without('timeoutSec'), /counterexamples\[0\]\.timeoutSec/)
    invalid({ verdict: 'fail', counterexamples: ['node probe.mjs'] }, /counterexamples\[0\]: must be an object/)
    invalid({ verdict: 'fail', counterexamples: [{ ...CE, cmd: '   ' }] }, /cmd/)
    invalid({ verdict: 'fail', counterexamples: [{ ...CE, cmd: ['node', 'x'] }] }, /cmd/)
    invalid({ verdict: 'fail', counterexamples: [{ ...CE, title: 5 }] }, /title/)
    for (const timeoutSec of [0, -1, '60', Number.POSITIVE_INFINITY, null]) invalid({ verdict: 'fail', counterexamples: [{ ...CE, timeoutSec }] }, /timeoutSec/)
    invalid({ verdict: 'fail', counterexamples: [{ ...CE, files: ['probe.mjs'] }] }, /files/)
    invalid({ verdict: 'fail', counterexamples: [{ ...CE, files: { 'probe.mjs': 42 } }] }, /files/)
  })

  test('acceptance must be a valid index into the acceptance statements of the task', () => {
    for (const acceptance of [-1, 1.5, '0', null, true]) invalid({ verdict: 'fail', counterexamples: [{ ...CE, acceptance }] }, /acceptance/)
    valid({ verdict: 'fail', counterexamples: [{ ...CE, acceptance: 2 }] }, { acceptanceCount: 3 })
    invalid({ verdict: 'fail', counterexamples: [{ ...CE, acceptance: 3 }] }, /acceptance/, { acceptanceCount: 3 })
    invalid({ verdict: 'fail', counterexamples: [{ ...CE, acceptance: 0 }] }, /acceptance/, { acceptanceCount: 0 })
    valid({ verdict: 'fail', counterexamples: [{ ...CE, acceptance: 99 }] })
  })

  test('a files key that breaks the path rule fails that counterexample only', () => {
    const dir = checkout()
    const raw = {
      verdict: 'fail',
      counterexamples: [
        { ...CE, files: { 'probe.mjs': 'ok' } },
        { ...CE, files: { '../escape.mjs': 'x', 'fine.mjs': 'y' } },
        { ...CE, files: { '/abs/probe.mjs': 'x' } },
        { ...CE, files: { '.git/hooks/pre-commit': 'x' } },
        { ...CE, files: { 'linked-dir/probe.mjs': 'x' } },
        { ...CE, files: { 'a/./b.mjs': 'x' } },
      ],
    }
    const value = valid(raw, { checkout: dir })
    assert.deepEqual(value.counterexamples.map((c) => c.valid), [true, false, false, false, false, false])
    assert.match(value.counterexamples[1].problems[0], /\.\.\/escape\.mjs.*"\.\."/)
    assert.equal(value.counterexamples[1].problems.length, 1, 'only the bad key is reported')
    assert.match(value.counterexamples[2].problems[0], /relative/)
    assert.match(value.counterexamples[3].problems[0], /\.git/)
    assert.match(value.counterexamples[4].problems[0], /symbolic link/)
    assert.match(value.counterexamples[5].problems[0], /normalized/)
    assert.deepEqual(value.counterexamples[0].problems, [])
  })
})

describe('plan (section 7.7)', () => {
  const valid = (raw, options) => {
    const result = validateStructured('plan', raw, options)
    assert.equal(result.ok, true, result.problems.join('; '))
    return result.value
  }
  const invalid = (raw, pattern) => {
    const result = validateStructured('plan', raw)
    assert.equal(result.ok, false, `expected a shape problem for ${JSON.stringify(raw)}`)
    assert.ok(result.problems.some((problem) => pattern.test(problem)), `${result.problems.join('; ')} does not match ${pattern}`)
  }

  test('a full task is returned in normalized form', () => {
    assert.deepEqual(valid({ tasks: [TASK] }), { tasks: [{ index: 0, ...TASK, valid: true, problems: [] }] })
    assert.deepEqual(valid({ tasks: [] }), { tasks: [] })
  })

  test('optional fields: lists default to empty, check.timeoutSec and priority stay absent', () => {
    const value = valid({ tasks: [{ title: 't', goal: 'g', acceptance: ['a'], check: { cmd: 'true' }, extra: 1 }] })
    assert.deepEqual(value.tasks[0], { index: 0, title: 't', goal: 'g', acceptance: ['a'], check: { cmd: 'true' }, contractFiles: [], protected: [], scope: [], deps: [], valid: true, problems: [] })
  })

  test('a planned task can name a look command, and a bad one is a shape problem (FLOW.md F6.4)', () => {
    assert.deepEqual(valid({ tasks: [{ ...TASK, look: { cmd: 'sh test/alpha.look.sh' } }] }).tasks[0].look, { cmd: 'sh test/alpha.look.sh' })
    assert.deepEqual(valid({ tasks: [{ ...TASK, look: { cmd: 'sh test/alpha.look.sh', timeoutSec: 90 } }] }).tasks[0].look, { cmd: 'sh test/alpha.look.sh', timeoutSec: 90 })
    invalid({ tasks: [{ ...TASK, look: 'sh test/alpha.look.sh' }] }, /look/)
    invalid({ tasks: [{ ...TASK, look: { timeoutSec: 30 } }] }, /look\.cmd/)
    invalid({ tasks: [{ ...TASK, look: { cmd: 'x', timeoutSec: 0 } }] }, /look\.timeoutSec/)
  })

  test('tasks is required; a task needs title, goal, acceptance and check.cmd', () => {
    invalid({}, /^tasks:/)
    invalid({ tasks: TASK }, /^tasks:/)
    invalid({ tasks: ['add alpha'] }, /tasks\[0\]: must be an object/)
    const without = (key) => {
      const task = { ...TASK }
      delete task[key]
      return { tasks: [TASK, task] }
    }
    invalid(without('title'), /tasks\[1\]\.title/)
    invalid(without('goal'), /tasks\[1\]\.goal/)
    invalid(without('acceptance'), /tasks\[1\]\.acceptance/)
    invalid(without('check'), /tasks\[1\]\.check/)
    invalid({ tasks: [{ ...TASK, title: '' }] }, /title/)
    invalid({ tasks: [{ ...TASK, acceptance: 'one statement' }] }, /acceptance/)
    invalid({ tasks: [{ ...TASK, acceptance: ['ok', ''] }] }, /acceptance\[1\]/)
    invalid({ tasks: [{ ...TASK, check: { timeoutSec: 30 } }] }, /check\.cmd/)
    invalid({ tasks: [{ ...TASK, check: { cmd: 'true', timeoutSec: 0 } }] }, /check\.timeoutSec/)
    invalid({ tasks: [{ ...TASK, check: 'true' }] }, /check/)
    invalid({ tasks: [{ ...TASK, contractFiles: 'test/a.sh' }] }, /contractFiles/)
    invalid({ tasks: [{ ...TASK, scope: [1] }] }, /scope\[0\]/)
    invalid({ tasks: [{ ...TASK, deps: [0] }] }, /deps\[0\]/)
    invalid({ tasks: [{ ...TASK, priority: 'high' }] }, /priority/)
  })

  test('a contractFiles path that breaks the path rule fails that task only', () => {
    const dir = checkout()
    const value = valid({
      tasks: [
        TASK,
        { ...TASK, title: 'dotdot inside', contractFiles: ['test/../test/dotdot.check.sh'] },
        { ...TASK, title: 'escape', contractFiles: ['test/ok.sh', '../escape.check.sh'] },
        { ...TASK, title: 'through a link', contractFiles: ['linked-dir/new.test.mjs'] },
        { ...TASK, title: 'git dir', contractFiles: ['.git/info/exclude'] },
        { ...TASK, title: 'absolute', contractFiles: ['/tmp/x.sh'] },
      ],
    }, { checkout: dir })
    assert.deepEqual(value.tasks.map((task) => task.valid), [true, false, false, false, false, false])
    assert.match(value.tasks[1].problems[0], /contractFiles.*"\.\."/)
    assert.equal(value.tasks[2].problems.length, 1)
    assert.match(value.tasks[3].problems[0], /symbolic link/)
    assert.deepEqual(value.tasks[0].problems, [])
    assert.equal(value.tasks[2].title, 'escape', 'the item is kept, marked, so the caller can report it')
  })

  test('deps: task ids are kept; "#n" must name another task of the same plan', () => {
    const value = valid({
      tasks: [
        { ...TASK, title: 'base' },
        { ...TASK, title: 'follow', deps: ['#0', 'H1'] },
        { ...TASK, title: 'self', deps: ['#2'] },
        { ...TASK, title: 'beyond', deps: ['#7'] },
        { ...TASK, title: 'malformed', deps: ['#one'] },
        { ...TASK, title: 'leading zero', deps: ['#01'] },
      ],
    })
    assert.deepEqual(value.tasks.map((task) => task.valid), [true, true, false, false, false, false])
    assert.deepEqual(value.tasks[1].deps, ['#0', 'H1'])
    assert.match(value.tasks[2].problems[0], /itself/)
    assert.match(value.tasks[3].problems[0], /does not name a task of this plan/)
  })
})

describe('audit (section 7.6)', () => {
  const valid = (raw, options) => {
    const result = validateStructured('audit', raw, options)
    assert.equal(result.ok, true, result.problems.join('; '))
    return result.value
  }
  const invalid = (raw, pattern) => {
    const result = validateStructured('audit', raw)
    assert.equal(result.ok, false, `expected a shape problem for ${JSON.stringify(raw)}`)
    assert.ok(result.problems.some((problem) => pattern.test(problem)), `${result.problems.join('; ')} does not match ${pattern}`)
  }

  test('a full audit is returned in normalized form', () => {
    assert.deepEqual(valid(AUDIT), {
      verdict: 'escalate',
      findings: [{
        index: 0,
        severity: 'critical',
        claim: 'add is wrong',
        evidence: [
          { type: 'cmd', cmd: 'node check.mjs', expect: 'fail', valid: true, problems: [] },
          { type: 'file', path: 'src/add.mjs', valid: true, problems: [] },
        ],
        tasks: [],
      }],
      questions: ['is add correct?'],
    })
  })

  test('verdict is required; findings, evidence and questions may be absent', () => {
    assert.deepEqual(valid({ verdict: 'continue' }), { verdict: 'continue', findings: [], questions: [] })
    assert.deepEqual(valid({ verdict: 'replan', findings: [{ severity: 'minor', claim: 'c' }] }).findings[0].evidence, [])
    invalid({ findings: [], questions: [] }, /^verdict:/)
    invalid({ verdict: 'stop' }, /^verdict:/)
    invalid({ verdict: 'continue', findings: 'none' }, /^findings:/)
    invalid({ verdict: 'continue', questions: [{}] }, /^questions\[0\]/)
  })

  test('a finding needs severity and claim; an evidence item needs its type and that type\'s fields', () => {
    const finding = AUDIT.findings[0]
    invalid({ verdict: 'continue', findings: [{ ...finding, severity: 'blocker' }] }, /findings\[0\]\.severity/)
    invalid({ verdict: 'continue', findings: [{ claim: 'c', evidence: [] }] }, /findings\[0\]\.severity/)
    invalid({ verdict: 'continue', findings: [{ severity: 'major', evidence: [] }] }, /findings\[0\]\.claim/)
    invalid({ verdict: 'continue', findings: ['add is wrong'] }, /findings\[0\]: must be an object/)
    invalid({ verdict: 'continue', findings: [{ ...finding, evidence: 'see above' }] }, /evidence/)
    const withEvidence = (item) => ({ verdict: 'continue', findings: [{ ...finding, evidence: [item] }] })
    invalid(withEvidence({ type: 'url', url: 'https://example.invalid' }), /evidence\[0\]\.type/)
    invalid(withEvidence({ cmd: 'true', expect: 'pass' }), /evidence\[0\]\.type/)
    invalid(withEvidence({ type: 'cmd', expect: 'fail' }), /evidence\[0\]\.cmd/)
    invalid(withEvidence({ type: 'cmd', cmd: 'true' }), /evidence\[0\]\.expect/)
    invalid(withEvidence({ type: 'cmd', cmd: 'true', expect: 'undetermined' }), /evidence\[0\]\.expect/)
    invalid(withEvidence({ type: 'file' }), /evidence\[0\]\.path/)
    invalid(withEvidence('src/add.mjs'), /evidence\[0\]: must be an object/)
  })

  test('a file evidence path that breaks the path rule fails that evidence item only', () => {
    const dir = checkout()
    const value = valid({
      verdict: 'escalate',
      findings: [{
        severity: 'critical',
        claim: 'c',
        evidence: [
          { type: 'file', path: 'src/a.mjs' },
          { type: 'file', path: '../../etc/passwd' },
          { type: 'file', path: 'src/linked-file' },
          { type: 'file', path: '.git/config' },
          { type: 'cmd', cmd: 'cat ../../etc/passwd', expect: 'fail' },
        ],
      }],
    }, { checkout: dir })
    assert.deepEqual(value.findings[0].evidence.map((item) => item.valid), [true, false, false, false, true])
    assert.match(value.findings[0].evidence[1].problems[0], /"\.\."/)
    assert.match(value.findings[0].evidence[2].problems[0], /symbolic link/)
  })
})

describe('broken checks and test fixes (section 7.9)', () => {
  const PROBLEM = { claim: 'waitState never matches a list', files: ['tests/_util.ts'], evidence: [{ type: 'cmd', cmd: 'node probe.mjs', expect: 'fail' }] }

  test('sizing takes the verdict broken-check and checkProblems; only fail-expecting commands can confirm', () => {
    const checked = validateStructured('sizing', { verdict: 'broken-check', checkProblems: [{ ...PROBLEM, evidence: [...PROBLEM.evidence, { type: 'cmd', cmd: 'true', expect: 'pass' }, { type: 'file', path: 'tests/_util.ts' }] }] })
    assert.equal(checked.ok, true, checked.problems.join('; '))
    const [problem] = checked.value.checkProblems
    assert.deepEqual([problem.claim, problem.files, problem.evidence.map((item) => item.cmd)], [PROBLEM.claim, ['tests/_util.ts'], ['node probe.mjs']])
    assert.deepEqual(validateStructured('sizing', { verdict: 'fits' }).value.checkProblems, [])
    assert.equal(validateStructured('sizing', { verdict: 'fits', checkProblems: 'x' }).ok, false)
    assert.equal(validateStructured('sizing', { verdict: 'fits', checkProblems: [{ files: [] }] }).ok, false, 'a problem needs a claim')
  })

  test('a check problem file that breaks the path rule is left out and named', () => {
    const { value } = validateStructured('checkreview', { verdict: 'broken-check', checkProblems: [{ ...PROBLEM, files: ['tests/_util.ts', '../outside.ts', '/abs.ts'] }] })
    assert.deepEqual(value.checkProblems[0].files, ['tests/_util.ts'])
    assert.equal(value.checkProblems[0].problems.length, 2)
  })

  test('checkreview: verdict broken-check or check-ok', () => {
    assert.deepEqual(validateStructured('checkreview', { verdict: 'check-ok', reason: 'r' }).value, { verdict: 'check-ok', reason: 'r', checkProblems: [] })
    assert.equal(validateStructured('checkreview', { verdict: 'fits' }).ok, false)
  })

  test('testfix: a summary and a non-empty list of files; a bad path is skipped, not fatal', () => {
    const { value } = validateStructured('testfix', { summary: 's', files: ['tests/_util.ts', '../x', 'tests/_util.ts'] })
    assert.deepEqual(value.files, ['tests/_util.ts'])
    assert.deepEqual(value.skipped.map((skip) => skip.path), ['../x'])
    assert.equal(validateStructured('testfix', { summary: '', files: ['a'] }).ok, false)
    assert.equal(validateStructured('testfix', { summary: 's', files: [] }).ok, false)
    assert.equal(validateStructured('testfix', { summary: 's' }).ok, false)
  })

  test('testfix-review: pass or weakened, with findings', () => {
    assert.deepEqual(validateStructured('testfix-review', { verdict: 'weakened', findings: ['a timeout was raised'] }).value, { verdict: 'weakened', findings: ['a timeout was raised'] })
    assert.deepEqual(validateStructured('testfix-review', { verdict: 'pass' }).value.findings, [])
    assert.equal(validateStructured('testfix-review', { verdict: 'fail' }).ok, false)
  })

  test('each reads its own file', () => {
    const out = outDir()
    writeFileSync(join(out, 'checkreview.json'), JSON.stringify({ verdict: 'check-ok' }))
    writeFileSync(join(out, 'testfix.json'), JSON.stringify({ summary: 's', files: ['a.ts'] }))
    writeFileSync(join(out, 'testfix-review.json'), JSON.stringify({ verdict: 'pass' }))
    assert.equal(readStructured({ name: 'checkreview', outDir: out }).value.verdict, 'check-ok')
    assert.deepEqual(readStructured({ name: 'testfix', outDir: out }).value.files, ['a.ts'])
    assert.equal(readStructured({ name: 'testfix-review', outDir: out }).value.verdict, 'pass')
  })
})
