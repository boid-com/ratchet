#!/usr/bin/env node
/**
 * A code-health measurement as a task check. Runs in the current directory (a checkout), reads no
 * configuration and no project state.
 *
 *   health-check.mjs max-lines <limit> [--max-tokens <n>] <path> [<path>...]
 *   health-check.mjs clones --max-duplicated-lines <n> [--mode exact|mild|shape] [--min-lines <n>]
 *                           [--min-tokens <n>] <path-or-glob> [...]
 *   health-check.mjs report [--json] [--mode ...] [--min-lines <n>] [--min-tokens <n>]
 *                           [--max-file-lines <n>] [<path-or-glob> ...]
 *
 * `--max-tokens` bounds the amount of code in each file as well as its lines, so that joining lines
 * does not make a long file pass.
 *
 * Exit status: 0 the condition holds, 1 it does not (each reason on a `RATCHET-VIOLATION:` line), 126 the
 * question could not be answered: a usage error or any internal or I/O error. The supervisor reads 126 as
 * "undetermined", so a broken invocation never looks like a failing check, nor like a passing one.
 */

import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The exit statuses of this command. */
export const EXIT = Object.freeze({ PASS: 0, FAIL: 1, UNDETERMINED: 126 })

/** The usage text printed to stderr with a usage error. */
export const USAGE = [
  'usage:',
  '  health-check.mjs max-lines <limit> [--max-tokens <n>] <path> [<path>...]',
  '  health-check.mjs clones --max-duplicated-lines <n> [--mode exact|mild|shape] [--min-lines <n>] [--min-tokens <n>] <path-or-glob> [...]',
  '  health-check.mjs report [--json] [--mode exact|mild|shape] [--min-lines <n>] [--min-tokens <n>] [--max-file-lines <n>] [<path-or-glob> ...]',
  'exit status: 0 pass, 1 fail, 126 usage or internal error',
  '',
].join('\n')

const CLUSTERS_IN_VIOLATION = 5
const ROWS_IN_REPORT = 10
const OCCURRENCES_PER_LINE = 8

/** The options each subcommand accepts: `count` and `mode` take a value, `switch` does not. */
const FLAGS = Object.freeze({
  'max-lines': { '--max-tokens': 'count' },
  clones: { '--max-duplicated-lines': 'count', '--mode': 'mode', '--min-lines': 'count', '--min-tokens': 'count' },
  report: { '--json': 'switch', '--mode': 'mode', '--min-lines': 'count', '--min-tokens': 'count', '--max-file-lines': 'count' },
})

/*
 * The one project module this command uses is loaded here and not with an `import` statement: if it
 * cannot be loaded, Node would exit with status 1, which reads as "the check failed". This way the
 * failure is kept and `main` answers 126.
 */
let health = null
let loadFailure = null
try {
  health = await import('../src/health.mjs')
} catch (error) {
  loadFailure = error
}

/**
 * An error for a command line that cannot be understood.
 * @param {string} message
 * @returns {Error} with `code` `E_USAGE`
 */
function usageError(message) {
  return Object.assign(new Error(message), { code: 'E_USAGE' })
}

/**
 * Read a non-negative integer written in decimal digits.
 * @param {string | undefined} text
 * @param {string} name what the number is, for the message
 * @returns {number}
 * @throws {Error} `E_USAGE` when missing or not such a number
 */
function toCount(text, name) {
  if (text === undefined) throw usageError(`missing ${name}`)
  const value = Number(text)
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value)) throw usageError(`${name} must be a non-negative integer, got ${JSON.stringify(text)}`)
  return value
}

/**
 * Separate options from positional arguments. An option's value may follow it or be attached with `=`;
 * everything after `--` is positional.
 * @param {string[]} args the arguments after the subcommand
 * @param {Record<string, 'count' | 'mode' | 'switch'>} flags the options the subcommand accepts
 * @returns {{ values: Record<string, string | number | boolean>, positional: string[] }}
 * @throws {Error} `E_USAGE` for an unknown option or an unusable value
 */
function splitFlags(args, flags) {
  const values = {}
  const positional = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--') {
      positional.push(...args.slice(i + 1))
      break
    }
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    const name = eq === -1 ? arg : arg.slice(0, eq)
    if (!Object.hasOwn(flags, name)) throw usageError(`unknown option ${name}`)
    const kind = flags[name]
    if (kind === 'switch') {
      if (eq !== -1) throw usageError(`${name} takes no value`)
      values[name] = true
      continue
    }
    if (eq === -1) i += 1
    const text = eq === -1 ? args[i] : arg.slice(eq + 1)
    if (text === undefined) throw usageError(`missing value for ${name}`)
    if (kind === 'mode' && !health.MODES.includes(text)) throw usageError(`${name} must be one of ${health.MODES.join(', ')}, got ${JSON.stringify(text)}`)
    values[name] = kind === 'count' ? toCount(text, name) : text
  }
  return { values, positional }
}

/**
 * Understand a command line.
 * @param {string[]} argv the arguments after the script name
 * @returns {{ command: 'max-lines', limit: number, paths: string[] }
 *   | { command: 'clones', maxDuplicatedLines: number, mode: string, minLines: number, minTokens: number, paths: string[] }
 *   | { command: 'report', json: boolean, mode?: string, minLines?: number, minTokens?: number, maxFileLines?: number, paths: string[] }}
 *   for `clones`, unspecified settings are `CLONE_CHECK_DEFAULTS`; for `report` they are left undefined
 *   and the defaults of `measureFiles` apply
 * @throws {Error} `E_USAGE` for an unknown subcommand or option, a missing or non-numeric value, or no path
 */
export function parseArgs(argv) {
  const [command, ...rest] = argv
  if (command === undefined) throw usageError('missing subcommand')
  if (!Object.hasOwn(FLAGS, command)) throw usageError(`unknown subcommand ${JSON.stringify(command)}`)
  const { values, positional } = splitFlags(rest, FLAGS[command])
  if (command === 'max-lines') {
    const limit = toCount(positional[0], 'limit')
    if (positional.length < 2) throw usageError('max-lines needs at least one path')
    return { command, limit, ...(values['--max-tokens'] === undefined ? {} : { maxTokens: values['--max-tokens'] }), paths: positional.slice(1) }
  }
  const settings = { mode: values['--mode'], minLines: values['--min-lines'], minTokens: values['--min-tokens'] }
  if (command === 'report') {
    return { command, json: values['--json'] === true, ...settings, maxFileLines: values['--max-file-lines'], paths: positional }
  }
  if (values['--max-duplicated-lines'] === undefined) throw usageError('clones needs --max-duplicated-lines <n>')
  if (positional.length === 0) throw usageError('clones needs at least one path or glob')
  const defaults = health.CLONE_CHECK_DEFAULTS
  return {
    command,
    maxDuplicatedLines: values['--max-duplicated-lines'],
    mode: settings.mode ?? defaults.mode,
    minLines: settings.minLines ?? defaults.minLines,
    minTokens: settings.minTokens ?? defaults.minTokens,
    paths: positional,
  }
}

/**
 * One line describing a clone cluster: `<lines> lines x <occurrences>: path:start-end, path:start-end`.
 * A cluster with very many occurrences names the first few and counts the rest.
 * @param {{ lines: number, occurrences: { path: string, startLine: number, endLine: number }[] }} cluster
 * @returns {string}
 */
function describeCluster({ lines, occurrences }) {
  const places = occurrences.slice(0, OCCURRENCES_PER_LINE).map(({ path, startLine, endLine }) => `${path}:${startLine}-${endLine}`)
  if (occurrences.length > places.length) places.push(`and ${occurrences.length - places.length} more`)
  return `${lines} lines x ${occurrences.length}: ${places.join(', ')}`
}

/**
 * The `max-lines` check: every named file must exist and have at most `limit` lines and, when
 * `maxTokens` is given, at most that many tokens (`health.tokenize`): a file whose lines were joined has
 * fewer lines and exactly as much code.
 * @param {{ limit: number, maxTokens?: number, paths: string[] }} options
 * @param {string} cwd the checkout
 * @returns {{ code: number, lines: string[] }} status 0 or 1 and the lines for stdout: one
 *   `RATCHET-VIOLATION:` line per file that is too long or does not exist
 * @throws {Error} when a named path exists and cannot be read as a file
 */
export function runMaxLines({ limit, maxTokens, paths }, cwd) {
  const lines = []
  for (const path of paths) {
    const file = resolve(cwd, path)
    const observed = health.countFileLines(file)
    if (observed === null) {
      lines.push(`RATCHET-VIOLATION: input ${path}; expected the file to exist with at most ${limit} lines; observed no such file`)
      continue
    }
    if (observed > limit) lines.push(`RATCHET-VIOLATION: input ${path}; expected at most ${limit} lines; observed ${observed} lines`)
    if (maxTokens === undefined) continue
    const tokens = health.tokenize(readFileSync(file, 'utf8')).length
    if (tokens > maxTokens) lines.push(`RATCHET-VIOLATION: input ${path}; expected at most ${maxTokens} tokens; observed ${tokens} tokens`)
  }
  if (lines.length > 0) return { code: EXIT.FAIL, lines }
  return { code: EXIT.PASS, lines: [`ok: ${paths.length} file(s) with at most ${limit} lines${maxTokens === undefined ? '' : ` and ${maxTokens} tokens`}`] }
}

/**
 * The `clones` check: the named files together must contain at most `maxDuplicatedLines` duplicated
 * lines. Clones are looked for among exactly the named files. A file named literally is measured even
 * when it is of a kind `DEFAULT_EXCLUDE` leaves out; files matched by a wildcard are not.
 *
 * @param {{ maxDuplicatedLines: number, mode: string, minLines: number, minTokens: number, paths: string[] }} options
 * @param {string} cwd the checkout
 * @returns {{ code: number, lines: string[] }} status 0 or 1 and the lines for stdout: on failure one
 *   `RATCHET-VIOLATION:` line and then up to five lines describing the largest clusters
 * @throws {Error} `E_USAGE` when a path or glob matches no source file (a renamed file must not make the
 *   check pass); any error from reading the files
 */
export function runClones({ maxDuplicatedLines, mode, minLines, minTokens, paths }, cwd) {
  const { files, unmatched } = health.readNamedFiles(cwd, paths)
  if (unmatched.length > 0) throw usageError(`no source file matches ${unmatched.map((name) => JSON.stringify(name)).join(', ')}`)
  const clusters = health.findClones(files, { mode, minLines, minTokens })
  let observed = 0
  for (const count of health.duplicatedLinesByFile(clusters).values()) observed += count
  if (observed <= maxDuplicatedLines) {
    return { code: EXIT.PASS, lines: [`ok: ${observed} duplicated lines in ${files.length} file(s), at most ${maxDuplicatedLines} allowed`] }
  }
  const lines = [`RATCHET-VIOLATION: input ${paths.join(' ')}; expected at most ${maxDuplicatedLines} duplicated lines; observed ${observed}`]
  for (const cluster of clusters.slice(0, CLUSTERS_IN_VIOLATION)) lines.push(describeCluster(cluster))
  return { code: EXIT.FAIL, lines }
}

/**
 * The human-readable form of a measurement: totals, the largest files, the largest clusters.
 * @param {ReturnType<typeof import('../src/health.mjs').measureFiles>} measured
 * @returns {string[]}
 */
function reportLines({ files, totals, oversize, clones }) {
  const share = totals.lines === 0 ? '0.0' : ((totals.duplicatedLines / totals.lines) * 100).toFixed(1)
  const over = new Set(oversize.map((file) => file.path))
  const largest = [...files].sort((a, b) => b.lines - a.lines || (a.path < b.path ? -1 : 1)).slice(0, ROWS_IN_REPORT)
  const lines = [
    `files: ${totals.files}  lines: ${totals.lines}  duplicated lines: ${totals.duplicatedLines} (${share}%)`,
    `oversize files: ${oversize.length}  clone clusters: ${clones.length}`,
    'largest files:',
    ...largest.map((file) => `  ${String(file.lines).padStart(7)}  ${file.path}${over.has(file.path) ? '  (oversize)' : ''}`),
    'largest clone clusters:',
    ...clones.slice(0, ROWS_IN_REPORT).map((cluster) => `  ${describeCluster(cluster)}`),
  ]
  return lines
}

/**
 * The `report` subcommand: measure the named files, or every source file of the checkout that
 * `DEFAULT_EXCLUDE` does not leave out.
 * @param {{ json: boolean, mode?: string, minLines?: number, minTokens?: number, maxFileLines?: number, paths: string[] }} options
 * @param {string} cwd the checkout
 * @returns {{ code: number, lines: string[], notes: string[] }} status 0; for stdout either the summary
 *   or, with `json`, exactly one JSON document, the result of `measureFiles`; `notes` for stderr name the
 *   arguments that matched no source file
 * @throws {Error} `E_USAGE` for an unusable setting; any error from reading the files
 */
export function runReport({ json, mode, minLines, minTokens, maxFileLines, paths }, cwd) {
  const named = paths.length > 0
    ? health.readNamedFiles(cwd, paths)
    : { files: health.readSourceFiles(cwd, { exclude: health.DEFAULT_EXCLUDE }), unmatched: [] }
  const measured = health.measureFiles(named.files, { mode, minLines, minTokens, maxFileLines })
  const notes = named.unmatched.map((name) => `no source file matches ${JSON.stringify(name)}`)
  return { code: EXIT.PASS, lines: json ? [JSON.stringify(measured)] : reportLines(measured), notes }
}

const COMMANDS = Object.freeze({ 'max-lines': runMaxLines, clones: runClones, report: runReport })

/**
 * Run the command.
 * @param {string[]} argv the arguments after the script name
 * @param {object} [io]
 * @param {string} [io.cwd] the checkout; default the current directory
 * @param {(text: string) => void} [io.write] receives stdout text
 * @param {(text: string) => void} [io.warn] receives stderr text
 * @returns {number} the exit status: 0, 1, or 126 for a usage error or anything that went wrong
 */
export function main(argv, io = {}) {
  const {
    cwd = process.cwd(),
    write = (text) => process.stdout.write(text),
    warn = (text) => process.stderr.write(text),
  } = io
  try {
    if (loadFailure !== null) throw loadFailure
    const options = parseArgs(argv)
    const result = COMMANDS[options.command](options, cwd)
    for (const note of result.notes ?? []) warn(`health-check: ${note}\n`)
    write(`${result.lines.join('\n')}\n`)
    return result.code
  } catch (error) {
    warn(`health-check: ${error?.message ?? String(error)}\n`)
    if (error?.code === 'E_USAGE') warn(USAGE)
    return EXIT.UNDETERMINED
  }
}

/**
 * Whether this file is the script Node was started with (and not imported by a test).
 * @returns {boolean}
 */
function isEntryScript() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    // The start script cannot be resolved, so it is not this file.
    return false
  }
}

if (isEntryScript()) {
  // An error outside `main` (a closed output pipe, for example) must not end the process with status 1.
  process.on('uncaughtException', (error) => {
    try {
      process.stderr.write(`health-check: ${error?.message ?? String(error)}\n`)
    } finally {
      process.exit(EXIT.UNDETERMINED)
    }
  })
  process.exitCode = main(process.argv.slice(2))
}
