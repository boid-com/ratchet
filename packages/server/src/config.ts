/**
 * Server settings (ARCHITECTURE §16): flags win over `RATCHET_UI_*` variables, which win over
 * `$XDG_CONFIG_HOME/ratchet-ui/config.json`, which wins over the defaults. And the data directory's layout
 * (ARCHITECTURE §8).
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { CONSOLE_MODELS, type ConsoleModel } from '@ratchet-ui/shared'
import * as v from 'valibot'

export interface ServerSettings {
  host: string
  port: number
  /** Require a login on loopback too (it is always required on any other address). */
  requireLogin: boolean
  /**
   * Every project is served observe-only, whatever its stored mode, and none can be switched to operate,
   * added to operate or set up from this server (`--observe-only`): for a run someone else operates.
   */
  observeOnly: boolean
  /** Accept the read-only token (`auth/token.ts`, `READ_TOKEN_FILE`) for reads; off when absent. */
  readToken?: boolean
  /** `$XDG_STATE_HOME/ratchet-ui` by default; created with mode 0700. */
  dataDir: string
  /** The port of the previews origin (ARCHITECTURE §9.3); null: any free port. */
  previewPort: number | null
  /** The name actions are attributed to (`ui:<user>`, RULINGS 24). */
  user: string
  /** Extra host names the server answers to (behind a proxy or a LAN name). */
  allowedHosts: string[]
  /** The operator console's `claude` executable (`RATCHET_UI_CLAUDE`; default `claude` on the PATH). */
  consoleClaude?: string
  /** The operator console's model (`RATCHET_UI_CONSOLE_MODEL`): a cloud model, never the local one. */
  consoleModel?: ConsoleModel
}

export const DEFAULT_PORT = 8780

/** `$XDG_STATE_HOME/ratchet-ui`, else `~/.local/state/ratchet-ui`. */
export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME
  const base = typeof xdg === 'string' && isAbsolute(xdg) ? xdg : join(env.HOME ?? homedir(), '.local', 'state')
  return join(base, 'ratchet-ui')
}

/** `$XDG_CONFIG_HOME/ratchet-ui/config.json`, else `~/.config/ratchet-ui/config.json`. */
export function settingsFile(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME
  const base = typeof xdg === 'string' && isAbsolute(xdg) ? xdg : join(env.HOME ?? homedir(), '.config')
  return join(base, 'ratchet-ui', 'config.json')
}

const FileSchema = v.partial(
  v.object({
    host: v.string(),
    port: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(65535)),
    requireLogin: v.boolean(),
    observeOnly: v.boolean(),
    readToken: v.boolean(),
    dataDir: v.string(),
    previewPort: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(65535)),
    user: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_.-]{1,40}$/)),
    allowedHosts: v.array(v.string()),
  }),
)

export interface SettingsFlags {
  host?: string | undefined
  port?: string | undefined
  requireLogin?: boolean | undefined
  observeOnly?: boolean | undefined
  readToken?: boolean | undefined
  data?: string | undefined
  previewPort?: string | undefined
  user?: string | undefined
}

function port(text: string | undefined, what: string): number | undefined {
  if (text === undefined || text === '') return undefined
  const value = Number(text)
  if (!Number.isInteger(value) || value < 0 || value > 65535)
    throw new Error(`${what} must be a port number, not ${JSON.stringify(text)}`)
  return value
}

/** Read the settings. Throws with a plain message on an invalid value. */
export function loadSettings(flags: SettingsFlags = {}, env: NodeJS.ProcessEnv = process.env): ServerSettings {
  let file: v.InferOutput<typeof FileSchema> = {}
  const path = settingsFile(env)
  try {
    const parsed = v.safeParse(FileSchema, JSON.parse(readFileSync(path, 'utf8')))
    if (!parsed.success) throw new Error(`${path}: ${parsed.issues[0]?.message ?? 'invalid'}`)
    file = parsed.output
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error
  }
  const user = flags.user ?? env.RATCHET_UI_USER ?? file.user ?? 'owner'
  if (!/^[A-Za-z0-9_.-]{1,40}$/.test(user))
    throw new Error(`the user name may hold letters, digits, ".", "_" and "-" only`)
  return {
    host: flags.host ?? env.RATCHET_UI_HOST ?? file.host ?? '127.0.0.1',
    port: port(flags.port, '--port') ?? port(env.RATCHET_UI_PORT, 'RATCHET_UI_PORT') ?? file.port ?? DEFAULT_PORT,
    requireLogin: flags.requireLogin ?? (env.RATCHET_UI_REQUIRE_LOGIN === '1' || file.requireLogin === true),
    observeOnly: flags.observeOnly ?? (env.RATCHET_UI_OBSERVE_ONLY === '1' || file.observeOnly === true),
    readToken: flags.readToken ?? (env.RATCHET_UI_READ_TOKEN === '1' || file.readToken === true),
    dataDir: resolve(flags.data ?? env.RATCHET_UI_DATA ?? file.dataDir ?? defaultDataDir(env)),
    previewPort:
      port(flags.previewPort, '--preview-port') ??
      port(env.RATCHET_UI_PREVIEW_PORT, 'RATCHET_UI_PREVIEW_PORT') ??
      file.previewPort ??
      null,
    user,
    allowedHosts: file.allowedHosts ?? [],
    ...(env.RATCHET_UI_CLAUDE ? { consoleClaude: env.RATCHET_UI_CLAUDE } : {}),
    consoleModel: consoleModel(env.RATCHET_UI_CONSOLE_MODEL),
  }
}

function consoleModel(text: string | undefined): ConsoleModel {
  if (text === undefined || text === '') return 'sonnet'
  if (!(CONSOLE_MODELS as readonly string[]).includes(text))
    throw new Error(`RATCHET_UI_CONSOLE_MODEL must be one of ${CONSOLE_MODELS.join(', ')}, not ${JSON.stringify(text)}`)
  return text as ConsoleModel
}

/** Whether an address is this machine only. */
export function isLoopback(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase()
  return bare === 'localhost' || bare === '::1' || /^127\.\d+\.\d+\.\d+$/.test(bare)
}
