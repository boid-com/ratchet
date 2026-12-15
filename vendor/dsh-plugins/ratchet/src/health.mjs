/**
 * Code-health sensors: deterministic, language-neutral measurements of a source tree.
 *
 * Two measurements, both plain functions of file contents:
 *
 *   - file size: the number of lines of each file;
 *   - duplication: blocks of consecutive lines that occur at two or more places (a line-based clone
 *     detector in the family of PMD-CPD and Simian).
 *
 * `bin/health-check.mjs` turns either measurement into a pass/fail check.
 *
 * How clones are found. Every line is reduced to a comparison key (`normalizeLine`); lines without a
 * token are dropped, so blank lines never matter, and so are lines that hold only a comment (read by the
 * file's dialect, `mutate.commentOnlyLines`), so that comments put into one copy of a block do not hide it. All files, in path order, then form one sequence of
 * keys with a unique separator between files. A clone is a block of at least `minLines` consecutive keys
 * that occurs at two or more places and is maximal: its occurrences are not all preceded by the same key
 * and not all followed by the same key (a longer block would describe them better). Seeds are the windows
 * of `minLines` keys that occur more than once; each seed's places are extended line by line and split
 * where their continuations differ, so the work is proportional to the matched text, not to the number of
 * pairs of lines.
 *
 * A block that repeats back to back in one file (`U U U`, for example a table of similar entries) is
 * reported as its unit `U` with one occurrence per repetition (several units taken together when one is
 * shorter than `minLines`), never as overlapping occurrences. Past that point each repetition is followed
 * together with the places elsewhere that are equally far from the end of their own run of repetitions:
 * only those can keep matching beyond it. The lines left over at the end of a run, fewer than one
 * reported unit, can go uncounted; text that follows a run is matched as anywhere else.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { RatchetError, isRatchetError } from './errors.mjs'
import { fileType, readFileLimited } from './fsx.mjs'
import { literalPrefix, matchAny, matchGlob, validateGlob } from './globs.mjs'
import { commentOnlyLines } from './mutate.mjs'

/** The normalization modes of `normalizeLine`, from strictest to loosest. */
export const MODES = Object.freeze(['exact', 'mild', 'shape'])

/**
 * Words kept verbatim by the `shape` mode, which replaces every other identifier by `_`: the common
 * control and declaration words of C-like languages, Python, GDScript, JavaScript/TypeScript, Go and Rust.
 */
export const KEYWORDS = Object.freeze(new Set([
  'if', 'else', 'elif', 'for', 'while', 'return', 'func', 'function', 'def', 'class', 'var', 'let', 'const',
  'import', 'from', 'extends', 'match', 'case', 'switch', 'break', 'continue', 'try', 'catch', 'except',
  'finally', 'throw', 'raise', 'new', 'await', 'async', 'yield', 'in', 'not', 'and', 'or', 'true', 'false',
  'null', 'None', 'nil', 'self', 'this', 'pass', 'static', 'public', 'private', 'struct', 'enum', 'fn', 'pub',
  'use', 'package', 'signal', 'export', 'void', 'int', 'float', 'bool', 'string', 'String',
]))

/**
 * The settings `bin/health-check.mjs clones` uses unless told otherwise. They are stricter than the
 * defaults of `findClones`, so that renaming a variable or changing a literal does not make a copy
 * disappear. Code that predicts the outcome of that check must measure with these.
 */
export const CLONE_CHECK_DEFAULTS = Object.freeze({ mode: 'shape', minLines: 6, minTokens: 40 })

/** Files that are never source worth measuring, as patterns relative to any directory. */
const NEVER_SOURCE = Object.freeze([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'Cargo.lock', '*.lock',
  '*.min.js', '*.min.css', '*.map',
  'node_modules/**', 'dist/**', 'build/**', 'vendor/**', '.godot/**',
  '*.svg', '*.csv', '*.json', '*.tscn', '*.tres', '*.import', '*.uid', '*.md', '*.txt',
])

/**
 * Globs for files that are never source worth measuring: lock files, minified or bundled output, build
 * and vendor directories, and data or asset formats that are not hand-maintained logic.
 *
 * In this project's glob dialect a pattern starting with `**` followed by `/` needs a `/` in the path, so
 * it does not match a top-level file. Every pattern is therefore listed twice: plain, for the top level,
 * and behind that prefix, for any depth below it.
 */
export const DEFAULT_EXCLUDE = Object.freeze(NEVER_SOURCE.flatMap((pattern) => [pattern, `**/${pattern}`]))

/** A line ends at `\n`, `\r\n`, a lone `\r`, or a Unicode line (Zl) or paragraph (Zp) separator. */
const LINE_BREAK = /\r\n|[\n\r\p{Zl}\p{Zp}]/u
const UNICODE_SPACE = /\s/
const BINARY_PROBE_BYTES = 8192
const GIT_MAX_BUFFER = 512 * 1024 * 1024
const WALK_SKIPPED_DIRS = new Set(['.git', 'node_modules'])
/** Variables that would point `git` at a repository other than the one containing the directory. */
const GIT_LOCATION_ENV = Object.freeze([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX',
])

const QUOTE_DOUBLE = 34
const QUOTE_SINGLE = 39
const QUOTE_BACK = 96
const BACKSLASH = 92
const DOT = 46

const isDigit = (code) => code >= 48 && code <= 57
const isIdentStart = (code) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
const isIdentPart = (code) => isIdentStart(code) || isDigit(code)
const isQuote = (code) => code === QUOTE_DOUBLE || code === QUOTE_SINGLE || code === QUOTE_BACK
const isLineEnd = (code) => code === 10 || code === 13 || code === 0x2028 || code === 0x2029
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Whether a UTF-16 code unit is whitespace.
 * @param {number} code
 * @returns {boolean}
 */
function isSpace(code) {
  if (code <= 32) return code === 32 || (code >= 9 && code <= 13)
  return code > 127 && UNICODE_SPACE.test(String.fromCharCode(code))
}

/**
 * The index after the run of characters, starting at `from`, that satisfy `test`.
 * @param {string} text
 * @param {number} from
 * @param {(code: number) => boolean} test
 * @returns {number}
 */
function scanRun(text, from, test) {
  let end = from
  while (end < text.length && test(text.charCodeAt(end))) end += 1
  return end
}

/**
 * The index after the number starting at `from`: a digit, then letters, digits and underscores (so
 * `0x1F`, `1_000` and `10px` are one token), with a `.` taken only when a digit follows it.
 * @param {string} text
 * @param {number} from index of a digit
 * @returns {number}
 */
function scanNumber(text, from) {
  let end = scanRun(text, from + 1, isIdentPart)
  while (text.charCodeAt(end) === DOT && isDigit(text.charCodeAt(end + 1))) end = scanRun(text, end + 2, isIdentPart)
  return end
}

/**
 * The index after the quoted string starting at `from`. A backslash takes the next character with it. A
 * string without a closing quote ends at the end of its line.
 * @param {string} text
 * @param {number} from index of the opening quote
 * @returns {number}
 */
function scanString(text, from) {
  const quote = text.charCodeAt(from)
  let end = from + 1
  while (end < text.length) {
    const code = text.charCodeAt(end)
    if (isLineEnd(code)) return end
    if (code === quote) return end + 1
    const escaped = code === BACKSLASH && end + 1 < text.length && !isLineEnd(text.charCodeAt(end + 1))
    end += escaped ? 2 : 1
  }
  return end
}

/**
 * The index after the single-character token at `from`; a surrogate pair is kept together.
 * @param {string} text
 * @param {number} from
 * @returns {number}
 */
function scanSymbol(text, from) {
  const code = text.charCodeAt(from)
  const next = text.charCodeAt(from + 1)
  const pair = code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
  return from + (pair ? 2 : 1)
}

/**
 * Split source text into tokens without knowing its language: identifiers (`[A-Za-z_][A-Za-z0-9_]*`),
 * numbers, quoted strings (single, double or backtick quotes, with backslash escapes; a string without a
 * closing quote ends at the end of its line) and every other non-whitespace character as a token of its
 * own. Whitespace is dropped.
 *
 * @param {string} text one line or many
 * @returns {string[]} the tokens, each exactly as written
 */
export function tokenize(text) {
  if (typeof text !== 'string') throw new TypeError('tokenize: text must be a string')
  const tokens = []
  let at = 0
  while (at < text.length) {
    const code = text.charCodeAt(at)
    if (isSpace(code)) {
      at += 1
      continue
    }
    let end
    if (isIdentStart(code)) end = scanRun(text, at + 1, isIdentPart)
    else if (isDigit(code)) end = scanNumber(text, at)
    else if (isQuote(code)) end = scanString(text, at)
    else end = scanSymbol(text, at)
    tokens.push(text.slice(at, end))
    at = end
  }
  return tokens
}

/**
 * Refuse a normalization mode that does not exist.
 * @param {unknown} mode
 * @throws {RatchetError} `E_USAGE`
 */
function checkMode(mode) {
  if (!MODES.includes(mode)) throw new RatchetError('E_USAGE', `unknown mode ${JSON.stringify(mode)}; expected one of ${MODES.join(', ')}`)
}

/**
 * Refuse a count option that is not an integer of at least `least`.
 * @param {string} name option name, for the message
 * @param {unknown} value
 * @param {number} least
 * @throws {RatchetError} `E_USAGE`
 */
function checkCount(name, value, least) {
  if (!Number.isSafeInteger(value) || value < least) {
    throw new RatchetError('E_USAGE', `${name} must be an integer of at least ${least}, got ${JSON.stringify(value)}`)
  }
}

/**
 * What a token contributes to a comparison key in the `mild` and `shape` modes.
 * @param {string} token
 * @param {boolean} shape whether identifiers other than keywords become `_`
 * @returns {string}
 */
function tokenKey(token, shape) {
  const code = token.charCodeAt(0)
  if (isDigit(code)) return '0'
  if (isQuote(code)) return '""'
  if (shape && isIdentStart(code) && !KEYWORDS.has(token)) return '_'
  return token
}

/**
 * The comparison key of a line that is already split into tokens.
 * @param {string[]} tokens
 * @param {string} mode a member of `MODES`
 * @returns {string}
 */
function joinTokens(tokens, mode) {
  if (mode === 'exact') return tokens.join(' ')
  const shape = mode === 'shape'
  return tokens.map((token) => tokenKey(token, shape)).join(' ')
}

/**
 * The comparison key of one source line: two lines are "the same" when their keys are equal.
 *
 *   - `exact`: the tokens joined by one space, so only whitespace differences vanish;
 *   - `mild`: as `exact`, with every number replaced by `0` and every string by `""`;
 *   - `shape`: as `mild`, with every identifier that is not in `KEYWORDS` replaced by `_`.
 *
 * @param {string} line
 * @param {'exact' | 'mild' | 'shape'} mode
 * @returns {string} `""` for a line without tokens
 * @throws {RatchetError} `E_USAGE` for an unknown mode
 */
export function normalizeLine(line, mode) {
  checkMode(mode)
  return joinTokens(tokenize(line), mode)
}

/**
 * The lines of a text. `\n`, `\r\n`, a lone `\r` and the Unicode line and paragraph separators all end a
 * line, so the count cannot be lowered by switching to an unusual line ending.
 * @param {string} text
 * @returns {string[]} one entry per line; a text that ends with a line break has a final empty entry
 */
function splitLines(text) {
  return text.split(LINE_BREAK)
}

/**
 * The number of lines in a text. A final line break does not start a new line, and an empty text has no
 * lines. `\n`, `\r\n`, a lone `\r`, U+2028 and U+2029 each end a line.
 * @param {string} text
 * @returns {number}
 */
export function countLines(text) {
  if (text === '') return 0
  const lines = splitLines(text)
  return lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
}

/**
 * The significant lines of all files as one sequence, in path order.
 *
 * `seq[i]` is the number standing for the key of the i-th significant line, or a negative number unique
 * to that position for a separator: one before each file and one after the last, so a block never
 * continues across files and a position before or after a file equals nothing.
 *
 * @param {{ path: string, text: string }[]} files
 * @param {string} mode a member of `MODES`
 * @returns {{ paths: string[], keys: string[], seq: Int32Array, line: number[], file: number[], tokens: number[] }}
 *   `paths[f]` is the path of file `f`; `keys[k]` is the key that number `k` stands for; `line[i]` and
 *   `file[i]` are the 1-based line number and file of entry `i`; `tokens[i]` is the number of tokens in
 *   entries `0` to `i - 1`
 */
function indexLines(files, mode) {
  const sorted = [...files].sort((a, b) => compareText(a.path, b.path) || compareText(a.text, b.text))
  const numbers = new Map()
  const keys = []
  const seq = []
  const line = []
  const file = []
  const tokens = [0]
  const push = (number, lineNumber, fileIndex, tokenCount) => {
    seq.push(number)
    line.push(lineNumber)
    file.push(fileIndex)
    tokens.push(tokens[tokens.length - 1] + tokenCount)
  }
  sorted.forEach((entry, fileIndex) => {
    if (typeof entry.path !== 'string' || typeof entry.text !== 'string') throw new TypeError('findClones: every file needs a string path and a string text')
    push(-(fileIndex + 1), 0, fileIndex, 0)
    const lines = splitLines(entry.text)
    const comments = commentOnlyLines(lines, entry.path)
    for (let i = 0; i < lines.length; i += 1) {
      if (comments[i]) continue
      const lineTokens = tokenize(lines[i])
      if (lineTokens.length === 0) continue
      const key = joinTokens(lineTokens, mode)
      let number = numbers.get(key)
      if (number === undefined) {
        number = keys.length
        numbers.set(key, number)
        keys.push(key)
      }
      push(number, i + 1, fileIndex, lineTokens.length)
    }
  })
  push(-(sorted.length + 1), 0, sorted.length, 0)
  return { paths: sorted.map((entry) => entry.path), keys, seq: Int32Array.from(seq), line, file, tokens }
}

/**
 * Names for the windows of `left.width + right.width` entries, from the names of the two shorter windows
 * each is made of. Two windows get the same name exactly when both halves have the same names, so no
 * hash can collide.
 * @param {{ names: Int32Array, count: number, width: number }} left
 * @param {{ names: Int32Array, count: number, width: number }} right
 * @returns {{ names: Int32Array, count: number, width: number }} `names[i]` for the window starting at
 *   `i`, negative when the window contains a separator or does not fit; `count` distinct names
 */
function joinNames(left, right) {
  const names = new Int32Array(left.names.length).fill(-1)
  const table = new Map()
  for (let i = 0; i + left.width < names.length; i += 1) {
    const head = left.names[i]
    const tail = right.names[i + left.width]
    if (head < 0 || tail < 0) continue
    const pair = head * right.count + tail
    let name = table.get(pair)
    if (name === undefined) {
      name = table.size
      table.set(pair, name)
    }
    names[i] = name
  }
  return { names, count: table.size, width: left.width + right.width }
}

/**
 * Name every window of `width` consecutive entries so that two windows have the same name exactly when
 * their contents are equal. Windows are doubled in width and joined, so the work grows with the
 * logarithm of `width`.
 *
 * @param {Int32Array} seq
 * @param {number} keyCount the number of distinct non-negative values in `seq`
 * @param {number} width at least 1
 * @returns {Int32Array} `names[i]` for the window starting at `i`; negative when the window contains a
 *   separator or does not fit
 */
function nameWindows(seq, keyCount, width) {
  let doubled = { names: seq, count: keyCount, width: 1 }
  let named = null
  for (let rest = width; rest > 0; rest = Math.floor(rest / 2)) {
    if (rest % 2 === 1) named = named === null ? doubled : joinNames(named, doubled)
    if (rest > 1) doubled = joinNames(doubled, doubled)
  }
  return named.names
}

/**
 * Separate places that are too close to one another. Consecutive places at most `reach` apart form a
 * chain: one block repeating at a fixed step (`U U U`, or a block overlapping itself when it repeats with
 * a period shorter than its length). Each place is put with the places of other chains that are equally
 * far from the last place of their chain, because only such places can keep matching past the end of
 * both repetitions. A place outside any chain is the end of a chain of one.
 *
 * @param {number[]} places ascending start positions
 * @param {number} reach
 * @returns {number[][]} groups of at least two places, each ascending, with no two places of a group
 *   `reach` or less apart
 */
function forkChains(places, reach) {
  const forks = new Map()
  let chainStart = 0
  for (let i = 1; i <= places.length; i += 1) {
    if (i < places.length && places[i] - places[i - 1] <= reach) continue
    const last = places[i - 1]
    for (let j = chainStart; j < i; j += 1) {
      const fork = forks.get(last - places[j])
      if (fork === undefined) forks.set(last - places[j], [places[j]])
      else fork.push(places[j])
    }
    chainStart = i
  }
  return [...forks.values()].filter((fork) => fork.length >= 2)
}

/**
 * The seeds: groups of places where the same window of `minLines` entries occurs, no two places of a
 * group overlapping. A window whose places are all apart gives one group. A window that overlaps itself
 * (a block repeating with a period shorter than `minLines`) gives the group of its places taken from the
 * first one at steps that do not overlap, which finds the repetition itself, and the groups of
 * `forkChains`, which find the copies that run on past the end of the repetition.
 *
 * @param {{ seq: Int32Array, keys: string[] }} index
 * @param {number} minLines
 * @returns {number[][]} groups of at least two ascending start positions, in a fixed order
 */
function seedGroups(index, minLines) {
  const names = nameWindows(index.seq, index.keys.length, minLines)
  const buckets = new Map()
  for (let start = 0; start < names.length; start += 1) {
    const name = names[start]
    if (name < 0) continue
    const bucket = buckets.get(name)
    if (bucket === undefined) buckets.set(name, [start])
    else bucket.push(start)
  }
  const seeds = []
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue
    const apart = [bucket[0]]
    for (const start of bucket) {
      if (start - apart[apart.length - 1] >= minLines) apart.push(start)
    }
    if (apart.length >= 2) seeds.push(apart)
    if (apart.length === bucket.length) continue
    for (const fork of forkChains(bucket, minLines - 1)) seeds.push(fork)
  }
  return seeds
}

/**
 * Whether every place of a group is preceded by the same key. Such a group, and every part of it, only
 * describes blocks that a group starting one line earlier describes better.
 * @param {Int32Array} seq
 * @param {number[]} group
 * @returns {boolean}
 */
function sameLeft(seq, group) {
  const left = seq[group[0] - 1]
  if (left < 0) return false
  for (let i = 1; i < group.length; i += 1) {
    if (seq[group[i] - 1] !== left) return false
  }
  return true
}

/**
 * Whether a group's block can grow by one line: every place is followed by the same key, and no place
 * ends where the next one starts (growing would make them overlap).
 * @param {Int32Array} seq
 * @param {number[]} group ascending start positions of blocks of `length` equal entries
 * @param {number} length
 * @returns {boolean}
 */
function allExtend(seq, group, length) {
  const next = seq[group[0] + length]
  if (next < 0) return false
  for (let i = 1; i < group.length; i += 1) {
    if (seq[group[i] + length] !== next || group[i] - group[i - 1] === length) return false
  }
  return true
}

/**
 * Split a group by the key that follows each place.
 * @param {Int32Array} seq
 * @param {number[]} group ascending start positions
 * @param {number} length
 * @returns {number[][]} the parts with at least two places, each ascending
 */
function splitByNext(seq, group, length) {
  const parts = new Map()
  for (const start of group) {
    const next = seq[start + length]
    const part = parts.get(next)
    if (part === undefined) parts.set(next, [start])
    else part.push(start)
  }
  return [...parts.values()].filter((part) => part.length >= 2)
}

/**
 * The identifier of a block: the first 12 hex characters of the SHA-1 of its keys joined by `\n`.
 * @param {{ seq: Int32Array, keys: string[] }} index
 * @param {number} start
 * @param {number} length
 * @returns {string}
 */
function blockId(index, start, length) {
  const lines = []
  for (let i = start; i < start + length; i += 1) lines.push(index.keys[index.seq[i]])
  return createHash('sha1').update(lines.join('\n')).digest('hex').slice(0, 12)
}

/**
 * Note a maximal block and its places, unless it has too few tokens. Places of a block noted before
 * (reached through another group) are added to it.
 * @param {{ seq: Int32Array, keys: string[], tokens: number[] }} index
 * @param {number[]} group
 * @param {number} length
 * @param {number} minTokens
 * @param {Map<string, { id: string, length: number, starts: number[] }>} found
 */
function record(index, group, length, minTokens, found) {
  const first = group[0]
  if (index.tokens[first + length] - index.tokens[first] < minTokens) return
  const id = blockId(index, first, length)
  let entry = found.get(id)
  if (entry === undefined) {
    entry = { id, length, starts: [] }
    found.set(id, entry)
  }
  for (const start of group) entry.starts.push(start)
}

/**
 * Grow one seed into its maximal blocks. A group of places is extended while every place continues with
 * the same key; where that stops, the block is noted and the group is split by continuation.
 * @param {{ seq: Int32Array, keys: string[], tokens: number[] }} index
 * @param {number[]} seed ascending, non-overlapping start positions of one window of `minLines` entries
 * @param {number} minLines
 * @param {number} minTokens
 * @param {Map<string, { id: string, length: number, starts: number[] }>} found receives the blocks
 */
function growSeed(index, seed, minLines, minTokens, found) {
  const { seq } = index
  const pending = [{ group: seed, length: minLines }]
  while (pending.length > 0) {
    const { group, length: from } = pending.pop()
    if (sameLeft(seq, group)) continue
    let length = from
    while (allExtend(seq, group, length)) length += 1
    record(index, group, length, minTokens, found)
    for (const part of splitByNext(seq, group, length)) {
      for (const fork of forkChains(part, length)) pending.push({ group: fork, length: length + 1 })
    }
  }
}

/**
 * Turn a noted block into a cluster. Places are put in order, and a place that overlaps the previous
 * kept one is dropped.
 * @param {{ paths: string[], line: number[], file: number[], tokens: number[] }} index
 * @param {{ id: string, length: number, starts: number[] }} entry
 * @returns {{ id: string, lines: number, tokens: number, occurrences: { path: string, startLine: number, endLine: number }[], duplicatedLines: number } | null}
 *   `null` when fewer than two places remain
 */
function toCluster(index, { id, length, starts }) {
  const kept = []
  for (const start of [...starts].sort((a, b) => a - b)) {
    if (kept.length === 0 || start - kept[kept.length - 1] >= length) kept.push(start)
  }
  if (kept.length < 2) return null
  const occurrences = kept.map((start) => ({
    path: index.paths[index.file[start]],
    startLine: index.line[start],
    endLine: index.line[start + length - 1],
  }))
  const tokens = index.tokens[kept[0] + length] - index.tokens[kept[0]]
  return { id, lines: length, tokens, occurrences, duplicatedLines: length * (kept.length - 1) }
}

/**
 * Order clusters: most duplicated lines first, then by id, then by where the first occurrence is.
 * @param {{ id: string, duplicatedLines: number, occurrences: { path: string, startLine: number }[] }} a
 * @param {{ id: string, duplicatedLines: number, occurrences: { path: string, startLine: number }[] }} b
 * @returns {number}
 */
function compareClusters(a, b) {
  return b.duplicatedLines - a.duplicatedLines
    || compareText(a.id, b.id)
    || compareText(a.occurrences[0].path, b.occurrences[0].path)
    || a.occurrences[0].startLine - b.occurrences[0].startLine
}

/**
 * Find duplicated blocks of lines in a set of files.
 *
 * Lines are compared by `normalizeLine(line, mode)`; blank lines are skipped. A cluster is a block of
 * consecutive significant lines that occurs at two or more places (in different files or apart in one
 * file) and cannot be made longer at all of its places at once. Blocks with fewer than `minLines`
 * significant lines or fewer than `minTokens` tokens are not reported, which filters runs of closing
 * braces, import lists and the like. The result does not depend on the order of `files`.
 *
 * @param {{ path: string, text: string }[]} files
 * @param {object} [options]
 * @param {'exact' | 'mild' | 'shape'} [options.mode] default `mild`
 * @param {number} [options.minLines] default 8
 * @param {number} [options.minTokens] default 60
 * @returns {{ id: string, lines: number, tokens: number, occurrences: { path: string, startLine: number, endLine: number }[], duplicatedLines: number }[]}
 *   clusters, most `duplicatedLines` first and then by `id`. `id` is 12 hex characters, the SHA-1 of the
 *   block's normalized lines joined by `\n`. `lines` counts significant lines and `tokens` the tokens of
 *   the first occurrence. `occurrences` (at least two, sorted by path and then start line, never
 *   overlapping within a file) give 1-based inclusive line ranges in the original file, blank lines
 *   inside included. `duplicatedLines` is `lines * (occurrences.length - 1)`.
 * @throws {RatchetError} `E_USAGE` for an unknown mode or a count that is not a suitable integer
 */
export function findClones(files, options = {}) {
  const { mode = 'mild', minLines = 8, minTokens = 60 } = options
  checkMode(mode)
  checkCount('minLines', minLines, 1)
  checkCount('minTokens', minTokens, 0)
  const index = indexLines(files, mode)
  const found = new Map()
  for (const seed of seedGroups(index, minLines)) growSeed(index, seed, minLines, minTokens, found)
  const clusters = []
  for (const entry of found.values()) {
    const cluster = toCluster(index, entry)
    if (cluster !== null) clusters.push(cluster)
  }
  return clusters.sort(compareClusters)
}

/**
 * The number of distinct integers covered by a set of inclusive ranges.
 * @param {[number, number][]} ranges
 * @returns {number}
 */
function coveredCount(ranges) {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let count = 0
  let reached = -Infinity
  for (const [start, end] of sorted) {
    if (end <= reached) continue
    count += end - Math.max(start, reached + 1) + 1
    reached = end
  }
  return count
}

/**
 * For each file, how many of its lines lie inside an occurrence of a cluster. A line inside several
 * occurrences or clusters counts once. Every occurrence counts, the first one too.
 *
 * @param {{ occurrences: { path: string, startLine: number, endLine: number }[] }[]} clusters
 * @returns {Map<string, number>} path to number of distinct duplicated lines, in path order; files
 *   without an occurrence are absent
 */
export function duplicatedLinesByFile(clusters) {
  const ranges = new Map()
  for (const cluster of clusters) {
    for (const { path, startLine, endLine } of cluster.occurrences) {
      const list = ranges.get(path)
      if (list === undefined) ranges.set(path, [[startLine, endLine]])
      else list.push([startLine, endLine])
    }
  }
  const counts = new Map()
  for (const path of [...ranges.keys()].sort(compareText)) counts.set(path, coveredCount(ranges.get(path)))
  return counts
}

/**
 * Measure a set of files: size of each, duplicated lines of each, and the clone clusters.
 *
 * @param {{ path: string, text: string }[]} files
 * @param {object} [options]
 * @param {'exact' | 'mild' | 'shape'} [options.mode] as `findClones`
 * @param {number} [options.minLines] as `findClones`
 * @param {number} [options.minTokens] as `findClones`
 * @param {number} [options.maxFileLines] a file with more lines is oversize; default 400
 * @returns {{
 *   files: { path: string, lines: number, duplicatedLines: number }[],
 *   totals: { files: number, lines: number, duplicatedLines: number },
 *   oversize: { path: string, lines: number }[],
 *   clones: ReturnType<typeof findClones>,
 * }} `files` sorted by path, with `lines` as `countLines` and `duplicatedLines` as
 *   `duplicatedLinesByFile`; `totals` their sums; `oversize` the files with more than `maxFileLines`
 *   lines, largest first; `clones` the result of `findClones`
 * @throws {RatchetError} `E_USAGE` for an unsuitable option
 */
export function measureFiles(files, options = {}) {
  const { maxFileLines = 400, mode, minLines, minTokens } = options
  checkCount('maxFileLines', maxFileLines, 0)
  const clones = findClones(files, { mode, minLines, minTokens })
  const duplicated = duplicatedLinesByFile(clones)
  const rows = files
    .map(({ path, text }) => ({ path, lines: countLines(text), duplicatedLines: duplicated.get(path) ?? 0 }))
    .sort((a, b) => compareText(a.path, b.path))
  const totals = { files: rows.length, lines: 0, duplicatedLines: 0 }
  for (const row of rows) {
    totals.lines += row.lines
    totals.duplicatedLines += row.duplicatedLines
  }
  const oversize = rows
    .filter((row) => row.lines > maxFileLines)
    .map(({ path, lines }) => ({ path, lines }))
    .sort((a, b) => b.lines - a.lines || compareText(a.path, b.path))
  return { files: rows, totals, oversize, clones }
}

/**
 * The process environment without the variables that point git at some other repository.
 * @returns {Record<string, string | undefined>}
 */
function gitEnv() {
  const env = { ...process.env }
  for (const name of GIT_LOCATION_ENV) delete env[name]
  return env
}

/**
 * Whether the repository around a directory ignores the directory itself (a checkout kept in an ignored
 * folder of another repository, for example). Git then lists nothing below it, which says nothing about
 * its files.
 * @param {(args: string[]) => string} git runs git in the directory and throws on a non-zero status
 * @returns {boolean}
 */
function ignoresItself(git) {
  try {
    git(['check-ignore', '-q', '.'])
    return true
  } catch (error) {
    if (error.status === 1) return false
    throw error
  }
}

/**
 * The files git knows in a directory: tracked, and untracked but not ignored.
 * @param {string} dir
 * @returns {string[] | null} paths relative to `dir`; `null` when git has no say about `dir`: it is not
 *   inside a work tree, or the repository around it ignores it
 */
function gitPaths(dir) {
  const git = (args) => execFileSync('git', args, {
    cwd: dir, env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: GIT_MAX_BUFFER,
  }).toString('utf8')
  let inside
  try {
    inside = git(['rev-parse', '--is-inside-work-tree']).trim()
  } catch {
    // Not a repository, or no git at all: the answer is "not a work tree", and the caller walks instead.
    return null
  }
  if (inside !== 'true' || ignoresItself(git)) return null
  return git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter((path) => path !== '')
}

/**
 * Every non-directory entry below a directory, never entering `.git`, `node_modules` or a symbolic link.
 * @param {string} dir
 * @returns {string[]} `/`-separated paths relative to `dir`
 */
function walkPaths(dir) {
  const out = []
  const visit = (abs, rel) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (!entry.isDirectory()) out.push(childRel)
      else if (!WALK_SKIPPED_DIRS.has(entry.name)) visit(join(abs, entry.name), childRel)
    }
  }
  visit(dir, '')
  return out
}

/**
 * The candidate files of a directory: what git lists when the directory is inside a work tree and not
 * itself ignored there (so ignored files are left out), otherwise everything found by walking it.
 * @param {string} dir
 * @returns {string[]} distinct `/`-separated paths relative to `dir`, sorted
 */
function listPaths(dir) {
  return [...new Set(gitPaths(dir) ?? walkPaths(dir))].sort(compareText)
}

/**
 * The text of a source file, or `null` for something that is not one: missing, not a regular file (a
 * symbolic link is never followed), larger than `maxFileBytes`, or binary (a NUL byte among the first
 * 8,192 bytes). Bytes that are not valid UTF-8 are replaced.
 * @param {string} file
 * @param {number} maxFileBytes
 * @returns {string | null}
 */
function readSourceText(file, maxFileBytes) {
  let read
  try {
    read = readFileLimited(file, maxFileBytes)
  } catch (error) {
    if (isRatchetError(error, 'E_FILE_NOT_REGULAR')) return null
    throw error
  }
  if (read === null || read.truncated) return null
  if (read.data.subarray(0, BINARY_PROBE_BYTES).includes(0)) return null
  return read.data.toString('utf8')
}

/**
 * Refuse a glob that could never match a path.
 * @param {readonly string[]} globs
 * @param {string} name option name, for the message
 * @throws {RatchetError} `E_USAGE`
 */
function checkGlobs(globs, name) {
  if (!Array.isArray(globs)) throw new RatchetError('E_USAGE', `${name} must be an array of globs`)
  for (const glob of globs) {
    const problem = validateGlob(glob)
    if (problem !== null) throw new RatchetError('E_USAGE', `${name} glob ${JSON.stringify(glob)} ${problem}`)
  }
}

/**
 * Read the listed paths that are source files.
 * @param {string} dir
 * @param {string[]} paths relative to `dir`
 * @param {number} maxFileBytes
 * @returns {{ path: string, text: string }[]} in the order of `paths`
 */
function readPaths(dir, paths, maxFileBytes) {
  const files = []
  for (const path of paths) {
    const text = readSourceText(join(dir, path), maxFileBytes)
    if (text !== null) files.push({ path, text })
  }
  return files
}

/**
 * Read the source files of a directory.
 *
 * When `dir` is inside a git work tree the candidates are the tracked files plus the untracked files git
 * does not ignore; otherwise (also when that work tree ignores `dir` itself, so git would list nothing)
 * the directory is walked, skipping `.git` and `node_modules`. A candidate is
 * read when it matches an `include` glob and no `exclude` glob (the dialect of `globs.mjs`), is a regular
 * file (symbolic links are skipped, never followed), is at most `maxFileBytes` long and is not binary (no
 * NUL byte among its first 8,192 bytes). Text is decoded as UTF-8 with invalid bytes replaced.
 *
 * @param {string} dir
 * @param {object} [options]
 * @param {readonly string[]} [options.include] default `['**']`
 * @param {readonly string[]} [options.exclude] default `[]`; `DEFAULT_EXCLUDE` is the usual choice
 * @param {number} [options.maxFileBytes] default 1,000,000
 * @returns {{ path: string, text: string }[]} sorted by `path`, which is `/`-separated and relative to
 *   `dir`
 * @throws {RatchetError} `E_USAGE` for an unusable glob or size
 * @throws {Error} when the directory or a file cannot be read
 */
export function readSourceFiles(dir, options = {}) {
  const { include = ['**'], exclude = [], maxFileBytes = 1_000_000 } = options
  checkGlobs(include, 'include')
  checkGlobs(exclude, 'exclude')
  checkCount('maxFileBytes', maxFileBytes, 0)
  const paths = listPaths(dir).filter((path) => matchAny(include, path) && !matchAny(exclude, path))
  return readPaths(dir, paths, maxFileBytes)
}

/**
 * Turn a path or glob as a person would type it into a glob of this project's dialect: a leading `./`
 * and a trailing `/` are dropped, and the name of a directory means everything below it.
 * @param {string} dir
 * @param {string} name
 * @returns {string}
 */
function namedPattern(dir, name) {
  let pattern = name
  while (pattern.startsWith('./')) pattern = pattern.slice(2)
  while (pattern.endsWith('/')) pattern = pattern.slice(0, -1)
  if (pattern === '' || pattern === '.') return '**'
  const literal = literalPrefix(pattern) === pattern
  return literal && fileType(join(dir, pattern)) === 'dir' ? `${pattern}/**` : pattern
}

/**
 * Read the source files a person named, as `readSourceFiles` does, with two differences that suit a
 * command line: the name of a directory means everything below it, and a file named literally (no
 * wildcard) is read even when an `exclude` glob matches it or git ignores it. Naming a file is a
 * decision; a wildcard is not. When every name is a literal file, the directory is not listed at all.
 *
 * @param {string} dir
 * @param {readonly string[]} names paths or globs relative to `dir`
 * @param {object} [options]
 * @param {readonly string[]} [options.exclude] applied to files matched by a wildcard or found below a
 *   named directory; default `DEFAULT_EXCLUDE`
 * @param {number} [options.maxFileBytes] default 1,000,000
 * @returns {{ files: { path: string, text: string }[], unmatched: string[] }} `files` sorted by path;
 *   `unmatched` the members of `names` for which no source file was read
 * @throws {RatchetError} `E_USAGE` for an unusable name, glob or size
 * @throws {Error} when the directory or a file cannot be read
 */
export function readNamedFiles(dir, names, options = {}) {
  const { exclude = DEFAULT_EXCLUDE, maxFileBytes = 1_000_000 } = options
  const patterns = names.map((name) => namedPattern(dir, name))
  checkGlobs(patterns, 'path')
  checkGlobs(exclude, 'exclude')
  checkCount('maxFileBytes', maxFileBytes, 0)
  const literal = new Set(patterns.filter((pattern) => literalPrefix(pattern) === pattern))
  const wanted = (path) => matchAny(patterns, path) && !matchAny(exclude, path)
  const listed = literal.size === patterns.length ? [] : listPaths(dir).filter(wanted)
  const paths = [...new Set([...listed, ...literal])].sort(compareText)
  const files = readPaths(dir, paths, maxFileBytes)
  const unmatched = names.filter((name, i) => !files.some((file) => matchGlob(patterns[i], file.path)))
  return { files, unmatched }
}

/**
 * The number of lines of a file on disk, as `countLines` of its content decoded as UTF-8. A symbolic
 * link is followed: the question is how much text is behind the name.
 * @param {string} file
 * @returns {number | null} `null` when no such file exists
 * @throws {Error} when the path exists and cannot be read as a file (a directory, for example)
 */
export function countFileLines(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
  return countLines(text)
}
