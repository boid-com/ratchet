/**
 * `ratchet dsh setup` (DESIGN.md section 12.2): generate the DSH worker overlay
 * `.ratchet/dsh/worker.patch.yml` and a `dsh` runner named `local` that uses it.
 *
 * The overlay is a DSH profile patch (a top-level YAML list). It contains, in this order:
 *
 * 1. the `llm-pi-ai` row copied verbatim from `$DSH_HOME/profiles/<from-profile>/cordis.patch.yml`
 *    (provider routes are per profile);
 * 2. an `agent-default-model` row: from `--provider` and `--model`, else copied from the same profile;
 * 3. `- id: credentials` with `disabled: false`, so a key saved in the DSH app is used;
 * 4. an `insert` of the `ratchet-gate` plugin by the absolute path of its `index.js`, with its config;
 * 5. an override of `headless-runner` whose `inject` adds the plugin's service, so a plugin that fails
 *    to load stops the run at startup instead of running unguarded;
 * 6. one `insert` row for each `--with-plugin` path.
 *
 * Rows are copied without a YAML parser, by slicing top-level list items: an item starts with `-` in
 * column 0 and runs to the next such line. Only the profile's `cordis.patch.yml` is read; the
 * credentials store (`$DSH_HOME/.credentials.yaml`) is never opened, and the content of the copied rows
 * is never printed.
 */
import { isObject } from './records.mjs'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateConfig } from './config.mjs'
import { RatchetError } from './errors.mjs'
import { fileType, parseJson, readText } from './fsx.mjs'

/** The name of the runner `dsh setup` adds. */
export const DSH_RUNNER_NAME = 'local'

/** The profile whose provider rows are copied when `--from-profile` is not given. */
export const DEFAULT_SOURCE_PROFILE = 'desktop'

/** The DSH profile the generated runner starts. */
export const WORKER_PROFILE = 'headless'

/** The row id and the service name of the `ratchet-gate` plugin. */
export const GATE_ROW_ID = 'ratchet-gate'
export const GATE_SERVICE = 'ratchetGate'

/** The plugin's default grace between SIGTERM and SIGKILL for a check, and the range it accepts. */
export const GATE_KILL_GRACE_MS = 2000
const GATE_KILL_GRACE_MAX_MS = 60_000

const MAX_PROFILE_BYTES = 4 * 1024 * 1024
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const CONTROL_CHARS = /[\0-\x1f\x7f]/

/**
 * The DSH home directory: `DSH_HOME` when set, else `~/.dsh`.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string} absolute path
 */
export function dshHome(env = process.env) {
  if (typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '') return resolve(env.DSH_HOME)
  return join(typeof env.HOME === 'string' && env.HOME !== '' ? env.HOME : homedir(), '.dsh')
}

/**
 * Where the `ratchet-gate` plugin's entry module is: `ratchet-gate/index.js` next to this checkout
 * (section 2, "Layout").
 * @returns {string} absolute path
 */
export function gatePluginFile() {
  return fileURLToPath(new URL('../../ratchet-gate/index.js', import.meta.url))
}

/**
 * Slice a profile patch into its top-level list items. An item starts with `-` in column 0 and runs to
 * the next such line; blank lines and column-0 comments at its end are not part of it.
 * @param {string} text the content of a `cordis.patch.yml`
 * @returns {string[]} the text of each item, without a trailing newline
 */
export function sliceRows(text) {
  const rows = []
  let current = null
  for (const line of String(text).replace(/\r\n/g, '\n').split('\n')) {
    if (/^-(\s|$)/.test(line)) {
      current = [line]
      rows.push(current)
    } else if (current !== null) {
      current.push(line)
    }
  }
  return rows.map((lines) => {
    let end = lines.length
    while (end > 1 && (lines[end - 1].trim() === '' || lines[end - 1].startsWith('#'))) end -= 1
    return lines.slice(0, end).join('\n')
  })
}

/**
 * @param {string} scalar a YAML scalar as written
 * @returns {string} without a trailing comment and without surrounding quotes
 */
function plainScalar(scalar) {
  const value = scalar.trim()
  const quote = value[0]
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1)
    if (end > 0) return value.slice(1, end)
  }
  return value.replace(/\s+#.*$/, '').trim()
}

/**
 * The top-level keys of a flow mapping (`{ id: x, config: { ... } }`), with their values as written.
 * Nested braces, brackets and quoted strings are skipped over.
 * @param {string} text starting at the opening brace
 * @returns {Map<string, string>}
 */
function flowKeys(text) {
  const keys = new Map()
  let depth = 0
  let quote = null
  let segment = ''
  const flush = () => {
    const colon = segment.search(/:(\s|$)/)
    if (colon > 0) keys.set(plainScalar(segment.slice(0, colon)), segment.slice(colon + 1).trim())
    segment = ''
  }
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (quote !== null) {
      if (depth === 1) segment += char
      if (quote === '"' && char === '\\') {
        i += 1
        if (depth === 1 && i < text.length) segment += text[i]
      } else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      if (depth === 1) segment += char
    } else if (char === '{' || char === '[') {
      depth += 1
      if (depth > 1) segment += char
    } else if (char === '}' || char === ']') {
      depth -= 1
      if (depth === 0) break
      segment += char
    } else if (char === ',' && depth === 1) flush()
    else if (depth >= 1) segment += char
  }
  flush()
  return keys
}

/**
 * What a top-level item of a profile patch is: the `id` it names, and whether it is an `insert` entry
 * (which appends rows instead of overriding one).
 * @param {string} row one item from `sliceRows`
 * @returns {{ id: string | null, insert: boolean }}
 */
export function rowKeys(row) {
  const lines = row.split('\n')
  const head = lines[0].slice(1)
  if (head.trim().startsWith('{')) {
    const keys = flowKeys(row.slice(row.indexOf('{')))
    return { id: keys.has('id') ? plainScalar(keys.get('id')) : null, insert: keys.has('insert') }
  }
  // Block style: the item's keys are the lines indented exactly as far as its first key.
  const body = [` ${head}`, ...lines.slice(1)].filter((line) => line.trim() !== '' && !line.trim().startsWith('#'))
  if (body.length === 0) return { id: null, insert: false }
  const indent = body[0].search(/\S/)
  let id = null
  let insert = false
  for (const line of body) {
    if (line.search(/\S/) !== indent) continue
    const match = /^\s*(?:"([^"]+)"|'([^']+)'|([^\s:#'"-][^:]*?))\s*:(?:\s+(.*))?$/.exec(line)
    if (match === null) continue
    const key = match[1] ?? match[2] ?? match[3]
    if (key === 'id' && id === null && typeof match[4] === 'string') id = plainScalar(match[4])
    if (key === 'insert') insert = true
  }
  return { id, insert }
}

/**
 * The override rows of a profile patch that name an id, in file order.
 * @param {readonly string[]} rows from `sliceRows`
 * @param {string} id
 * @returns {string[]}
 */
export function findRows(rows, id) {
  return rows.filter((row) => {
    const keys = rowKeys(row)
    return keys.id === id && !keys.insert
  })
}

/**
 * The row id of a `--with-plugin` insert: `ratchet-plugin-<name of the plugin's directory>`, made
 * unique among the ids already taken.
 * @param {string} file absolute path of the plugin's entry module
 * @param {Set<string>} taken ids in use; the new id is added
 * @returns {string}
 */
function pluginRowId(file, taken) {
  const name = (basename(dirname(file)) || basename(file)).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'plugin'
  let id = `ratchet-plugin-${name}`
  for (let n = 2; taken.has(id); n += 1) id = `ratchet-plugin-${name}-${n}`
  taken.add(id)
  return id
}

/**
 * Build the overlay text. Pure.
 *
 * @param {object} options
 * @param {string} options.profileText the content of the source profile's `cordis.patch.yml`
 * @param {string} options.profile the source profile's name, for the header comment and messages
 * @param {string | null} [options.provider] `--provider`: the route of the `agent-default-model` row
 * @param {string | null} [options.model] `--model`: its model id; both or neither
 * @param {string} options.pluginFile absolute path of `ratchet-gate/index.js`
 * @param {number} [options.killGraceMs] the plugin's `killGraceMs` (0 to 60000)
 * @param {readonly string[]} [options.plugins] absolute paths of the `--with-plugin` entry modules
 * @returns {{ text: string, modelSource: 'flags' | 'profile', pluginRows: { id: string, file: string }[] }}
 * @throws {RatchetError} `E_PRECONDITION_DSH_PROFILE` (exit 3) when the profile has no `llm-pi-ai` row, or
 *   no `agent-default-model` row and no `--provider`/`--model`
 */
export function buildOverlay({ profileText, profile, provider = null, model = null, pluginFile, killGraceMs = GATE_KILL_GRACE_MS, plugins = [] }) {
  const rows = sliceRows(profileText)
  const llm = findRows(rows, 'llm-pi-ai')
  if (llm.length === 0) {
    throw new RatchetError(
      'E_PRECONDITION_DSH_PROFILE',
      `the DSH profile ${JSON.stringify(profile)} has no llm-pi-ai row: set up a provider route in DSH with that profile first, or name another profile with --from-profile`,
      { profile },
    )
  }
  let modelRows
  if (provider !== null && model !== null) {
    modelRows = [['- id: agent-default-model', '  config:', `    provider: ${JSON.stringify(provider)}`, `    model: ${JSON.stringify(model)}`].join('\n')]
  } else {
    modelRows = findRows(rows, 'agent-default-model')
    if (modelRows.length === 0) {
      throw new RatchetError(
        'E_PRECONDITION_DSH_PROFILE',
        `the DSH profile ${JSON.stringify(profile)} has no agent-default-model row: pass --provider <route> --model <id>`,
        { profile },
      )
    }
  }
  const taken = new Set([GATE_ROW_ID])
  const pluginRows = plugins.map((file) => ({ id: pluginRowId(file, taken), file }))
  const grace = Math.min(GATE_KILL_GRACE_MAX_MS, Math.max(0, Math.round(killGraceMs)))
  const parts = [
    `# Generated by "ratchet dsh setup" from the DSH profile "${profile}". Do not edit: the file is covered by`,
    '# ratchet\'s integrity manifest. Run "ratchet dsh setup" again to regenerate it.',
    ...llm,
    ...modelRows,
    '- id: credentials',
    '  disabled: false',
    '- insert:',
    `    - id: ${GATE_ROW_ID}`,
    `      name: ${JSON.stringify(pluginFile)}`,
    '      config:',
    '        enabled: true',
    `        killGraceMs: ${grace}`,
    '- id: headless-runner',
    `  inject: [headlessStartup, ${GATE_SERVICE}]`,
    ...pluginRows.flatMap((row) => ['- insert:', `    - id: ${row.id}`, `      name: ${JSON.stringify(row.file)}`]),
  ]
  return { text: `${parts.join('\n')}\n`, modelSource: provider !== null && model !== null ? 'flags' : 'profile', pluginRows }
}

/**
 * Read a source profile's patch file.
 * @param {string} home the DSH home directory
 * @param {string} profile
 * @returns {{ file: string, text: string }}
 * @throws {RatchetError} `E_USAGE_DSH_PROFILE` for a name that is not a profile name;
 *   `E_NOT_FOUND_DSH_PROFILE` when the profile has no readable `cordis.patch.yml` (both exit 3)
 */
function readProfilePatch(home, profile) {
  if (typeof profile !== 'string' || !PROFILE_NAME.test(profile)) {
    throw new RatchetError('E_USAGE_DSH_PROFILE', `--from-profile: not a profile name: ${JSON.stringify(profile)}`, { profile })
  }
  const file = join(home, 'profiles', profile, 'cordis.patch.yml')
  let stat
  try {
    stat = statSync(file)
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    throw new RatchetError('E_NOT_FOUND_DSH_PROFILE', `the DSH profile ${JSON.stringify(profile)} has no patch file: ${file} does not exist (DSH_HOME is ${home})`, { profile, file })
  }
  if (!stat.isFile() || stat.size > MAX_PROFILE_BYTES) {
    throw new RatchetError('E_NOT_FOUND_DSH_PROFILE', `${file} is not a readable profile patch (not a regular file, or larger than ${MAX_PROFILE_BYTES} bytes)`, { profile, file })
  }
  return { file, text: readFileSync(file, 'utf8') }
}

/**
 * The `agent-default-model` rows of a DSH profile as they are now (section 12.2, `followModel`): what a
 * chat started with that profile uses. Only the profile's `cordis.patch.yml` is read.
 * @param {string} home the DSH home directory
 * @param {string} profile
 * @returns {{ file: string, rows: string[] }} `rows` is empty when the profile has none
 * @throws {RatchetError} as `readProfilePatch`
 */
export function profileModelRows(home, profile) {
  const source = readProfilePatch(home, profile)
  return { file: source.file, rows: findRows(sliceRows(source.text), 'agent-default-model') }
}

/**
 * The model id named by `agent-default-model` rows (the last row that names one), for messages.
 * @param {readonly string[]} rows
 * @returns {string | null}
 */
export function modelOfRows(rows) {
  let model = null
  for (const row of rows) {
    const found = /^\s+model:\s*(.+?)\s*$/m.exec(row)
    if (found !== null) model = found[1].replace(/^["']|["']$/g, '')
  }
  return model
}

/**
 * Resolve a `--with-plugin` path to the plugin's entry module: the file itself, or `index.js` inside a
 * directory.
 * @param {string} given the path as typed
 * @param {string} cwd what a relative path is resolved against
 * @returns {string} absolute path of an existing file
 * @throws {RatchetError} `E_NOT_FOUND_PLUGIN` (exit 3)
 */
function resolvePlugin(given, cwd) {
  const path = resolve(cwd, given)
  const file = fileType(path) === 'dir' ? join(path, 'index.js') : path
  let regular = false
  try {
    regular = statSync(file).isFile()
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
  }
  if (!regular || CONTROL_CHARS.test(file)) {
    throw new RatchetError('E_NOT_FOUND_PLUGIN', `--with-plugin: ${given} is not a plugin entry module (expected a file, or a directory holding index.js)`, { path: given })
  }
  return file
}

/**
 * Move an existing generated overlay to this installation without re-importing a profile.
 * The CLI holds the supervisor lock and has verified the seals. Preserve every other byte,
 * including provider rows, a pinned model, startup injections and custom worker options.
 */
export function refreshDshPlugins(ctx, { withPlugins = [], cwd = process.cwd() } = {}) {
  const overlay = ctx.paths.dshOverlay()
  if (!ctx.integrity.covers(overlay) || fileType(overlay) !== 'file') {
    throw new RatchetError('E_PRECONDITION_DSH_OVERLAY', 'A sealed worker overlay is required. Run ratchet dsh setup first.')
  }
  const original = readText(overlay)
  const replacements = new Map([[GATE_ROW_ID, resolvePlugin(gatePluginFile(), cwd)]])
  for (const given of withPlugins) {
    const file = resolvePlugin(given, cwd)
    const id = pluginRowId(file, new Set())
    if (replacements.has(id)) throw new RatchetError('E_USAGE_DSH', 'Each plugin directory name must be unique.')
    replacements.set(id, file)
  }
  // Match only complete insert headers written by buildOverlay. A missing or ambiguous
  // match cancels the whole update before writing any of the requested paths.
  const lines = original.split('\n')
  for (const [id, file] of replacements) {
    const rows = lines.flatMap((line, i) => line === '    - id: ' + id && lines[i - 1] === '- insert:' ? [i + 1] : [])
    if (rows.length !== 1 || !/^      name: "(?:[^"\\]|\\.)*"$/.test(lines[rows[0]])) {
      throw new RatchetError('E_PRECONDITION_DSH_OVERLAY', 'Expected exactly one generated entry for ' + id + '.')
    }
    lines[rows[0]] = '      name: ' + JSON.stringify(file)
  }
  const next = lines.join('\n')
  if (next !== original) ctx.integrity.write(overlay, next)
  return { changed: next !== original, configChanged: false, pluginFile: replacements.get(GATE_ROW_ID), ids: [...replacements.keys()] }
}

/**
 * Generate the worker overlay and add the runner `local` (`ratchet dsh setup`). The caller holds the
 * supervisor lock. Everything is checked before anything is written; the overlay is written first and
 * the configuration second, both through the sealed-write helper, so the manifest covers the overlay
 * from the moment the configuration names it.
 *
 * An existing `dsh` runner named `local` keeps its other settings and gets the overlay added to its
 * `patches`. `roles` is not touched: put `"local"` into `roles.worker` to use the runner.
 *
 * @param {object} ctx
 * @param {object} [options]
 * @param {string} [options.fromProfile] the DSH profile to copy the provider rows from (default `desktop`)
 * @param {string | null} [options.provider] `--provider`
 * @param {string | null} [options.model] `--model`
 * @param {readonly string[]} [options.withPlugins] `--with-plugin` paths, as typed
 * @param {string} [options.cwd] what relative `--with-plugin` paths are resolved against
 * @param {string} [options.pluginFile] the `ratchet-gate` entry module (default: next to this checkout)
 * @returns {{ overlay: string, runner: string, profile: string, profileFile: string, modelSource: 'flags' | 'profile',
 *   plugins: { id: string, file: string }[], pluginFile: string, configChanged: boolean }}
 * @throws {RatchetError} `E_USAGE_DSH` (flags), `E_USAGE_DSH_PROFILE`, `E_NOT_FOUND_DSH_PROFILE`,
 *   `E_PRECONDITION_DSH_PROFILE`, `E_PRECONDITION_DSH_PLUGIN`, `E_NOT_FOUND_PLUGIN`, `E_USAGE_DSH_RUNNER`,
 *   `E_CONFIG` (all exit 3, nothing written)
 */
export function setupDsh(ctx, { fromProfile = DEFAULT_SOURCE_PROFILE, provider = null, model = null, withPlugins = [], cwd = process.cwd(), pluginFile = gatePluginFile() } = {}) {
  if ((provider === null) !== (model === null)) {
    throw new RatchetError('E_USAGE_DSH', 'dsh setup: --provider and --model go together (the default model is a route and a model id)', {})
  }
  for (const [flag, value] of [['--provider', provider], ['--model', model]]) {
    if (value !== null && (typeof value !== 'string' || value.trim() === '' || CONTROL_CHARS.test(value))) {
      throw new RatchetError('E_USAGE_DSH', `dsh setup: ${flag} needs a non-empty value`, { flag })
    }
  }
  const home = dshHome(ctx.env)
  const source = readProfilePatch(home, fromProfile)
  if (fileType(pluginFile) !== 'file' || CONTROL_CHARS.test(pluginFile)) {
    throw new RatchetError(
      'E_PRECONDITION_DSH_PLUGIN',
      `the ratchet-gate plugin was not found at ${pluginFile}: the overlay makes every worker run depend on it, so it is not written without it`,
      { pluginFile },
    )
  }
  const plugins = withPlugins.map((path) => resolvePlugin(path, cwd))
  const built = buildOverlay({
    profileText: source.text,
    profile: fromProfile,
    provider,
    model,
    pluginFile,
    killGraceMs: Math.min(GATE_KILL_GRACE_MS, ctx.config.monitor.killGraceSeconds * 1000),
    plugins,
  })

  const overlay = ctx.paths.dshOverlay()
  const raw = parseJson(readText(ctx.paths.config()), ctx.paths.config())
  const runners = isObject(raw.runners) ? raw.runners : {}
  const existing = Object.hasOwn(runners, DSH_RUNNER_NAME) ? runners[DSH_RUNNER_NAME] : null
  if (existing !== null && existing?.preset !== 'dsh') {
    throw new RatchetError(
      'E_USAGE_DSH_RUNNER',
      `config.json already defines a runner named "${DSH_RUNNER_NAME}" with preset ${JSON.stringify(existing?.preset)}; rename or remove it, then run "ratchet dsh setup" again`,
      { runner: DSH_RUNNER_NAME },
    )
  }
  const patches = existing === null ? [] : Array.isArray(existing.patches) ? existing.patches : []
  const runner = existing === null
    ? { preset: 'dsh', profile: WORKER_PROFILE, patches: [overlay], followModel: fromProfile }
    : { ...existing, patches: patches.includes(overlay) ? patches : [...patches, overlay], followModel: fromProfile }
  const next = { ...raw, runners: { ...runners, [DSH_RUNNER_NAME]: runner } }
  validateConfig(next, { source: 'config.json with the runner "local"' })
  const configChanged = JSON.stringify(next) !== JSON.stringify(raw)

  ctx.integrity.write(overlay, built.text)
  if (configChanged) ctx.integrity.writeJson(ctx.paths.config(), next)
  return {
    overlay,
    runner: DSH_RUNNER_NAME,
    profile: fromProfile,
    profileFile: source.file,
    modelSource: built.modelSource,
    followModel: fromProfile,
    model: modelOfRows(findRows(sliceRows(source.text), 'agent-default-model')),
    plugins: built.pluginRows,
    pluginFile,
    configChanged,
  }
}
