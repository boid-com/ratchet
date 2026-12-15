/**
 * The step record of a worker run and the attention measures computed from it (QUALITY.md section Q12).
 *
 * A worker's run reaches the supervisor as normalized events (`runners.mjs`). Until now they fed the
 * monitors and were gone; what a worker spent its calls on could only be reconstructed from the raw
 * stream of one runner format. `stepOf` reduces each event to one small line (which tool, on what, how
 * it ended; never the content of a file or of the model's text), and `attentionOf` turns the lines of a
 * run into numbers: how long the worker read before it changed anything, how much it did after its
 * check first passed, how often it repeated itself, how much it read outside its task's scope.
 *
 * Nothing here reads agent text for meaning: a measure counts calls by tool and target.
 */
import { matchAny } from './globs.mjs'

/** Tools that only look. */
export const READ_TOOLS = Object.freeze(['read', 'read_file', 'view', 'grep', 'glob', 'search', 'list', 'ls', 'find', 'read_image', 'cat'])

/** Tools that change a file. */
export const WRITE_TOOLS = Object.freeze(['write', 'write_file', 'edit', 'multi_edit', 'multiedit', 'str_replace', 'apply_patch', 'notebook_edit', 'notebookedit'])

/** Tools whose argument is a shell command. */
export const SHELL_TOOLS = Object.freeze(['bash', 'shell', 'exec', 'run_command'])

/** The plugin's check tool and report tool. */
export const CHECK_TOOL = 'ratchet_run_check'
export const REPORT_TOOL = 'ratchet_report'

/** How much of a target (a path or a command) a step keeps. */
const TARGET_CHARS = 200

/**
 * The name a tool is counted under: lower case, without the `mcp__<server>__` prefix of an MCP tool.
 * @param {unknown} raw the name as the runner's stream gives it
 * @returns {string} '' when there is none
 */
export function toolName(raw) {
  if (typeof raw !== 'string') return ''
  const name = raw.toLowerCase()
  return /^mcp__.+?__(.+)$/.exec(name)?.[1] ?? name
}

/** White space folded to single spaces. */
const squeeze = (text) => text.replace(/\s+/g, ' ').trim()

/** The opening of a here-document: `<<EOF`, `<<-EOF`, `<<'EOF'`. Not a here-string (`<<<`). */
const HEREDOC = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/y

/**
 * @param {string} command
 * @param {number} at index of a `<`
 * @returns {{ opener: string, word: string } | null} the here-document opened there, with its delimiter
 */
function heredocAt(command, at) {
  HEREDOC.lastIndex = at
  const found = HEREDOC.exec(command)
  return found === null ? null : { opener: found[0], word: found[2] }
}

/**
 * Where the here-documents opened on a line end.
 * @param {string} command
 * @param {number} from index of the line break that ends the opening line
 * @param {readonly string[]} words the delimiters, in the order they were opened
 * @returns {number} index of the line break after the last delimiter line, or the length of the command
 */
function endOfHeredocs(command, from, words) {
  let at = from
  for (const word of words) {
    for (;;) {
      if (at >= command.length) return command.length
      const next = command.indexOf('\n', at + 1)
      const line = command.slice(at + 1, next === -1 ? command.length : next)
      at = next === -1 ? command.length : next
      if (line.trim() === word) break
    }
  }
  return at
}

/**
 * The commands of a shell command line, split where the shell runs one after another: at `;`, `&&`, `||`,
 * `|`, a lone `&` and a line break, outside quotes and parentheses. The body of a here-document is left
 * out: it is content, not commands.
 * @param {string} command
 * @returns {{ text: string, before: null | ';' | '&&' | '||' | '|' }[]} the commands, white space folded,
 *   each with the operator in front of it (a line break and `&` count as `;`)
 */
export function shellParts(command) {
  const parts = []
  const heredocs = []
  let text = ''
  let before = null
  let quote = null
  let depth = 0
  let opened = null
  const close = (operator) => {
    const folded = squeeze(text)
    text = ''
    if (folded === '') return
    parts.push({ text: folded, before })
    before = operator
  }
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote !== null) {
      text += ch
      if (ch === '\\' && quote === '"' && i + 1 < command.length) text += command[++i]
      else if (ch === quote) quote = null
    } else if (ch === '\\' && i + 1 < command.length) {
      // A line continuation joins two lines; any other escaped character stays as it is.
      text += command[i + 1] === '\n' ? ' ' : ch + command[i + 1]
      i += 1
    } else if (ch === "'" || ch === '"') {
      quote = ch
      text += ch
    } else if (ch === '<' && (opened = heredocAt(command, i)) !== null) {
      heredocs.push(opened.word)
      text += opened.opener
      i += opened.opener.length - 1
    } else if (ch === '\n') {
      if (heredocs.length > 0) i = endOfHeredocs(command, i, heredocs.splice(0))
      if (depth === 0) close(';')
      else text += ' '
    } else if (ch === '(' || ch === ')') {
      depth = Math.max(0, depth + (ch === '(' ? 1 : -1))
      text += ch
    } else if (depth > 0) {
      text += ch
    } else if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
      close(ch + ch)
      i += 1
    } else if (ch === ';' || ch === '|') {
      close(ch)
    } else if (ch === '&' && !'<>'.includes(command[i - 1] ?? '') && command[i + 1] !== '>') {
      close(';')
    } else {
      text += ch
    }
  }
  close(null)
  return parts
}

/** How a shell names an exit status: the last command's, or that of the first command of the last pipeline. */
const STATUS = /\$\?|\$\{PIPESTATUS\[0\]\}/g

/**
 * The line an `echo` of an exit status prints: `echo "exit: $?"` prints `exit: 0`.
 * @param {string} text one command, white space folded
 * @returns {{ pattern: RegExp, bare: boolean, first: boolean } | null} null unless the command echoes
 *   fixed text with one exit status in it; `bare`: it prints the status and nothing else; `first`: the
 *   status is `${PIPESTATUS[0]}`, the first command's of a pipeline
 */
function echoOf(text) {
  const found = /^echo (?:-[ne]+ )?(.+)$/.exec(text)
  if (found === null) return null
  const said = (/^"[^"]*"$/.test(found[1]) ? found[1].slice(1, -1) : found[1]).trim()
  const statuses = said.match(STATUS) ?? []
  const pieces = statuses.length === 1 ? said.split(statuses[0]) : []
  // Any other expansion, quote, escape or redirection: what is printed cannot be told from the command.
  if (pieces.length !== 2 || /["'`$\\<>]/.test(pieces.join(''))) return null
  const literal = (piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')
  return { pattern: new RegExp(`^${literal(pieces[0])}(\\d{1,3})${literal(pieces[1])}$`), bare: pieces.join('') === '', first: statuses[0] !== '$?' }
}

/**
 * The exit status an output shows for such an echo.
 * @param {unknown} output a command's output, or the end of it
 * @param {{ pattern: RegExp, bare: boolean }} echo from `checkRunIn`
 * @returns {number | null} null unless exactly one line is that echo (for a bare `echo $?`: the last line)
 */
export function echoedStatus(output, echo) {
  if (typeof output !== 'string') return null
  const lines = output.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  const hits = (echo.bare ? lines.slice(-1) : lines).map((line) => echo.pattern.exec(line)).filter((found) => found !== null)
  return hits.length === 1 ? Number(hits[0][1]) : null
}

/**
 * What the commands around a check say about how the check ended.
 * @param {ReturnType<typeof shellParts>} parts the whole command line
 * @param {number} start index of the check's first command
 * @param {number} end index after its last command
 * @returns {{ how: 'exit' | 'chain' | 'echo' | 'none', failKnown: boolean, echo: { pattern: RegExp, bare: boolean } | null }}
 */
function outcomeOf(parts, start, end) {
  const rest = parts.slice(end)
  const none = { how: 'none', failKnown: false, echo: null }
  // After `a || check` a status of 0 may be a's: the check may not have run.
  if (parts[start].before === '||') return none
  // A failure is the check's own when the check certainly ran: at the start of the line, after `;`, at
  // the end of a pipe, or after a `cd` that `&&` joins to it. After `build && check` it may be the build's.
  let first = start
  while (parts[first].before === '&&' && /^cd \S+$/.test(parts[first - 1].text)) first -= 1
  const failKnown = parts[first].before === null || parts[first].before === ';' || (first === start && parts[first].before === '|')
  // The command after the check, or after the pipeline the check's output goes through (`| tail -5`).
  const piped = rest.findIndex((part) => part.before !== '|')
  const next = piped === -1 ? null : rest[piped]
  if (next !== null && next.before === ';') {
    const echo = echoOf(next.text)
    const once = parts.filter((part) => part.text === next.text).length === 1
    // Behind a pipe `$?` is the last command's status; only `${PIPESTATUS[0]}` is the check's.
    const own = echo !== null && (piped === 0 || echo.first)
    if (own && once && (!echo.bare || piped === rest.length - 1)) return { how: 'echo', failKnown, echo }
  }
  if (rest.length === 0) return { how: 'exit', failKnown, echo: null }
  if (rest.every((part) => part.before === '&&')) return { how: 'chain', failKnown: false, echo: null }
  return none
}

/** What a worker appends to a command to join, drop or keep its output: `2>&1`, `>/dev/null`, `> out.txt 2>&1`. */
const SILENCED = /(?: (?:2>&1|[12&]?>>? ?[^\s;&|<>]+))+$/

/**
 * How a shell command runs one of the checks (QUALITY.md Q12). The check's command is looked for among
 * the commands of the line, optionally with its output joined, dropped or sent to a file (`2>&1`,
 * `>/dev/null`, `> out.txt`) at its end. What is known about its result depends on what surrounds it:
 *
 * - `exit`: the check is the last command, so the line's exit status is the check's;
 * - `chain`: only `&&` follows, so a line that succeeds means the check passed;
 * - `echo`: `; echo "... $? ..."` follows (after a pipe: `${PIPESTATUS[0]}`), so the output shows the
 *   check's exit status;
 * - `none`: the check ran and nothing shows how it ended (a pipe, other commands after `;`).
 *
 * @param {unknown} command the shell command of a tool call
 * @param {readonly { id: string, cmd: string }[]} checks the checks the worker may run
 * @param {{ reportFile?: string | null }} [options] `reportFile`: the path of the worker's report file
 * @returns {{ id: string, how: 'exit' | 'chain' | 'echo' | 'none', failKnown: boolean, echo: { pattern: RegExp, bare: boolean } | null, wrote: boolean } | null}
 *   null when the line runs none of the checks; `failKnown`: whether a failure can only be the check's;
 *   `wrote`: whether the other commands of the line change a file (the report file is none)
 */
export function checkRunIn(command, checks, { reportFile = null } = {}) {
  if (typeof command !== 'string') return null
  const parts = shellParts(command)
  for (const check of checks) {
    const wanted = shellParts(check.cmd)
    for (let start = 0; wanted.length > 0 && start + wanted.length <= parts.length; start += 1) {
      const end = start + wanted.length
      const same = wanted.every((part, index) => {
        const { text, before } = parts[start + index]
        const mine = index === wanted.length - 1 && text !== part.text ? text.replace(SILENCED, '') : text
        return mine === part.text && (index === 0 || before === part.before)
      })
      if (same) return { id: check.id, ...outcomeOf(parts, start, end), wrote: kindOfParts([...parts.slice(0, start), ...parts.slice(end)], reportFile) === 'write' }
    }
  }
  return null
}

/** Shell commands that only look, by their first word. */
const READING_COMMANDS = new Set(['cat', 'ls', 'grep', 'rg', 'find', 'head', 'tail', 'wc', 'tree', 'stat', 'file', 'less', 'more', 'nl', 'diff', 'du', 'pwd'])
const READING_GIT = new Set(['log', 'show', 'diff', 'status', 'ls-files', 'grep', 'blame', 'branch', 'rev-parse'])

/** Shell commands that change, move or remove a file, by their first word. */
const WRITING_COMMANDS = new Set(['tee', 'mv', 'cp', 'rm', 'patch', 'touch', 'truncate'])
const WRITING_GIT = new Set(['apply', 'am', 'checkout', 'restore', 'mv', 'rm', 'stash', 'reset', 'revert', 'merge', 'cherry-pick'])

/** A redirection target that is not a file of the change: a descriptor, a device, a temporary or scratch file. */
const NOT_A_FILE = /^(?:&|\/dev\/|\/tmp\/|\$\{?RATCHET_SCRATCH)/

/** The redirection target of a worker that writes its report from the shell by the variable's name. */
const REPORT_FILE = /^\$\{?RATCHET_REPORT_FILE\b/

/**
 * What the commands of a shell line do, taken together. A guess from their words.
 * @param {readonly { text: string }[]} parts from `shellParts`
 * @param {string | null} [reportFile] the path of the worker's report file, for a worker that writes it
 *   from the shell by its path
 * @returns {'read' | 'write' | 'run' | 'report'} `write`: one of them changes a file (output redirected
 *   to a file, an in-place edit, a move, a removal, a patch); `report`: none does, and one writes the
 *   report file; `read`: every one only looks; `run`: anything else, including no command at all
 */
function kindOfParts(parts, reportFile = null) {
  let kind = parts.length === 0 ? 'run' : 'read'
  let report = false
  for (const { text } of parts) {
    // A quoted redirection target is unquoted, every other quoted string is blanked: a `>` inside one is text.
    const plain = text
      .replace(/(>\s*)(["'])([^"']*)\2/g, (whole, operator, mark, target) => operator + target.replace(/\s/g, '_'))
      .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, 'Q')
    for (const [, target] of plain.matchAll(/(?:^|[^<>&0-9])>{1,2}\s*(\S+)/g)) {
      if (REPORT_FILE.test(target) || target === reportFile) report = true
      else if (!NOT_A_FILE.test(target)) return 'write'
    }
    const words = plain.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '').split(' ')
    const [first, second = ''] = words
    if (WRITING_COMMANDS.has(first) || (first === 'git' && WRITING_GIT.has(second))) return 'write'
    if ((first === 'sed' || first === 'perl') && words.some((word) => /^-[a-z]*i|^--in-place/.test(word))) return 'write'
    if (first === 'cd' || first === 'echo' || first === 'true') continue
    if (first === 'git' ? READING_GIT.has(second) : READING_COMMANDS.has(first) || (first === 'sed' && words.includes('-n'))) continue
    kind = 'run'
  }
  return report ? 'report' : kind
}

/**
 * What a shell command does: it only looks, it changes a file, it writes the report, or it runs
 * something else. A guess from the words of the command; a command it cannot place counts as one that runs.
 * @param {string} command
 * @param {{ reportFile?: string | null }} [options] `reportFile`: the path of the worker's report file
 * @returns {'read' | 'write' | 'run' | 'report'}
 */
export function shellKind(command, { reportFile = null } = {}) {
  return kindOfParts(shellParts(command), reportFile)
}

/**
 * A shell command as the step record keeps it (QUALITY.md Q12). The body of a here-document is the content
 * of a file, which the record never holds: a command that opens one is kept as its commands without the
 * bodies, joined as the shell reads them. Any other command is kept as it is.
 * @param {string} command
 * @returns {string}
 */
function commandTarget(command) {
  if (!/<<-?\s*(['"]?)[A-Za-z_][A-Za-z0-9_]*\1/.test(command.replaceAll('<<<', ''))) return command
  return shellParts(command).map((part, index) => (index === 0 ? part.text : `${part.before} ${part.text}`)).join(' ')
}

/**
 * What a tool call was aimed at: a file path, a search pattern, a check id, or the start of a command.
 * @param {string} name the tool, lower case
 * @param {unknown} input the call's arguments
 * @returns {string | null}
 */
export function targetOf(name, input) {
  if (input === null || typeof input !== 'object') return null
  const pick = (...keys) => {
    for (const key of keys) if (typeof input[key] === 'string' && input[key] !== '') return input[key]
    return null
  }
  const command = SHELL_TOOLS.includes(name) ? pick('command', 'cmd') : null
  const target = command !== null ? commandTarget(command)
    : name === CHECK_TOOL ? pick('id') ?? 'check'
      : pick('file_path', 'path', 'filePath', 'file', 'notebook_path', 'pattern', 'query')
  return target === null ? null : target.replace(/\s+/g, ' ').slice(0, TARGET_CHARS)
}

/**
 * The kind of a tool call.
 * @param {string} name the tool, lower case
 * @param {string | null} target from `targetOf`
 * @returns {'read' | 'write' | 'run' | 'check' | 'report' | 'other'}
 */
export function callKind(name, target) {
  if (name === CHECK_TOOL) return 'check'
  if (name === REPORT_TOOL) return 'report'
  if (WRITE_TOOLS.includes(name)) return 'write'
  if (READ_TOOLS.includes(name)) return 'read'
  if (SHELL_TOOLS.includes(name)) return target === null ? 'run' : shellKind(target)
  return 'other'
}

/**
 * The whole shell command of a tool call.
 * @param {string} name the tool, lower case
 * @param {unknown} input the call's arguments
 * @returns {string | null} null when the tool is no shell tool or the call names no command
 */
function commandOf(name, input) {
  if (!SHELL_TOOLS.includes(name) || input === null || typeof input !== 'object') return null
  const command = input.command ?? input.cmd
  return typeof command === 'string' && command !== '' ? command : null
}

/**
 * Reduce one normalized runner event to a step.
 * @param {object} event `{ type: "tool_call" | "tool_result" | "text" | "usage" | "final" | "error", ... }`
 * @param {number} t milliseconds since the run started
 * @param {{ checks?: readonly { id: string, cmd: string }[], reportFile?: string | null }} [options]
 *   `checks`: a shell call that runs one of these commands is a call of kind `check` with the check's id
 *   as its target; `reportFile`: a write to this path is the worker's report, not a change
 * @returns {object | null} `{ t, k: "call", id, name, kind, target }` (with `wrote: true` when a shell
 *   call that runs a check also changes a file), `{ t, k: "result", id, ok, check }`
 *   (`ok`: null when the result was lost; `check`: the state a check tool reported, else null), `{ t, k: "text", chars }`,
 *   `{ t, k: "usage", output }`, `{ t, k: "final", completed }` or `{ t, k: "error" }`; null for anything else
 */
export function stepOf(event, t, { checks = [], reportFile = null } = {}) {
  if (event === null || typeof event !== 'object') return null
  const at = Math.max(0, Math.round(t))
  switch (event.type) {
    case 'tool_call': {
      const name = toolName(event.name)
      // A shell call is sorted by its whole command; its target keeps only the start of it.
      const command = commandOf(name, event.input)
      const ran = command !== null && checks.length > 0 ? checkRunIn(command, checks, { reportFile }) : null
      if (ran !== null) return { t: at, k: 'call', id: event.id ?? null, name, kind: 'check', target: ran.id, ...(ran.wrote ? { wrote: true } : {}) }
      const target = targetOf(name, event.input)
      const kind = command !== null ? shellKind(command, { reportFile }) : reportFile !== null && target === reportFile && WRITE_TOOLS.includes(name) ? 'report' : callKind(name, target)
      return { t: at, k: 'call', id: event.id ?? null, name, kind, target }
    }
    case 'tool_result':
      // A result the stream never delivered (`lost`) says nothing about how the call ended.
      return { t: at, k: 'result', id: event.id ?? null, ok: event.lost === true ? null : event.isError !== true, check: typeof event.checkState === 'string' ? event.checkState : null }
    case 'text':
      return { t: at, k: 'text', chars: typeof event.text === 'string' ? event.text.length : 0 }
    case 'usage':
      return { t: at, k: 'usage', output: Number.isFinite(event.tokens?.output) ? event.tokens.output : 0 }
    case 'final':
      return { t: at, k: 'final', completed: event.completed === true }
    case 'error':
      return { t: at, k: 'error' }
    default:
      return null
  }
}

/**
 * The state a check tool's result reports (`{"state":"pass", ...}`), when the text is that JSON.
 * @param {unknown} text the result text of a `ratchet_run_check` call
 * @returns {'pass' | 'fail' | 'undetermined' | null}
 */
export function checkStateOf(text) {
  if (typeof text !== 'string') return null
  const found = /"state"\s*:\s*"(pass|fail|undetermined)"/.exec(text)
  return found === null ? null : found[1]
}

/**
 * How a check run in the shell ended, as far as its call's result shows it.
 * @param {NonNullable<ReturnType<typeof checkRunIn>>} run
 * @param {{ ok: boolean, exitStatus: boolean, output: unknown }} result `ok`: the call was no tool error;
 *   `exitStatus`: whether this runner's stream reports a failed command as a tool error; `output`: the
 *   command's output, or the end of it
 * @returns {'pass' | 'fail' | null} null when nothing shows it
 */
function shellCheckState(run, { ok, exitStatus, output }) {
  if (run.how === 'echo') {
    const status = echoedStatus(output, run.echo)
    if (status === null) return null
    return status === 0 ? 'pass' : run.failKnown ? 'fail' : null
  }
  if (!exitStatus || run.how === 'none') return null
  if (ok) return 'pass'
  return run.how === 'exit' && run.failKnown ? 'fail' : null
}

/**
 * A recorder for one run: `stepOf` for every event, plus the one thing that needs memory. Where the
 * runner has no check tool the worker runs its check in the shell, and the result of that call says
 * whether the check passed: by the exit status the worker echoed, or by the call's error flag when the
 * stream reports a command's exit status that way (`exitStatus`).
 * @param {{ checks?: readonly { id: string, cmd: string }[], exitStatus?: boolean, reportFile?: string | null }} [options]
 *   `checks`: the checks the worker may run; `exitStatus`: whether a failed shell command is an error
 *   result in this runner's stream (false: only an echoed exit status makes a shell-run check a pass);
 *   `reportFile`: the path of the worker's report file
 * @returns {(event: object, t: number) => object | null} the step of an event, as `stepOf` gives it
 */
export function createStepRecorder({ checks = [], exitStatus = false, reportFile = null } = {}) {
  const shellChecks = new Map()
  return (event, t) => {
    const step = stepOf(event, t, { checks, reportFile })
    if (step === null || step.id === null) return step
    if (step.k === 'call' && step.kind === 'check' && SHELL_TOOLS.includes(step.name)) shellChecks.set(step.id, checkRunIn(commandOf(step.name, event.input), checks))
    if (step.k === 'result' && shellChecks.has(step.id)) {
      const run = shellChecks.get(step.id)
      shellChecks.delete(step.id)
      if (step.check === null && step.ok !== null) step.check = shellCheckState(run, { ok: step.ok, exitStatus, output: event.errorText ?? event.outputTail })
    }
    return step
  }
}

/**
 * The attention measures of one run (QUALITY.md Q12).
 *
 * @param {readonly object[]} steps from `stepOf`, in order
 * @param {{ scope?: readonly string[], relative?: (target: string) => string | null }} [options] `scope`:
 *   the task's scope globs; `relative`: turns a target into a repository-relative path, or null when it
 *   is not a path inside the checkout (default: a target that is already relative and has no white space)
 * @returns {{ calls: number, reads: number, writes: number, runs: number, checks: number, errors: number,
 *   callsBeforeFirstWrite: number | null, firstPassAtCall: number | null, callsAfterFirstPass: number, writesAfterFirstPass: number,
 *   msToFirstPass: number | null, msAfterFirstPass: number, repeatedCalls: number, longestReadRun: number, readsOutsideScope: number }}
 *   `callsBeforeFirstWrite`: null when the run wrote nothing. `firstPassAtCall`: how many calls had been
 *   made when a check first reported `pass`; null when none did. A repeated call has the same tool and
 *   target as an earlier one
 */
export function attentionOf(steps, { scope = [], relative = null } = {}) {
  const toRelative = relative ?? ((target) => (target.startsWith('/') || /\s/.test(target) ? null : target.replace(/^\.\//, '')))
  const calls = steps.filter((step) => step.k === 'call')
  const byId = new Map(calls.filter((step) => step.id !== null).map((step, index) => [step.id, index]))
  const count = (kind) => calls.filter((step) => step.kind === kind).length
  // A call writes when it is a write, or a shell line that changes files and then runs a check.
  const writes = (step) => step.kind === 'write' || step.wrote === true
  const firstWrite = calls.findIndex(writes)

  let firstPassAtCall = null
  let passAt = null
  for (const step of steps) {
    if (step.k !== 'result' || step.check !== 'pass') continue
    const index = byId.get(step.id)
    firstPassAtCall = index === undefined ? calls.filter((call) => call.t <= step.t).length : index + 1
    passAt = step.t
    break
  }
  const after = firstPassAtCall === null ? [] : calls.slice(firstPassAtCall)
  const last = steps.at(-1)?.t ?? 0

  const seen = new Set()
  let repeatedCalls = 0
  let run = 0
  let longestReadRun = 0
  let readsOutsideScope = 0
  for (const call of calls) {
    const key = `${call.name}\0${call.target ?? ''}`
    if (seen.has(key)) repeatedCalls += 1
    seen.add(key)
    run = call.kind === 'read' ? run + 1 : 0
    longestReadRun = Math.max(longestReadRun, run)
    if (call.kind === 'read' && scope.length > 0 && READ_TOOLS.includes(call.name) && call.target !== null) {
      const path = toRelative(call.target)
      if (path !== null && /[/.]/.test(path) && !/[*?]/.test(path) && !matchAny(scope, path)) readsOutsideScope += 1
    }
  }
  return {
    calls: calls.length,
    reads: count('read'),
    writes: calls.filter(writes).length,
    runs: count('run'),
    checks: count('check'),
    errors: steps.filter((step) => step.k === 'result' && step.ok === false).length,
    callsBeforeFirstWrite: firstWrite === -1 ? null : firstWrite,
    firstPassAtCall,
    callsAfterFirstPass: after.filter((call) => call.kind !== 'report').length,
    writesAfterFirstPass: after.filter(writes).length,
    msToFirstPass: passAt,
    msAfterFirstPass: passAt === null ? 0 : Math.max(0, last - passAt),
    repeatedCalls,
    longestReadRun,
    readsOutsideScope,
  }
}

/**
 * The median of the finite numbers of a list.
 * @param {readonly unknown[]} values
 * @returns {number | null} null when there is none
 */
function median(values) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/**
 * The attention measures of many runs as one summary, for `ratchet metrics`.
 * @param {readonly object[]} runs results of `attentionOf`
 * @returns {{ runs: number, calls: number | null, callsBeforeFirstWrite: number | null, callsAfterFirstPass: number | null,
 *   reachedPass: number, wroteAfterPass: number, afterPassShare: number | null, repeatedCalls: number | null, readsOutsideScope: number | null }}
 *   medians per run, except: `reachedPass` and `wroteAfterPass` count runs, and `afterPassShare` is the
 *   share of all calls that came after a first passing check
 */
export function attentionSummary(runs) {
  const total = runs.reduce((sum, run) => sum + run.calls, 0)
  const afterPass = runs.reduce((sum, run) => sum + run.callsAfterFirstPass, 0)
  return {
    runs: runs.length,
    calls: median(runs.map((run) => run.calls)),
    callsBeforeFirstWrite: median(runs.map((run) => run.callsBeforeFirstWrite)),
    callsAfterFirstPass: median(runs.filter((run) => run.firstPassAtCall !== null).map((run) => run.callsAfterFirstPass)),
    reachedPass: runs.filter((run) => run.firstPassAtCall !== null).length,
    wroteAfterPass: runs.filter((run) => run.writesAfterFirstPass > 0).length,
    afterPassShare: total === 0 ? null : Math.round((afterPass / total) * 1000) / 1000,
    repeatedCalls: median(runs.map((run) => run.repeatedCalls)),
    readsOutsideScope: median(runs.map((run) => run.readsOutsideScope)),
  }
}
