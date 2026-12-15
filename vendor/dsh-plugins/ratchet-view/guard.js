/**
 * The guard (stage 1b): in the owner's registered operator session only, a `tools/pre-execute` refusal of hand
 * edits under any `.ratchet/` directory and of hand moves of `ratchet/*` refs, with a text that names the supported
 * command for what was tried. Both stalls of 19 to 21 November came from such hand edits: test files committed
 * onto `ratchet/integration` and the branch moved with `git branch -f` (`var/night/flow/fl15-evidence.md`), and
 * `config.json`, task records and `state.json` edited with a Python one-liner before `trust`
 * (`fl17-evidence.md`).
 *
 * **Reads are never refused.** A call is refused only for a form that changes something: a file tool writing
 * there; a shell command that redirects, copies, moves, removes or edits in place into a `.ratchet` path; a script
 * that names a `.ratchet` path and also writes a file (the guard cannot tell where a script writes, so it says so);
 * a git command that creates, moves, deletes, pushes or checks out a `ratchet/*` branch. A set-aside branch
 * (`ratchet/foreign/…`, work Ratchet kept aside) has its own refusal: it is settled with `integration discard`
 * (FL-20) or `integration adopt`. The supported `ratchet` commands are never refused: they are how the state changes.
 *
 * **It is advice against the mistakes seen, not a boundary**: Ratchet's seal is the boundary. It reads the words
 * of a call, so it does not see a path built at run time or reached by `cd` (`cd .ratchet && sed -i … config.json`,
 * `X=.ratchet; echo > $X/config.json`), nor a commit or reset in a checkout where a ratchet branch is already
 * checked out.
 *
 * With a website (`links.js`), a refusal ends with a link to the page that shows the matter: Settings for
 * `config.json`, the task for its record, the question for an escalation, Steer for the decisions, lessons, goal and
 * notes, Review for the ratchet branches, Now for anything else.
 *
 * It stays apart from `ratchet-gate`: that plugin acts only inside worker runs (a task file and
 * `RATCHET_ROLE=worker`, in the worker's own DSH process), this one only for the registered operator session and
 * its sub-agents, in the owner's host. Pure; `index.js` registers it.
 */

import { changeLines, kindOf, lineNotKnown, remediesFor, remedyLines, trustIsTheWayOut, UNKNOWN_RUN, wayOutLines } from './remedies.js'

export const DENIAL_INFO = Object.freeze({ name: 'RatchetViewDenial', code: 'RATCHET_VIEW_DENIED' })
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch'])
const SHELL_TOOLS = new Set(['bash', 'shell', 'exec', 'run_command'])
const PATCH_HEADERS = ['*** Add File: ', '*** Update File: ', '*** Delete File: ', '*** Move to: ']
/** How far up the chain of sub-agents the guard looks for the operator session. */
const MAX_DEPTH = 8

const ALLOW = Object.freeze({ allow: true })

/** Whether a path names a file under a `.ratchet` directory. */
function underRatchet(path) {
  return typeof path === 'string' && path.split(/[\\/]+/).includes('.ratchet')
}

/** What follows `.ratchet/` in a path or a command, for the refusal's advice. */
function ratchetRest(text) {
  const match = /(?:^|[\\/\s'"=])\.ratchet[\\/]+([^\s'"`;|&)]*)/.exec(text)
  return match === null ? '' : match[1]
}

// ---- what to say ---------------------------------------------------------------------------------------

const TRUST =
  '"trust" is no way around this: it re-seals every sealed file as it now is. It does not apply a change the way the command does and checks nothing of what it accepts, and until it runs the run is one crash away from stopping.'

/**
 * Said after the way out, which comes before it: restore puts back what was changed, trust would accept it. Left out
 * where the release has no restore and a sealed file stands changed: there trust is the only way on, and the way out
 * says what it does.
 */
const trustLines = (run) => (trustIsTheWayOut(run) ? [] : [TRUST])

/**
 * The website page that shows a file under `.ratchet/`, and its id when it is one task or one question.
 * @returns {{ page: 'settings' | 'task' | 'question' | 'steer' | 'now', id?: string }}
 */
function pageOf(rest) {
  const name = rest.split(/[\\/]/).pop() ?? ''
  const id = name.replace(/\.json$/, '')
  const kind = kindOf(rest)
  if (kind === 'config') return { page: 'settings' }
  if (kind === 'task' && id !== '') return { page: 'task', id }
  if (kind === 'question' && id !== '') return { page: 'question', id }
  if (['decisions', 'lessons', 'goal', 'notes'].includes(kind)) return { page: 'steer' }
  return { page: 'now' }
}

/** A script names a `.ratchet` path and writes a file somewhere: it is refused, and says why and what to do. */
function scriptRefusal(rest, run) {
  return [
    `ratchet-view: this script names ${rest === '' ? 'a file under .ratchet/' : `.ratchet/${rest}`} and also writes a file, and where a script writes cannot be told from its words, so it is refused.`,
    'To read the file: cat or jq, or a script that writes nothing; write what you need elsewhere in a separate step.',
    ...changeLines(kindOf(rest), run, 'To change it, use the supported command:'),
    ...lineNotKnown(run),
    ...trustLines(run),
  ].join('\n')
}

function fileRefusal(rest, run) {
  return [
    `ratchet-view: files under .ratchet/ are not changed by hand in the operator conversation${rest === '' ? '' : ` (here: .ratchet/${rest})`}. Ratchet seals them: a hand edit stops the run or is put back.`,
    ...changeLines(kindOf(rest), run, 'Use the supported command instead:'),
    ...lineNotKnown(run),
    ...trustLines(run),
    'Reading these files is never refused.',
  ].join('\n')
}

/** A hand move of a ratchet branch: the supported commands, or, while an outside change stops the run, the way out. */
function refRefusal(run) {
  return [
    'ratchet-view: the ratchet/* branches move only through Ratchet. A commit put on them by hand is folded into the next task and taken back out with it, or stops the run; a checked-out ratchet branch holds new work.',
    ...changeLines('branch', run, 'Use the supported command instead:'),
    ...lineNotKnown(run),
    '- to look at a branch: git log, git show or git diff on it, or git checkout --detach on it',
    'Reading these branches is never refused.',
  ].join('\n')
}

/**
 * A hand move or deletion of a set-aside branch (`ratchet/foreign/…`): what it is, and how it is settled through
 * Ratchet (FL-20's `integration discard`, or `integration adopt`), with the branch the command named filled in.
 */
function foreignRefusal(branch, run) {
  const fitting = remediesFor('foreign', run).length > 0
  return [
    `ratchet-view: ${branch} is set-aside work: commits Ratchet kept aside, which it never deletes by itself and "status" lists. It is settled through Ratchet, not by hand:`,
    ...(fitting
      ? remedyLines('foreign', run).map((line) => line.split('<branch>').join(branch))
      : ['- nothing needs doing: set-aside work left as it is costs nothing, and Ratchet never brings it in by itself']),
    ...wayOutLines(run),
    ...lineNotKnown(run),
    '- to look at it: git log or git show on it',
    'Reading these branches is never refused.',
  ].join('\n')
}

// ---- file tools ------------------------------------------------------------------------------------------

/** The paths a file tool call would change, as written. */
function writeTargets(name, args) {
  if (name === 'write' || name === 'edit') return typeof args.file_path === 'string' ? [args.file_path] : []
  if (name !== 'apply_patch' || typeof args.input !== 'string') return []
  return args.input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .flatMap((line) => PATCH_HEADERS.filter((header) => line.startsWith(header)).map((header) => line.slice(header.length)))
}

// ---- shell commands --------------------------------------------------------------------------------------

/** Words before the command itself that do not change what it does. */
const WRAPPERS = new Set(['env', 'nice', 'nohup', 'time', 'command', 'exec', 'sudo', 'timeout', 'stdbuf', 'ionice'])

/** The simple commands of a command line, each as words with their quotes taken off. */
function simpleCommands(command) {
  return command
    .replace(/\$\(|[()`]/g, ' ; ')
    .split(/&&|\|\||[;&|\n]/)
    .map((part) =>
      (part.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((word) => word.replace(/^(['"])(.*)\1$/, '$2')),
    )
    .map((words) => {
      let start = 0
      while (start < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start]) || WRAPPERS.has(words[start]))) {
        start += 1
        // `timeout 30 …`, `nice -n 10 …`: the wrapper's own arguments
        while (start < words.length && /^(-\S*|\d+[smhd]?)$/.test(words[start])) start += 1
      }
      return words.slice(start)
    })
    .filter((words) => words.length > 0)
}

const base = (word) => word.split('/').pop() ?? word
const positional = (words) => words.filter((word) => !word.startsWith('-'))

/** Commands that change every path they name. */
const CHANGES_EACH = new Set(['rm', 'rmdir', 'unlink', 'shred', 'touch', 'truncate', 'mkdir', 'chmod', 'chown', 'mv'])
/** Commands that change only their last path (the destination). */
const CHANGES_LAST = new Set(['cp', 'install', 'rsync', 'ln'])
const INTERPRETERS = /^(python[0-9.]*|node|perl|ruby|deno|bun)$/
/** Calls by which a script writes, moves or removes a file. */
const SCRIPT_WRITES =
  /\bopen\([^)]*,\s*(?:mode\s*=\s*)?['"][^'"]*[wax+]|\.write_(?:text|bytes)\(|\bjson\.dump\(|writeFile(?:Sync)?\(|appendFile(?:Sync)?\(|\brename(?:Sync)?\(|\bunlink(?:Sync)?\(|\brm(?:Sync)?\(|\bos\.(?:replace|remove|rename)\(|\bshutil\.|\bFile\.write\(/

/** The first thing a shell command line does to a `.ratchet` path, or null when it only reads. */
function shellWritesRatchet(command) {
  if (!command.includes('.ratchet')) return null
  // A redirection into a .ratchet path: `> .ratchet/x`, `>> …`, `2> …`, `>| …`.
  if (/\d*>>?\|?\s*['"]?(?:[^\s'"<>|;&]*[\\/])?\.ratchet(?:[\\/]|['"\s]|$)/.test(command)) return 'redirect'
  for (const words of simpleCommands(command)) {
    const name = base(words[0])
    const args = words.slice(1)
    if (name === 'ratchet' || /^ratchet(\.mjs)?$/.test(base(args[0] ?? ''))) continue
    if (name === 'tee' && positional(args).some(underRatchet)) return 'tee'
    if (CHANGES_EACH.has(name) && positional(args).some(underRatchet)) return name
    if (CHANGES_LAST.has(name)) {
      const target = args.includes('-t') ? args[args.indexOf('-t') + 1] : positional(args).at(-1)
      if (underRatchet(target)) return name
    }
    if (name === 'dd' && args.some((arg) => arg.startsWith('of=') && underRatchet(arg.slice(3)))) return 'dd'
    if ((name === 'sed' || name === 'perl') && args.some((arg) => /^-[a-zA-Z]*i/.test(arg)) && positional(args).some(underRatchet)) return `${name} -i`
  }
  // A script that names a .ratchet path and writes a file: where it writes cannot be told, so it is a write.
  if (simpleCommands(command).some((words) => INTERPRETERS.test(base(words[0]))) || /<<\s*['"]?\w+/.test(command)) {
    if (SCRIPT_WRITES.test(command)) return 'script'
  }
  return null
}

const isRatchetRef = (word) => /^\+?(?:refs\/heads\/)?ratchet\//.test(word ?? '')
/** The destination of a refspec (`src:dst`, or the ref itself). */
const destination = (spec) => (spec.includes(':') ? spec.slice(spec.lastIndexOf(':') + 1) : spec)
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace'])
const BRANCH_READS = new Set(['--list', '-l', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '-r', '--remotes', '-a', '--all', '-v', '-vv', '--verbose', '--show-current', '--format'])

/** The ratchet branches one git command names, without `+`, `refs/heads/` or a refspec's source. */
const ratchetRefsOf = (words) =>
  words
    .slice(1)
    .map((word) => destination(word.replace(/^\+/, '')))
    .filter(isRatchetRef)
    .map((ref) => ref.replace(/^refs\/heads\//, ''))

/** The set-aside branch a command moves or deletes, when every ratchet branch it changes is one; else null. */
function foreignBranchOf(commands) {
  const refs = commands.filter(gitMovesRatchetRef).flatMap(ratchetRefsOf)
  return refs.length > 0 && refs.every((ref) => ref.startsWith('ratchet/foreign/')) ? refs[0] : null
}

/** Whether one git command moves, creates, deletes, pushes or checks out a `ratchet/*` branch. */
function gitMovesRatchetRef(words) {
  if (base(words[0]) !== 'git') return false
  let i = 1
  while (i < words.length && words[i].startsWith('-')) i += GIT_VALUE_OPTIONS.has(words[i]) ? 2 : 1
  const sub = words[i]
  const args = words.slice(i + 1)
  const dashDash = args.indexOf('--')
  const before = dashDash < 0 ? args : args.slice(0, dashDash)
  const refs = positional(before)
  switch (sub) {
    case 'branch':
      return refs.some(isRatchetRef) && !before.some((arg) => BRANCH_READS.has(arg.split('=')[0]))
    case 'update-ref':
    case 'symbolic-ref':
      return args.some(isRatchetRef)
    case 'push':
    case 'fetch':
      return refs.slice(1).some((spec) => isRatchetRef(destination(spec)))
    case 'checkout':
    case 'switch': {
      if (before.includes('--detach') || before.includes('-d')) return false
      // `git checkout ratchet/integration -- path` restores files from the branch: a read of it.
      if (dashDash >= 0 && sub === 'checkout') return false
      return refs.some(isRatchetRef) || before.some((arg, n) => /^-[bBcC]$|^--(?:force-)?create$|^--orphan$/.test(arg) && isRatchetRef(before[n + 1]))
    }
    case 'worktree':
      return args[0] === 'add' && !args.includes('--detach') && !args.includes('-d') && args.slice(1).some(isRatchetRef)
    case 'rebase':
      // `git rebase <upstream> <branch>` checks the branch out first.
      return refs.length >= 2 && isRatchetRef(refs[1])
    default:
      return false
  }
}

// ---- the check -------------------------------------------------------------------------------------------

/** A refusal, with the link to its page when there is one. */
function refuse(message, link, { page, id }) {
  const line = link(page, id)
  return { allow: false, message: line === null ? message : `${message}\n${line}` }
}

/**
 * Judge one tool call of the operator session.
 * @param {string} name the tool's name
 * @param {unknown} args the call's arguments
 * @param {{ link?: (page: string, id?: string) => string | null, run?: typeof UNKNOWN_RUN }} [options] the line that
 *   links a page, or null; what is known of the run (its release, whether it is stopped), for the remedies
 * @returns {{ allow: true } | { allow: false, message: string }}
 */
export function checkOperatorCall(name, args, { link = () => null, run = UNKNOWN_RUN } = {}) {
  if (args === null || typeof args !== 'object') return ALLOW
  if (WRITE_TOOLS.has(name)) {
    const target = writeTargets(name, args).find(underRatchet)
    if (target === undefined) return ALLOW
    const rest = ratchetRest(target)
    return refuse(fileRefusal(rest, run), link, pageOf(rest))
  }
  if (!SHELL_TOOLS.has(name)) return ALLOW
  const command = typeof args.command === 'string' ? args.command : typeof args.cmd === 'string' ? args.cmd : null
  if (command === null) return ALLOW
  const commands = simpleCommands(command)
  if (commands.some(gitMovesRatchetRef)) {
    const foreign = foreignBranchOf(commands)
    return refuse(foreign === null ? refRefusal(run) : foreignRefusal(foreign, run), link, { page: 'review' })
  }
  const write = shellWritesRatchet(command)
  if (write === null) return ALLOW
  const rest = ratchetRest(command)
  return refuse(write === 'script' ? scriptRefusal(rest, run) : fileRefusal(rest, run), link, pageOf(rest))
}

/**
 * Whether an agent is the registered operator session or one of its sub-agents.
 * @param {{ id?: string, session?: { header?: { id?: string, origin?: string, parentSession?: string } } } | undefined} agent
 * @param {string} operatorSession
 * @param {(id: string) => object | undefined} getAgent the host's `ctx.agents.get`
 */
export function isOperatorAgent(agent, operatorSession, getAgent) {
  let current = agent
  for (let depth = 0; depth <= MAX_DEPTH && current !== undefined && current !== null; depth += 1) {
    const header = current.session?.header
    const id = current.id ?? header?.id
    if (id === operatorSession) return true
    if (header?.origin !== 'subagent' || typeof header.parentSession !== 'string') return false
    if (header.parentSession === operatorSession) return true
    current = getAgent(header.parentSession)
  }
  return false
}

/**
 * The `tools/pre-execute` listener: a refusal for the operator session's hand edits, `next()` for everything
 * else. A fault in the guard lets the call through and is logged: it must never fail a call it cannot judge.
 * The run's facts (`run`, from the bridge) are asked for only once a call is refused, so every other call waits on
 * nothing.
 * @param {{ operatorSession: string, getAgent: (id: string) => object | undefined, log: (message: string) => void, link?: (page: string, id?: string) => string | null, run?: () => Promise<typeof UNKNOWN_RUN> }} options
 */
export function guardHook({ operatorSession, getAgent, log, link, run = async () => UNKNOWN_RUN }) {
  return async (exec, next) => {
    try {
      if (isOperatorAgent(exec?.agent, operatorSession, getAgent) && !checkOperatorCall(exec?.name, exec?.arguments).allow) {
        const verdict = checkOperatorCall(exec?.name, exec?.arguments, { link, run: await run() })
        if (!verdict.allow) {
          log(`guard: refused a ${exec.name} call in the operator session`)
          return { kind: 'deny', reason: verdict.message, info: { ...DENIAL_INFO } }
        }
      }
    } catch (error) {
      log(`guard: skipped a call it could not judge: ${error instanceof Error ? error.message : String(error)}`)
    }
    return next()
  }
}
