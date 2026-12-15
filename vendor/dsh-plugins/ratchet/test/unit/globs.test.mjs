import assert from 'node:assert/strict'
import { test } from 'node:test'
import { literalPrefix, matchAny, matchGlob, scopesOverlap, validateGlob } from '../../src/globs.mjs'

const yes = (glob, path) => assert.equal(matchGlob(glob, path), true, `${glob} should match ${path}`)
const no = (glob, path) => assert.equal(matchGlob(glob, path), false, `${glob} should not match ${path}`)

test('a glob without wildcards matches exactly that path', () => {
  yes('package.json', 'package.json')
  yes('src/lib/add.mjs', 'src/lib/add.mjs')
  no('package.json', 'package.jsonx')
  no('package.json', 'xpackage.json')
  no('package.json', 'sub/package.json')
  no('src', 'src/add.mjs')
})

test('the match is against the whole path, never a part of it', () => {
  no('add.mjs', 'src/add.mjs')
  no('src/*.mjs', 'pkg/src/add.mjs')
  no('src/*', 'src/a/b')
  no('*.mjs', 'a.mjs.bak')
  no('test', 'test/a.test.mjs')
  no('test/**', 'latest/x')
})

test('* matches any run of characters except "/", including the empty run', () => {
  yes('*.mjs', 'add.mjs')
  yes('*.mjs', '.mjs')
  yes('src/*.mjs', 'src/add.mjs')
  yes('src/*', 'src/anything at all.txt')
  yes('a*c', 'ac')
  yes('a*c', 'abbbc')
  yes('*', 'README.md')
  no('*', 'src/README.md')
  no('*.mjs', 'src/add.mjs')
  no('src/*.mjs', 'src/lib/add.mjs')
  no('a*c', 'a/c')
  yes('src/*/index.mjs', 'src/lib/index.mjs')
  no('src/*/index.mjs', 'src/lib/deep/index.mjs')
  no('src/*/index.mjs', 'src/index.mjs')
})

test('** matches any run of characters including "/", including the empty run', () => {
  yes('**', 'a')
  yes('**', 'a/b/c.txt')
  yes('src/**', 'src/a.mjs')
  yes('src/**', 'src/a/b/c.mjs')
  yes('test/**', 'test/unit/deep/x.test.mjs')
  yes('.ratchet/**', '.ratchet/state.json')
  yes('.ratchet/**', '.ratchet/tasks/T0001.json')
  no('src/**', 'src')
  no('src/**', 'srcx/a.mjs')
  no('src/**', 'lib/src/a.mjs')
  yes('**.mjs', 'a.mjs')
  yes('**.mjs', 'src/deep/a.mjs')
  yes('src/**/index.mjs', 'src/a/index.mjs')
  yes('src/**/index.mjs', 'src/a/b/index.mjs')
  yes('a**b', 'ab')
  yes('a**b', 'a/x/b')
})

test('** is a run of characters, not a run of directories: "**/x" needs a "/" in the path', () => {
  yes('**/*.test.mjs', 'test/a.test.mjs')
  yes('**/*.test.mjs', 'test/unit/a.test.mjs')
  no('**/*.test.mjs', 'a.test.mjs')
  no('src/**/index.mjs', 'src/index.mjs')
  yes('**/package.json', 'packages/x/package.json')
  no('**/package.json', 'package.json')
})

test('runs of three or more stars behave as **', () => {
  yes('src/***', 'src/a/b')
  yes('****', 'a/b/c')
})

test('? matches exactly one character other than "/"', () => {
  yes('?.txt', 'a.txt')
  yes('file-?.txt', 'file-1.txt')
  yes('a?c', 'abc')
  no('?.txt', '.txt')
  no('?.txt', 'ab.txt')
  no('a?c', 'a/c')
  no('a?c', 'ac')
  yes('???', 'abc')
  no('???', 'ab')
  no('???', 'abcd')
  yes('?', 'é')
  yes('?', '😀')
  no('?', '😀😀')
})

test('matching is case-sensitive', () => {
  no('README.md', 'readme.md')
  no('src/*.MJS', 'src/a.mjs')
  yes('Src/*', 'Src/a')
  no('Src/*', 'src/a')
})

test('names starting with a dot are matched like any other', () => {
  yes('*', '.env')
  yes('*', '.gitignore')
  yes('src/*', 'src/.hidden')
  yes('**', '.github/workflows/ci.yml')
  yes('**/*.yml', '.github/workflows/ci.yml')
  yes('?env', '.env')
  yes('.*', '.env')
})

test('there are no braces, classes, escapes or negation: those characters are literal', () => {
  no('{a,b}.txt', 'a.txt')
  yes('{a,b}.txt', '{a,b}.txt')
  no('[ab].txt', 'a.txt')
  yes('[ab].txt', '[ab].txt')
  no('!secret', 'public')
  yes('!secret', '!secret')
  no('a\\*b', 'a*b')
  yes('a\\*b', 'a\\xyzb')
})

test('regular-expression metacharacters in a glob are literal', () => {
  no('a.b', 'axb')
  yes('a.b', 'a.b')
  yes('a+b', 'a+b')
  no('a+b', 'aab')
  yes('(x)|y', '(x)|y')
  no('(x)|y', 'y')
  yes('^start$', '^start$')
  yes('file (1).txt', 'file (1).txt')
  yes('*.d.ts', 'index.d.ts')
  no('*.d.ts', 'indexXdXts')
})

test('edge cases: empty path, empty glob, type errors', () => {
  yes('', '')
  no('', 'a')
  yes('*', '')
  yes('**', '')
  no('?', '')
  assert.throws(() => matchGlob(null, 'a'), TypeError)
  assert.throws(() => matchGlob('a', undefined), TypeError)
})

test('a hostile pattern cannot make matching slow', () => {
  const glob = `${'**a'.repeat(40)}**b`
  const path = 'a'.repeat(4000)
  const started = performance.now()
  no(glob, path)
  yes(`${'*a'.repeat(40)}*`, 'a'.repeat(4000))
  no(`${'*a'.repeat(40)}*b`, 'a'.repeat(4000))
  assert.ok(performance.now() - started < 2000, `took ${performance.now() - started} ms`)
})

test('matchAny is true when any glob matches, false for none', () => {
  const protectedGlobs = ['test/**', 'package.json', '*.lock']
  assert.equal(matchAny(protectedGlobs, 'test/a.test.mjs'), true)
  assert.equal(matchAny(protectedGlobs, 'package.json'), true)
  assert.equal(matchAny(protectedGlobs, 'yarn.lock'), true)
  assert.equal(matchAny(protectedGlobs, 'src/a.mjs'), false)
  assert.equal(matchAny([], 'anything'), false)
  assert.equal(matchAny(Object.freeze(['src/**']), 'src/x'), true)
})

test('literalPrefix is everything before the first * or ?', () => {
  assert.equal(literalPrefix('src/lib/**'), 'src/lib/')
  assert.equal(literalPrefix('src/*.mjs'), 'src/')
  assert.equal(literalPrefix('src/a?.mjs'), 'src/a')
  assert.equal(literalPrefix('*.md'), '')
  assert.equal(literalPrefix('**'), '')
  assert.equal(literalPrefix('?x'), '')
  assert.equal(literalPrefix('docs/readme.md'), 'docs/readme.md')
  assert.equal(literalPrefix(''), '')
  assert.equal(literalPrefix('a{b}*'), 'a{b}')
})

test('scopes overlap when one literal prefix is a string prefix of the other', () => {
  assert.equal(scopesOverlap(['src/a/**'], ['src/b/**']), false)
  assert.equal(scopesOverlap(['src/**'], ['src/a/**']), true)
  assert.equal(scopesOverlap(['src/a/**'], ['src/**']), true)
  assert.equal(scopesOverlap(['src/a/**'], ['src/a/**']), true)
  assert.equal(scopesOverlap(['docs/readme.md'], ['docs/readme.md']), true)
  assert.equal(scopesOverlap(['docs/readme.md'], ['docs/guide.md']), false)
  assert.equal(scopesOverlap(['src/a*'], ['src/ab/**']), true, '"src/a" is a prefix of "src/ab/"')
  assert.equal(scopesOverlap(['src/ab/**'], ['src/a*']), true)
  assert.equal(scopesOverlap(['src/add.mjs'], ['src/add.mjs.bak']), true, 'a string prefix, not a path prefix')
})

test('a glob that starts with a wildcard has an empty prefix and overlaps everything', () => {
  assert.equal(scopesOverlap(['*.md'], ['src/**']), true)
  assert.equal(scopesOverlap(['src/**'], ['**/*.test.mjs']), true)
  assert.equal(scopesOverlap(['?'], ['zzz']), true)
})

test('scopes with several globs overlap when any pair does', () => {
  assert.equal(scopesOverlap(['a/**', 'b/**'], ['c/**', 'd/**']), false)
  assert.equal(scopesOverlap(['a/**', 'b/**'], ['c/**', 'b/x/**']), true)
  assert.equal(scopesOverlap(['a/**', 'shared.txt'], ['shared.txt', 'z/**']), true)
  assert.equal(scopesOverlap(['pkg/one/**', 'docs/one.md'], ['pkg/two/**', 'docs/two.md']), false)
})

test('the overlap test is symmetric', () => {
  const scopes = [['src/**'], ['src/a/**'], ['lib/*.mjs'], ['*.md'], ['docs/x.md', 'lib/util/**'], ['test/a/**']]
  for (const a of scopes) {
    for (const b of scopes) {
      assert.equal(scopesOverlap(a, b), scopesOverlap(b, a), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`)
    }
  }
})

test('an empty scope means "anything", so it overlaps every scope', () => {
  assert.equal(scopesOverlap([], ['src/**']), true)
  assert.equal(scopesOverlap(['src/**'], []), true)
  assert.equal(scopesOverlap([], []), true)
})

test('validateGlob accepts usable globs and explains the ones that can never match', () => {
  for (const glob of ['src/**', '*.md', 'package.json', '.ratchet/**', '**', '?', 'a b/c d.txt', '**/*.test.mjs', '.env', '..hidden', 'a/...']) {
    assert.equal(validateGlob(glob), null, glob)
  }
  const rejected = ['', '/abs/path', 'test/', 'src//x', './src/**', 'src/../x', '..', '.', 'a/./b', 'a\0b', 42, null, undefined, ['src/**']]
  for (const glob of rejected) {
    const why = validateGlob(glob)
    assert.equal(typeof why, 'string', `accepted ${JSON.stringify(glob)}`)
    assert.ok(why.length > 0)
  }
  assert.match(validateGlob('test/'), /dir\/\*\*/, 'the message says what to write instead')
})
