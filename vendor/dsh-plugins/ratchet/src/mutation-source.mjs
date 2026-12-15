/** Lexical views for mutation analysis. Preserve source offsets while masking comments and string contents. */

/** Stands for one character of a string literal in the code view of a line. */
export const STRING_MARK = '\u0001'

export const SPACE = /\s/

/**
 * A string literal, possibly with a chain of methods called on it (`"a".to_owned()`), ends just before
 * this point, or a string literal starts (after an optional prefix such as `f`) just after.
 */
export const STRING_BEHIND = /\u0001(?:\.\w+(?:\([^()]*\))?)*\s*$/

export const STRING_AHEAD = /^\s*(?:[A-Za-z]{1,2}|[$@]{1,2})?\u0001/

// ---------------------------------------------------------------------------------------------------
// Code view: which characters of a line are code

/**
 * What a line can still be inside when it ends.
 * @typedef {object} Frame
 * @property {'comment' | 'string' | 'interpolation'} kind a block comment, a string literal, or the code
 *   of a `${ }` inside a backtick string
 * @property {string} [closer] the text that ends the comment or string
 * @property {boolean} [multiline] for a string, whether it may run over several lines
 * @property {boolean} [raw] for a string, whether a backslash is an ordinary character in it
 * @property {number} [depth] for an interpolation, how many `{` are open inside it
 */

/**
 * The few token rules that differ between languages and cannot be told from the text.
 * @typedef {object} Dialect
 * @property {string} notEqual the spelling of "not equal"
 * @property {boolean} slashComments whether `//` starts a comment
 * @property {boolean} hashComments whether `#` starts a comment
 * @property {boolean} dashComments whether every `--` starts a comment
 * @property {boolean} longBrackets whether `[[ ... ]]` is a string
 * @property {boolean} rust whether strings follow Rust: an apostrophe delimits only a single character
 *   (`'a` is a lifetime), a quoted string may run over lines, `r#"..."#` is a raw string
 */

/** The extensions of JavaScript and TypeScript, where `#` names a private member and starts no comment. */
const SCRIPT_EXTENSIONS = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx'])

/**
 * The dialect of a file, from the extension of its path. Every language gets the neutral rules, except:
 * Lua (`~=`, comments only with `--`, `#` is the length operator, `[[ ]]` strings), Python and GDScript
 * (`//` is floor division, not a comment), JavaScript and TypeScript (`#` is a private member, not a
 * comment) and Rust (lifetimes, multi-line and raw strings).
 * @param {string} path
 * @returns {Dialect}
 */
export function dialectOf(path) {
  const extension = /\.(\w+)$/.exec(path)?.[1].toLowerCase() ?? ''
  const lua = extension === 'lua'
  return {
    notEqual: lua ? '~=' : '!=',
    slashComments: !lua && extension !== 'py' && extension !== 'gd',
    hashComments: !lua && !SCRIPT_EXTENSIONS.has(extension),
    dashComments: lua,
    longBrackets: lua,
    rust: extension === 'rs',
  }
}

/**
 * A line longer than this is generated or minified text, not logic someone wrote: it is scanned (it may
 * open a string or a comment) but not mutated.
 */
const MAX_LINE_LENGTH = 4000

/**
 * What precedes a `/` that starts a regular expression literal rather than dividing: an opening bracket,
 * an operator, or a keyword that takes an expression. (Nothing at all before it counts too.)
 */
const REGEX_AHEAD_OF = /(?:[(,=:[!&|?{;]|\b(?:return|typeof|case|throw|yield|await|void|else|do))\s*$/

/** Sticky patterns, matched at one position of a line with `matchAt`. */
const LONG_COMMENT_OPENER = /--\[(=*)\[/y

const LONG_STRING_OPENER = /\[(=*)\[/y

const RUST_RAW_STRING_OPENER = /b?r(#*)"/y

const RUST_CHARACTER = /'(?:\\.[^']*|[^'\\])'/y

/**
 * Match a sticky pattern at one position.
 * @param {RegExp} pattern a pattern with the `y` flag
 * @param {string} line
 * @param {number} at
 * @returns {RegExpExecArray | null}
 */
function matchAt(pattern, line, at) {
  pattern.lastIndex = at
  return pattern.exec(line)
}

/**
 * Lines that carry no logic of their own: imports, includes, re-exports, package and class declarations
 * of GDScript, and the Python entry guard. Tested against the trimmed line.
 */
const NOT_LOGIC = Object.freeze([
  /^import\s/,
  /^from\s+\S+\s+import\b/,
  /^#\s*include\b/,
  /^using\s/,
  /^(?:pub(?:\([^)]*\))?\s+)?use\s/,
  /^require\s*\(/,
  /^extends\s/,
  /^class_name\s/,
  /^package\s/,
  /^preload\s*\([^()]*\)\s*;?$/,
  /^(?:const|var|let|local)\s[^=]*=\s*(?:await\s+)?(?:require|preload|load|import)\s*[("'`]/,
  /^export\s+(?:type\s+)?(?:\*|\{[^}]*\})(?:\s+as\s+\w+)?\s+from\b/,
  /^if\s+__name__\s*==/,
])

/**
 * The text standing for `length` characters that are not code: spaces for a comment (a comment is
 * whitespace to a lexer), the string mark for a string literal.
 * @param {'comment' | 'string'} kind
 * @param {number} length
 * @returns {string}
 */
function filler(kind, length) {
  return (kind === 'comment' ? ' ' : STRING_MARK).repeat(length)
}

/**
 * Where the comment or string that is open at `from` is left on this line.
 * @param {string} line
 * @param {number} from index of the first character to examine
 * @param {Frame} open a comment or string frame
 * @returns {{ end: number, how: 'closed' | 'interpolation' | 'open' }} `end` is the index just after the
 *   closer (`closed`), just after the `${` of a backtick string (`interpolation`), or the length of the
 *   line when the comment or string does not end on it (`open`)
 */
function leaveAt(line, from, open) {
  if (open.kind === 'comment') {
    const at = line.indexOf(open.closer, from)
    return at === -1 ? { end: line.length, how: 'open' } : { end: at + open.closer.length, how: 'closed' }
  }
  for (let i = from; i < line.length; i += 1) {
    if (line[i] === '\\' && !open.raw) i += 1
    else if (line.startsWith(open.closer, i)) return { end: i + open.closer.length, how: 'closed' }
    else if (open.closer === '`' && line.startsWith('${', i)) return { end: i + 2, how: 'interpolation' }
  }
  return { end: line.length, how: 'open' }
}

/**
 * The index just after the `/` that closes the regular expression literal whose body starts at `from`,
 * or -1 when it does not close on the line. A `/` inside a character class does not close it.
 * @param {string} line
 * @param {number} from
 * @returns {number}
 */
function regexEnd(line, from) {
  let inClass = false
  for (let i = from; i < line.length; i += 1) {
    if (line[i] === '\\') i += 1
    else if (line[i] === '[') inClass = true
    else if (line[i] === ']') inClass = false
    else if (line[i] === '/' && !inClass) return i + 1
  }
  return -1
}

/**
 * The comment, string or regular expression literal that starts at `at`, if any.
 * @param {string} line
 * @param {number} at
 * @param {{ code: string, blank: boolean }} seen the code view built so far, and whether it is only
 *   whitespace: they tell what precedes `at`
 * @param {Dialect} dialect
 * @returns {{ kind: 'comment' | 'string', length: number, frame: Frame | null } | null} `length` is how
 *   many characters are not code from `at` on; `frame` is what is open after them, null when the comment
 *   or literal is complete
 */
function openerAt(line, at, seen, dialect) {
  return commentAt(line, at, seen, dialect) ?? literalAt(line, at, seen, dialect)
}

/**
 * The comment that starts at `at`, if any: `//`, `#` at the start of the line or after whitespace, a
 * line that opens with `;`, a block comment, and the `--` of Lua and SQL where it opens the line, stands
 * alone or opens a long comment `--[[ ]]` (but not the decrement ` --i`).
 * @param {string} line
 * @param {number} at
 * @param {{ code: string, blank: boolean }} seen
 * @param {Dialect} dialect
 * @returns {{ kind: 'comment', length: number, frame: Frame | null } | null}
 */
function commentAt(line, at, seen, dialect) {
  const afterSpace = at === 0 || SPACE.test(line[at - 1])
  const toEnd = { kind: 'comment', length: line.length - at, frame: null }
  if (dialect.slashComments && line.startsWith('//', at)) return toEnd
  if (dialect.hashComments && line[at] === '#' && afterSpace) return toEnd
  if (line[at] === ';' && seen.blank) return toEnd
  if (line.startsWith('/*', at)) return { kind: 'comment', length: 2, frame: { kind: 'comment', closer: '*/' } }
  if (!line.startsWith('--', at) || !(afterSpace || dialect.dashComments)) return null
  const long = matchAt(LONG_COMMENT_OPENER, line, at)
  if (long !== null) {
    return { kind: 'comment', length: long[0].length, frame: { kind: 'comment', closer: `]${long[1]}]` } }
  }
  const next = line[at + 2]
  return dialect.dashComments || seen.blank || next === undefined || SPACE.test(next) ? toEnd : null
}

/**
 * The string or regular expression literal that starts at `at`, if any.
 * @param {string} line
 * @param {number} at
 * @param {{ code: string, blank: boolean }} seen
 * @param {Dialect} dialect
 * @returns {{ kind: 'string', length: number, frame: Frame | null } | null}
 */
function literalAt(line, at, seen, dialect) {
  const char = line[at]
  const opens = (closer, multiline, length = closer.length, raw = false) => ({
    kind: 'string',
    length,
    frame: { kind: 'string', closer, multiline, raw },
  })
  if (dialect.rust && (char === 'r' || char === 'b') && !/\w/.test(line[at - 1] ?? '')) {
    const raw = matchAt(RUST_RAW_STRING_OPENER, line, at)
    if (raw !== null) return opens(`"${raw[1]}`, true, raw[0].length, true)
  }
  if (line.startsWith('"""', at) || line.startsWith("'''", at)) return opens(line.slice(at, at + 3), true)
  if (char === '"' || char === '`') return opens(char, char === '`' || dialect.rust)
  if (char === "'") {
    // With no partner on the line an apostrophe is a Rust lifetime or plain text, not a string. In Rust
    // only a single character between apostrophes is a literal.
    const closes = dialect.rust
      ? matchAt(RUST_CHARACTER, line, at) !== null
      : leaveAt(line, at + 1, { kind: 'string', closer: "'" }).how === 'closed'
    return closes ? opens("'", false) : null
  }
  if (char === '[' && dialect.longBrackets) {
    const long = matchAt(LONG_STRING_OPENER, line, at)
    return long === null ? null : opens(`]${long[1]}]`, true, long[0].length, true)
  }
  if (char !== '/' || at + 1 === line.length || SPACE.test(line[at + 1])) return null
  if (!seen.blank && !REGEX_AHEAD_OF.test(seen.code.slice(-40))) return null
  const end = regexEnd(line, at + 1)
  return end === -1 ? null : { kind: 'string', length: end - at, frame: null }
}

/**
 * Whether a string left open at the end of `line` continues on the next line: triple-quoted, backtick
 * and long bracket strings always do, a quoted string only after a trailing backslash.
 * @param {Frame} open a string frame
 * @param {string} line
 * @returns {boolean}
 */
function staysOpen(open, line) {
  return open.multiline || /(?<!\\)(?:\\\\)*\\$/.test(line)
}

/**
 * Count a brace of the code inside a `${ }` and tell whether it is the `}` that ends the interpolation.
 * @param {Frame} frame an interpolation frame; its `depth` is updated
 * @param {string} char the code character being read
 * @returns {boolean}
 */
function endsInterpolation(frame, char) {
  if (char === '{') frame.depth += 1
  if (char !== '}') return false
  frame.depth -= 1
  return frame.depth < 0
}

/**
 * The code view of one line.
 * @param {string} line the line without its line ending
 * @param {Frame[]} carried what the previous line left open, outermost first
 * @param {Dialect} dialect
 * @returns {{ code: string, stack: Frame[] }} `code` has the length of `line`; `stack` is what this line
 *   leaves open
 */
function scanLine(line, carried, dialect) {
  const stack = carried.map((frame) => ({ ...frame }))
  const seen = { code: '', blank: true }
  const append = (text) => {
    seen.code += text
    if (seen.blank && text.trim() !== '') seen.blank = false
  }
  let at = 0
  while (at < line.length) {
    const top = stack.at(-1)
    if (top !== undefined && top.kind !== 'interpolation') {
      const leave = leaveAt(line, at, top)
      const interpolates = leave.how === 'interpolation'
      // The braces of `${ }` read as parentheses, so that the code inside has ordinary neighbours.
      append(interpolates ? `${filler(top.kind, leave.end - at - 1)}(` : filler(top.kind, leave.end - at))
      at = leave.end
      if (leave.how === 'closed') stack.pop()
      if (interpolates) stack.push({ kind: 'interpolation', depth: 0 })
      continue
    }
    if (top !== undefined && endsInterpolation(top, line[at])) {
      stack.pop()
      append(')')
      at += 1
      continue
    }
    const opener = openerAt(line, at, seen, dialect)
    append(opener === null ? line[at] : filler(opener.kind, opener.length))
    at += opener === null ? 1 : opener.length
    if (opener !== null && opener.frame !== null) stack.push(opener.frame)
  }
  const last = stack.at(-1)
  if (last !== undefined && last.kind === 'string' && !staysOpen(last, line)) stack.pop()
  return { code: seen.code, stack }
}

/**
 * The index just after the parenthesis that closes the one at `open`, or the length of `code` when it
 * does not close on the line.
 * @param {string} code
 * @param {number} open index of a `(`
 * @returns {number}
 */
function afterClosingParen(code, open) {
  let depth = 0
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === '(') depth += 1
    if (code[i] === ')') depth -= 1
    if (depth === 0) return i + 1
  }
  return code.length
}

/**
 * Blank an annotation or decorator that opens the line, with its arguments: `@export_range(0, 100)` and
 * `@lru_cache(maxsize=128)` configure the code, a change there is not a bug in its logic.
 * @param {string} code
 * @returns {string} a code view of the same length
 */
export function blankAnnotation(code) {
  const name = /^\s*@[\w.]+/.exec(code)
  if (name === null) return code
  const end = code[name[0].length] === '(' ? afterClosingParen(code, name[0].length) : name[0].length
  return ' '.repeat(end) + code.slice(end)
}

/** A line none of whose characters can start a comment or a string literal, in any dialect. */
const OPENS_NOTHING = /^[^'"`/#;[\-]*$/

/**
 * The code view of each line of a file, the lines read in order, with what the line before left open. A
 * first line that starts with `#!` is the interpreter line of a script: a comment in every language.
 * @param {readonly string[]} lines the lines without their line endings
 * @param {Dialect} dialect
 * @returns {{ code: string, carried: Frame[] }[]}
 */
function codeViews(lines, dialect) {
  const views = []
  let stack = []
  for (const [index, line] of lines.entries()) {
    if (index === 0 && line.startsWith('#!')) {
      views.push({ code: filler('comment', line.length), carried: stack })
      continue
    }
    // Most lines open nothing: with nothing left open, a line without a character that can start a
    // comment or a string is its own code view.
    if (stack.length === 0 && OPENS_NOTHING.test(line)) {
      views.push({ code: line, carried: stack })
      continue
    }
    const { code, stack: left } = scanLine(line, stack, dialect)
    views.push({ code, carried: stack })
    stack = left
  }
  return views
}

/**
 * The code view of every line of a file, and whether the line carries logic (is not an import-like line).
 * An overlong line gets an empty view.
 * @param {string[]} lines the lines without their line endings
 * @param {Dialect} dialect
 * @returns {{ code: string, logic: boolean }[]}
 */
export function scanLines(lines, dialect) {
  return codeViews(lines, dialect).map(({ code, carried }, index) => ({
    code: lines[index].length > MAX_LINE_LENGTH ? '' : code,
    logic: carried.length > 0 || !NOT_LOGIC.some((pattern) => pattern.test(lines[index].trim())),
  }))
}

/**
 * Which lines of a file hold a comment and nothing else (QUALITY.md Q3): a comment is whitespace to a
 * lexer, so a line whose code view is blank while its text is not carries no code. The clone detector
 * leaves them out, so that comments put into one copy of a block do not hide that it is a copy.
 * @param {readonly string[]} lines the lines without their line endings
 * @param {string} path the file's path, for its dialect
 * @returns {boolean[]} one entry per line
 */
export function commentOnlyLines(lines, path) {
  return codeViews(lines, dialectOf(path)).map(({ code }, index) => code.trim() === '' && lines[index].trim() !== '')
}
