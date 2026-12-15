import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { EXIT, USAGE, main, parseArgs, runClones, runMaxLines, runReport } from '../../bin/health-check.mjs'
import { isRatchetError } from '../../src/errors.mjs'
import { matchAny } from '../../src/globs.mjs'
import {
  CLONE_CHECK_DEFAULTS, DEFAULT_EXCLUDE, KEYWORDS, MODES, countFileLines, countLines, duplicatedLinesByFile, findClones,
  measureFiles, normalizeLine, readNamedFiles, readSourceFiles, tokenize,
} from '../../src/health.mjs'

const BIN = fileURLToPath(new URL('../../bin/health-check.mjs', import.meta.url))

const created = []
/** A fresh directory whose name contains a space, as paths on real machines do. */
function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet health ')))
  created.push(dir)
  return dir
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

// git commands started below (by the tests and by the module) must not see this machine's git settings.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.XDG_CONFIG_HOME = tmp()

/** Write files below a directory: `{ 'relative/path': string | Buffer }`. */
function writeTree(dir, tree) {
  for (const [path, content] of Object.entries(tree)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
}

function git(dir, ...args) {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
}

function insideGitWorkTree(dir) {
  const result = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dir, encoding: 'utf8' })
  return result.status === 0 && result.stdout.trim() === 'true'
}

/**
 * A source line that differs from every other `line(i)` (i below 1024) in all three modes: the sequence
 * of operators spells `i` in binary, so even the shape is unique. Every line names `name` and `number`.
 */
function line(i, { name = 'z', number = 1 } = {}) {
  const operators = [...i.toString(2).padStart(10, '0')].map((bit) => (bit === '1' ? 'p + ' : 'q * (r) - ')).join('')
  return `let r = ${operators}${name} + ${number};`
}
const lines = (from, count, options) => Array.from({ length: count }, (_, k) => line(from + k, options))
const file = (path, ...parts) => ({ path, text: `${parts.flat().join('\n')}\n` })
const sha1 = (text) => createHash('sha1').update(text).digest('hex')
const places = (cluster) => cluster.occurrences.map(({ path, startLine, endLine }) => `${path}:${startLine}-${endLine}`)
const total = (counts) => [...counts.values()].reduce((sum, n) => sum + n, 0)

/** A small deterministic random source: `rand(n)` is an integer from 0 to n - 1. */
function prng(seed) {
  let state = seed >>> 0
  return (n) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 4294967296) * n)
  }
}

/** Check everything the result of findClones promises that can be checked from the outside. */
function assertWellFormed(files, clusters, { mode = 'mild', minLines = 8 } = {}) {
  const rows = new Map(files.map((entry) => [entry.path, entry.text.split('\n')]))
  let previous = null
  for (const cluster of clusters) {
    assert.ok(cluster.occurrences.length >= 2, 'at least two occurrences')
    assert.ok(cluster.lines >= minLines, 'at least minLines lines')
    assert.equal(cluster.duplicatedLines, cluster.lines * (cluster.occurrences.length - 1))
    const contents = cluster.occurrences.map(({ path, startLine, endLine }) => rows.get(path).slice(startLine - 1, endLine)
      .map((text) => normalizeLine(text, mode)).filter((key) => key !== ''))
    for (const content of contents) assert.deepEqual(content, contents[0], 'every occurrence has the same normalized lines')
    assert.equal(contents[0].length, cluster.lines)
    assert.equal(cluster.id, sha1(contents[0].join('\n')).slice(0, 12))
    assert.equal(cluster.tokens, tokenize(contents[0].join('\n')).length)
    for (let i = 1; i < cluster.occurrences.length; i += 1) {
      const a = cluster.occurrences[i - 1]
      const b = cluster.occurrences[i]
      assert.ok(a.path < b.path || (a.path === b.path && a.endLine < b.startLine), `sorted and not overlapping: ${places(cluster)}`)
    }
    if (previous !== null) {
      const ordered = previous.duplicatedLines > cluster.duplicatedLines
        || (previous.duplicatedLines === cluster.duplicatedLines && previous.id <= cluster.id)
      assert.ok(ordered, 'most duplicated lines first, then by id')
    }
    previous = cluster
  }
}

// ---------------------------------------------------------------------------------------------- tokenize

test('tokenize splits identifiers, numbers and punctuation and drops whitespace', () => {
  assert.deepEqual(tokenize('foo_1 = bar2(0x1F, 1.5, 1_000) + x.y;'),
    ['foo_1', '=', 'bar2', '(', '0x1F', ',', '1.5', ',', '1_000', ')', '+', 'x', '.', 'y', ';'])
  assert.deepEqual(tokenize('a->b != c<<2'), ['a', '-', '>', 'b', '!', '=', 'c', '<', '<', '2'])
  assert.deepEqual(tokenize('for i in 1..20:'), ['for', 'i', 'in', '1', '.', '.', '20', ':'])
  assert.deepEqual(tokenize('v1.2.3 _x $y @z #1 10px'), ['v1', '.', '2.3', '_x', '$', 'y', '@', 'z', '#', '1', '10px'])
  assert.deepEqual(tokenize(''), [])
  assert.deepEqual(tokenize(' \t\r\n '), [])
  const nbsp = String.fromCharCode(0xa0)
  const bom = String.fromCharCode(0xfeff)
  assert.deepEqual(tokenize(`${bom} \t a \r\n b${nbsp}c`), ['a', 'b', 'c'])
  assert.throws(() => tokenize(null), TypeError)
})

test('tokenize makes every other character a token of its own, a surrogate pair together', () => {
  const eAcute = String.fromCharCode(0xe9)
  const face = String.fromCodePoint(0x1f600)
  assert.deepEqual(tokenize(`caf${eAcute} ${face}${face}{}`), ['caf', eAcute, face, face, '{', '}'])
})

test('tokenize keeps a quoted string whole, with backslash escapes', () => {
  assert.deepEqual(tokenize(String.raw`print('it\'s', "say \"hi\" \\", x)`),
    ['print', '(', String.raw`'it\'s'`, ',', String.raw`"say \"hi\" \\"`, ',', 'x', ')'])
  assert.deepEqual(tokenize('t = `a ${b}  c` + 1'), ['t', '=', '`a ${b}  c`', '+', '1'])
  assert.deepEqual(tokenize('"" \'\' ``'), ['""', "''", '``'])
  assert.deepEqual(tokenize('a = "x y" + \'p "q" r\''), ['a', '=', '"x y"', '+', '\'p "q" r\''])
})

test('tokenize ends a string without a closing quote at the end of its line', () => {
  assert.deepEqual(tokenize('x = "abc\ny = 2'), ['x', '=', '"abc', 'y', '=', '2'])
  assert.deepEqual(tokenize("it's not closed\nnext"), ['it', "'s not closed", 'next'])
  assert.deepEqual(tokenize('"a\r\nb'), ['"a', 'b'])
  assert.deepEqual(tokenize('"abc\\\nnext'), ['"abc\\', 'next'], 'a backslash does not take the line break with it')
  assert.deepEqual(tokenize('"abc\\'), ['"abc\\'])
  assert.deepEqual(tokenize('`open'), ['`open'])
})

// ----------------------------------------------------------------------------------------- normalizeLine

test('normalizeLine exact: tokens joined by one space', () => {
  assert.equal(normalizeLine('  foo ( bar,12 , "a  b" )\t', 'exact'), 'foo ( bar , 12 , "a  b" )')
  assert.equal(normalizeLine('x=1', 'exact'), normalizeLine('\t x  =  1 ', 'exact'))
  assert.notEqual(normalizeLine('x = 1', 'exact'), normalizeLine('x = 2', 'exact'))
  assert.notEqual(normalizeLine('x = "a"', 'exact'), normalizeLine('x = "b"', 'exact'))
})

test('normalizeLine mild: numbers become 0 and strings become ""', () => {
  assert.equal(normalizeLine('total = price * 1.2 + fee("vat", 0x10) - \'x\'', 'mild'), 'total = price * 0 + fee ( "" , 0 ) - ""')
  assert.equal(normalizeLine('x = 1', 'mild'), normalizeLine('x = 22', 'mild'))
  assert.equal(normalizeLine('say("a")', 'mild'), normalizeLine('say(`something else`)', 'mild'))
  assert.notEqual(normalizeLine('x = 1', 'mild'), normalizeLine('y = 1', 'mild'))
})

test('normalizeLine shape: identifiers become _ except the keywords', () => {
  assert.equal(normalizeLine('if total > limit: return compute(total, 3, "x")', 'shape'), 'if _ > _ : return _ ( _ , 0 , "" )')
  assert.equal(normalizeLine('var speed = 10', 'shape'), normalizeLine('var gravity = 980', 'shape'))
  assert.notEqual(normalizeLine('var speed = 10', 'shape'), normalizeLine('const speed = 10', 'shape'))
  for (const word of KEYWORDS) assert.equal(normalizeLine(word, 'shape'), word)
  assert.equal(normalizeLine('Return', 'shape'), '_', 'keywords are case-sensitive')
})

test('normalizeLine gives "" for a line without tokens and refuses an unknown mode', () => {
  for (const mode of MODES) {
    assert.equal(normalizeLine('', mode), '')
    assert.equal(normalizeLine('  \t ', mode), '')
  }
  assert.deepEqual([...MODES], ['exact', 'mild', 'shape'])
  assert.throws(() => normalizeLine('x', 'fuzzy'), (error) => isRatchetError(error, 'E_USAGE'))
  assert.throws(() => normalizeLine('x'), (error) => isRatchetError(error, 'E_USAGE'))
})

test('KEYWORDS is the fixed set of common control and declaration words', () => {
  const expected = [
    'if', 'else', 'elif', 'for', 'while', 'return', 'func', 'function', 'def', 'class', 'var', 'let', 'const', 'import',
    'from', 'extends', 'match', 'case', 'switch', 'break', 'continue', 'try', 'catch', 'except', 'finally', 'throw',
    'raise', 'new', 'await', 'async', 'yield', 'in', 'not', 'and', 'or', 'true', 'false', 'null', 'None', 'nil', 'self',
    'this', 'pass', 'static', 'public', 'private', 'struct', 'enum', 'fn', 'pub', 'use', 'package', 'signal', 'export',
    'void', 'int', 'float', 'bool', 'string', 'String',
  ]
  assert.ok(KEYWORDS instanceof Set)
  assert.deepEqual([...KEYWORDS].sort(), expected.sort())
})

// -------------------------------------------------------------------------------------------- findClones

test('findClones finds a block copied between two files', () => {
  const block = lines(100, 20)
  const files = [file('a.js', lines(0, 5), block, lines(10, 5)), file('b.js', lines(20, 3), block, lines(30, 9))]
  const clusters = findClones(files)
  assert.deepEqual(clusters, [{
    id: sha1(block.map((text) => normalizeLine(text, 'mild')).join('\n')).slice(0, 12),
    lines: 20,
    tokens: tokenize(block.join('\n')).length,
    occurrences: [{ path: 'a.js', startLine: 6, endLine: 25 }, { path: 'b.js', startLine: 4, endLine: 23 }],
    duplicatedLines: 20,
  }])
  assert.match(clusters[0].id, /^[0-9a-f]{12}$/)
  assertWellFormed(files, clusters)
})

test('findClones finds a block copied within one file, as occurrences that do not overlap', () => {
  const block = lines(100, 12)
  const files = [file('a.js', lines(0, 4), block, lines(10, 6), block, lines(20, 2))]
  const clusters = findClones(files)
  assert.equal(clusters.length, 1)
  assert.deepEqual(clusters[0].occurrences, [{ path: 'a.js', startLine: 5, endLine: 16 }, { path: 'a.js', startLine: 23, endLine: 34 }])
  assert.equal(clusters[0].lines, 12)
  assert.equal(clusters[0].duplicatedLines, 12)
  assertWellFormed(files, clusters)
})

test('findClones reports a long copy once, at its full length', () => {
  const block = lines(100, 20)
  const files = [file('a.js', lines(0, 5), block, lines(10, 5)), file('b.js', lines(20, 5), block, lines(30, 5))]
  for (const minLines of [1, 8, 13, 20]) {
    const clusters = findClones(files, { minLines })
    assert.equal(clusters.length, 1, `minLines ${minLines}: one cluster, not one per window`)
    assert.equal(clusters[0].lines, 20)
  }
  assert.deepEqual(findClones(files, { minLines: 21 }), [])
  const whole = [file('a.js', block), file('b.js', block)]
  assert.deepEqual(places(findClones(whole)[0]), ['a.js:1-20', 'b.js:1-20'], 'a copy may be the whole file')
})

test('findClones ignores blank lines and whitespace differences', () => {
  const block = lines(100, 20)
  const spaced = block.flatMap((text, i) => (i % 4 === 3 ? [`\t  ${text.replaceAll(' ', '   ')}  `, '', '   '] : [`    ${text}`]))
  const files = [file('a.js', lines(0, 5), block, lines(10, 5)), file('b.js', lines(20, 5), '', spaced, lines(30, 5))]
  for (const mode of MODES) {
    const clusters = findClones(files, { mode })
    assert.equal(clusters.length, 1, mode)
    assert.equal(clusters[0].lines, 20, 'blank lines are not counted')
    assert.deepEqual(clusters[0].occurrences, [
      { path: 'a.js', startLine: 6, endLine: 25 },
      { path: 'b.js', startLine: 7, endLine: 34 },
    ], 'the span is in original lines, blank lines inside it included')
    assertWellFormed(files, clusters, { mode })
  }
})

test('a copy with a renamed variable is found in shape mode only', () => {
  const files = [
    file('a.js', lines(0, 5), lines(100, 20, { name: 'total' }), lines(10, 5)),
    file('b.js', lines(20, 5), lines(100, 20, { name: 'sum' }), lines(30, 5)),
  ]
  assert.deepEqual(findClones(files, { mode: 'exact' }), [])
  assert.deepEqual(findClones(files, { mode: 'mild' }), [])
  const clusters = findClones(files, { mode: 'shape' })
  assert.equal(clusters.length, 1)
  assert.equal(clusters[0].lines, 20)
  assert.deepEqual(places(clusters[0]), ['a.js:6-25', 'b.js:6-25'])
  assertWellFormed(files, clusters, { mode: 'shape' })
})

test('a copy with a changed number is found in mild mode and not in exact mode', () => {
  const files = [
    file('a.js', lines(0, 5), lines(100, 20, { number: 7 }), lines(10, 5)),
    file('b.js', lines(20, 5), lines(100, 20, { number: 8 }), lines(30, 5)),
  ]
  assert.deepEqual(findClones(files, { mode: 'exact' }), [])
  for (const mode of ['mild', 'shape']) {
    const clusters = findClones(files, { mode })
    assert.equal(clusters.length, 1, mode)
    assert.equal(clusters[0].lines, 20)
  }
})

test('three copies form one cluster', () => {
  const block = lines(100, 15)
  const files = [
    file('a.js', lines(0, 5), block, lines(10, 5)),
    file('b.js', lines(20, 5), block, lines(30, 5)),
    file('c.js', block, lines(40, 5)),
  ]
  const clusters = findClones(files)
  assert.equal(clusters.length, 1)
  assert.deepEqual(places(clusters[0]), ['a.js:6-20', 'b.js:6-20', 'c.js:1-15'])
  assert.equal(clusters[0].duplicatedLines, 15 * 2)
  assertWellFormed(files, clusters)
})

test('a part of a copied block that is copied to one more place is a cluster of its own', () => {
  const block = lines(100, 20)
  const files = [
    file('a.js', lines(0, 5), block, lines(10, 5)),
    file('b.js', lines(20, 5), block, lines(30, 5)),
    file('c.js', lines(40, 5), block.slice(0, 10), lines(50, 5)),
  ]
  const clusters = findClones(files)
  assert.deepEqual(clusters.map((cluster) => [cluster.lines, ...places(cluster)]).sort(), [
    [10, 'a.js:6-15', 'b.js:6-15', 'c.js:6-15'],
    [20, 'a.js:6-25', 'b.js:6-25'],
  ])
  assert.deepEqual([...duplicatedLinesByFile(clusters)], [['a.js', 20], ['b.js', 20], ['c.js', 10]], 'a line in two clusters counts once')
  assertWellFormed(files, clusters)
})

test('blocks below minTokens or minLines are not reported', () => {
  const closers = ['}', '})', '];', 'end', '}', 'else', '{', '}', ')', '}', '];', 'fi']
  const short = [file('a.js', lines(0, 5), closers, lines(10, 5)), file('b.js', lines(20, 5), closers, lines(30, 5))]
  assert.deepEqual(findClones(short), [], 'twelve lines of closing brackets have far fewer than 60 tokens')
  const lowered = findClones(short, { minTokens: 0 })
  assert.equal(lowered.length, 1)
  assert.equal(lowered[0].lines, 12)
  assert.equal(lowered[0].tokens, tokenize(closers.join('\n')).length)
  assert.deepEqual(findClones(short, { minTokens: lowered[0].tokens }).length, 1)
  assert.deepEqual(findClones(short, { minTokens: lowered[0].tokens + 1 }), [])

  const seven = lines(100, 7)
  const few = [file('a.js', lines(0, 5), seven, lines(10, 5)), file('b.js', lines(20, 5), seven, lines(30, 5))]
  assert.deepEqual(findClones(few), [], 'seven lines are fewer than the default eight')
  assert.equal(findClones(few, { minLines: 7 }).length, 1)
})

test('findClones gives the same result for any order of the files', () => {
  const one = lines(100, 20)
  const two = lines(200, 12)
  const files = [
    file('a.js', lines(0, 5), one, lines(10, 5), two),
    file('b.js', two, lines(20, 5), one, lines(30, 5)),
    file('c.js', lines(40, 5), one.slice(4, 16), lines(50, 5), two, two),
    file('d/e.js', one, lines(60, 3)),
    file('d.js', lines(70, 30)),
  ]
  const expected = findClones(files, { mode: 'shape', minLines: 6, minTokens: 40 })
  assert.ok(expected.length >= 3)
  assertWellFormed(files, expected, { mode: 'shape', minLines: 6 })
  const rand = prng(7)
  for (let round = 0; round < 6; round += 1) {
    const shuffled = files.map((entry) => ({ key: rand(1000), entry })).sort((a, b) => a.key - b.key).map((item) => item.entry)
    assert.deepEqual(findClones(shuffled, { mode: 'shape', minLines: 6, minTokens: 40 }), expected)
  }
  assert.deepEqual(findClones([...files].reverse(), { mode: 'shape', minLines: 6, minTokens: 40 }), expected)
})

test('a block repeated back to back is one cluster of its unit, never overlapping occurrences', () => {
  const unit = lines(100, 8)
  const repeated = [file('a.js', lines(0, 3), unit, unit, unit, unit, unit, lines(10, 3))]
  const clusters = findClones(repeated)
  assert.equal(clusters.length, 1)
  assert.equal(clusters[0].lines, 8)
  assert.deepEqual(places(clusters[0]), ['a.js:4-11', 'a.js:12-19', 'a.js:20-27', 'a.js:28-35', 'a.js:36-43'])
  assertWellFormed(repeated, clusters)

  const identical = [file('table.js', Array.from({ length: 30 }, () => line(7)))]
  const rows = findClones(identical, { minLines: 6, minTokens: 40 })
  assert.equal(rows.length, 1)
  assert.deepEqual(places(rows[0]), ['table.js:1-6', 'table.js:7-12', 'table.js:13-18', 'table.js:19-24', 'table.js:25-30'])
  assertWellFormed(identical, rows, { minLines: 6 })
})

test('a copy that contains a back-to-back repetition is still found whole', () => {
  const unit = lines(100, 8)
  const tail = lines(200, 12)
  const same = [file('a.js', unit, unit, unit, tail), file('b.js', unit, unit, unit, tail)]
  const whole = findClones(same)
  assert.deepEqual(whole.map((cluster) => [cluster.lines, cluster.occurrences.length]), [[8, 6], [36, 2]])
  assert.deepEqual([...duplicatedLinesByFile(whole)], [['a.js', 36], ['b.js', 36]])
  assertWellFormed(same, whole)

  const shorter = [file('a.js', unit, unit, unit, tail), file('b.js', unit, unit, tail)]
  const aligned = findClones(shorter)
  assert.deepEqual(aligned.map((cluster) => [cluster.lines, ...places(cluster)]), [
    [8, 'a.js:1-8', 'a.js:9-16', 'a.js:17-24', 'b.js:1-8', 'b.js:9-16'],
    [28, 'a.js:9-36', 'b.js:1-28'],
  ])
  assert.deepEqual([...duplicatedLinesByFile(aligned)], [['a.js', 36], ['b.js', 28]], 'the lines after the repetition are covered')
  assertWellFormed(shorter, aligned)
})

test('a copy that follows runs of identical lines of different lengths is found', () => {
  const same = (count) => Array.from({ length: count }, () => line(7))
  const tail = lines(200, 30)
  for (const [inA, inB] of [[9, 7], [7, 9], [8, 8], [6, 20], [25, 6], [13, 14]]) {
    const files = [file('a.js', lines(0, 3), same(inA), tail, lines(10, 3)), file('b.js', lines(20, 5), same(inB), tail, lines(30, 3))]
    const options = { minLines: 6, minTokens: 40 }
    const clusters = findClones(files, options)
    const shared = Math.min(inA, inB)
    const longest = clusters.find((cluster) => cluster.lines === shared + 30)
    assert.ok(longest, `${inA} and ${inB} identical lines: the block of ${shared} of them and the 30 lines after is found`)
    assert.deepEqual(places(longest), [`a.js:${4 + inA - shared}-${3 + inA + 30}`, `b.js:${6 + inB - shared}-${5 + inB + 30}`])
    const counts = duplicatedLinesByFile(clusters)
    assert.ok(counts.get('a.js') >= shared + 30 && counts.get('b.js') >= shared + 30)
    assertWellFormed(files, clusters, options)
    assert.deepEqual(findClones([...files].reverse(), options), clusters)
  }

  const pair = (text) => [`${text} // first`, `${text} // second half`]
  const units = (count) => Array.from({ length: count }, () => pair(line(9))).flat()
  const alternating = [file('a.js', lines(0, 3), units(8), tail), file('b.js', lines(20, 5), units(5), tail)]
  const found = findClones(alternating, { minLines: 6, minTokens: 40 })
  assert.ok(found.some((cluster) => cluster.lines === 10 + 30 && places(cluster).join(' ') === 'a.js:10-49 b.js:6-45'), 'a period of two lines')
  assertWellFormed(alternating, found, { minLines: 6 })
})

/** Maximal repeated blocks straight from the definition, by comparing every pair of lines. */
function referenceClones(files, minLines) {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : 1))
  const rows = sorted.map((entry) => entry.text.split('\n'))
  const same = (f, i, g, j) => i >= 0 && j >= 0 && i < rows[f].length && j < rows[g].length && rows[f][i] === rows[g][j]
  const blocks = new Set()
  for (let f = 0; f < rows.length; f += 1) {
    for (let i = 0; i < rows[f].length; i += 1) {
      for (let g = f; g < rows.length; g += 1) {
        for (let j = g === f ? i + 1 : 0; j < rows[g].length; j += 1) {
          if (same(f, i - 1, g, j - 1)) continue
          let length = 0
          while (same(f, i + length, g, j + length)) length += 1
          if (length >= minLines) blocks.add(rows[f].slice(i, i + length).join('\n'))
        }
      }
    }
  }
  const found = []
  for (const block of blocks) {
    const length = block.split('\n').length
    const at = []
    rows.forEach((fileRows, f) => {
      for (let i = 0; i + length <= fileRows.length; i += 1) {
        if (fileRows.slice(i, i + length).join('\n') === block) at.push(`${sorted[f].path}:${i + 1}-${i + length}`)
      }
    })
    found.push(`${length} ${at.join(' ')}`)
  }
  return found.sort()
}

test('findClones agrees with the definition on random files made of shared pieces', () => {
  const rand = prng(20261119)
  let found = 0
  for (let round = 0; round < 42; round += 1) {
    let unique = 0
    const files = []
    for (let f = 0; f < 4; f += 1) {
      const rows = []
      const pieces = 2 + rand(6)
      for (let p = 0; p < pieces; p += 1) {
        // A piece of the shared text, then at least one line found nowhere else.
        const from = rand(50)
        const length = 1 + rand(14)
        for (let k = from; k < Math.min(60, from + length); k += 1) rows.push(`shared_${k} ( )`)
        for (let k = 0; k <= rand(3); k += 1) rows.push(`only_${unique += 1} ( )`)
      }
      files.push({ path: `f${f}.txt`, text: rows.join('\n') })
    }
    const minLines = 1 + (round % 7)
    const clusters = findClones(files, { mode: 'exact', minLines, minTokens: 0 })
    const got = clusters.map((cluster) => `${cluster.lines} ${places(cluster).join(' ')}`).sort()
    assert.deepEqual(got, referenceClones(files, minLines), `round ${round}`)
    assertWellFormed(files, clusters, { mode: 'exact', minLines })
    found += clusters.length
  }
  assert.ok(found > 100, `the random files share a lot; saw ${found} clusters`)
})

test('findClones keeps its promises on highly repetitive random text', () => {
  const rand = prng(99)
  let seen = 0
  for (let round = 0; round < 60; round += 1) {
    const symbols = 1 + rand(3)
    const files = []
    for (let f = 0; f < 3; f += 1) {
      const rows = Array.from({ length: 20 + rand(60) }, () => (rand(12) === 0 ? '' : `s${rand(symbols)} ( x , y )`))
      files.push({ path: `r${f}.txt`, text: rows.join('\n') })
    }
    const options = { mode: 'exact', minLines: 2 + rand(4), minTokens: 0 }
    const clusters = findClones(files, options)
    seen += clusters.length
    assertWellFormed(files, clusters, options)
    assert.deepEqual(findClones([...files].reverse(), options), clusters)
    const counts = duplicatedLinesByFile(clusters)
    for (const entry of files) assert.ok((counts.get(entry.path) ?? 0) <= countLines(entry.text))
  }
  assert.ok(seen > 200, `such text repeats a lot; saw ${seen} clusters`)
})

test('findClones refuses unusable options and files', () => {
  const usage = (error) => isRatchetError(error, 'E_USAGE')
  assert.throws(() => findClones([], { mode: 'fuzzy' }), usage)
  assert.throws(() => findClones([], { minLines: 0 }), usage)
  assert.throws(() => findClones([], { minLines: 2.5 }), usage)
  assert.throws(() => findClones([], { minTokens: -1 }), usage)
  assert.throws(() => findClones([{ path: 'a.js' }]), TypeError)
  assert.deepEqual(findClones([]), [])
  assert.deepEqual(findClones([{ path: 'a.js', text: '' }, { path: 'b.js', text: '\n\n' }]), [])
})

// --------------------------------------------------------------------- duplicatedLinesByFile, countLines

test('duplicatedLinesByFile counts each line once, whatever covers it', () => {
  const clusters = [
    { occurrences: [{ path: 'b.js', startLine: 1, endLine: 10 }, { path: 'a.js', startLine: 1, endLine: 10 }] },
    { occurrences: [{ path: 'a.js', startLine: 5, endLine: 14 }, { path: 'a.js', startLine: 30, endLine: 39 }, { path: 'c.js', startLine: 2, endLine: 11 }] },
    { occurrences: [{ path: 'a.js', startLine: 6, endLine: 8 }, { path: 'a.js', startLine: 40, endLine: 42 }] },
  ]
  const counts = duplicatedLinesByFile(clusters)
  assert.ok(counts instanceof Map)
  assert.deepEqual([...counts], [['a.js', 14 + 13], ['b.js', 10], ['c.js', 10]])
  assert.deepEqual([...duplicatedLinesByFile([])], [])
})

test('countLines: a final line break does not start a line, and every kind of line break counts', () => {
  assert.equal(countLines(''), 0)
  assert.equal(countLines('a'), 1)
  assert.equal(countLines('a\n'), 1)
  assert.equal(countLines('a\nb'), 2)
  assert.equal(countLines('a\nb\n'), 2)
  assert.equal(countLines('\n'), 1)
  assert.equal(countLines('\n\n'), 2)
  assert.equal(countLines('a\r\nb\r\n'), 2)
  assert.equal(countLines('a\rb\rc'), 3, 'a lone carriage return ends a line')
  assert.equal(countLines(['a', 'b', 'c'].join(String.fromCharCode(0x2028))), 3)
  assert.equal(countLines(['a', 'b'].join(String.fromCharCode(0x2029))), 2)
})

// ------------------------------------------------------------------------------------------ measureFiles

test('measureFiles reports sizes, duplicated lines, totals and oversize files', () => {
  const block = lines(100, 20)
  const files = [
    file('z.js', lines(0, 5), block, lines(10, 5)),
    file('big.js', lines(300, 450)),
    { path: 'empty.js', text: '' },
    file('a.js', lines(20, 5), '', block, lines(30, 5)),
    file('bigger.js', lines(300, 600)),
    { path: 'edge.js', text: lines(300, 400).join('\n') },
  ]
  const measured = measureFiles(files)
  assert.deepEqual(measured.files, [
    { path: 'a.js', lines: 31, duplicatedLines: 20 },
    { path: 'big.js', lines: 450, duplicatedLines: 450 },
    { path: 'bigger.js', lines: 600, duplicatedLines: 450 },
    { path: 'edge.js', lines: 400, duplicatedLines: 400 },
    { path: 'empty.js', lines: 0, duplicatedLines: 0 },
    { path: 'z.js', lines: 30, duplicatedLines: 20 },
  ])
  assert.deepEqual(measured.totals, { files: 6, lines: 1511, duplicatedLines: 1340 })
  assert.deepEqual(measured.oversize, [{ path: 'bigger.js', lines: 600 }, { path: 'big.js', lines: 450 }], 'more than 400 lines, largest first')
  assert.deepEqual(measured.clones, findClones(files))
  assert.deepEqual(Object.keys(measured), ['files', 'totals', 'oversize', 'clones'])

  const strict = measureFiles(files, { maxFileLines: 30, mode: 'exact', minLines: 21, minTokens: 0 })
  assert.deepEqual(strict.oversize.map((entry) => entry.path), ['bigger.js', 'big.js', 'edge.js', 'a.js'])
  assert.deepEqual(strict.clones, findClones(files, { mode: 'exact', minLines: 21, minTokens: 0 }))
  assert.equal(strict.files.find((entry) => entry.path === 'a.js').duplicatedLines, 0, 'the 20-line copy is below minLines 21')
  assert.throws(() => measureFiles(files, { maxFileLines: -1 }), (error) => isRatchetError(error, 'E_USAGE'))
})

// --------------------------------------------------------------------------------------- DEFAULT_EXCLUDE

test('DEFAULT_EXCLUDE leaves out non-source files at the top level and below it', () => {
  assert.ok(Object.isFrozen(DEFAULT_EXCLUDE))
  assert.equal(matchAny(['**/package-lock.json'], 'package-lock.json'), false, 'the dialect: "**/x" does not match a top-level x')
  assert.equal(matchAny(['**/node_modules/**'], 'node_modules/a/b.js'), false)
  const brief = [
    '**/package-lock.json', '**/yarn.lock', '**/pnpm-lock.yaml', '**/Cargo.lock', '**/*.lock', '**/*.min.js', '**/*.min.css',
    '**/*.map', '**/node_modules/**', '**/dist/**', '**/build/**', '**/vendor/**', '**/.godot/**', '**/*.svg', '**/*.csv',
    '**/*.json', '**/*.tscn', '**/*.tres', '**/*.import', '**/*.uid', '**/*.md', '**/*.txt',
  ]
  for (const glob of brief) {
    assert.ok(DEFAULT_EXCLUDE.includes(glob), glob)
    assert.ok(DEFAULT_EXCLUDE.includes(glob.slice(3)), `${glob} also needs its top-level form`)
  }
  const excluded = [
    'package-lock.json', 'web/package-lock.json', 'yarn.lock', 'a/b/yarn.lock', 'pnpm-lock.yaml', 'x/pnpm-lock.yaml',
    'Cargo.lock', 'crates/core/Cargo.lock', 'poetry.lock', 'tools/gem.lock', 'app.min.js', 'static/js/app.min.js',
    'site.min.css', 'css/site.min.css', 'bundle.js.map', 'out/bundle.js.map', 'node_modules/a/index.js',
    'web/node_modules/a/index.js', 'dist/main.js', 'pkg/dist/a/main.js', 'build/x.o', 'a/build/x.o', 'vendor/lib/a.c',
    'third/vendor/a.c', '.godot/imported/a.gd', 'game/.godot/a.gd', 'icon.svg', 'art/icon.svg', 'data.csv', 'd/data.csv',
    'config.json', 'conf/app.json', 'level.tscn', 'scenes/level.tscn', 'theme.tres', 'ui/theme.tres', 'icon.png.import',
    'art/icon.png.import', 'player.gd.uid', 'src/player.gd.uid', 'README.md', 'docs/guide.md', 'notes.txt', 'docs/notes.txt',
  ]
  for (const path of excluded) assert.equal(matchAny(DEFAULT_EXCLUDE, path), true, `${path} should be excluded`)
  const kept = [
    'main.js', 'src/main.js', 'player.gd', 'src/player.gd', 'a/b/c.py', 'lib.rs', 'cmd/tool/main.go', 'style.css',
    'distribution/main.js', 'builder.js', 'src/builders/x.ts', 'vendored.js', 'lockfile.js', 'json.js', 'src/md.c',
    'node_modules.js', 'Makefile', '.gitignore',
  ]
  for (const path of kept) assert.equal(matchAny(DEFAULT_EXCLUDE, path), false, `${path} should be kept`)
})

// --------------------------------------------------------------------------------------- readSourceFiles

test('readSourceFiles in a git repository lists what git lists and reads only source text', () => {
  const dir = tmp()
  git(dir, 'init', '-q')
  writeTree(dir, {
    '.gitignore': 'ignored/\n*.log\n',
    'src/a.js': 'const a = 1\n',
    'src/b.py': 'b = 2\n',
    'src/my file.js': 'spaced\n',
    'ignored/x.js': 'never read\n',
    'debug.log': 'never read\n',
    'image.bin': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x0a]),
    'late-nul.txt': Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0x00, 0x0a])]),
    'bad-utf8.js': Buffer.from([0x61, 0xff, 0x62, 0x0a]),
    'gone.js': 'deleted after being added\n',
    'package-lock.json': '{}\n',
    'sub/package-lock.json': '{}\n',
    'node_modules/m/index.js': 'module\n',
    'docs/readme.md': '# doc\n',
  })
  symlinkSync(join(dir, 'src', 'a.js'), join(dir, 'link.js'))
  symlinkSync(join(dir, 'src'), join(dir, 'linkdir'))
  git(dir, 'add', 'gone.js', 'src/a.js')
  rmSync(join(dir, 'gone.js'))

  const all = readSourceFiles(dir)
  assert.deepEqual(all.map((entry) => entry.path), [
    '.gitignore', 'bad-utf8.js', 'docs/readme.md', 'late-nul.txt', 'node_modules/m/index.js', 'package-lock.json',
    'src/a.js', 'src/b.py', 'src/my file.js', 'sub/package-lock.json',
  ], 'ignored, binary, linked and missing files are left out; tracked and untracked files are both listed')
  const text = Object.fromEntries(all.map((entry) => [entry.path, entry.text]))
  assert.equal(text['src/a.js'], 'const a = 1\n')
  assert.equal(text['src/my file.js'], 'spaced\n')
  assert.equal(text['bad-utf8.js'], `a${String.fromCharCode(0xfffd)}b\n`, 'invalid UTF-8 is replaced, not refused')
  assert.equal(text['late-nul.txt'].length, 9002, 'a NUL byte after the first 8,192 bytes does not make a file binary')

  assert.deepEqual(readSourceFiles(dir, { exclude: DEFAULT_EXCLUDE }).map((entry) => entry.path),
    ['.gitignore', 'bad-utf8.js', 'src/a.js', 'src/b.py', 'src/my file.js'])
  assert.deepEqual(readSourceFiles(dir, { include: ['src/**'], exclude: ['**/*.py'] }).map((entry) => entry.path),
    ['src/a.js', 'src/my file.js'])
  assert.deepEqual(readSourceFiles(dir, { include: ['src/a.js', '*.js'] }).map((entry) => entry.path), ['bad-utf8.js', 'src/a.js'])
  assert.deepEqual(readSourceFiles(dir, { include: [] }), [])
  assert.deepEqual(readSourceFiles(join(dir, 'src')).map((entry) => entry.path), ['a.js', 'b.py', 'my file.js'],
    'paths are relative to the directory asked about')
  assert.deepEqual(readSourceFiles(join(dir, 'ignored')), [{ path: 'x.js', text: 'never read\n' }],
    'a directory the repository around it ignores is walked: git lists nothing there, which is no answer')

  assert.deepEqual(readSourceFiles(dir, { include: ['src/**'], maxFileBytes: 7 }).map((entry) => entry.path), ['src/b.py', 'src/my file.js'],
    'a file of exactly maxFileBytes is read, a larger one is not')
  assert.throws(() => readSourceFiles(dir, { include: ['/abs/**'] }), (error) => isRatchetError(error, 'E_USAGE'))
  assert.throws(() => readSourceFiles(dir, { exclude: ['a//b'] }), (error) => isRatchetError(error, 'E_USAGE'))

  const named = readNamedFiles(dir, ['src', 'ignored/x.js', '*.json', 'link.js', 'ignored'])
  assert.deepEqual(named.files.map((entry) => entry.path), ['ignored/x.js', 'src/a.js', 'src/b.py', 'src/my file.js'],
    'a file named literally is read although git ignores it; a directory or wildcard only gives what git lists')
  assert.deepEqual(named.unmatched, ['*.json', 'link.js'], 'excluded by default, and a link that is never followed')

  const report = runReport({ json: true, paths: [] }, dir)
  assert.deepEqual(JSON.parse(report.lines.join('\n')).files.map((entry) => entry.path),
    ['.gitignore', 'bad-utf8.js', 'src/a.js', 'src/b.py', 'src/my file.js'], 'the report of a checkout uses the same listing and the default excludes')
})

test('readSourceFiles outside git walks the directory, skipping .git and node_modules', (t) => {
  const dir = tmp()
  if (insideGitWorkTree(dir)) return t.skip('the temporary directory is inside a git work tree')
  writeTree(dir, {
    'main.gd': 'extends Node\n',
    'lib/util.gd': 'func f():\n\tpass\n',
    'lib/deep/er/x.gd': 'var x = 1\n',
    'empty.gd': '',
    '.git/notes.gd': 'not source\n',
    'node_modules/p/index.js': 'module\n',
    'lib/node_modules/q.js': 'module\n',
    'blob.dat': Buffer.from([0x00, 0x01, 0x02]),
    'README.md': '# readme\n',
  })
  symlinkSync(join(dir, 'main.gd'), join(dir, 'alias.gd'))
  symlinkSync(join(dir, 'lib'), join(dir, 'libalias'))
  symlinkSync(join(dir, 'nowhere'), join(dir, 'dangling.gd'))

  assert.deepEqual(readSourceFiles(dir), [
    { path: 'README.md', text: '# readme\n' },
    { path: 'empty.gd', text: '' },
    { path: 'lib/deep/er/x.gd', text: 'var x = 1\n' },
    { path: 'lib/util.gd', text: 'func f():\n\tpass\n' },
    { path: 'main.gd', text: 'extends Node\n' },
  ])
  assert.deepEqual(readSourceFiles(dir, { include: ['lib/**', '*.md'], exclude: DEFAULT_EXCLUDE }).map((entry) => entry.path),
    ['lib/deep/er/x.gd', 'lib/util.gd'])
  assert.throws(() => readSourceFiles(join(dir, 'no such directory')), /ENOENT/)
})

test('readNamedFiles reads what a person names: literal files always, directories as their content', (t) => {
  const dir = tmp()
  if (insideGitWorkTree(dir)) return t.skip('the temporary directory is inside a git work tree')
  writeTree(dir, {
    'a.txt': 'a\n',
    'b.txt': 'b\n',
    'src/x.js': 'x\n',
    'src/data.json': '{}\n',
    'src/deep/y.js': 'y\n',
    'blob.js': Buffer.from([0x00, 0x01]),
  })
  const read = (names, options) => {
    const { files, unmatched } = readNamedFiles(dir, names, options)
    return { paths: files.map((entry) => entry.path), unmatched }
  }
  assert.deepEqual(read(['a.txt', '*.txt']), { paths: ['a.txt'], unmatched: [] }, 'a named file is read; a wildcard does not override the excludes')
  assert.deepEqual(read(['*.txt']), { paths: [], unmatched: ['*.txt'] })
  assert.deepEqual(read(['*.txt'], { exclude: [] }), { paths: ['a.txt', 'b.txt'], unmatched: [] })
  assert.deepEqual(read(['src']), { paths: ['src/deep/y.js', 'src/x.js'], unmatched: [] })
  assert.deepEqual(read(['./src/']), { paths: ['src/deep/y.js', 'src/x.js'], unmatched: [] })
  assert.deepEqual(read(['.']), { paths: ['src/deep/y.js', 'src/x.js'], unmatched: [] })
  assert.deepEqual(read(['src/data.json', 'src/*.js']), { paths: ['src/data.json', 'src/x.js'], unmatched: [] })
  assert.deepEqual(read(['missing.js', 'src/x.js', 'blob.js', 'nothing/**']), { paths: ['src/x.js'], unmatched: ['missing.js', 'blob.js', 'nothing/**'] })
  assert.throws(() => readNamedFiles(dir, ['../outside.js']), (error) => isRatchetError(error, 'E_USAGE'))
})

test('countFileLines counts a file on disk and answers null for a missing one', () => {
  const dir = tmp()
  writeTree(dir, { 'three.js': 'a\nb\nc\n', 'empty.js': '', 'sub/x.js': 'x' })
  symlinkSync(join(dir, 'three.js'), join(dir, 'link.js'))
  assert.equal(countFileLines(join(dir, 'three.js')), 3)
  assert.equal(countFileLines(join(dir, 'empty.js')), 0)
  assert.equal(countFileLines(join(dir, 'sub', 'x.js')), 1)
  assert.equal(countFileLines(join(dir, 'link.js')), 3, 'a link is followed: its text is what the name stands for')
  assert.equal(countFileLines(join(dir, 'missing.js')), null)
  assert.equal(countFileLines(join(dir, 'three.js', 'below')), null)
  assert.throws(() => countFileLines(join(dir, 'sub')), /EISDIR/)
})

// ------------------------------------------------------------------------------------------- performance

/** About 30,000 lines of code-like text in 200 files, with twelve 30-line blocks each copied to 3 files. */
function syntheticTree() {
  const rand = prng(4242)
  const name = () => `${['item', 'node', 'value', 'state', 'index', 'result'][rand(6)]}_${rand(4000)}`
  const templates = [
    () => `const ${name()} = ${name()}(${name()}, ${rand(100)});`,
    () => `if (${name()} > ${rand(100)}) {`,
    () => `  return ${name()}.${name()}(${name()});`,
    () => '}',
    () => `for (const ${name()} of ${name()}) {`,
    () => `${name()}.${name()} = "${name()}";`,
    () => '',
    () => `// ${name()} ${name()} ${name()}`,
    () => '} else {',
    () => `${name()}(${name()}, ${name()}, ${rand(10)});`,
  ]
  const files = []
  for (let f = 0; f < 200; f += 1) {
    const rows = Array.from({ length: 150 }, () => templates[rand(templates.length)]())
    const planted = Math.floor(f / 3)
    if (planted < 12) rows.splice(20 + planted, 30, ...lines(planted * 40, 30))
    files.push({ path: `src/dir${f % 10}/file${f}.js`, text: `${rows.join('\n')}\n` })
  }
  return files
}

test('findClones handles 30,000 lines in 200 files in well under five seconds', () => {
  const files = syntheticTree()
  assert.equal(files.reduce((sum, entry) => sum + countLines(entry.text), 0), 30000)

  let started = performance.now()
  const mild = findClones(files)
  const mildMs = performance.now() - started
  const planted = mild.filter((cluster) => cluster.lines >= 30 && cluster.occurrences.length === 3)
  assert.equal(planted.length, 12, 'every planted block is found with its three copies')
  assertWellFormed(files, mild)

  started = performance.now()
  const shape = findClones(files, CLONE_CHECK_DEFAULTS)
  const shapeMs = performance.now() - started
  assert.ok(shape.length >= 12)
  assert.ok(total(duplicatedLinesByFile(shape)) >= total(duplicatedLinesByFile(mild)), 'the looser mode finds at least as much')

  started = performance.now()
  measureFiles(files)
  const measureMs = performance.now() - started
  assert.ok(mildMs < 5000 && shapeMs < 5000 && measureMs < 5000, `mild ${mildMs} ms, shape ${shapeMs} ms, measure ${measureMs} ms`)
})

test('long runs of identical or repeating lines stay fast and give few clusters', () => {
  const files = [
    { path: 'table.js', text: Array.from({ length: 20000 }, (_, i) => `  0x${(i % 256).toString(16)}, 0x00, 0x00, 0x00,`).join('\n') },
    { path: 'cases.js', text: Array.from({ length: 2500 }, (_, i) => [`it("case ${i}", () => {`, `  const got = run(${i})`, `  expect(got).toBe(${i * 2})`, '})']).flat().join('\n') },
    { path: 'other.js', text: Array.from({ length: 300 }, (_, i) => [`it("more ${i}", () => {`, `  const got = run(${i})`, `  expect(got).toBe(${i})`, '})']).flat().join('\n') },
  ]
  const started = performance.now()
  const clusters = findClones(files, CLONE_CHECK_DEFAULTS)
  const elapsed = performance.now() - started
  assert.ok(elapsed < 5000, `${elapsed} ms`)
  assert.ok(clusters.length <= 6, `${clusters.length} clusters`)
  assertWellFormed(files, clusters, CLONE_CHECK_DEFAULTS)
  const counts = duplicatedLinesByFile(clusters)
  assert.ok(counts.get('table.js') >= 20000 - 6 && counts.get('cases.js') >= 10000 - 8 && counts.get('other.js') >= 1200 - 8)
})

// --------------------------------------------------------------------------------- bin/health-check.mjs

/** A checkout (not a git repository) with files for every subcommand. */
function checkout() {
  const dir = tmp()
  const block = lines(100, 20, { name: 'total' })
  writeTree(dir, {
    'small.js': 'one\ntwo\nthree\n',
    'big.js': `${lines(300, 50).join('\n')}\n`,
    'a.js': file('a.js', lines(0, 5), block, lines(10, 5)).text,
    'b.js': file('b.js', lines(20, 3), block, lines(30, 5)).text,
    'renamed.js': file('renamed.js', lines(40, 2), lines(100, 20, { name: 'sum' }), lines(50, 2)).text,
    'one.txt': file('one.txt', lines(60, 2), lines(400, 10), lines(62, 2)).text,
    'two.txt': file('two.txt', lines(64, 2), lines(400, 10), lines(66, 2)).text,
    'sub/c.js': file('c.js', lines(70, 4), lines(500, 9), lines(74, 4)).text,
    'sub/d.js': file('d.js', lines(80, 4), lines(500, 9), lines(84, 4)).text,
  })
  return dir
}

function spawnCheck(cwd, ...args) {
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' })
  assert.equal(result.error, undefined)
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, out: result.stdout.split('\n').filter((text) => text !== '') }
}

/** Run the command in this process, capturing what it would print. */
function runMain(cwd, ...args) {
  let stdout = ''
  let stderr = ''
  const status = main(args, { cwd, write: (text) => { stdout += text }, warn: (text) => { stderr += text } })
  return { status, stdout, stderr, out: stdout.split('\n').filter((text) => text !== '') }
}

/** A broken invocation: status 126, the problem on stderr, and nothing that could be read as a verdict. */
function assertUndetermined(result, pattern) {
  assert.equal(result.status, 126, `${result.stdout}${result.stderr}`)
  assert.match(result.stderr, pattern)
  assert.equal(result.stdout, '')
  assert.doesNotMatch(result.stderr, /RATCHET-VIOLATION/)
}

test('the command file starts with a Node shebang and names its exit statuses', () => {
  assert.ok(readFileSync(BIN, 'utf8').startsWith('#!/usr/bin/env node\n'))
  assert.deepEqual({ ...EXIT }, { PASS: 0, FAIL: 1, UNDETERMINED: 126 })
  assert.match(USAGE, /max-lines <limit> \[--max-tokens <n>\] <path>/)
  assert.deepEqual({ ...CLONE_CHECK_DEFAULTS }, { mode: 'shape', minLines: 6, minTokens: 40 })
})

test('parseArgs understands each subcommand', () => {
  assert.deepEqual(parseArgs(['max-lines', '400', 'a.js', 'src/b c.js']), { command: 'max-lines', limit: 400, paths: ['a.js', 'src/b c.js'] })
  assert.deepEqual(parseArgs(['max-lines', '0', '--', '--odd.js']), { command: 'max-lines', limit: 0, paths: ['--odd.js'] })
  assert.deepEqual(parseArgs(['clones', '--max-duplicated-lines', '0', 'src/**']),
    { command: 'clones', maxDuplicatedLines: 0, mode: 'shape', minLines: 6, minTokens: 40, paths: ['src/**'] })
  assert.deepEqual(parseArgs(['clones', 'a.js', '--mode', 'exact', '--max-duplicated-lines=12', '--min-lines', '9', '--min-tokens=70', 'b.js']),
    { command: 'clones', maxDuplicatedLines: 12, mode: 'exact', minLines: 9, minTokens: 70, paths: ['a.js', 'b.js'] })
  assert.deepEqual(parseArgs(['report']),
    { command: 'report', json: false, mode: undefined, minLines: undefined, minTokens: undefined, maxFileLines: undefined, paths: [] })
  assert.deepEqual(parseArgs(['report', '--json', '--max-file-lines', '300', '--mode=mild', 'src', '--min-lines', '5', '--min-tokens', '0']),
    { command: 'report', json: true, mode: 'mild', minLines: 5, minTokens: 0, maxFileLines: 300, paths: ['src'] })
})

test('parseArgs refuses anything it does not understand as a usage error', () => {
  const broken = [
    [], ['bogus'], ['constructor'], ['--help'],
    ['max-lines'], ['max-lines', 'ten', 'a.js'], ['max-lines', '-1', 'a.js'], ['max-lines', '1.5', 'a.js'], ['max-lines', '10'],
    ['max-lines', '10', '--json', 'a.js'], ['max-lines', '', 'a.js'],
    ['clones', 'a.js'], ['clones', '--max-duplicated-lines'], ['clones', '--max-duplicated-lines', 'x', 'a.js'],
    ['clones', '--max-duplicated-lines', '1'], ['clones', '--max-duplicated-lines', '1', '--mode', 'fuzzy', 'a.js'],
    ['clones', '--max-duplicated-lines', '1', '--min-lines', 'a.js'], ['clones', '--max-duplicated-lines', '1', '--json', 'a.js'],
    ['clones', '--max-duplicated-lines=', 'a.js'], ['clones', '--max-duplicated-lines', '1', 'a.js', '--mode'],
    ['report', '--json=yes'], ['report', '--min-lines', 'many'], ['report', '--max-duplicated-lines', '3'], ['report', '--verbose'],
  ]
  for (const argv of broken) {
    assert.throws(() => parseArgs(argv), (error) => error.code === 'E_USAGE', JSON.stringify(argv))
  }
})

test('max-lines through the command: pass, fail with exact violation lines, and usage errors', () => {
  const dir = checkout()
  const pass = spawnCheck(dir, 'max-lines', '50', 'big.js', 'small.js', 'sub/c.js')
  assert.equal(pass.status, 0, pass.stderr)
  assert.doesNotMatch(pass.stdout, /RATCHET-VIOLATION/)
  assert.equal(pass.stderr, '')

  const fail = spawnCheck(dir, 'max-lines', '10', 'big.js', 'small.js', 'missing.js', 'a.js')
  assert.equal(fail.status, 1)
  assert.deepEqual(fail.out, [
    'RATCHET-VIOLATION: input big.js; expected at most 10 lines; observed 50 lines',
    'RATCHET-VIOLATION: input missing.js; expected the file to exist with at most 10 lines; observed no such file',
    'RATCHET-VIOLATION: input a.js; expected at most 10 lines; observed 30 lines',
  ])
  assert.equal(fail.stderr, '')

  assertUndetermined(spawnCheck(dir, 'max-lines', 'ten', 'big.js'), /limit must be a non-negative integer[\s\S]*usage:/)
})

test('max-lines in process: boundaries, a missing file alone, and errors that are not verdicts', () => {
  const dir = checkout()
  assert.deepEqual(runMaxLines({ limit: 3, paths: ['small.js'] }, dir).code, 0)
  assert.deepEqual(runMaxLines({ limit: 2, paths: ['small.js'] }, dir), {
    code: 1, lines: ['RATCHET-VIOLATION: input small.js; expected at most 2 lines; observed 3 lines'],
  })
  assert.deepEqual(runMaxLines({ limit: 400, paths: ['gone/file.js'] }, dir), {
    code: 1, lines: ['RATCHET-VIOLATION: input gone/file.js; expected the file to exist with at most 400 lines; observed no such file'],
  })
  assert.equal(runMain(dir, 'max-lines', '0', 'small.js').status, 1)
  assertUndetermined(runMain(dir, 'max-lines', '10'), /needs at least one path[\s\S]*usage:/)
  assertUndetermined(runMain(dir, 'max-lines'), /missing limit/)
  assertUndetermined(runMain(dir, 'max-lines', '10', 'sub'), /EISDIR/)
})

test('max-lines --max-tokens: joining lines does not make a long file pass', () => {
  const dir = checkout()
  assert.deepEqual(parseArgs(['max-lines', '10', '--max-tokens', '50', 'a.js']), { command: 'max-lines', limit: 10, maxTokens: 50, paths: ['a.js'] })
  assert.equal(Object.hasOwn(parseArgs(['max-lines', '10', 'a.js']), 'maxTokens'), false, 'no token limit unless asked for')
  assert.throws(() => parseArgs(['max-lines', '10', '--max-tokens', 'many', 'a.js']), (error) => error.code === 'E_USAGE')

  // small.js has three lines; written on one line it is the same amount of code.
  const tokens = tokenize(readFileSync(join(dir, 'small.js'), 'utf8')).length
  writeFileSync(join(dir, 'joined.js'), `${readFileSync(join(dir, 'small.js'), 'utf8').split('\n').join(' ')}\n`)
  assert.equal(runMaxLines({ limit: 1, paths: ['joined.js'] }, dir).code, 0, 'by lines alone the joined file passes')
  assert.deepEqual(runMaxLines({ limit: 1, maxTokens: tokens - 1, paths: ['joined.js'] }, dir), {
    code: 1, lines: [`RATCHET-VIOLATION: input joined.js; expected at most ${tokens - 1} tokens; observed ${tokens} tokens`],
  })
  assert.deepEqual(runMaxLines({ limit: 1, maxTokens: tokens, paths: ['joined.js'] }, dir), { code: 0, lines: [`ok: 1 file(s) with at most 1 lines and ${tokens} tokens`] })
  const both = runMaxLines({ limit: 2, maxTokens: 1, paths: ['small.js'] }, dir)
  assert.deepEqual(both.lines.map((line) => line.split('; ')[1]), ['expected at most 2 lines', 'expected at most 1 tokens'], 'both limits are reported')
  assert.equal(spawnCheck(dir, 'max-lines', '50', '--max-tokens', '100000', 'big.js').status, 0)
  assert.equal(spawnCheck(dir, 'max-lines', '50', '--max-tokens=1', 'big.js').status, 1)
})

test('clones through the command: pass, fail with the violation and the clusters, and usage errors', () => {
  const dir = checkout()
  const pass = spawnCheck(dir, 'clones', '--max-duplicated-lines', '40', 'a.js', 'b.js')
  assert.equal(pass.status, 0, pass.stderr)
  assert.doesNotMatch(pass.stdout, /RATCHET-VIOLATION/)

  const fail = spawnCheck(dir, 'clones', '--max-duplicated-lines', '39', 'a.js', 'b.js')
  assert.equal(fail.status, 1)
  assert.deepEqual(fail.out, [
    'RATCHET-VIOLATION: input a.js b.js; expected at most 39 duplicated lines; observed 40',
    '20 lines x 2: a.js:6-25, b.js:4-23',
  ])
  assert.equal(fail.stderr, '')

  assertUndetermined(spawnCheck(dir, 'clones', '--max-duplicated-lines', '0', 'a.js', 'nothing/**'), /no source file matches "nothing\/\*\*"/)
})

test('clones is strict by default: a renamed variable does not hide a copy', () => {
  const dir = checkout()
  const strict = spawnCheck(dir, 'clones', '--max-duplicated-lines', '0', 'a.js', 'renamed.js')
  assert.equal(strict.status, 1)
  assert.deepEqual(strict.out, [
    'RATCHET-VIOLATION: input a.js renamed.js; expected at most 0 duplicated lines; observed 40',
    '20 lines x 2: a.js:6-25, renamed.js:3-22',
  ])
  const mild = spawnCheck(dir, 'clones', '--max-duplicated-lines', '0', '--mode', 'mild', 'a.js', 'renamed.js')
  assert.equal(mild.status, 0, mild.stderr)
})

test('clones in process: globs, directories, literal names, thresholds and at most five clusters', () => {
  const dir = checkout()
  const everything = runMain(dir, 'clones', '--max-duplicated-lines', '0', '*.js', 'sub')
  assert.equal(everything.status, 1)
  assert.deepEqual(everything.out, [
    'RATCHET-VIOLATION: input *.js sub; expected at most 0 duplicated lines; observed 78',
    '20 lines x 3: a.js:6-25, b.js:4-23, renamed.js:3-22',
    '9 lines x 2: sub/c.js:5-13, sub/d.js:5-13',
  ])
  assert.equal(runMain(dir, 'clones', '--max-duplicated-lines', '78', '*.js', 'sub').status, 0)
  assert.equal(runMain(dir, 'clones', '--max-duplicated-lines', '0', 'sub/c.js', 'sub/d.js', '--min-lines', '10').status, 0, 'nine lines are below --min-lines 10')
  assert.equal(runMain(dir, 'clones', '--max-duplicated-lines', '0', 'sub/c.js', 'sub/d.js', '--min-tokens', '100000').status, 0)
  assert.equal(runMain(dir, 'clones', '--max-duplicated-lines', '0', 'a.js').status, 0, 'one file without a repeated block')

  const named = runMain(dir, 'clones', '--max-duplicated-lines', '0', 'one.txt', 'two.txt')
  assert.equal(named.status, 1, 'files named literally are measured although *.txt is excluded by default')
  assert.equal(named.out[0], 'RATCHET-VIOLATION: input one.txt two.txt; expected at most 0 duplicated lines; observed 20')
  assertUndetermined(runMain(dir, 'clones', '--max-duplicated-lines', '0', '*.txt'), /no source file matches "\*\.txt"/)

  assertUndetermined(runMain(dir, 'clones', '--max-duplicated-lines', '0', 'a.js', 'moved-away.js'), /no source file matches "moved-away\.js"/)
  assertUndetermined(runMain(dir, 'clones', 'a.js', 'b.js'), /needs --max-duplicated-lines[\s\S]*usage:/)
  assertUndetermined(runMain(dir, 'clones', '--max-duplicated-lines', 'few', 'a.js'), /must be a non-negative integer/)
  assertUndetermined(runMain(dir, 'clones', '--max-duplicated-lines', '0'), /at least one path/)
  assertUndetermined(runMain(dir, 'clones', '--max-duplicated-lines', '0', '--mode', 'fuzzy', 'a.js'), /--mode must be one of/)
  assertUndetermined(runMain(dir, 'clones', '--max-duplicated-lines', '0', '--min-lines', '0', 'a.js'), /minLines must be an integer of at least 1/)
  assertUndetermined(runMain(dir, 'clones', '--max-duplicated-lines', '0', '/etc/**'), /must be relative/)
  assertUndetermined(runMain(join(dir, 'no such directory'), 'clones', '--max-duplicated-lines', '0', '*.js'), /ENOENT/)
  assertUndetermined(runMain(join(dir, 'no such directory'), 'clones', '--max-duplicated-lines', '0', 'a.js'), /no source file matches "a\.js"/)

  const many = tmp()
  const tree = {}
  for (let k = 0; k < 7; k += 1) {
    tree[`left${k}.js`] = file('', lines(600 + k * 2, 2), lines(k * 30, 8 + k), lines(700 + k * 2, 2)).text
    tree[`right${k}.js`] = file('', lines(800 + k * 2, 2), lines(k * 30, 8 + k), lines(900 + k * 2, 2)).text
  }
  writeTree(many, tree)
  const result = runClones({ maxDuplicatedLines: 10, ...CLONE_CHECK_DEFAULTS, paths: ['*.js'] }, many)
  assert.equal(result.code, 1)
  assert.equal(result.lines.length, 1 + 5, 'the violation and the five largest clusters')
  assert.equal(result.lines[0], 'RATCHET-VIOLATION: input *.js; expected at most 10 duplicated lines; observed 154')
  assert.deepEqual(result.lines.slice(1, 3), ['14 lines x 2: left6.js:3-16, right6.js:3-16', '13 lines x 2: left5.js:3-15, right5.js:3-15'])
  for (const text of result.lines.slice(1)) assert.match(text, /^\d+ lines x \d+: \S+:\d+-\d+(, \S+:\d+-\d+)+$/)
})

test('report through the command: a summary, or exactly one JSON document, always status 0', (t) => {
  const dir = checkout()
  if (insideGitWorkTree(dir)) return t.skip('the temporary directory is inside a git work tree')
  const expected = measureFiles(readSourceFiles(dir, { exclude: DEFAULT_EXCLUDE }))
  assert.deepEqual(expected.files.map((entry) => entry.path), ['a.js', 'b.js', 'big.js', 'renamed.js', 'small.js', 'sub/c.js', 'sub/d.js'])
  assert.ok(expected.totals.duplicatedLines > 0)

  const json = spawnCheck(dir, 'report', '--json')
  assert.equal(json.status, 0, json.stderr)
  assert.deepEqual(JSON.parse(json.stdout), JSON.parse(JSON.stringify(expected)))
  assert.equal(json.out.length, 1)

  const summary = spawnCheck(dir, 'report', '--max-file-lines', '40')
  assert.equal(summary.status, 0, summary.stderr)
  assert.equal(summary.out[0], `files: 7  lines: ${expected.totals.lines}  duplicated lines: ${expected.totals.duplicatedLines} (${((expected.totals.duplicatedLines / expected.totals.lines) * 100).toFixed(1)}%)`)
  assert.match(summary.stdout, /largest files:\n +50 {2}big\.js {2}\(oversize\)\n +30 {2}a\.js\n/)
  assert.match(summary.stdout, /largest clone clusters:\n {2}20 lines x 2: a\.js:6-25, b\.js:4-23\n/)

  assertUndetermined(spawnCheck(dir, 'report', '--bogus'), /unknown option --bogus[\s\S]*usage:/)
  assertUndetermined(spawnCheck(dir, 'frobnicate'), /unknown subcommand "frobnicate"[\s\S]*usage:/)
  assertUndetermined(spawnCheck(dir), /missing subcommand[\s\S]*usage:/)
})

test('report in process: settings, named paths, and nothing to measure', (t) => {
  const dir = checkout()
  if (insideGitWorkTree(dir)) return t.skip('the temporary directory is inside a git work tree')
  const shape = runReport({ json: true, mode: 'shape', minLines: 6, minTokens: 40, maxFileLines: 25, paths: ['*.js'] }, dir)
  assert.equal(shape.code, 0)
  const parsed = JSON.parse(shape.lines.join('\n'))
  assert.deepEqual(parsed.files.map((entry) => entry.path), ['a.js', 'b.js', 'big.js', 'renamed.js', 'small.js'])
  assert.deepEqual(parsed.oversize, [{ path: 'big.js', lines: 50 }, { path: 'a.js', lines: 30 }, { path: 'b.js', lines: 28 }])
  assert.deepEqual(parsed.clones.map((cluster) => cluster.occurrences.length), [3], 'shape mode sees the renamed copy')
  assert.deepEqual(shape.notes, [])

  const named = runMain(dir, 'report', '--json', 'one.txt', 'two.txt', 'absent/**')
  assert.equal(named.status, 0)
  assert.deepEqual(JSON.parse(named.stdout).totals, { files: 2, lines: 28, duplicatedLines: 20 })
  assert.match(named.stderr, /no source file matches "absent\/\*\*"/)

  const empty = tmp()
  const nothing = runMain(empty, 'report')
  assert.equal(nothing.status, 0)
  assert.match(nothing.stdout, /^files: 0 {2}lines: 0 {2}duplicated lines: 0 \(0\.0%\)\n/)
  assert.deepEqual(JSON.parse(runMain(empty, 'report', '--json').stdout),
    { files: [], totals: { files: 0, lines: 0, duplicatedLines: 0 }, oversize: [], clones: [] })
  assertUndetermined(runMain(dir, 'report', '--min-lines', '0'), /minLines must be an integer of at least 1/)
})

test('lines that hold only a comment are not part of a block: comments put into one copy do not hide it', () => {
  const block = [
    '  const total = items.reduce((sum, item) => sum + item.price * item.count, 0)',
    '  const tax = total * rate',
    '  const shipping = total > 100 ? 0 : 7',
    '  const discount = coupon ? coupon.value : 0',
    '  const result = total + tax + shipping - discount',
    "  if (result < 0) throw new Error('negative total')",
    '  return Math.round(result * 100) / 100',
  ]
  const fn = (name, lines) => [`export function ${name}(items, rate, coupon) {`, ...lines, '}', ''].join('\n')
  const sprinkled = block.flatMap((line, i) => (i % 3 === 2 ? [`  // step ${i}`, line] : [line]))
  const disguised = block.flatMap((line, i) => (i % 2 === 1 ? ['  /* a note', '     over two lines */', line] : [line]))
  for (const [name, lines] of [['line comments', sprinkled], ['a block comment', disguised]]) {
    const clusters = findClones([{ path: 'a.mjs', text: fn('a', block) }, { path: 'b.mjs', text: fn('b', lines) }], CLONE_CHECK_DEFAULTS)
    assert.equal(clusters.length, 1, name)
    assert.deepEqual(clusters[0].occurrences.map((place) => place.path), ['a.mjs', 'b.mjs'], name)
  }
  // A comment is read by the file's dialect: `#` starts one in Python and is a private member in JavaScript.
  const python = ['def f(a, b):', '    total = a + b', '    total = total * 2', '    total = total - 1', '    total = total // 3', '    total = total + a', '    total = max(total, b - a)', '    return total + b', '']
  const pyClones = findClones([{ path: 'a.py', text: python.join('\n') }, { path: 'b.py', text: python.flatMap((line, i) => (i === 3 ? ['    # why', line] : [line])).join('\n') }], CLONE_CHECK_DEFAULTS)
  assert.equal(pyClones.length, 1)
  // Text inside a string is not a comment: a template that holds `//` stays part of the code.
  const quoted = ['const a = `', '// not a comment', '`']
  assert.deepEqual(measureFiles([{ path: 'q.mjs', text: quoted.join('\n') }]).files[0].lines, 3)
})
