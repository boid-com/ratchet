import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { RatchetError } from '../../src/errors.mjs'
import {
  OPERATORS,
  applyMutant,
  changedLines,
  createRng,
  describeMutant,
  PLANTED_MIN_SECONDS,
  PLANTED_TIME_FACTOR,
  plantedTimeoutSec,
  removedLines,
  isNullMutant,
  listMutants,
  nullMutant,
  commentOnlyLines,
  sampleMutants,
} from '../../src/mutate.mjs'

const PATH = 'src/sample.txt'
const list = (text, options = {}) => listMutants(text, { path: PATH, ...options })
/** Every mutant of a text as "before→after", in file order. */
const swaps = (text, options) => list(text, options).map((mutant) => `${mutant.before}→${mutant.after}`)
/** The same, for one operator only. */
const of = (operator) => (text, options) => swaps(text, { ...options, operators: [operator] })
const produces = (text, expected, options) => assert.deepEqual(swaps(text, options), expected, text)
const untouched = (text, options) => assert.deepEqual(swaps(text, options), [], `no mutant expected in: ${text}`)
/** The mutants of each line as "before→after" lists, indexed like the lines. */
const perLine = (lines, path) => {
  const found = lines.map(() => [])
  for (const mutant of listMutants(lines.join('\n'), { path })) {
    found[mutant.line - 1].push(`${mutant.before}→${mutant.after}`)
  }
  return found
}
/** Apply a mutant by hand, independently of applyMutant: split, replace in the line, join. */
const spliced = (text, mutant) => {
  const lines = text.split('\n')
  const line = lines[mutant.line - 1]
  lines[mutant.line - 1] =
    line.slice(0, mutant.column) + mutant.after + line.slice(mutant.column + mutant.before.length)
  return lines.join('\n')
}
const isStale = (error) => error instanceof RatchetError && error.code === 'E_MUTANT_STALE'
const isUsage = (error) => error instanceof RatchetError && error.code === 'E_USAGE'
const countBy = (items, key) => {
  const counts = {}
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1
  return counts
}

// ---------------------------------------------------------------------------------------------------
// Operators

test('OPERATORS is a frozen list of { id, description } in a fixed order', () => {
  assert.deepEqual(
    OPERATORS.map((operator) => operator.id),
    ['relational', 'logical', 'arithmetic', 'assignment', 'boolean', 'number', 'bound'],
  )
  assert.ok(Object.isFrozen(OPERATORS))
  for (const operator of OPERATORS) {
    assert.ok(Object.isFrozen(operator))
    assert.deepEqual(Object.keys(operator), ['id', 'description'])
    assert.ok(operator.description.length > 10)
  }
})

test('relational: equality is negated and an ordering gets or loses its boundary', () => {
  const relational = of('relational')
  assert.deepEqual(relational('a == b'), ['==→!='])
  assert.deepEqual(relational('a != b'), ['!=→=='])
  assert.deepEqual(relational('a === b'), ['===→!=='])
  assert.deepEqual(relational('a !== b'), ['!==→==='])
  assert.deepEqual(relational('a < b'), ['<→<='])
  assert.deepEqual(relational('a <= b'), ['<=→<'])
  assert.deepEqual(relational('a > b'), ['>→>='])
  assert.deepEqual(relational('a >= b'), ['>=→>'])
  assert.deepEqual(relational('a==b && c!==d'), ['==→!=', '!==→==='])
  assert.deepEqual(relational('if (n>0) go()'), ['>→>='])
  assert.deepEqual(relational('while i <= len(x):'), ['<=→<'])
  assert.deepEqual(relational('ok = 0 <= x < 10'), ['<=→<', '<→<='])
  assert.deepEqual(relational('x>-1 || y==-2 || z >= -3'), ['>→>=', '==→!=', '>=→>'])
})

test('relational: an operator that only contains a comparison is left alone', () => {
  const relational = of('relational')
  for (const line of ['a = b', 'a <=> b', 'a << b', 'a >> b', 'a >>= 1', 'a <<= 1', 'a => b', 'a -> b', 'a <- b']) {
    assert.deepEqual(relational(line), [], line)
  }
  assert.deepEqual(relational('x<-1'), [], '"<-" is an operator of its own')
  assert.deepEqual(relational('x<=-1'), [], 'would become "<-"')
  assert.deepEqual(relational('======='), [])
})

test('logical: && and ||, and the words and / or, are swapped', () => {
  const logical = of('logical')
  assert.deepEqual(logical('a && b'), ['&&→||'])
  assert.deepEqual(logical('a || b'), ['||→&&'])
  assert.deepEqual(logical('x and y'), ['and→or'])
  assert.deepEqual(logical('x or y'), ['or→and'])
  assert.deepEqual(logical('if a and (b or c) and not d:'), ['and→or', 'or→and', 'and→or'])
  assert.deepEqual(logical('ok = ready && !busy || forced'), ['&&→||', '||→&&'])
  assert.deepEqual(logical('opts = opts or {}'), ['or→and'])
  assert.deepEqual(logical('    || fallback'), ['||→&&'], 'a condition continued from the line above')
  assert.deepEqual(logical('if(a&&b||!c&&(d))'), ['&&→||', '||→&&', '&&→||'])
})

test('logical: bitwise operators, words that only contain and / or, and closures are left alone', () => {
  const logical = of('logical')
  for (const line of [
    'a & b',
    'a | b',
    'a &&= b',
    'a ||= b',
    'android = operand + order',
    'x.and(y).or(z)',
    'spawn(|| 1)',
    'spawn(||1)',
    'let f = move || a',
    'let f = move||a',
    'T&& moved',
    'auto &&item = next();',
    'fn takes(x: &&str) {}',
  ]) {
    assert.deepEqual(logical(line), [], line)
  }
})

test('arithmetic: a binary + - * / with whitespace on both sides is swapped', () => {
  const arithmetic = of('arithmetic')
  assert.deepEqual(arithmetic('a + b'), ['+→-'])
  assert.deepEqual(arithmetic('a - b'), ['-→+'])
  assert.deepEqual(arithmetic('a * b'), ['*→/'])
  assert.deepEqual(arithmetic('a / b'), ['/→*'])
  assert.deepEqual(arithmetic('y = (a + b) * c - d / 2'), ['+→-', '*→/', '-→+', '/→*'])
  assert.deepEqual(arithmetic('total = price +'), ['+→-'], 'continued on the next line')
  assert.deepEqual(arithmetic('    - discount'), ['-→+'], 'continued from the line above')
  assert.deepEqual(arithmetic('y = a - -b'), ['-→+'], 'the binary minus, not the sign')
})

test('arithmetic: a - b is mutated, but -x, i++, x--, p->q, a ** b and x // y are not', () => {
  const arithmetic = of('arithmetic')
  assert.deepEqual(arithmetic('a - b'), ['-→+'])
  for (const line of ['-x', 'y = -x', 'i++', 'x--', '++i', 'p->q', 'a ** b', 'x // y', 'a ** -b']) {
    assert.deepEqual(arithmetic(line), [], line)
  }
})

test('arithmetic: no whitespace on both sides, no mutant', () => {
  const arithmetic = of('arithmetic')
  for (const line of [
    'a+b',
    'a -b',
    'a* b',
    'x = *p',
    '*p = 1',
    'int *p = &x;',
    'f(a, *args, **kwargs)',
    'ls src/**/*.js',
    'x = (-1)',
    'f(a, - b)',
    'x = - y',
  ]) {
    assert.deepEqual(arithmetic(line), [], line)
  }
})

test('arithmetic: pointer declarations, trait bounds, generators and string joins are left alone', () => {
  const arithmetic = of('arithmetic')
  for (const line of [
    'char * name = buffer;',
    'const char * const names[] = table;',
    'Node * next;',
    'Node * head = NULL;',
    'static Node * push(Node * head, int value)',
    'for (const Node * it = head; it; it = it->next) {',
    'fn show<T: Display + Debug>(value: T) where T: Send + Sync {',
    'type Handler = Box<dyn Fn(i32) -> i32 + Send>;',
    'function * walk(tree) {',
    'export * from "./all.js"',
    'greeting = "hello " + name',
    'greeting = name + ", hello"',
    "line = 'a' + b + c",
    'banner = "-" * 20',
    'let option = "CONFIG_".to_owned() + option;',
  ]) {
    assert.deepEqual(arithmetic(line), [], line)
  }
  assert.deepEqual(arithmetic('area = width * height;'), ['*→/'])
  assert.deepEqual(arithmetic('return a * b;'), ['*→/'])
  assert.deepEqual(arithmetic('print("n: " + str(n + 1))'), ['+→-'], 'the addition inside the call')
})

test('assignment: compound assignments are swapped', () => {
  const assignment = of('assignment')
  assert.deepEqual(assignment('x += 1'), ['+=→-='])
  assert.deepEqual(assignment('x -= 1'), ['-=→+='])
  assert.deepEqual(assignment('x *= 2'), ['*=→/='])
  assert.deepEqual(assignment('x /= 2'), ['/=→*='])
  assert.deepEqual(assignment('i+=1; j-=1'), ['+=→-=', '-=→+='])
  assert.deepEqual(assignment('velocity.y += gravity * delta'), ['+=→-='])
  assert.deepEqual(assignment('totals[key] -= amount'), ['-=→+='])
})

test('assignment: other assignments and text appends are left alone', () => {
  const assignment = of('assignment')
  for (const line of [
    'x = 1',
    'x == 1',
    'x **= 2',
    'x <<= 1',
    'x >>= 1',
    'x %= 2',
    'x &&= y',
    'x //= 2',
    'x =+ 1',
    'out += "text"',
    "out += prefix + 'text'",
    'const re = /\\s*=\\s*/',
  ]) {
    assert.deepEqual(assignment(line), [], line)
  }
})

test('boolean: true / false and True / False are flipped', () => {
  const boolean = of('boolean')
  assert.deepEqual(boolean('ok = true'), ['true→false'])
  assert.deepEqual(boolean('ok = false'), ['false→true'])
  assert.deepEqual(boolean('ok = True'), ['True→False'])
  assert.deepEqual(boolean('ok = False'), ['False→True'])
  assert.deepEqual(boolean('return (true, false)'), ['true→false', 'false→true'])
  for (const line of ['is_true = 1', 'trueish()', 'falsey', 'TRUE', 'x.true', 'while (true) {', 'while True:']) {
    assert.deepEqual(boolean(line), [], line)
  }
})

test('number: an integer moves by one, 0 and 1 swap, a decimal keeps its fraction', () => {
  const number = of('number')
  assert.deepEqual(number('n = 0'), ['0→1'])
  assert.deepEqual(number('n = 1'), ['1→0'])
  assert.deepEqual(number('n = 2'), ['2→3'])
  assert.deepEqual(number('n = 41'), ['41→42'])
  assert.deepEqual(number('n = 9; m = 99'), ['9→10', '99→100'])
  assert.deepEqual(number('n = -1'), ['1→0'])
  assert.deepEqual(number('f = 0.5'), ['0.5→1.5'])
  assert.deepEqual(number('f = 2.0'), ['2.0→3.0'])
  assert.deepEqual(number('f = 10.25'), ['10.25→11.25'])
  assert.deepEqual(number('f = 1.5'), ['1.5→2.5'], 'only the bare integer 1 becomes 0')
  assert.deepEqual(number('f = 9.75'), ['9.75→10.75'])
  assert.deepEqual(number('big = 9007199254740993'), ['9007199254740993→9007199254740994'])
  assert.deepEqual(number('a[2] = b[i + 1]'), ['2→3', '1→0'])
  assert.deepEqual(number('clamp(x, 0, 100)'), ['0→1', '100→101'])
  assert.deepEqual(number('for i in 0..10 {'), ['0→1', '10→11'], 'a range is not a member access')
  assert.deepEqual(number('speed * 2.0f + 10L'), ['2.0→3.0', '10→11'], 'the type suffix stays')
})

test('number: hexadecimal, octal, binary and exponent literals are left alone', () => {
  for (const line of ['m = 0x1F', 'm = 0XFF', 'm = 0o17', 'm = 0b101', 'm = 0755', 'm = 007']) untouched(line)
  for (const line of ['e = 1e9', 'e = 1E9', 'e = 1.5e-3', 'e = 2.5E+10', 'e = 1e-3', 'e = 6.02e23']) untouched(line)
  untouched('n = 1_000_000')
  untouched('n = 10n')
})

test('number: digits in an identifier, after a member dot or in a dotted chain are left alone', () => {
  for (const line of ['vec2', 'x1', 'x1 = vec2', 'uint8_t', 'a.1', 'pair.0', '1.2.3', 'v1.2.3', '127.0.0.1', '$1']) {
    untouched(line)
  }
  assert.deepEqual(of('number')('x1 = vec2(3, y2)'), ['3→4'])
  untouched('released 2024-01-15')
})

test('number: a count the compiler checks against something else is left alone', () => {
  const number = of('number')
  assert.deepEqual(number('case 1: return 2;'), ['2→3'], 'a second "case 0:" would not compile')
  assert.deepEqual(number('let grid: [u8; 4] = [0; 4];'), ['0→1'], 'Rust array lengths')
  assert.deepEqual(number('var cells [3]int'), [], 'a Go array type')
  assert.deepEqual(number('z_stream strm = {0};'), [], 'the C zero initializer')
  assert.deepEqual(number('int a[] = {0, 1};'), ['0→1', '1→0'])
})

test('a line longer than 4000 characters is generated text and is not mutated', () => {
  const long = `x = [${'1, '.repeat(1400)}1]`
  assert.ok(long.length > 4000)
  assert.deepEqual(perLine(['a = 1', long, 'b = 2'], PATH), [['1→0'], [], ['2→3']])
  const stillScanned = `s = ${'x + '.repeat(1000)}"""`
  assert.deepEqual(perLine([stillScanned, 'text: c - 3', '"""; d = 4'], 'a.py'), [[], [], ['4→5']])
})

test('bound: min( and max( are swapped where they are called', () => {
  const bound = of('bound')
  assert.deepEqual(bound('m = min(a, b)'), ['min→max'])
  assert.deepEqual(bound('m = max(a, b)'), ['max→min'])
  assert.deepEqual(bound('m = Math.max(1, Math.min(x, 9))'), ['max→min', 'min→max'])
  assert.deepEqual(bound('m = a.min(b)'), ['min→max'])
  assert.deepEqual(bound('m = std::cmp::max(a, b);'), ['max→min'])
  assert.deepEqual(bound('return max(hp - amount, 0)'), ['max→min'])
  assert.deepEqual(bound('m = math.Max(a, b) + minf(c, d) + maxi(e, f) + fmin(g, h)'), [
    'Max→Min',
    'minf→maxf',
    'maxi→mini',
    'fmin→fmax',
  ])
})

test('bound: minimum, min_value, self.min without a call, and definitions are left alone', () => {
  const bound = of('bound')
  for (const line of [
    'minimum(a, b)',
    'min_value = 3',
    'x = self.min',
    'self.min = 3',
    'lo = stats.max + 1',
    'maximum = find_max(xs)',
    'def min(a, b):',
    'function max(a, b) {',
    'func max(a: int, b: int) -> int:',
    'pub fn min(self, other: Self) -> Self {',
    'static int max(int a, int b)',
    'func (s Stats) Max() float64 {',
    '  max(other) {',
  ]) {
    assert.deepEqual(bound(line), [], line)
  }
})

test('bound: a file that declares only one of the pair keeps its unqualified calls', () => {
  const bound = of('bound')
  assert.deepEqual(bound('use std::cmp::max;\nlet m = max(a, b);'), [], 'there is no min to call')
  assert.deepEqual(bound('int max(int a, int b);\nint m = max(a, b);'), [])
  assert.deepEqual(bound('const { min } = Math\nconst m = min(a, b) + Math.max(c, d)'), ['max→min'])
  assert.deepEqual(bound('use std::cmp::{max, min};\nlet m = max(a, b);'), ['max→min'])
})

test('a mutant says where it is: 1-based line, 0-based column, exact before and after', () => {
  const mutants = list('let a = 1\nif (a < 2 && ok) a += 3\n')
  assert.deepEqual(
    mutants.map(({ id, ...rest }) => rest),
    [
      { path: PATH, line: 1, column: 8, operator: 'number', before: '1', after: '0' },
      { path: PATH, line: 2, column: 6, operator: 'relational', before: '<', after: '<=' },
      { path: PATH, line: 2, column: 8, operator: 'number', before: '2', after: '3' },
      { path: PATH, line: 2, column: 10, operator: 'logical', before: '&&', after: '||' },
      { path: PATH, line: 2, column: 19, operator: 'assignment', before: '+=', after: '-=' },
      { path: PATH, line: 2, column: 22, operator: 'number', before: '3', after: '4' },
    ],
  )
  for (const mutant of mutants) {
    assert.deepEqual(Object.keys(mutant), ['id', 'path', 'line', 'column', 'operator', 'before', 'after'])
  }
})

test('mutants come in file order: by line, then by column', () => {
  const text = ['z = a - 1 if b >= 2 and c else max(d, 3.5)', '', 'y += x * 2 or True'].join('\n')
  const mutants = list(text)
  const position = mutants.map((mutant) => mutant.line * 1000 + mutant.column)
  assert.deepEqual(position, [...position].sort((a, b) => a - b))
  assert.deepEqual(swaps(text), [
    '-→+',
    '1→0',
    '>=→>',
    '2→3',
    'and→or',
    'max→min',
    '3.5→4.5',
    '+=→-=',
    '*→/',
    '2→3',
    'or→and',
    'True→False',
  ])
})

test('an empty text and a text without logic have no mutants', () => {
  assert.deepEqual(list(''), [])
  assert.deepEqual(list('\n\n\n'), [])
  assert.deepEqual(list('name\n  other_name\n'), [])
})

test('listMutants refuses a text or a path that is not a string, and an unknown operator', () => {
  assert.throws(() => listMutants(null, { path: PATH }), isUsage)
  assert.throws(() => listMutants('a < b', {}), isUsage)
  assert.throws(() => listMutants('a < b'), isUsage)
  assert.throws(() => listMutants('a < b', { path: PATH, operators: ['relatonal'] }), isUsage)
  assert.throws(() => listMutants('a < b', { path: PATH, operators: ['null'] }), isUsage)
})

// ---------------------------------------------------------------------------------------------------
// Strings

test('nothing is mutated inside single, double or backtick strings', () => {
  untouched("s = 'a + b < c and 1 == 2'")
  untouched('s = "a - b >= c || true"')
  untouched('s = `a * b != c or min(1, 2)`')
  produces('s = "a - b"; n = k - 1', ['-→+', '1→0'])
  produces("s = 'x < y' if a < b else 'x >= y'", ['<→<='])
})

test('an escaped quote does not end a string', () => {
  produces('s = "say \\"a - b\\" + 1"; n = 2', ['2→3'])
  produces("s = 'it\\'s a - b'; n = 2", ['2→3'])
  produces('s = "ends with a backslash \\\\"; n = a - 2', ['-→+', '2→3'])
})

test('a # or // inside a string does not start a comment', () => {
  produces('color = "#ff0000"; n = a - 1', ['-→+', '1→0'])
  produces("url = 'http://example.com/a?b=1'; n = a * 2", ['*→/', '2→3'])
  produces('tag = "a # b // c"; n = 3 # trailing 4', ['3→4'])
})

test('a quote character inside another kind of string is text', () => {
  produces(`s = "it's"; n = a - 1; t = 'say "hi"'`, ['-→+', '1→0'])
  produces("c = '\"'; d = a - 1", ['-→+', '1→0'])
})

test('triple-quoted strings are strings across lines', () => {
  const lines = [
    'x = 1',
    '"""',
    'doc: a + b == 2 and c < 3',
    "it's fine: c - 1",
    '"""',
    'y = 2',
    "z = '''one line: a - 1''' ; w = 3",
    "text = '''",
    'still text: 4 * 5 # 6',
    "''' ; v = 7 - u",
  ]
  assert.deepEqual(perLine(lines, 'doc.py'), [
    ['1→0'],
    [],
    [],
    [],
    [],
    ['2→3'],
    ['3→4'],
    [],
    [],
    ['7→8', '-→+'],
  ])
})

test('a backtick string runs over lines; the code of its ${ } is code', () => {
  const lines = [
    'const s = `total: ${count + 1} of 5 - more',
    '  a - b and 2 * 3',
    '` + suffix',
    'const t = `x ${ok ? `in ${n - 1} - y` : "p - q"} z - w`',
    'const u = 2',
  ]
  assert.deepEqual(perLine(lines, 'page.mjs'), [['+→-', '1→0'], [], [], ['-→+', '1→0'], ['2→3']])
})

test('a regular expression literal is not code', () => {
  untouched('const re = /^a+ - b == c$/')
  produces('if (/\\s*=\\s*/.test(line) && n > 1) go()', ['&&→||', '>→>=', '1→0'])
  produces('const parts = text.split(/"/); const n = parts.length - 1', ['-→+', '1→0'])
  produces('const half = total / 2 / scale', ['/→*', '2→3', '/→*'])
})

test('a quoted string ends with its line unless the line ends with a backslash', () => {
  assert.deepEqual(perLine(['s = "unterminated a - 1', 'n = b - 2'], PATH), [[], ['-→+', '2→3']])
  assert.deepEqual(perLine(['s = "continued a - 1 \\', 'still text - 2"; n = 3'], PATH), [[], ['3→4']])
})

// ---------------------------------------------------------------------------------------------------
// Comments

test('nothing is mutated in a // or # comment', () => {
  produces('x = 1 // a + b < c', ['1→0'])
  produces('x = 1 # a + b < c', ['1→0'])
  untouched('// x = 1 + 2')
  untouched('    # x = 1 + 2 and True')
  untouched('/// doc: a - 1')
  untouched('## doc: a - 1')
})

test('a # is a comment only at the start of the line or after whitespace', () => {
  produces('x = this.#count + 1', ['+→-', '1→0'])
  produces('x = a#b - 1', ['-→+', '1→0'])
})

test('nothing is mutated in a /* */ comment, on one line or over several', () => {
  const lines = [
    'a = 1',
    '/* b = 2 + 3',
    ' * c < d and e',
    ' */ f = 4',
    'g = 5 /* h = 6 */ + 7',
    '/** i = 8 */',
    'j = 9',
  ]
  assert.deepEqual(perLine(lines, 'a.c'), [['1→0'], [], [], ['4→5'], ['5→6', '+→-', '7→8'], [], ['9→10']])
})

test('nothing is mutated on a line starting with -- or ;, or after a spaced --', () => {
  untouched('-- x = 1 + 2')
  untouched('  -- x = 1 + 2')
  untouched('; x = 1 + 2')
  untouched('--i; a = b + 1', 'the whole line is skipped')
  produces('local x = 1 -- then 2 + 3', ['1→0'])
  produces('for (i = n; i --> 0;) total += i', ['0→1', '+=→-='])
  produces('x = --i + 1', ['+→-', '1→0'])
  assert.deepEqual(perLine(['--[[ a = 1 + 2', 'b = 3 ]] c = 4', 'd = 5'], 'x.lua'), [[], ['4→5'], ['5→6']])
})

test('preprocessor lines are skipped', () => {
  for (const line of [
    '#include <stdio.h>',
    '#include "ring.h"',
    '#define LIMIT 10 + 2',
    '#define MAX(a, b) ((a) > (b) ? (a) : (b))',
    '#if VERSION >= 2',
    '  #ifdef DEBUG',
    '#ifndef RING_H',
    '#endif',
    '#pragma pack(1)',
    '# define SPACED 1',
  ]) {
    untouched(line)
  }
})

test('import-like lines are skipped', () => {
  for (const line of [
    "import { a } from './a.mjs'",
    'import os, sys',
    'import java.util.*;',
    'from math import floor',
    'from . import helpers as h2',
    '#include <vector>',
    'using System.Collections.Generic;',
    'using namespace std;',
    'use std::collections::HashMap;',
    'pub use crate::shapes::{Circle, Square};',
    "require('./setup')(1 + 2)",
    'extends Node2D',
    'class_name Player2',
    'package main',
    'preload("res://bullet.tscn")',
    'const Bullet = preload("res://bullet" + "2.tscn")',
    'const Scene := preload("res://level1.tscn")',
    'var icon = load("res://icon" + str(1) + ".png")',
    "const fs = require('node:fs')",
    'let path = require("path")',
    'local json = require("json")',
    "const mod = await import('./mod' + 1)",
    "export * from './all.js'",
    "export { a as b } from './a.js'",
    'if __name__ == "__main__":',
  ]) {
    untouched(line)
  }
})

test('a line that merely looks like an import is mutated', () => {
  produces('important = 1', ['1→0'])
  produces('fromage = 2', ['2→3'])
  produces('user_count = used - 1', ['-→+', '1→0'])
  produces('const limit = load_factor * 2', ['*→/', '2→3'])
  produces('var total = required + 1', ['+→-', '1→0'])
  produces('packages = 3', ['3→4'])
})

test('an annotation that opens a line is skipped with its arguments, the rest of the line is not', () => {
  produces('@export_range(0, 100) var speed := 300.0', ['300.0→301.0'])
  produces('@export var hp = 5', ['5→6'])
  untouched('@lru_cache(maxsize=128)')
  untouched('@pytest.mark.parametrize("a,b", [(1, 2)])')
  produces('@Override public int size() { return count - 1; }', ['-→+', '1→0'])
})

// ---------------------------------------------------------------------------------------------------
// Angle brackets

test('angle brackets of generics, shifts, arrows and tags are not comparisons', () => {
  for (const line of [
    'Array<int> items',
    'Map<String, List<T>> index = new HashMap<>();',
    'x << y',
    'x >> y',
    'const f = () => y',
    'const g = (a) => { return a }',
    'return <div>hello</div>',
    'const el = <div className="a">',
    '<br/>',
    'return <Foo',
    'std::vector<std::string> names;',
    'let v: Vec<u8>= bytes;',
    'let n = parse::<i32>(text);',
    'let all = rows.collect::<Vec<_>>();',
    'fn largest<T: PartialOrd>(list: &[T]) -> &T {',
    'Box<dyn Fn(i32) -> i32> handler',
    'ch <- value',
    'value := <-ch',
    'a <=> b',
    'for i in 0..<n {',
    'template<typename T> T twice(T v);',
    'std::vector< int > spaced;',
    'p->q',
  ]) {
    assert.deepEqual(of('relational')(line), [], line)
  }
})

test('angle brackets between two operands are comparisons', () => {
  const relational = of('relational')
  assert.deepEqual(relational('a < b'), ['<→<='])
  assert.deepEqual(relational('if (n>0)'), ['>→>='])
  assert.deepEqual(relational('while i <= len(x):'), ['<=→<'])
  assert.deepEqual(relational('for (int i=0;i<n;i++)'), ['<→<='])
  assert.deepEqual(relational('if a < b and c > d:'), ['<→<=', '>→>='])
  assert.deepEqual(relational('return items[i] > items[j]'), ['>→>='])
  assert.deepEqual(relational('if (p->len > q->len) swap(p, q);'), ['>→>='])
  assert.deepEqual(relational('if x > *max { *max = x; }'), ['>→>='])
  assert.deepEqual(relational('List<Integer> xs = ys.stream().filter(y -> y > 0).toList();'), ['>→>='])
  assert.deepEqual(relational('const keep = items.filter((item) => item.qty>=min)'), ['>=→>'])
})

test('when an unspaced bracket could pair with another one on the line, it is left alone', () => {
  const relational = of('relational')
  assert.deepEqual(relational('if (a<b && c>d)'), [])
  assert.deepEqual(relational('x = a<b ? y : c>d'), [])
  assert.deepEqual(relational('if (a<b) return p->q;'), ['<→<='], '-> does not pair')
  assert.deepEqual(relational('a <b'), [], 'half-spaced: unsure')
})

// ---------------------------------------------------------------------------------------------------
// Languages

test('JavaScript', () => {
  const lines = [
    "import { round } from './money.mjs'",
    "const { tax } = require('./rates.cjs')",
    '',
    '// total = price * qty + 1',
    'export function total(items, coupon = null) {',
    '  let sum = 0',
    '  for (let i = 0; i < items.length; i++) {',
    '    if (items[i].qty <= 0 || !items[i].price) continue',
    '    sum += items[i].price * items[i].qty',
    '  }',
    '  const label = `${items.length - 1} more, total: ${sum} - coupon`',
    "  if (coupon !== null && coupon.code === 'HALF-OFF') sum /= 2",
    '  const fee = sum >= 100 ? 0 : Math.min(sum * 0.1, 7.5)',
    '  const pick = (a, b) => (a > b ? a : b)',
    '  const tags = /^a+ - b$/.test(label) ? [] : new Map<string, Array<number>>()',
    '  return { ok: true, label, total: round(sum + fee), pick, tags }',
    '}',
  ]
  assert.deepEqual(perLine(lines, 'src/cart.mjs'), [
    [],
    [],
    [],
    [],
    [],
    ['0→1'],
    ['0→1', '<→<='],
    ['<=→<', '0→1', '||→&&'],
    ['+=→-=', '*→/'],
    [],
    ['-→+', '1→0'],
    ['!==→===', '&&→||', '===→!==', '/=→*=', '2→3'],
    ['>=→>', '100→101', '0→1', 'min→max', '*→/', '0.1→1.1', '7.5→8.5'],
    ['>→>='],
    [],
    ['true→false', '+→-'],
    [],
  ])
})

test('Python', () => {
  const lines = [
    'import math',
    'from typing import List',
    '',
    'def spread(values: List[float], trim=0.1) -> float:',
    '    """Return max - min after trimming.',
    '',
    '    >>> spread([1, 2, 3]) == 2',
    '    """',
    '    if not values or trim >= 0.5:',
    '        return 0.0',
    '    k = int(len(values) * trim)',
    '    kept = sorted(values)[k:len(values) - k]  # drop k on each side: a - b',
    '    half = len(kept) // 2 + 1',
    "    label = 'n=%d - ok' % half",
    '    while True:',
    '        if kept[0] != kept[-1] and half > 1:',
    '            break',
    '        return -1',
    '    return max(kept) - min(kept) if label else 2 ** 10',
    '',
    "if __name__ == '__main__':",
    '    print(spread([1, 2, 3]))',
  ]
  assert.deepEqual(perLine(lines, 'tools/stats.py'), [
    [],
    [],
    [],
    ['0.1→1.1'],
    [],
    [],
    [],
    [],
    ['or→and', '>=→>', '0.5→1.5'],
    ['0.0→1.0'],
    ['*→/'],
    ['-→+'],
    ['2→3', '+→-', '1→0'],
    [],
    [],
    ['0→1', '!=→==', '1→0', 'and→or', '>→>=', '1→0'],
    [],
    ['1→0'],
    ['max→min', '-→+', 'min→max', '2→3', '10→11'],
    [],
    [],
    ['1→0', '2→3', '3→4'],
  ])
})

test('GDScript', () => {
  const lines = [
    'extends CharacterBody2D',
    'class_name Player',
    '',
    'const SPEED := 300.0',
    'const Bullet = preload("res://bullet.tscn")',
    '@export_range(0, 10) var max_hp: int = 5',
    'var hp := max_hp',
    '',
    'func take_damage(amount: int) -> bool:',
    '\t# hp - amount could go below 0',
    '\tif amount <= 0 or hp == 0:',
    '\t\treturn false',
    '\thp = max(hp - amount, 0)',
    '\t$Label.text = "HP: %d / %d" % [hp, max_hp]',
    '\tif hp < max_hp / 2 and not is_on_floor():',
    '\t\tvelocity.y += SPEED * 0.5',
    '\treturn true',
  ]
  assert.deepEqual(perLine(lines, 'player.gd'), [
    [],
    [],
    [],
    ['300.0→301.0'],
    [],
    ['5→6'],
    [],
    [],
    [],
    [],
    ['<=→<', '0→1', 'or→and', '==→!=', '0→1'],
    ['false→true'],
    ['max→min', '-→+', '0→1'],
    [],
    ['<→<=', '/→*', '2→3', 'and→or'],
    ['+=→-=', '*→/', '0.5→1.5'],
    ['true→false'],
  ])
})

test('C', () => {
  const lines = [
    '#include <stddef.h>',
    '#define RING_SIZE 8',
    '',
    '/* push: head + 1 wraps',
    ' * when head == RING_SIZE - 1 */',
    'static int ring_push(struct ring *r, const char * item)',
    '{',
    '    size_t next = (r->head + 1) % RING_SIZE;',
    "    if (next == r->tail || *item == '\\0') return -1;",
    '    r->items[r->head] = item;',
    '    r->head = next;',
    '    r->count++;',
    '    for (int i=0;i<r->count;i++) r->sum += i * 2;',
    '    return r->count > 0 && r->sum != 0 ? 0 : 1;',
    '}',
  ]
  assert.deepEqual(perLine(lines, 'src/ring.c'), [
    [],
    [],
    [],
    [],
    [],
    [],
    [],
    ['+→-', '1→0'],
    ['==→!=', '||→&&', '==→!=', '1→0'],
    [],
    [],
    [],
    ['0→1', '<→<=', '+=→-=', '*→/', '2→3'],
    ['>→>=', '0→1', '&&→||', '!=→==', '0→1', '0→1', '1→0'],
    [],
  ])
})

test('Go', () => {
  const lines = [
    'package queue',
    '',
    'import "fmt"',
    '',
    'func (q *Queue) Drain(out chan<- int, limit int) (n int) {',
    '\tfor n < limit && len(q.items) > 0 {',
    '\t\tout <- q.items[0] * 2',
    '\t\tq.items = q.items[1:]',
    '\t\tn++',
    '\t}',
    '\tif n == 0 {',
    '\t\tfmt.Println("empty: n - 1")',
    '\t}',
    '\treturn n',
    '}',
  ]
  assert.deepEqual(perLine(lines, 'queue.go'), [
    [],
    [],
    [],
    [],
    [],
    ['<→<=', '&&→||', '>→>=', '0→1'],
    ['0→1', '*→/', '2→3'],
    ['1→0'],
    [],
    [],
    ['==→!=', '0→1'],
    [],
    [],
    [],
    [],
  ])
})

test('Rust', () => {
  const lines = [
    'use std::cmp::Ordering;',
    '',
    "pub fn widest<'a, T: Ord + Copy>(rows: &'a [Vec<T>], floor: usize) -> Option<&'a Vec<T>> {",
    '    let mut best: Option<&Vec<T>> = None;',
    '    for row in rows.iter().filter(|r| r.len() >= floor) {',
    '        if best.map_or(true, |b| row.len() > b.len()) {',
    '            best = Some(row);',
    '        }',
    '    }',
    "    let sep = if floor == 0 { '-' } else { '+' };",
    '    let total = rows.iter().map(|r| r.len()).sum::<usize>() + 1;',
    '    let _ = std::thread::spawn(move || total - 1);',
    '    println!("{} {}", sep, total << 2);',
    '    best',
    '}',
  ]
  assert.deepEqual(perLine(lines, 'src/window.rs'), [
    [],
    [],
    [],
    [],
    ['>=→>'],
    ['true→false', '>→>='],
    [],
    [],
    [],
    ['==→!=', '0→1'],
    ['+→-', '1→0'],
    ['-→+', '1→0'],
    ['2→3'],
    [],
    [],
  ])
})

test('Rust: a lifetime is not the start of a string', () => {
  const line = 'const NAME: &\'static str = "it\'s a - b"; const N: usize = 4 - 1;'
  assert.deepEqual(swaps(line, { path: 'src/name.rs' }), ['4→5', '-→+', '1→0'])
  assert.deepEqual(swaps("let c = '-'; let q = '\\''; let n = a - 1;", { path: 'src/name.rs' }), ['-→+', '1→0'])
})

test('Rust: quoted and raw strings run over lines', () => {
  const lines = [
    'let query = "SELECT a - 1',
    '    FROM t WHERE b < 2";',
    'let n = 3;',
    'let template = r#"',
    '  "quoted" a + 4 \\',
    '"# ; let m = 5;',
    'let path = r"C:\\dir\\"; let k = 6;',
  ]
  assert.deepEqual(perLine(lines, 'src/sql.rs'), [[], [], ['3→4'], [], [], ['5→6'], ['6→7']])
})

test('Lua: ~= is "not equal", # is the length operator, [[ ]] is a string', () => {
  const lines = [
    'local json = require("json")',
    '-- add: count + 1',
    'function Inventory:add(item, amount)',
    '  amount = amount or 1',
    '  if #self.items >= self.size and amount ~= 0 then',
    '    return false, "full - " .. item.name',
    '  end',
    '  local held = self.items[item.id] == nil and 0 or self.items[item.id]',
    '  self.items[item.id] = math.min(held + amount, 99) --stack',
    '  return true, [[ok - 1]]',
    'end',
  ]
  assert.deepEqual(perLine(lines, 'inventory.lua'), [
    [],
    [],
    [],
    ['or→and', '1→0'],
    ['>=→>', 'and→or', '~=→==', '0→1'],
    ['false→true'],
    [],
    ['==→~=', 'and→or', '0→1', 'or→and'],
    ['min→max', '+→-', '99→100'],
    ['true→false'],
    [],
  ])
})

test('// divides in Python and GDScript and starts a comment elsewhere', () => {
  assert.deepEqual(swaps('half = total // 2 + 1', { path: 'a.py' }), ['2→3', '+→-', '1→0'])
  assert.deepEqual(swaps('half = total // 2 + 1', { path: 'a.gd' }), ['2→3', '+→-', '1→0'])
  assert.deepEqual(swaps('half = total // 2 + 1', { path: 'a.js' }), [])
  assert.deepEqual(swaps('half = total // 2 + 1', { path: 'a.txt' }), [])
})

// ---------------------------------------------------------------------------------------------------
// Restrictions

const MIXED = [
  'limit = 10',
  'if count < limit and ready:',
  '    count += step * 2',
  '# count - 1',
  'done = count >= limit or False',
  'best = max(count, 1)',
].join('\n')

test('lines restricts the mutants to the given 1-based lines', () => {
  const all = list(MIXED)
  assert.deepEqual([...new Set(all.map((mutant) => mutant.line))], [1, 2, 3, 5, 6])
  assert.deepEqual(list(MIXED, { lines: [2, 5] }), all.filter((mutant) => mutant.line === 2 || mutant.line === 5))
  assert.deepEqual(list(MIXED, { lines: new Set([3]) }), all.filter((mutant) => mutant.line === 3))
  assert.deepEqual(list(MIXED, { lines: [4, 99] }), [])
  assert.deepEqual(list(MIXED, { lines: [] }), [])
  assert.deepEqual(list(MIXED, { lines: null }), all)
})

test('operators restricts the mutants to the given operator ids', () => {
  const all = list(MIXED)
  for (const { id } of OPERATORS) {
    const expected = all.filter((mutant) => mutant.operator === id)
    assert.ok(expected.length > 0, `${id} occurs in the sample`)
    assert.deepEqual(list(MIXED, { operators: [id] }), expected)
  }
  assert.deepEqual(
    list(MIXED, { operators: new Set(['number', 'bound']) }),
    all.filter((mutant) => mutant.operator === 'number' || mutant.operator === 'bound'),
  )
  assert.deepEqual(list(MIXED, { operators: [] }), [])
  assert.deepEqual(
    list(MIXED, { operators: ['logical'], lines: [5] }).map((mutant) => mutant.before),
    ['or'],
  )
})

// ---------------------------------------------------------------------------------------------------
// Identity

test('an id is 12 hexadecimal characters and unique in its file', () => {
  const ids = list(MIXED).map((mutant) => mutant.id)
  for (const id of ids) assert.match(id, /^[0-9a-f]{12}$/)
  assert.equal(new Set(ids).size, ids.length)
})

test('an id is the SHA-1 of path, operator, before, after, line text, line occurrence and site index', () => {
  const sha = (parts) => createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 12)
  const text = 'x = 1\n  if a < b and c < d:\nx = 1\n\tif a < b and c < d:  \n'
  const sites = list(text, { operators: ['relational'] })
  assert.deepEqual(
    sites.map((mutant) => mutant.id),
    [
      sha([PATH, 'relational', '<', '<=', 'if a < b and c < d:', 0, 0]),
      sha([PATH, 'relational', '<', '<=', 'if a < b and c < d:', 0, 1]),
      sha([PATH, 'relational', '<', '<=', 'if a < b and c < d:', 1, 0]),
      sha([PATH, 'relational', '<', '<=', 'if a < b and c < d:', 1, 1]),
    ],
  )
  const [first, second] = list(text, { operators: ['number'] })
  assert.equal(first.id, sha([PATH, 'number', '1', '0', 'x = 1', 0, 0]))
  assert.equal(second.id, sha([PATH, 'number', '1', '0', 'x = 1', 1, 0]))
})

test('the same text gives the same mutants with the same ids', () => {
  assert.deepEqual(list(MIXED), list(MIXED))
})

test('ids do not change when unrelated lines are inserted above or removed', () => {
  const before = list(MIXED)
  const shifted = list(`# a new comment\nextra = 7\n\n${MIXED}`)
  const kept = shifted.filter((mutant) => mutant.line > 3)
  assert.deepEqual(
    kept.map((mutant) => mutant.id),
    before.map((mutant) => mutant.id),
  )
  assert.deepEqual(
    kept.map((mutant) => mutant.line),
    before.map((mutant) => mutant.line + 3),
  )
  const without = list(MIXED.split('\n').slice(1).join('\n'))
  assert.deepEqual(
    without.map((mutant) => mutant.id),
    before.filter((mutant) => mutant.line > 1).map((mutant) => mutant.id),
  )
})

test('ids do not change when the indentation of the line changes', () => {
  const flat = list('if a < b:\n    n += 1')
  const nested = list('        if a < b:\n\t\t\tn += 1')
  assert.deepEqual(
    nested.map((mutant) => mutant.id),
    flat.map((mutant) => mutant.id),
  )
})

test('the two copies of an identical line have different ids', () => {
  const [first, second] = list('n += 1\nreset()\nn += 1', { operators: ['assignment'] })
  assert.equal(first.line, 1)
  assert.equal(second.line, 3)
  assert.notEqual(first.id, second.id)
  const [, , later] = list('n += 1\nn += 1\nn += 1', { operators: ['assignment'] })
  assert.notEqual(later.id, first.id)
  assert.notEqual(later.id, second.id)
})

test('ids depend on the path and not on lines or operators', () => {
  const all = list(MIXED)
  const elsewhere = listMutants(MIXED, { path: 'other/file.txt' })
  assert.equal(elsewhere.length, all.length)
  for (const [index, mutant] of all.entries()) assert.notEqual(elsewhere[index].id, mutant.id)
  const narrow = list(MIXED, { lines: [5], operators: ['logical', 'relational'] })
  assert.deepEqual(
    narrow.map((mutant) => mutant.id),
    all
      .filter((mutant) => mutant.line === 5 && ['logical', 'relational'].includes(mutant.operator))
      .map((mutant) => mutant.id),
  )
})

// ---------------------------------------------------------------------------------------------------
// applyMutant

const SOURCE = [
  'import os',
  'limit = 10  # at most 10 - 1',
  'def step(count, ready=True):',
  '    """count + 1 == 2"""',
  '    if count < limit and ready:',
  '        count += min(limit - count, 2) * 1.5',
  '    return count >= limit or count == 0',
  '',
].join('\n')

test('applyMutant replaces before with after at exactly one place, for every mutant', () => {
  const mutants = listMutants(SOURCE, { path: 'step.py' })
  assert.equal(mutants.length, 14)
  for (const mutant of mutants) {
    const mutated = applyMutant(SOURCE, mutant)
    assert.equal(mutated, spliced(SOURCE, mutant), describeMutant(mutant))
    assert.notEqual(mutated, SOURCE)
    assert.equal(mutated.length, SOURCE.length - mutant.before.length + mutant.after.length)
    const changedLinesCount = mutated.split('\n').filter((line, index) => line !== SOURCE.split('\n')[index]).length
    assert.equal(changedLinesCount, 1)
  }
})

test('applyMutant preserves \\r\\n line endings, and they do not change the mutants', () => {
  const windows = SOURCE.replaceAll('\n', '\r\n')
  const mutants = listMutants(windows, { path: 'step.py' })
  assert.deepEqual(mutants, listMutants(SOURCE, { path: 'step.py' }))
  for (const mutant of mutants) {
    const mutated = applyMutant(windows, mutant)
    assert.equal(mutated, spliced(windows, mutant))
    assert.equal(mutated.split('\r\n').length, windows.split('\r\n').length)
    assert.equal(mutated.replaceAll('\r\n', '').includes('\n'), false, 'no bare line feed appears')
  }
})

test('applyMutant keeps a missing final newline and mixed endings byte for byte', () => {
  const text = 'a = 1\r\nb = a < 2\nc = 3'
  const [mutant] = list(text, { operators: ['relational'] })
  assert.equal(applyMutant(text, mutant), 'a = 1\r\nb = a <= 2\nc = 3')
  const [last] = list(text, { lines: [3] })
  assert.equal(applyMutant(text, last), 'a = 1\r\nb = a < 2\nc = 4')
})

test('applyMutant finds a mutant again after unrelated lines were inserted or removed', () => {
  const mutants = listMutants(SOURCE, { path: 'step.py' })
  const grown = `# header\nimport sys\n${SOURCE}`
  const shrunk = SOURCE.split('\n').slice(1).join('\n')
  for (const mutant of mutants) {
    assert.equal(applyMutant(grown, mutant), spliced(grown, { ...mutant, line: mutant.line + 2 }))
    if (mutant.line > 1) assert.equal(applyMutant(shrunk, mutant), spliced(shrunk, { ...mutant, line: mutant.line - 1 }))
  }
})

test('applyMutant follows the identity, not a look-alike at the old position', () => {
  const [, second] = list('a < b\nc < d\n', { operators: ['relational'] })
  assert.equal(second.line, 2)
  assert.equal(applyMutant('x = 0\na < b\nc < d\n', second), 'x = 0\na < b\nc <= d\n')
})

test('applyMutant applies a mutant it cannot identify at its position when before stands there', () => {
  const manual = { id: 'manual', path: PATH, line: 2, column: 6, operator: 'relational', before: '<', after: '>' }
  assert.equal(applyMutant('x = 1\ny = a < b\n', manual), 'x = 1\ny = a > b\n')
  const custom = { ...manual, column: 4, operator: 'custom', before: 'a < b', after: 'b' }
  assert.equal(applyMutant('x = 1\ny = a < b\n', custom), 'x = 1\ny = b\n')
})

test('applyMutant throws E_MUTANT_STALE when the mutated construct is gone', () => {
  const text = 'if hp < max_hp:\n    heal()\n'
  const [mutant] = list(text, { operators: ['relational'] })
  assert.throws(() => applyMutant('if hp >= max_hp:\n    heal()\n', mutant), isStale)
  assert.throws(() => applyMutant('heal()\n', mutant), isStale)
  assert.throws(() => applyMutant('', mutant), isStale)
  assert.throws(() => applyMutant('# if hp < max_hp:\n', { ...mutant, column: 99 }), isStale)
  assert.throws(() => applyMutant(text, { ...mutant, id: 'unknown', line: 3 }), isStale)
  assert.throws(() => applyMutant(text, { ...mutant, id: 'unknown', line: 1, column: 4 }), isStale)
  assert.throws(() => applyMutant(text, { ...mutant, id: 'unknown', before: '' }), isStale)
  try {
    applyMutant('heal()\n', mutant)
    assert.fail('expected E_MUTANT_STALE')
  } catch (error) {
    assert.equal(error.details.id, mutant.id)
    assert.match(error.message, /no longer applies/)
  }
})

test('applyMutant refuses a text that is not a string and a mutant that is not an object', () => {
  assert.throws(() => applyMutant(null, nullMutant(PATH)), isUsage)
  assert.throws(() => applyMutant('a < b', null), isUsage)
  assert.throws(() => applyMutant('a < b', 'relational'), isUsage)
  assert.throws(() => applyMutant('a < b', { line: 1, column: 2, before: '<' }), isUsage)
})

// ---------------------------------------------------------------------------------------------------
// Null mutant

test('the null mutant has a stable id and appends exactly one newline', () => {
  const control = nullMutant('src/a.gd')
  assert.deepEqual(control, {
    id: control.id,
    path: 'src/a.gd',
    line: 0,
    column: 0,
    operator: 'null',
    before: '',
    after: '',
  })
  assert.deepEqual(Object.keys(control), ['id', 'path', 'line', 'column', 'operator', 'before', 'after'])
  assert.match(control.id, /^[0-9a-f]{12}$/)
  assert.equal(nullMutant('src/a.gd').id, control.id)
  assert.notEqual(nullMutant('src/b.gd').id, control.id)
  assert.equal(applyMutant('a < b', control), 'a < b\n')
  assert.equal(applyMutant('a < b\n', control), 'a < b\n\n')
  assert.equal(applyMutant('a < b\r\n', control), 'a < b\r\n\n')
  assert.equal(applyMutant('', control), '\n')
})

test('isNullMutant tells the control from a real mutant', () => {
  assert.equal(isNullMutant(nullMutant(PATH)), true)
  for (const mutant of list(MIXED)) assert.equal(isNullMutant(mutant), false)
  assert.equal(isNullMutant(null), false)
  assert.equal(isNullMutant(undefined), false)
  assert.equal(isNullMutant('null'), false)
  assert.equal(list(MIXED).some((mutant) => mutant.id === nullMutant(PATH).id), false)
})

// ---------------------------------------------------------------------------------------------------
// describeMutant

test('describeMutant gives one line for a person', () => {
  const text = `${'\n'.repeat(40)}\tif hp < max_hp:\n`
  const [mutant] = listMutants(text, { path: 'src/a.gd', operators: ['relational'] })
  assert.equal(
    describeMutant(mutant, text.split('\n')[40]),
    'src/a.gd:41 relational: "<" became "<=" in "if hp < max_hp:"',
  )
  assert.equal(describeMutant(mutant), 'src/a.gd:41 relational: "<" became "<="')
})

test('describeMutant trims the line and cuts it to 120 characters', () => {
  const long = `   total = ${'value + '.repeat(30)}1   `
  const [mutant] = list(long, { operators: ['number'] })
  const sentence = describeMutant(mutant, long)
  const shown = /in "(.*)"$/.exec(sentence)[1]
  assert.equal(shown.length, 120)
  assert.ok(shown.startsWith('total = value + value'))
  assert.ok(shown.endsWith('…'))
  assert.equal(sentence.includes('\n'), false)
  const exact = `n = ${'9'.repeat(116)}`
  assert.ok(describeMutant(list(exact)[0], exact).endsWith(`in "${exact}"`))
})

test('plantedTimeoutSec: ten times the clean run, at least ten seconds, never more than the command may take', () => {
  assert.equal(plantedTimeoutSec(0, 300), 10)
  assert.equal(plantedTimeoutSec(500, 300), 10)
  assert.equal(plantedTimeoutSec(3000, 300), 30)
  assert.equal(plantedTimeoutSec(3010, 300), 31)
  assert.equal(plantedTimeoutSec(60000, 300), 300)
  assert.equal(plantedTimeoutSec(100, 2), 2)
  assert.deepEqual([PLANTED_TIME_FACTOR, PLANTED_MIN_SECONDS], [10, 10])
})

test('describeMutant names the null mutant as the control', () => {
  const sentence = describeMutant(nullMutant('src/a.gd'))
  assert.match(sentence, /^src\/a\.gd null: /)
  assert.equal(sentence.includes('\n'), false)
})

// ---------------------------------------------------------------------------------------------------
// createRng and sampleMutants

test('createRng is deterministic for a seed and returns numbers in [0, 1)', () => {
  const take = (seed, n = 50) => {
    const rng = createRng(seed)
    return Array.from({ length: n }, () => rng())
  }
  assert.deepEqual(take(42), take(42))
  assert.deepEqual(take('night-2'), take('night-2'))
  assert.deepEqual(take(7), take('7'))
  assert.notDeepEqual(take(1), take(2))
  assert.notDeepEqual(take('a'), take('b'))
  const many = take('range', 5000)
  assert.ok(many.every((value) => value >= 0 && value < 1))
  assert.ok(new Set(many).size > 4900)
  const mean = many.reduce((sum, value) => sum + value, 0) / many.length
  assert.ok(mean > 0.45 && mean < 0.55, `mean ${mean}`)
})

/** A made-up mutant: only the fields sampleMutants looks at matter. */
const fake = (operator, line, column = 0, path = 'f.js') => ({
  id: `${path}:${line}:${column}:${operator}`,
  path,
  line,
  column,
  operator,
  before: 'x',
  after: 'y',
})
const SEEDS = [1, 2, 3, 'four', 'five', 6, 7, 8, 9, 10]

test('sampleMutants is deterministic for a seed', () => {
  const mutants = list(`${MIXED}\n${SOURCE}`)
  assert.equal(mutants.length, 25)
  for (const seed of SEEDS) {
    const sample = sampleMutants(mutants, { count: 8, seed })
    assert.deepEqual(sampleMutants(mutants, { count: 8, seed }), sample)
    assert.deepEqual(sampleMutants([...mutants], { count: 8, seed }), sample)
  }
  assert.deepEqual(sampleMutants(mutants, { count: 8, seed: 5 }), sampleMutants(mutants, { count: 8, seed: '5' }))
  const samples = SEEDS.map((seed) => sampleMutants(mutants, { count: 8, seed }).map((mutant) => mutant.id).join(' '))
  assert.ok(new Set(samples).size > 1, 'different seeds give different samples')
})

test('sampleMutants returns at most count mutants, each once, in file order, and leaves its input alone', () => {
  const mutants = list(`${MIXED}\n${SOURCE}`)
  const frozen = Object.freeze([...mutants])
  for (const count of [1, 2, 5, 13, mutants.length - 1]) {
    for (const seed of SEEDS) {
      const sample = sampleMutants(frozen, { count, seed })
      assert.equal(sample.length, count)
      const indexes = sample.map((mutant) => mutants.indexOf(mutant))
      assert.ok(indexes.every((index) => index >= 0), 'every pick is one of the mutants given')
      assert.deepEqual(indexes, [...new Set(indexes)].sort((a, b) => a - b), 'unique and in file order')
    }
  }
  assert.deepEqual(frozen, mutants)
})

test('sampleMutants returns everything when count is at least the number of mutants, nothing for 0', () => {
  const mutants = list(MIXED)
  assert.deepEqual(sampleMutants(mutants, { count: mutants.length, seed: 1 }), mutants)
  assert.deepEqual(sampleMutants(mutants, { count: mutants.length + 5, seed: 1 }), mutants)
  assert.deepEqual(sampleMutants(mutants, { count: Infinity, seed: 1 }), mutants)
  assert.deepEqual(sampleMutants(mutants, { count: 0, seed: 1 }), [])
  assert.deepEqual(sampleMutants(mutants, { count: 0.9, seed: 1 }), [])
  assert.equal(sampleMutants(mutants, { count: 3.7, seed: 1 }).length, 3)
  assert.deepEqual(sampleMutants([], { count: 4, seed: 1 }), [])
  assert.deepEqual(sampleMutants(new Set(mutants), { count: 99, seed: 1 }), mutants)
})

test('sampleMutants refuses a count that is not a number of at least 0', () => {
  const mutants = list(MIXED)
  assert.throws(() => sampleMutants(mutants, { seed: 1 }), isUsage)
  assert.throws(() => sampleMutants(mutants, { count: -1, seed: 1 }), isUsage)
  assert.throws(() => sampleMutants(mutants, { count: NaN, seed: 1 }), isUsage)
  assert.throws(() => sampleMutants(mutants, { count: '3', seed: 1 }), isUsage)
  assert.throws(() => sampleMutants(mutants), isUsage)
})

test('sampleMutants represents the operators in proportion to their mutants', () => {
  const mutants = [
    ...Array.from({ length: 60 }, (_, index) => fake('number', index + 1)),
    ...Array.from({ length: 30 }, (_, index) => fake('relational', index + 61)),
    ...Array.from({ length: 10 }, (_, index) => fake('boolean', index + 91)),
  ]
  for (const seed of SEEDS) {
    const picked = (count) => countBy(sampleMutants(mutants, { count, seed }), (mutant) => mutant.operator)
    assert.deepEqual(picked(10), { number: 6, relational: 3, boolean: 1 })
    assert.deepEqual(picked(20), { number: 12, relational: 6, boolean: 2 })
    assert.deepEqual(picked(50), { number: 30, relational: 15, boolean: 5 })
  }
})

test('sampleMutants gives every operator present at least one pick when count allows', () => {
  const mutants = [
    ...Array.from({ length: 96 }, (_, index) => fake('number', index + 1)),
    ...Array.from({ length: 3 }, (_, index) => fake('relational', index + 97)),
    fake('bound', 100),
  ]
  for (const seed of SEEDS) {
    const picked = (count) => countBy(sampleMutants(mutants, { count, seed }), (mutant) => mutant.operator)
    assert.deepEqual(picked(3), { number: 1, relational: 1, bound: 1 })
    assert.deepEqual(picked(5), { number: 3, relational: 1, bound: 1 })
    assert.deepEqual(picked(40), { number: 38, relational: 1, bound: 1 })
    assert.equal(Object.values(picked(2)).reduce((sum, n) => sum + n, 0), 2)
  }
  const real = list(`${MIXED}\n${SOURCE}`)
  const present = new Set(real.map((mutant) => mutant.operator))
  assert.equal(present.size, OPERATORS.length)
  for (const seed of SEEDS) {
    const sample = sampleMutants(real, { count: OPERATORS.length, seed })
    assert.deepEqual(new Set(sample.map((mutant) => mutant.operator)), present)
  }
})

test('sampleMutants puts no two picks on a line until every mutable line has one', () => {
  const operators = ['number', 'relational', 'logical', 'arithmetic']
  const mutants = Array.from({ length: 10 }, (_, line) =>
    operators.map((operator, column) => fake(operator, line + 1, column * 4)),
  ).flat()
  for (const seed of SEEDS) {
    const perLineCounts = (count) =>
      Object.values(countBy(sampleMutants(mutants, { count, seed }), (mutant) => mutant.line))
    assert.deepEqual(perLineCounts(6), [1, 1, 1, 1, 1, 1])
    assert.deepEqual(perLineCounts(10), Array(10).fill(1))
    const fourteen = perLineCounts(14)
    assert.equal(fourteen.length, 10, 'every line has a pick before any line has two')
    assert.deepEqual([...fourteen].sort(), [...Array(6).fill(1), ...Array(4).fill(2)])
    const thirty = perLineCounts(30)
    assert.deepEqual([...thirty].sort(), Array(10).fill(3))
    const firstRound = countBy(sampleMutants(mutants, { count: 8, seed }), (mutant) => mutant.operator)
    assert.deepEqual(firstRound, { number: 2, relational: 2, logical: 2, arithmetic: 2 })
    // In a later round an operator may find its remaining mutants on lines already used: off by one.
    const twoRounds = countBy(sampleMutants(mutants, { count: 20, seed }), (mutant) => mutant.operator)
    assert.deepEqual(Object.keys(twoRounds).sort(), [...operators].sort())
    for (const picks of Object.values(twoRounds)) assert.ok(picks >= 4 && picks <= 6, `${picks} of 20`)
  }
})

test('sampleMutants spreads over lines of uneven size, and over files', () => {
  const mutants = [
    ...Array.from({ length: 12 }, (_, column) => fake('number', 1, column)),
    fake('number', 2),
    fake('relational', 3),
    fake('number', 1, 0, 'g.js'),
  ]
  for (const seed of SEEDS) {
    const sample = sampleMutants(mutants, { count: 4, seed })
    assert.deepEqual(
      sample.map((mutant) => `${mutant.path}:${mutant.line}`),
      ['f.js:1', 'f.js:2', 'f.js:3', 'g.js:1'],
    )
    const six = sampleMutants(mutants, { count: 6, seed })
    assert.equal(six.filter((mutant) => mutant.path === 'f.js' && mutant.line === 1).length, 3)
  }
})

test('sampleMutants finds a line of its own for every operator when the lines are shared', () => {
  // a and b both live only on lines 1 and 2; c lives on 2 and 3: c must take 3 for all to fit.
  const tight = [fake('a', 1), fake('b', 1, 4), fake('a', 2), fake('b', 2, 4), fake('c', 2, 8), fake('c', 3)]
  // Three operators on two lines cannot all have a line of their own while line 9 has no pick.
  const crowded = [
    fake('a', 1),
    fake('b', 1, 4),
    fake('c', 1, 8),
    fake('a', 2),
    fake('b', 2, 4),
    fake('c', 2, 8),
    ...Array.from({ length: 6 }, (_, column) => fake('d', 9, column)),
    ...Array.from({ length: 6 }, (_, column) => fake('d', 10, column)),
  ]
  for (const seed of SEEDS) {
    const sample = sampleMutants(tight, { count: 3, seed })
    assert.deepEqual(sample.map((mutant) => mutant.operator).sort(), ['a', 'b', 'c'])
    assert.equal(new Set(sample.map((mutant) => mutant.line)).size, 3)
    const four = sampleMutants(crowded, { count: 4, seed })
    assert.deepEqual(four.map((mutant) => mutant.line).sort((a, b) => a - b), [1, 2, 9, 10])
    assert.equal(new Set(sampleMutants(crowded, { count: 6, seed }).map((mutant) => mutant.operator)).size, 4)
  }
})

test('sampleMutants: on random inputs a line gets a further pick only when the others are level or empty', () => {
  const rng = createRng('sample invariants')
  const operators = ['relational', 'logical', 'arithmetic', 'number', 'boolean']
  for (let round = 0; round < 60; round += 1) {
    const lineTotal = 1 + Math.floor(rng() * 12)
    const mutants = []
    for (let line = 1; line <= lineTotal; line += 1) {
      const onLine = 1 + Math.floor(rng() * 6)
      for (let column = 0; column < onLine; column += 1) {
        mutants.push(fake(operators[Math.floor(rng() * operators.length)], line, column))
      }
    }
    const count = Math.floor(rng() * (mutants.length + 2))
    const sample = sampleMutants(mutants, { count, seed: round })
    assert.equal(sample.length, Math.min(count, mutants.length))
    assert.equal(new Set(sample).size, sample.length)
    assert.deepEqual(sample, mutants.filter((mutant) => sample.includes(mutant)), 'file order')
    const available = countBy(mutants, (mutant) => mutant.line)
    const picked = countBy(sample, (mutant) => mutant.line)
    const most = Math.max(0, ...Object.values(picked))
    for (const line of Object.keys(available)) {
      const picks = picked[line] ?? 0
      assert.ok(picks >= most - 1 || picks === available[line], `line ${line}: ${picks} of ${available[line]}, most ${most}`)
    }
    assert.deepEqual(sampleMutants(mutants, { count, seed: round }), sample)
  }
})

test('sampleMutants on real text: distinct lines first', () => {
  const mutants = list(`${MIXED}\n${SOURCE}`)
  const mutableLines = new Set(mutants.map((mutant) => mutant.line)).size
  for (const seed of SEEDS) {
    const some = sampleMutants(mutants, { count: mutableLines - 2, seed })
    assert.equal(new Set(some.map((mutant) => mutant.line)).size, mutableLines - 2)
    const more = sampleMutants(mutants, { count: mutableLines + 3, seed })
    assert.equal(new Set(more.map((mutant) => mutant.line)).size, mutableLines)
  }
})

// ---------------------------------------------------------------------------------------------------
// changedLines

const PATCH = [
  'diff --git a/src/a.gd b/src/a.gd',
  'index 1111111..2222222 100644',
  '--- a/src/a.gd',
  '+++ b/src/a.gd',
  '@@ -1,4 +1,5 @@',
  ' extends Node',
  '+var hp = 3',
  ' ',
  ' func _ready():',
  ' \tpass',
  '@@ -10,6 +11,7 @@ func hit():',
  ' \ta',
  ' \tb',
  '-\tc',
  '+\tc2',
  '+\tc3',
  ' \td',
  ' \te',
  ' \tf',
  'diff --git a/my dir/b file.py b/my dir/b file.py',
  'index 3333333..4444444 100644',
  '--- a/my dir/b file.py\t',
  '+++ b/my dir/b file.py\t',
  '@@ -2,3 +2,4 @@ import os',
  ' x = 1',
  '-y = 2',
  '+y = 3',
  '+z = 4',
  ' w = 5',
  '\\ No newline at end of file',
  '',
].join('\n')

test('changedLines gives the new-file line numbers of the added lines, per file', () => {
  assert.deepEqual(changedLines(PATCH, 'src/a.gd'), new Set([2, 13, 14]))
  assert.deepEqual(changedLines(PATCH, 'my dir/b file.py'), new Set([3, 4]))
  assert.ok(changedLines(PATCH, 'src/a.gd') instanceof Set)
})

test('changedLines is empty for a path the patch does not touch', () => {
  assert.deepEqual(changedLines(PATCH, 'src/b.gd'), new Set())
  assert.deepEqual(changedLines(PATCH, 'a.gd'), new Set())
  assert.deepEqual(changedLines(PATCH, 'b/src/a.gd'), new Set())
  assert.deepEqual(changedLines(PATCH, 'my dir/b'), new Set())
  assert.deepEqual(changedLines('', 'src/a.gd'), new Set())
})

test('changedLines handles new files, deleted files, single-line hunks and CRLF patches', () => {
  const patch = [
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    'index 0000000..5555555',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1,3 @@',
    '+one',
    '+two',
    '+three',
    'diff --git a/gone.txt b/gone.txt',
    'deleted file mode 100644',
    '--- a/gone.txt',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-one',
    '-two',
    'diff --git a/one.txt b/one.txt',
    '--- a/one.txt',
    '+++ b/one.txt',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    '\\ No newline at end of file',
    'diff --git a/tail.txt b/tail.txt',
    '--- a/tail.txt',
    '+++ b/tail.txt',
    '@@ -7,0 +8 @@ context',
    '+appended',
  ].join('\n')
  assert.deepEqual(changedLines(patch, 'new.txt'), new Set([1, 2, 3]))
  assert.deepEqual(changedLines(patch, 'gone.txt'), new Set())
  assert.deepEqual(changedLines(patch, 'one.txt'), new Set([1]))
  assert.deepEqual(changedLines(patch, 'tail.txt'), new Set([8]))
  assert.deepEqual(changedLines(patch.replaceAll('\n', '\r\n'), 'new.txt'), new Set([1, 2, 3]))

  // The other side: what the patch took away, by the line numbers of the file before it.
  assert.deepEqual(removedLines(patch, 'gone.txt'), new Set([1, 2]))
  assert.deepEqual(removedLines(patch, 'new.txt'), new Set())
  assert.deepEqual(removedLines(patch, 'one.txt'), new Set([1]))
  assert.deepEqual(removedLines(patch, 'tail.txt'), new Set())
  assert.deepEqual(removedLines(patch.replaceAll('\n', '\r\n'), 'gone.txt'), new Set([1, 2]))
})

test('removedLines gives the old-file line numbers of the removed lines, per file', () => {
  assert.deepEqual(removedLines(PATCH, 'src/a.gd'), new Set([12]))
  assert.deepEqual(removedLines(PATCH, 'my dir/b file.py'), new Set([3]))
  assert.deepEqual(removedLines(PATCH, 'src/b.gd'), new Set())
  assert.deepEqual(removedLines(PATCH, 'a/src/a.gd'), new Set())
  assert.throws(() => removedLines(null, 'a'), isUsage)
  assert.throws(() => removedLines(PATCH, undefined), isUsage)
})

test('changedLines reads a hunk by its counts: added text that looks like a header is a line', () => {
  const patch = [
    'diff --git a/notes.txt b/notes.txt',
    '--- a/notes.txt',
    '+++ b/notes.txt',
    '@@ -1,3 +1,4 @@',
    ' keep',
    '--- a/src/other.txt',
    '+++ b/src/other.txt',
    '+@@ -1,1 +1,9 @@',
    ' keep too',
    'diff --git a/src/real.txt b/src/real.txt',
    '--- a/src/real.txt',
    '+++ b/src/real.txt',
    '@@ -4,2 +4,3 @@',
    ' context',
    '+added',
    ' context',
  ].join('\n')
  assert.deepEqual(changedLines(patch, 'notes.txt'), new Set([2, 3]))
  assert.deepEqual(changedLines(patch, 'src/other.txt'), new Set())
  assert.deepEqual(changedLines(patch, 'src/real.txt'), new Set([5]))
})

test('changedLines accepts a header without the b/ prefix and a quoted path', () => {
  const plain = ['--- src/a.py', '+++ src/a.py', '@@ -1,1 +1,2 @@', ' a', '+b'].join('\n')
  assert.deepEqual(changedLines(plain, 'src/a.py'), new Set([2]))
  const quoted = [
    'diff --git "a/caf\\303\\251/tab\\there.txt" "b/caf\\303\\251/tab\\there.txt"',
    '--- "a/caf\\303\\251/tab\\there.txt"',
    '+++ "b/caf\\303\\251/tab\\there.txt"',
    '@@ -1,1 +1,2 @@',
    ' a',
    '+b',
  ].join('\n')
  assert.deepEqual(changedLines(quoted, 'café/tab\there.txt'), new Set([2]))
})

test('changedLines refuses a patch or a path that is not a string', () => {
  assert.throws(() => changedLines(null, 'a'), isUsage)
  assert.throws(() => changedLines(PATCH, undefined), isUsage)
})

test('changedLines feeds listMutants: only the lines a change touched are mutated', () => {
  const text = ['import os', 'x = 1', 'y = 3', 'z = 4', 'w = 5'].join('\n')
  const touched = changedLines(PATCH, 'my dir/b file.py')
  assert.deepEqual(
    listMutants(text, { path: 'my dir/b file.py', lines: touched }).map((mutant) => `${mutant.line}: ${mutant.before}`),
    ['3: 3', '4: 4'],
  )
})

// ---------------------------------------------------------------------------------------------------
// Property

test('property: on random token soup listMutants never throws and every mutant applies cleanly', () => {
  const operands = [
    'a', 'b', 'x1', 'vec2', 'count', 'T', 'Node', 'self.min', 'i32', 'items[i]', 'f(x)', 'p->q',
    '0', '1', '2', '42', '0.5', '10.25', '0x1F', '1e9', '1.5e-3', '007', '2.0f',
    'true', 'false', 'True', 'False', 'min(a, b)', 'max(', 'Math.max(1, 2)', 'minimum(',
    '"a + b"', "'c < d'", '`e - 1`', 'Array<int>', 'Map<K, V>', 'é', '日本', '😀',
  ]
  const operators = [
    '<', '<=', '>', '>=', '==', '!=', '===', '!==', '~=', '<=>', '<<', '>>', '->', '=>', '<-',
    '&&', '||', 'and', 'or', 'not', '!', '&', '|',
    '+', '-', '*', '/', '%', '**', '//', '++', '--', '+=', '-=', '*=', '/=', '=',
  ]
  const noise = [
    '(', ')', '[', ']', '{', '}', '${', ',', '.', '..', ':', ';', '?', '@', '$', '#', '\\', '\t', '  ',
    '"', "'", '`', '"""', "'''", '/*', '*/', '--[[', ']]', '[[', '<div>', '</div>',
    'import ', 'from ', 'return ', 'if ', 'while ', 'case ', 'def ', 'fn ', '@export ', '#include ',
  ]
  const rng = createRng('token soup')
  const from = (tokens) => tokens[Math.floor(rng() * tokens.length)]
  const pick = () => {
    const roll = rng()
    if (roll < 0.42) return from(operands)
    return roll < 0.84 ? from(operators) : from(noise)
  }
  const paths = ['soup.txt', 'soup.js', 'soup.py', 'soup.gd', 'soup.lua', 'soup.rs', 'soup.c', 'soup.go']
  let lineCount = 0
  let mutantCount = 0
  const seenOperators = new Set()
  for (let documentIndex = 0; documentIndex < 40; documentIndex += 1) {
    const lines = Array.from({ length: 10 }, () => {
      const tokens = Array.from({ length: 1 + Math.floor(rng() * 12) }, pick)
      return tokens.join(rng() < 0.7 ? ' ' : '')
    })
    lineCount += lines.length
    const ending = documentIndex % 4 === 3 ? '\r\n' : '\n'
    const text = lines.join(ending)
    const path = paths[documentIndex % paths.length]
    const mutants = listMutants(text, { path })
    assert.deepEqual(listMutants(text, { path }), mutants)
    assert.equal(new Set(mutants.map((mutant) => mutant.id)).size, mutants.length, 'ids are unique')
    const position = mutants.map((mutant) => mutant.line * 100000 + mutant.column)
    assert.deepEqual(position, [...position].sort((a, b) => a - b), 'file order')
    const textLines = text.split('\n')
    for (const mutant of mutants) {
      const line = textLines[mutant.line - 1]
      assert.equal(line.slice(mutant.column, mutant.column + mutant.before.length), mutant.before)
      assert.notEqual(mutant.before, mutant.after)
      assert.ok(mutant.before.length > 0 && mutant.after.length > 0)
      assert.ok(OPERATORS.some((operator) => operator.id === mutant.operator))
      assert.match(mutant.id, /^[0-9a-f]{12}$/)
      assert.equal(applyMutant(text, mutant), spliced(text, mutant), `${path}: ${describeMutant(mutant, line)}`)
      seenOperators.add(mutant.operator)
    }
    mutantCount += mutants.length
    const sample = sampleMutants(mutants, { count: 7, seed: documentIndex })
    assert.equal(sample.length, Math.min(7, mutants.length))
    assert.equal(applyMutant(text, nullMutant(path)), `${text}\n`)
  }
  assert.equal(lineCount, 400)
  assert.ok(mutantCount > 300, `only ${mutantCount} mutants in the soup`)
  assert.equal(seenOperators.size, OPERATORS.length, 'the soup exercises every operator')
})

test('# in JavaScript and TypeScript is a private member, not a comment; the interpreter line of a script is a comment everywhere', () => {
  // A private field that opens its line holds a template: the template's lines are text, not code.
  const js = '#!/usr/bin/env node\nclass Page {\n  #text = `\na < b is text here\n`\n  size() {\n    return this.#text.length > 2\n  }\n}\n'
  const mutants = listMutants(js, { path: 'src/page.mjs' })
  assert.equal(mutants.some((m) => m.line === 4), false, 'nothing is planted inside the template the private field holds')
  assert.ok(mutants.some((m) => m.line === 7 && m.before === '>'), 'the code after it is mutated')
  assert.equal(mutants.some((m) => m.line === 1), false, 'nothing is planted in the interpreter line')
  assert.deepEqual(commentOnlyLines(js.split('\n'), 'src/page.mjs').slice(0, 4), [true, false, false, false])
  const py = '#!/usr/bin/env python3\n# a comment\nx = 1 + 2  # another\n'
  assert.deepEqual(commentOnlyLines(py.split('\n'), 'tool.py'), [true, true, false, false])
  assert.equal(listMutants(py, { path: 'tool.py' }).some((m) => m.line === 2), false)
})
