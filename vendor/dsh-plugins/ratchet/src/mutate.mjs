/**
 * Language-neutral mutation engine core.
 *
 * Given the text of a source file this module enumerates small deliberate bugs ("mutants"), samples them
 * deterministically and applies one to the text. It reads no file and runs no command: the caller writes
 * the mutated text into a scratch checkout, runs the project's tests and counts how many planted bugs
 * the tests catch (docs/QUALITY.md, Q5).
 *
 * There is no parser. Every line is reduced to a "code view" of the same length, in which comments are
 * blanked and string literals are replaced by a placeholder, and mutation sites are found in that view
 * with regular expressions. A mutant swaps one operator or literal for another of the same grammatical
 * class, so the mutated file still parses as far as a token-level tool can tell. Where a token is
 * ambiguous (the `<` of a generic, the `*` of a pointer, a `+` that joins strings) the site is skipped:
 * a missed mutant costs a little coverage, an invalid one is "caught" by every test and inflates the
 * score. The rules are the same for every language; the extension of the path only settles the few
 * spellings that the text cannot (see `listMutants`).
 */
import { createHash } from 'node:crypto'
import { RatchetError } from './errors.mjs'
import { SPACE, STRING_AHEAD, STRING_BEHIND, STRING_MARK, blankAnnotation, dialectOf, scanLines } from './mutation-source.mjs'

export { createRng, sampleMutants } from './mutation-sample.mjs'
export { commentOnlyLines } from './mutation-source.mjs'

/**
 * @typedef {object} Mutant
 * @property {string} id stable identity, 12 hexadecimal characters
 * @property {string} path the path given to `listMutants`
 * @property {number} line 1-based line number (0 for the null mutant)
 * @property {number} column 0-based index in the line where `before` starts
 * @property {string} operator an id from `OPERATORS`, or `null` for the control mutant
 * @property {string} before the exact text that is replaced
 * @property {string} after the exact replacement
 */

/**
 * The mutation operators, in the fixed order used to sort mutants that start at the same place.
 * Each entry is `{ id, description }`.
 */
export const OPERATORS = Object.freeze([
  Object.freeze({
    id: 'relational',
    description: 'a comparison is negated or its boundary moved: == <-> !=, === <-> !==, < <-> <=, > <-> >=',
  }),
  Object.freeze({ id: 'logical', description: 'a logical connective is swapped: && <-> ||, and <-> or' }),
  Object.freeze({
    id: 'arithmetic',
    description: 'a binary arithmetic operator with whitespace on both sides is swapped: + <-> -, * <-> /',
  }),
  Object.freeze({ id: 'assignment', description: 'a compound assignment is swapped: += <-> -=, *= <-> /=' }),
  Object.freeze({ id: 'boolean', description: 'a boolean literal is flipped: true <-> false, True <-> False' }),
  Object.freeze({
    id: 'number',
    description: 'a decimal number is moved by one: 0 -> 1, 1 -> 0, n -> n+1, 0.5 -> 1.5',
  }),
  Object.freeze({
    id: 'bound',
    description: 'a called bound function is swapped: min( <-> max(, and Min/Max, minf/maxf, mini/maxi, fmin/fmax',
  }),
])

/** Operator id of the control mutant made by `nullMutant`. */
const NULL_OPERATOR = 'null'

/** The last character of something that can be the left operand of a binary operator. */
const OPERAND_END = /[\w)\]\u0001]/

/** The first character of something that can be the right operand of a binary operator. */
const OPERAND_START = /[\w(\[{\u0001\-+!~*&.$@]/

// ---------------------------------------------------------------------------------------------------
// Finders: the mutation sites of one operator in one code view

/**
 * The maximal runs of operator characters in a code view. Comparing a whole run with the operators that
 * are mutated is what keeps `<<`, `->`, `=>`, `<=>`, `**`, `++` and `&&=` from being taken apart.
 * @param {string} code
 * @returns {{ start: number, end: number, text: string }[]}
 */
function operatorRuns(code) {
  return Array.from(code.matchAll(/[-+*/%=<>!&|^~?:]+/g), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
    text: match[0],
  }))
}

/**
 * The last character before `index` that is not whitespace, or '' when there is none.
 * @param {string} code
 * @param {number} index
 * @returns {string}
 */
function charBefore(code, index) {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (!SPACE.test(code[i])) return code[i]
  }
  return ''
}

/**
 * The first character at or after `index` that is not whitespace, or '' when there is none.
 * @param {string} code
 * @param {number} index
 * @returns {string}
 */
function charAfter(code, index) {
  for (let i = index; i < code.length; i += 1) {
    if (!SPACE.test(code[i])) return code[i]
  }
  return ''
}

/**
 * Whether the token at [start, end) is a binary operator between two operands: whitespace (or the edge
 * of the line, for an expression continued on the next line) on both sides, an operand on at least one
 * side, and nothing on either side that cannot be an operand. That excludes a unary sign, a pointer
 * star, the pipes of a Rust closure and an rvalue reference.
 * @param {string} code
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function joinsOperands(code, start, end) {
  if (start > 0 && !SPACE.test(code[start - 1])) return false
  if (end < code.length && !SPACE.test(code[end])) return false
  const left = charBefore(code, start)
  const right = charAfter(code, end)
  if (left === '' && right === '') return false
  return (left === '' || OPERAND_END.test(left)) && (right === '' || OPERAND_START.test(right))
}

const RELATIONAL = new Map([
  ['==', '!='],
  ['!=', '=='],
  ['===', '!=='],
  ['!==', '==='],
  ['<', '<='],
  ['<=', '<'],
  ['>', '>='],
  ['>=', '>'],
  ['~=', '=='],
])

/**
 * The comparison operator that an operator run is, or null. A run may end with the unary minus of the
 * right operand (`x>-1`, `a==-b`); not after `<` or `<=`, where `<-` is an operator of its own.
 * @param {string} code
 * @param {{ start: number, end: number, text: string }} run
 * @returns {string | null}
 */
function comparisonIn(code, run) {
  if (RELATIONAL.has(run.text)) return run.text
  const head = run.text.slice(0, -1)
  const negated = run.text.endsWith('-') && /[\w.(]/.test(code[run.end] ?? '')
  return negated && RELATIONAL.has(head) && !head.startsWith('<') ? head : null
}

/**
 * Whether an angle bracket operator at [start, end) compares two operands rather than delimiting a
 * generic or a tag. With whitespace on both sides it needs an operand on each side and must lie outside
 * every generic-looking span. With none it must sit directly between two operands, and the line must
 * hold no bracket that could pair with it. Anything else is left alone.
 * @param {string} code
 * @param {number} start
 * @param {number} end
 * @param {number[][]} generics [from, to) spans that look like `Name<...>`, from the `<` to after the `>`
 * @returns {boolean}
 */
function comparesOperands(code, start, end, generics) {
  const left = code[start - 1] ?? ''
  const right = code[end] ?? ''
  if (SPACE.test(left) && SPACE.test(right)) {
    if (!OPERAND_END.test(charBefore(code, start)) || !OPERAND_START.test(charAfter(code, end))) return false
    return !generics.some(([from, to]) => start >= from && start < to)
  }
  if (!/[\w)\]]/.test(left) || !/[\w(\[-]/.test(right)) return false
  if (code[start] === '<') return !/(?<![-=])>/.test(code.slice(end))
  return !code.slice(0, start).includes('<')
}

/**
 * Comparisons. `hints.notEqual` is the spelling of "not equal" that replaces `==`.
 * @param {string} code
 * @param {{ notEqual: string }} hints
 * @returns {{ column: number, before: string, after: string }[]}
 */
function findRelational(code, hints) {
  const generics = Array.from(code.matchAll(/\w<[\w\s,<>[\].?]*>/g), (match) => [
    match.index + 1,
    match.index + match[0].length,
  ])
  const hits = []
  for (const run of operatorRuns(code)) {
    const before = comparisonIn(code, run)
    if (before === null) continue
    const angle = before.startsWith('<') || before.startsWith('>')
    if (angle && !comparesOperands(code, run.start, run.start + before.length, generics)) continue
    hits.push({ column: run.start, before, after: before === '==' ? hints.notEqual : RELATIONAL.get(before) })
  }
  return hits
}

const LOGICAL = new Map([
  ['&&', '||'],
  ['||', '&&'],
  ['and', 'or'],
  ['or', 'and'],
])

/**
 * Logical connectives: `&&`, `||` and the words `and`, `or`, between two operands. The symbols may also
 * stand directly between two operands (`a&&b`), but not with whitespace on one side only: `T&& x` is an
 * rvalue reference.
 * @param {string} code
 * @returns {{ column: number, before: string, after: string }[]}
 */
function findLogical(code) {
  const hits = []
  for (const run of operatorRuns(code)) {
    // The run may end with the `!` of the right operand: `a&&!b`.
    const symbol = /^(&&|\|\|)!?$/.exec(run.text)?.[1]
    if (symbol === undefined) continue
    const end = run.start + symbol.length
    const tight = /[\w)\]]/.test(code[run.start - 1] ?? '') && /[\w(!~.$@\u0001]/.test(code[end] ?? '')
    if (!tight && !joinsOperands(code, run.start, end)) continue
    // `move || expr` is a Rust closure without parameters.
    if (/\bmove\s*$/.test(code.slice(0, run.start))) continue
    hits.push({ column: run.start, before: symbol, after: LOGICAL.get(symbol) })
  }
  for (const match of code.matchAll(/(?<![\w$.])(?:and|or)(?![\w$])/g)) {
    if (!joinsOperands(code, match.index, match.index + match[0].length)) continue
    hits.push({ column: match.index, before: match[0], after: LOGICAL.get(match[0]) })
  }
  return hits.sort((a, b) => a.column - b.column)
}

const ARITHMETIC = new Map([
  ['+', '-'],
  ['-', '+'],
  ['*', '/'],
  ['/', '*'],
])

/** Keywords that are followed by an expression: what comes after one is used, not declared. */
const EXPRESSION_KEYWORD = `(?:${[
  'return|else|in|of|and|or|not|is|yield|await|case|throw|raise|assert|new',
  'if|elif|while|until|do|then|typeof|delete|sizeof|print|go|defer|break',
].join('|')})`

const ENDS_WITH_KEYWORD = new RegExp(String.raw`\b${EXPRESSION_KEYWORD}\s+$`)

const HAS_KEYWORD = new RegExp(String.raw`\b${EXPRESSION_KEYWORD}\b`)

/** A C-like type name, after which a spaced `*` declares a pointer. */
const TYPE_WORD = String.raw`(?:void|char|short|int|long|float|double|signed|unsigned|bool|auto|const|\w+_t)`

/** A word that makes the next word a type name: `const Node`, `struct node`, `static Item`. */
const TYPE_QUALIFIER = String.raw`(?:struct|enum|union|const|static|volatile|extern|typedef|unsigned|signed)`

/** The text before a `*` that makes it a declarator (`char * p`) or a generator mark (`function * f`). */
const STAR_AFTER_TYPE = new RegExp(
  String.raw`(?<!\w)(?:${TYPE_WORD}|${TYPE_QUALIFIER}\s+\w+|function|yield)\s+$`,
)

/** A CamelCase name that opens a parameter or a `for` clause: `(Node * head`, `, Item * other`. */
const STAR_AFTER_PARAMETER_TYPE = /[(,]\s*[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*\s+$/

/**
 * The text after a `+` that makes it join trait bounds (`T: Ord + Copy`, `dyn Error + Send`) rather than
 * add values: a CamelCase type name that is neither called, indexed nor a member access.
 */
const TYPE_BOUND_AHEAD = /^\s+(?:\w+::)*[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*(?![\w.(\[{:\u0001])/

/**
 * Whether a spaced `*` declares a pointer instead of multiplying: after a type keyword or a qualified
 * type, in a parameter `(Type * name,`, or where only words that are not expression keywords precede it
 * and a declaration follows (`Type * name =`, `Type * name(`, `Type * name;`).
 * @param {string} head the code before the star
 * @param {string} tail the code after the star
 * @returns {boolean}
 */
function isDeclaratorStar(head, tail) {
  if (STAR_AFTER_TYPE.test(head)) return true
  if (STAR_AFTER_PARAMETER_TYPE.test(head) && /^\s+[a-z_]\w*\s*(?:[,)]|=(?!=))/.test(tail)) return true
  if (!/^\s*(?:[A-Za-z_]\w*\s+)+$/.test(head) || HAS_KEYWORD.test(head)) return false
  return /^\s+[A-Za-z_]\w*\s*(?:=(?!=)|\(|;\s*$)/.test(tail)
}

/**
 * How many brackets are open at the end of `head`.
 * @param {string} head
 * @returns {number}
 */
function bracketDepth(head) {
  let depth = 0
  for (const char of head) {
    if (char === '(' || char === '[' || char === '{') depth += 1
    if (char === ')' || char === ']' || char === '}') depth -= 1
  }
  return depth
}

/**
 * Binary arithmetic operators with whitespace on both sides. An operator next to a string literal is
 * skipped, and so is every later `+` at the same bracket depth: they join strings, and `-` between
 * strings does not compile in a typed language.
 * @param {string} code
 * @returns {{ column: number, before: string, after: string }[]}
 */
function findArithmetic(code) {
  const hits = []
  let joinDepth = null
  for (const run of operatorRuns(code)) {
    if (!ARITHMETIC.has(run.text) || !joinsOperands(code, run.start, run.end)) continue
    const head = code.slice(0, run.start)
    const tail = code.slice(run.end)
    const depth = bracketDepth(head)
    if (joinDepth !== null && depth < joinDepth) joinDepth = null
    if (STRING_BEHIND.test(head) || STRING_AHEAD.test(tail)) {
      if (run.text === '+') joinDepth = depth
      continue
    }
    if (run.text === '+' && (depth === joinDepth || TYPE_BOUND_AHEAD.test(tail))) continue
    if (run.text === '*' && isDeclaratorStar(head, tail)) continue
    hits.push({ column: run.start, before: run.text, after: ARITHMETIC.get(run.text) })
  }
  return hits
}

const ASSIGNMENT = new Map([
  ['+=', '-='],
  ['-=', '+='],
  ['*=', '/='],
  ['/=', '*='],
])

/**
 * Compound assignments to a name, member or element. One whose right side holds a string literal is
 * skipped: it appends text. `*=` and `/=` need whitespace on both sides, because unspaced they are more
 * often part of a regular expression literal (`/\s*=/`), which a new `/` would cut short.
 * @param {string} code
 * @returns {{ column: number, before: string, after: string }[]}
 */
function findAssignment(code) {
  const hits = []
  for (const run of operatorRuns(code)) {
    if (!ASSIGNMENT.has(run.text)) continue
    if (!/[\w)\]]/.test(charBefore(code, run.start))) continue
    const spaced = SPACE.test(code[run.start - 1] ?? '') && SPACE.test(code[run.end] ?? '')
    if (!spaced && (run.text === '*=' || run.text === '/=')) continue
    if (code.includes(STRING_MARK, run.end)) continue
    hits.push({ column: run.start, before: run.text, after: ASSIGNMENT.get(run.text) })
  }
  return hits
}

const BOOLEAN = new Map([
  ['true', 'false'],
  ['false', 'true'],
  ['True', 'False'],
  ['False', 'True'],
])

/**
 * Boolean literals. The condition of `while (true)` is skipped: it is the idiom for "loop until break",
 * and `while (false)` with a body is a compile error in Java.
 * @param {string} code
 * @returns {{ column: number, before: string, after: string }[]}
 */
function findBoolean(code) {
  const hits = []
  for (const match of code.matchAll(/(?<![\w$.])(?:true|false|True|False)(?![\w$])/g)) {
    if (/\bwhile\s*\(?\s*$/.test(code.slice(0, match.index))) continue
    hits.push({ column: match.index, before: match[0], after: BOOLEAN.get(match[0]) })
  }
  return hits
}

/** A type suffix that may follow a number: `2.0f`, `10L`, `5u8`, `1.5f32`. It is not part of the mutant. */
const NUMBER_SUFFIX = String.raw`(?:[iuf](?:8|16|32|64|128|size)|[uU][lL]{1,2}|[lL]{1,2}[uU]?|[fFdDmMuU])`

/**
 * A decimal integer or a number with a fractional part. Not inside an identifier, not after a member
 * access dot (but after a range `..`), not the exponent of `1e-3`, not hexadecimal, octal, binary or
 * with a leading zero, not followed by a further `.` unless that is a range.
 */
const NUMBER = new RegExp(
  String.raw`(?:(?<![\w$.])|(?<=\.\.))(?<![\d.][eE][-+])(0|[1-9]\d*)(\.\d+)?(?!\.(?!\.))(?=${NUMBER_SUFFIX}?(?![\w$]))`,
  'g',
)

/**
 * Whether the number between `head` and `tail` is one that the compiler checks against something else,
 * so that moving it only breaks the build: a `case` label (a second `case 0:` is a duplicate), a Rust
 * array length (`[u8; 4]`), a Go array type (`[4]int`), the C zero initializer `{0}` (whose first
 * member may be a pointer).
 * @param {string} number the literal
 * @param {string} head the code before the number
 * @param {string} tail the code after the number
 * @returns {boolean}
 */
function isCheckedNumber(number, head, tail) {
  if (/^\s*case\b[^:]*$/.test(head)) return true
  if (/;\s*$/.test(head) && /^\s*\]/.test(tail)) return true
  if (number === '0' && /\{\s*$/.test(head) && /^\s*\}/.test(tail)) return true
  return head.endsWith('[') && /^\][\w*]/.test(tail)
}

/**
 * The replacement for a number: 1 becomes 0, anything else gets one added to its integer part.
 * @param {string} whole the integer part
 * @param {string} fraction the fractional part with its dot, or ''
 * @returns {string}
 */
function movedNumber(whole, fraction) {
  if (whole === '1' && fraction === '') return '0'
  return `${BigInt(whole) + 1n}${fraction}`
}

/**
 * Numeric literals.
 * @param {string} code
 * @returns {{ column: number, before: string, after: string }[]}
 */
function findNumber(code) {
  const dates = Array.from(code.matchAll(/(?<![\w.])\d{4}-\d{2}-\d{2}(?![\w.])/g), (match) => [
    match.index,
    match.index + match[0].length,
  ])
  const hits = []
  for (const match of code.matchAll(NUMBER)) {
    const column = match.index
    if (dates.some(([from, to]) => column >= from && column < to)) continue
    if (isCheckedNumber(match[0], code.slice(0, column), code.slice(column + match[0].length))) continue
    hits.push({ column, before: match[0], after: movedNumber(match[1], match[2] ?? '') })
  }
  return hits
}

const BOUND = new Map([
  ['min', 'max'],
  ['max', 'min'],
  ['Min', 'Max'],
  ['Max', 'Min'],
  ['minf', 'maxf'],
  ['maxf', 'minf'],
  ['mini', 'maxi'],
  ['maxi', 'mini'],
  ['fmin', 'fmax'],
  ['fmax', 'fmin'],
])

/** A bound function name standing as a whole word. */
const BOUND_NAME = /(?<![\w$])(?:min|max|Min|Max|minf|maxf|mini|maxi|fmin|fmax)(?![\w$])/g

/**
 * Whether the name between `head` and `tail` is being defined rather than called. Renaming a definition
 * breaks every caller. A definition has only keywords and type names before the name (`def`, `static
 * int`, `pub fn`), or a Go receiver, or opens a block as the first thing on its line (a method).
 * @param {string} head the code before the name
 * @param {string} tail the code after the name, starting at its `(`
 * @returns {boolean}
 */
function isDefinition(head, tail) {
  if (head.trim() === '') return /\{\s*$/.test(tail)
  if (/^\s*func\s*\([^)]*\)\s*$/.test(head)) return true
  if (!/^\s*(?:(?:[\w<>[\],.?*&]|::)+\s+)+[*&]?$/.test(head)) return false
  return !ENDS_WITH_KEYWORD.test(head)
}

/**
 * The bound function names a file declares itself: defined in it, imported into it (`use std::cmp::max`,
 * `const { min } = Math`) or used as a plain name. A file that declares `max` and not `min` has no `min`
 * to call, so its unqualified `max(...)` calls are left alone.
 * @param {string[]} codes the code view of every line, import lines included
 * @returns {Set<string>}
 */
function declaredBounds(codes) {
  const declared = new Set()
  for (const code of codes) {
    for (const match of code.matchAll(BOUND_NAME)) {
      const end = match.index + match[0].length
      const defined = code[end] === '(' && isDefinition(code.slice(0, match.index), code.slice(end))
      const named = code[end] !== '(' && code[match.index - 1] !== '.'
      if (defined || named) declared.add(match[0])
    }
  }
  return declared
}

/**
 * Bound functions: `min(` and `max(` and the pairs of the same shape, where they are called.
 * `hints.declared` holds the bound names the file declares itself.
 * @param {string} code
 * @param {{ declared: Set<string> }} hints
 * @returns {{ column: number, before: string, after: string }[]}
 */
function findBound(code, hints) {
  const hits = []
  for (const match of code.matchAll(BOUND_NAME)) {
    const end = match.index + match[0].length
    if (code[end] !== '(' || isDefinition(code.slice(0, match.index), code.slice(end))) continue
    const after = BOUND.get(match[0])
    const qualified = /[.:]/.test(code[match.index - 1] ?? '')
    if (!qualified && hints.declared.has(match[0]) && !hints.declared.has(after)) continue
    hits.push({ column: match.index, before: match[0], after })
  }
  return hits
}

/** The finder of each operator id. Every finder returns its hits in column order. */
const FINDERS = new Map([
  ['relational', findRelational],
  ['logical', findLogical],
  ['arithmetic', findArithmetic],
  ['assignment', findAssignment],
  ['boolean', findBoolean],
  ['number', findNumber],
  ['bound', findBound],
])

// ---------------------------------------------------------------------------------------------------
// Listing

/**
 * The first 12 hexadecimal characters of the SHA-1 of the parts joined with NUL.
 * @param {(string | number)[]} parts
 * @returns {string}
 */
function shortHash(parts) {
  return createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 12)
}

/**
 * The finders to run, in operator order.
 * @param {Iterable<string> | null} operators operator ids, or null for all
 * @returns {{ id: string, order: number, find: Function }[]}
 */
function selectFinders(operators) {
  const all = OPERATORS.map(({ id }, order) => ({ id, order, find: FINDERS.get(id) }))
  if (operators === null) return all
  const wanted = new Set(operators)
  for (const id of wanted) {
    if (!FINDERS.has(id)) {
      throw new RatchetError('E_USAGE', `listMutants: unknown operator "${id}"`, { known: all.map((entry) => entry.id) })
    }
  }
  return all.filter(({ id }) => wanted.has(id))
}

/**
 * Every mutation site of one code view, sorted by column, then by operator order. `nth` is the index of
 * the site among the sites of the same operator on the line.
 * @param {string} code
 * @param {{ id: string, order: number, find: Function }[]} finders
 * @param {{ notEqual: string, declared: Set<string> }} hints what the finders need to know about the file
 * @returns {{ column: number, before: string, after: string, operator: string, order: number, nth: number }[]}
 */
function lineHits(code, finders, hints) {
  if (code.trim() === '') return []
  const hits = []
  for (const { id, order, find } of finders) {
    find(code, hints).forEach((hit, nth) => hits.push({ ...hit, operator: id, order, nth }))
  }
  return hits.sort((a, b) => a.column - b.column || a.order - b.order)
}

/**
 * Enumerate the mutants of a source text.
 *
 * No mutant is made inside a string literal (single, double, backtick, triple-quoted across lines; the
 * code of a `${ }` in a backtick string is code), inside a regular expression literal, inside a comment
 * (`//`, `#` at the start of a line or after whitespace, C block comments and Lua `--[[ ]]` across lines,
 * a line starting with `--` or `;`, and ` -- ` after code), on a line that only imports, includes or
 * declares a package, inside an annotation that opens a line, or on a line of more than 4000 characters.
 * Angle brackets are mutated only where they compare two operands.
 *
 * A mutant's `id` is the first 12 hexadecimal characters of the SHA-1 of: the path, the operator id,
 * `before`, `after`, the trimmed text of its line, how many identical trimmed lines stand above it, and
 * its index among the sites of the same operator on the line (joined with NUL). It therefore survives
 * the insertion or removal of unrelated lines, and does not depend on `lines` or `operators`.
 *
 * @param {string} text the whole file; `\n` and `\r\n` line endings are both understood
 * @param {object} options
 * @param {string} options.path path of the file, recorded in every mutant and part of its id. Its
 *   extension adjusts the few token rules the text cannot settle: `.lua` (`==` becomes `~=`, only `--`
 *   starts a comment, `[[ ]]` is a string), `.py` and `.gd` (`//` divides), `.rs` (`'a` is a lifetime,
 *   quoted and `r#"..."#` strings run over lines)
 * @param {Iterable<number> | null} [options.lines] 1-based line numbers to mutate, or null for all
 * @param {Iterable<string> | null} [options.operators] operator ids to use, or null for all
 * @returns {Mutant[]} in file order: by line, then column, then operator order
 * @throws {RatchetError} `E_USAGE` for a text or path that is not a string, or an unknown operator id
 */
export function listMutants(text, options = {}) {
  const { path, lines = null, operators = null } = options
  if (typeof text !== 'string') throw new RatchetError('E_USAGE', 'listMutants: text must be a string')
  if (typeof path !== 'string') throw new RatchetError('E_USAGE', 'listMutants: options.path must be a string')
  const finders = selectFinders(operators)
  const only = lines === null ? null : new Set(lines)
  const dialect = dialectOf(path)
  const rawLines = text.split('\n')
  const scanned = scanLines(
    rawLines.map((raw) => (raw.endsWith('\r') ? raw.slice(0, -1) : raw)),
    dialect,
  )
  const hints = { notEqual: dialect.notEqual, declared: declaredBounds(scanned.map(({ code }) => code)) }
  const seen = new Map()
  const mutants = []
  rawLines.forEach((raw, index) => {
    const trimmed = raw.trim()
    const occurrence = seen.get(trimmed) ?? 0
    seen.set(trimmed, occurrence + 1)
    if (!scanned[index].logic) return
    if (only !== null && !only.has(index + 1)) return
    for (const hit of lineHits(blankAnnotation(scanned[index].code), finders, hints)) {
      mutants.push({
        id: shortHash([path, hit.operator, hit.before, hit.after, trimmed, occurrence, hit.nth]),
        path,
        line: index + 1,
        column: hit.column,
        operator: hit.operator,
        before: hit.before,
        after: hit.after,
      })
    }
  })
  return mutants
}

// ---------------------------------------------------------------------------------------------------
// Applying

/**
 * The control mutant of a file: applying it appends one line break, a change no program can observe. A
 * test run that fails with it planted is not sound, and none of its results count.
 * @param {string} path path of the file
 * @returns {Mutant} `{ id, path, line: 0, column: 0, operator: 'null', before: '', after: '' }` with an
 *   id that depends only on the path
 */
export function nullMutant(path) {
  return {
    id: shortHash([path, NULL_OPERATOR, '', '', '', 0, 0]),
    path,
    line: 0,
    column: 0,
    operator: NULL_OPERATOR,
    before: '',
    after: '',
  }
}

/**
 * Whether a mutant is the control mutant made by `nullMutant`.
 * @param {unknown} mutant
 * @returns {boolean}
 */
export function isNullMutant(mutant) {
  return typeof mutant === 'object' && mutant !== null && mutant.operator === NULL_OPERATOR
}

/**
 * The offset in `text` of the place a mutant names, when its `before` stands there.
 * @param {string} text
 * @param {{ line: number, column: number, before: string }} place
 * @returns {number} the offset of `before`, or -1 when the line does not exist or holds something else
 */
function offsetOf(text, { line, column, before }) {
  if (!Number.isInteger(line) || line < 1 || !Number.isInteger(column) || column < 0) return -1
  if (typeof before !== 'string' || before === '') return -1
  let start = 0
  for (let n = 1; n < line; n += 1) {
    const lineBreak = text.indexOf('\n', start)
    if (lineBreak === -1) return -1
    start = lineBreak + 1
  }
  const lineBreak = text.indexOf('\n', start)
  const end = lineBreak === -1 ? text.length : lineBreak
  const at = start + column
  return at + before.length <= end && text.startsWith(before, at) ? at : -1
}

/**
 * The mutant of `text` with the same identity as `mutant`, wherever it now stands.
 * @param {string} text
 * @param {Mutant} mutant
 * @returns {Mutant | undefined}
 */
function sameMutantIn(text, mutant) {
  if (typeof mutant.path !== 'string' || !FINDERS.has(mutant.operator)) return undefined
  return listMutants(text, { path: mutant.path, operators: [mutant.operator] }).find(
    (candidate) => candidate.id === mutant.id,
  )
}

/**
 * Plant one mutant: replace its `before` with its `after`. Everything else, line endings included, is
 * kept byte for byte. The null mutant appends one `\n`.
 *
 * The mutant is located by its identity first (the mutant of `text` with the same `id`), so it is found
 * again after unrelated lines were added or removed, and is never planted on another construct that
 * happens to stand at the old position. A mutant that `listMutants` does not produce for this text is
 * applied at its (`line`, `column`) when `before` stands there.
 *
 * @param {string} text the whole file
 * @param {Mutant} mutant a mutant from `listMutants` or `nullMutant`
 * @returns {string} the mutated text
 * @throws {RatchetError} `E_MUTANT_STALE` when the mutant is neither found by its identity nor matches
 *   the text at its position; `E_USAGE` for a text that is not a string or a mutant that is not an object
 *   with a string `after`
 */
export function applyMutant(text, mutant) {
  if (typeof text !== 'string') throw new RatchetError('E_USAGE', 'applyMutant: text must be a string')
  if (typeof mutant !== 'object' || mutant === null || typeof mutant.after !== 'string') {
    throw new RatchetError('E_USAGE', 'applyMutant: mutant must be an object with a string "after"')
  }
  if (isNullMutant(mutant)) return `${text}\n`
  const at = offsetOf(text, sameMutantIn(text, mutant) ?? mutant)
  if (at === -1) {
    const { id, path, line, column, operator, before } = mutant
    throw new RatchetError(
      'E_MUTANT_STALE',
      `mutant ${id} no longer applies: ${path}:${line} has no ${operator} "${before}" to replace`,
      { id, path, line, column, operator, before },
    )
  }
  return text.slice(0, at) + mutant.after + text.slice(at + mutant.before.length)
}

/**
 * One line describing a mutant for a person, for example
 * `src/a.gd:41 relational: "<" became "<=" in "if hp < max_hp:"`.
 * @param {Mutant} mutant
 * @param {string} [lineText] the original text of the mutant's line; trimmed and cut to 120 characters
 * @returns {string}
 */
export function describeMutant(mutant, lineText) {
  if (isNullMutant(mutant)) return `${mutant.path} null: a line break appended at the end, behaviour unchanged`
  const what = `${mutant.path}:${mutant.line} ${mutant.operator}: "${mutant.before}" became "${mutant.after}"`
  if (typeof lineText !== 'string') return what
  const shown = lineText.trim()
  return `${what} in "${shown.length > 120 ? `${shown.slice(0, 119)}…` : shown}"`
}

/** A run with a bug planted may take this many times the run on the unchanged code, and at least this long. */
export const PLANTED_TIME_FACTOR = 10

export const PLANTED_MIN_SECONDS = 10

/**
 * How long tests may run with a bug planted before they are stopped (QUALITY.md Q5). A planted bug can
 * make the code run forever (a loop whose condition or step was changed). Tests that do not finish did
 * not pass, so such a run counts as one that caught the bug; the unchanged code has just shown how long
 * the tests take, which is what makes the limit safe to draw.
 * @param {number} cleanMs the slowest run of the same command on the unchanged code, in milliseconds
 * @param {number} timeoutSec the command's own time limit
 * @returns {number} seconds: ten times the clean run, at least ten seconds, never more than the limit
 */
export function plantedTimeoutSec(cleanMs, timeoutSec) {
  return Math.min(timeoutSec, Math.max(PLANTED_MIN_SECONDS, Math.ceil((PLANTED_TIME_FACTOR * cleanMs) / 1000)))
}

/** How many times faster than the planted limit the unchanged code must run after a stop (NX-15). */
export const PLANTED_LOAD_MARGIN = 2

/**
 * The limit for the unchanged code, run once more right after a planted run was stopped at `limitSec` (QUALITY.md
 * Q5, NX-15; the owner's decision). A loaded machine makes every run slow, the unchanged
 * code's too; a bug that runs on does not slow the unchanged code. So the stop counts as caught only when the
 * unchanged code now passes within half the planted limit; otherwise it is undetermined: load never raises the
 * protection that licenses a refactoring. This also settles a planted limit capped by the check's own limit
 * (`plantedTimeoutSec`), which can leave too little room over the clean run to tell load from a bug.
 * @param {number} limitSec the planted limit the run was stopped at
 * @returns {number} seconds
 */
export function loadControlSeconds(limitSec) {
  return limitSec / PLANTED_LOAD_MARGIN
}

// ---------------------------------------------------------------------------------------------------
// Changed lines of a patch

/** The escapes git uses in a quoted path, besides three-digit octal bytes. */
const PATH_ESCAPES = Object.freeze({ a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' })

/**
 * The file a `+++ ` header line names, as git wrote it (still with its `b/` prefix): the trailing tab
 * git adds after a path with spaces is dropped, a quoted path is unquoted.
 * @param {string} header a line starting with `+++ `
 * @returns {string}
 */
function headerPath(header) {
  const name = header.slice(4).replace(/\r$/, '')
  const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(name)
  if (quoted === null) return name.split('\t')[0]
  const chunks = Array.from(quoted[1].matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/g), (match) => {
    if (match[1] !== undefined) return Buffer.from([Number.parseInt(match[1], 8)])
    return Buffer.from(match[2] === undefined ? match[0] : (PATH_ESCAPES[match[2]] ?? match[2]))
  })
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * The lines of one side of a patch that the patch changes in one file.
 * @param {string} patchText a unified diff in git format, possibly of several files
 * @param {string} path the path of the file, relative to the repository
 * @param {'old' | 'new'} side `new`: the added (`+`) lines, numbered in the new file and matched by the
 *   `+++ b/<path>` header; `old`: the removed (`-`) lines, numbered in the old file and matched by the
 *   `--- a/<path>` header
 * @returns {Set<number>} 1-based line numbers
 */
function patchLines(patchText, path, side) {
  const prefix = side === 'new' ? 'b/' : 'a/'
  const found = new Set()
  let wanted = false
  let oldLeft = 0
  let newLeft = 0
  let oldLine = 0
  let newLine = 0
  for (const line of patchText.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      // Inside a hunk the first character decides, so an added line of text "++ b/x" is not a header.
      if (line.startsWith('\\')) continue
      if (line.startsWith('-')) {
        if (wanted && side === 'old') found.add(oldLine)
        oldLeft -= 1
        oldLine += 1
        continue
      }
      if (line.startsWith('+')) {
        if (wanted && side === 'new') found.add(newLine)
      } else {
        oldLeft -= 1
        oldLine += 1
      }
      newLeft -= 1
      newLine += 1
      continue
    }
    if (line.startsWith('diff --git ')) {
      wanted = false
      continue
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      // Each side has its own header line; the other side's header says nothing about this one.
      if (line.startsWith('+++ ') !== (side === 'new')) {
        if (side === 'new') wanted = false
        continue
      }
      const name = headerPath(line)
      wanted = name === `${prefix}${path}` || (name === path && !name.startsWith(prefix))
      continue
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk === null) continue
    oldLine = Number(hunk[1])
    oldLeft = Number(hunk[2] ?? 1)
    newLine = Number(hunk[3])
    newLeft = Number(hunk[4] ?? 1)
  }
  return found
}

/**
 * The lines a patch adds to one file.
 * @param {string} patchText a unified diff in git format, possibly of several files
 * @param {string} path the path of the file, relative to the repository, as in the `+++ b/<path>` header;
 *   it may contain spaces. A header without the prefix (`+++ <path>`) is accepted too, unless it starts
 *   with `b/`, which is always read as the prefix
 * @returns {Set<number>} the 1-based line numbers, in the new file, of the added (`+`) lines of the
 *   hunks for `path`; empty when the patch does not touch the path
 * @throws {RatchetError} `E_USAGE` when the patch or the path is not a string
 */
export function changedLines(patchText, path) {
  if (typeof patchText !== 'string' || typeof path !== 'string') {
    throw new RatchetError('E_USAGE', 'changedLines: the patch and the path must be strings')
  }
  return patchLines(patchText, path, 'new')
}

/**
 * The lines a patch removes from one file: what a change moved away, rewrote or deleted.
 * @param {string} patchText a unified diff in git format, possibly of several files
 * @param {string} path the path of the file before the change, as in the `--- a/<path>` header
 * @returns {Set<number>} the 1-based line numbers, in the old file, of the removed (`-`) lines of the
 *   hunks for `path`; empty when the patch does not touch the path
 * @throws {RatchetError} `E_USAGE` when the patch or the path is not a string
 */
export function removedLines(patchText, path) {
  if (typeof patchText !== 'string' || typeof path !== 'string') {
    throw new RatchetError('E_USAGE', 'removedLines: the patch and the path must be strings')
  }
  return patchLines(patchText, path, 'old')
}
