/** Read and update configuration with authorization checks on the exact sealed version. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { humanAction, open, refuseAgent, scopedRulingsLeft, usage } from './cli-common.mjs'
import { mergePreset, validateConfig } from './config.mjs'
import { EXIT, RatchetError, isRatchetError } from './errors.mjs'
import { jsonText, parseJson, readTextIfExists } from './fsx.mjs'
import { ONE_WAY_KEYS, presetBlock } from './presets.mjs'
import { loadState } from './state.mjs'
import { gatesDown } from './vouch.mjs'

/** The value at a dotted key of an object, or undefined. */
function atKey(object, key) {
  return key.split('.').reduce((node, part) => (node !== null && typeof node === 'object' && Object.hasOwn(node, part) ? node[part] : undefined), object)
}

export async function cmdConfigShow(cli) {
  const ctx = await open(cli)
  const raw = parseJson(readTextIfExists(ctx.paths.config()) ?? '{}', ctx.paths.config())
  const key = cli.args[0] ?? null
  const value = key === null ? raw : atKey(raw, key)
  const effective = key === null ? null : atKey(ctx.config, key)
  if (key !== null && value === undefined && effective === undefined) throw usage(`config.json has no key ${JSON.stringify(key)}`)
  cli.print({ key, value: value ?? null, effective: effective ?? null }, [JSON.stringify(value === undefined ? effective : value, null, 2) + (value === undefined ? '  (default; not written in config.json)' : '')])
  return EXIT.OK
}

/**
 * Every configuration command authorizes one proposal against the same bytes it replaces.
 * Resolve external edits before reading, then keep the sealed write short. Even a no-op
 * preset checks its starting version so its report cannot describe a concurrent change.
 * @param {object} cli
 * @param {object} ctx
 * @param {(raw: object) => {config: object, effective: object} | undefined} propose
 * @returns {void}
 */
function updateConfig(cli, ctx, propose) {
  ctx.integrity.verify()
  const file = ctx.paths.config()
  const expected = readFileSync(file, 'utf8')
  const current = validateConfig(JSON.parse(expected), { source: file })
  const next = propose(JSON.parse(expected))
  if (next !== undefined) {
    const down = gatesDown(current, next.effective)
    if (down.length > 0) refuseAgent(cli, { ...ctx, config: current }, cli.command, down)
  }
  const encoded = next === undefined ? undefined : jsonText(next.config)
  try {
    ctx.integrity.update(file, (currentBytes) => {
      if (currentBytes.toString('utf8') !== expected) throw new RatchetError('E_PRECONDITION_CONFIG', 'config.json changed while this command was being authorized; retry with the current configuration', {})
      if (loadState(ctx).integrating?.migrationProtection) throw new RatchetError('E_PRECONDITION_CONFIG', 'migration integration is advancing; retry the config change after it finishes', {})
      return encoded
    })
  } catch (error) {
    if (!isRatchetError(error, 'E_INTEGRITY_VIOLATION')) throw error
    throw new RatchetError('E_PRECONDITION_CONFIG', `config.json is not what ratchet last sealed (${error.message}). If the change on disk is yours and correct, run "ratchet trust" (and "ratchet unhalt" if halted), then try again`, {})
  }
}

/**
 * `ratchet config preset NAME [--print]` (NX-23; QUALITY.md, "Two supported configurations"): merge a preset into
 * config.json. A key absent or still at its default takes the preset's value; a key the project gave a value of
 * its own keeps it, and is listed as kept. The whole result is validated; the write is sealed and takes no lock,
 * as `config set`'s. With nothing to change nothing is written. `--print` prints the block and needs no project.
 */
export async function cmdConfigPreset(cli) {
  const [name] = cli.args
  const block = presetBlock(name)
  if (cli.options.print === true) {
    cli.printDocument(block, [JSON.stringify(block, null, 2)])
    return EXIT.OK
  }
  const ctx = await open(cli)
  let merged
  updateConfig(cli, ctx, (raw) => {
    merged = mergePreset(raw, name)
    if (merged.set.length === 0) return undefined
    return { config: merged.config, effective: validateConfig(merged.config, { source: `config.json with the preset ${name}` }) }
  })
  const { set, kept, unchanged } = merged
  if (set.length > 0) humanAction(cli, ctx, { action: 'config', preset: name, set: set.map((entry) => entry.key), kept: kept.map((entry) => entry.key) })
  // QUALITY.md, "Two supported configurations": the keys this merge set that a running project should take one
  // at a time, last.
  const oneWay = ONE_WAY_KEYS.filter((key) => set.some((entry) => entry.key === key))
  cli.print({ preset: name, set, kept, unchanged, oneWay }, [
    set.length === 0
      ? `config.json: nothing to change for the preset ${name}; each of its keys has its value already, or one of the project's own`
      : `config.json: the preset ${name} set ${set.length} key${set.length === 1 ? '' : 's'}. The next tick uses it; a tick already running keeps its configuration.`,
    ...set.map((entry) => `  set ${entry.key} = ${JSON.stringify(entry.value)} (was ${entry.before === null ? 'unset' : JSON.stringify(entry.before)})`),
    ...kept.map((entry) => `  kept ${entry.key} = ${JSON.stringify(entry.value)}, the project's own (the preset has ${JSON.stringify(entry.preset)}; "ratchet config set" changes it)`),
    ...(oneWay.length === 0 ? [] : [`  one-way: ${oneWay.join(', ')}: they leave records that turning them back does not remove. On a project with work on record, take the preset one key at a time with "ratchet config set", a green batch between them, these last`]),
  ])
  return EXIT.OK
}

/** The `execution` keys a job pool's settings are (`resources.acquireResourceLease`, `policy.json`). */
const POOL_SETTINGS = Object.freeze(['execution.slots', 'execution.memoryMiB', 'execution.memoryBudgetMiB', 'execution.backend'])

/**
 * `ratchet config set KEY JSON`: change one dotted key of config.json (section 9.6). The whole result is
 * validated; the write is sealed and takes no lock, so it is safe while a tick runs (the running tick
 * keeps the configuration it started with). A file that differs from what ratchet sealed is refused.
 */
export async function cmdConfigSet(cli) {
  if (typeof cli.options.file === 'string') return configSetFile(cli)
  if (cli.args.length !== 2) throw usage('config set needs a dotted key and a value (config set KEY JSON), or --file PATH')
  const [key, text] = cli.args
  if (!/^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z0-9_-]+)*$/.test(key ?? '')) throw usage('config set needs a dotted key, for example limits.attemptSeconds')
  let value
  try {
    value = JSON.parse(text)
  } catch {
    // A bare word is taken as a string: ratchet config set roles.planner judge
    value = text
  }
  const ctx = await open(cli)
  const parts = key.split('.')
  if (parts.includes('__proto__')) throw usage('config set expects a key of the configuration')
  let before
  updateConfig(cli, ctx, (config) => {
    let node = config
    for (const part of parts.slice(0, -1)) {
      if (!Object.hasOwn(node, part)) node[part] = {}
      if (node[part] === null || typeof node[part] !== 'object' || Array.isArray(node[part])) throw usage(`${part} in ${key} is not an object`)
      node = node[part]
    }
    const leaf = parts.at(-1)
    before = Object.hasOwn(node, leaf) ? node[leaf] : undefined
    node[leaf] = value
    return { config, effective: validateConfig(config, { source: `config.json with ${key} = ${JSON.stringify(value)}` }) }
  })
  humanAction(cli, ctx, { action: 'config', key, value, before: before ?? null })
  const warning = key === 'rulings.scoped' && value === false && before === true ? scopedRulingsLeft(ctx) : null
  // RR-12: the job pool's settings are shared by every job in it; it takes new ones when no job holds a slot.
  const note = POOL_SETTINGS.includes(key) && ctx.config.execution.key !== ''
    ? `The job pool "${ctx.config.execution.key}" takes this setting once no job holds a slot under the old one; a job that starts before then waits for those jobs to end. Every project that shares the pool needs the same execution settings.`
    : null
  cli.print({ key, before: before ?? null, value, ...(warning === null ? {} : { warning }), ...(note === null ? {} : { note }) }, [
    `config.json: ${key} = ${JSON.stringify(value)} (was ${before === undefined ? 'unset' : JSON.stringify(before)}). The next tick uses it; a tick already running keeps its configuration.`,
    ...(warning === null ? [] : [warning]),
    ...(note === null ? [] : [note]),
  ])
  return EXIT.OK
}

/**
 * `ratchet config set --file PATH`: replace config.json with a file (section 9.6), validated as a whole,
 * sealed, no lock. Applies an edit that was set aside under `set-aside/`.
 */
async function configSetFile(cli) {
  if (cli.args.length !== 0) throw usage('config set --file PATH takes no key or value')
  if (cli.options.file === '') throw usage('config set --file needs a path')
  let text
  try {
    text = readFileSync(resolve(cli.cwd ?? process.cwd(), cli.options.file), 'utf8')
  } catch (error) {
    throw new RatchetError('E_USAGE_CONFIG', `cannot read ${cli.options.file}: ${error.message}`, {})
  }
  let config
  try {
    config = JSON.parse(text)
  } catch (error) {
    throw new RatchetError('E_USAGE_CONFIG', `${cli.options.file} is not valid JSON: ${error.message}`, {})
  }
  const merged = validateConfig(config, { source: cli.options.file })
  const ctx = await open(cli)
  updateConfig(cli, ctx, () => ({ config, effective: merged }))
  humanAction(cli, ctx, { action: 'config', file: true })
  cli.print({ file: cli.options.file, replaced: true }, [`config.json replaced from ${cli.options.file}. The next tick uses it; a tick already running keeps its configuration.`])
  return EXIT.OK
}
