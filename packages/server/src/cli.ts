/**
 * The command line (ARCHITECTURE §16), loaded by `main.ts`:
 *
 *   ratchet-ui [serve] [--host H] [--port N] [--require-login] [--observe-only] [--read-token] [--data DIR]
 *                      [--preview-port N] [--user NAME]
 *   ratchet-ui token [--read]                        print the login token, or the read-only token
 *   ratchet-ui projects add PATH [--state DIR] [--operate] [--sessions DIR]… [--ratchet ENTRY]
 *                                [--cache-home DIR] [--env NAME=VALUE]…
 *   ratchet-ui projects list | remove ID
 *   ratchet-ui service print|install|uninstall [--host H] [--port N] [--require-login] [--observe-only]
 *                                              [--preview-port N]
 */
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { AddProjectRequestSchema } from '@ratchet-ui/shared'
import * as v from 'valibot'
import { loadOrCreateToken, READ_TOKEN_FILE } from './auth/token.ts'
import { startRatchetUi } from './compose.ts'
import { loadSettings, type ServerSettings } from './config.ts'
import { openDatabase } from './db.ts'
import { defaultSources } from './registry/candidates.ts'
import { Registry, RegistryError } from './registry/registry.ts'
import { installService, realServiceIo, uninstallService, unitText } from './service.ts'

const USAGE = `usage:
  ratchet-ui [serve] [--host H] [--port N] [--require-login] [--observe-only] [--read-token] [--data DIR]
                     [--preview-port N] [--user NAME]
      --observe-only  every project is only watched: none can be operated, added to operate or set up
      --read-token    also accept the read-only token, for a program that only reads (ratchet-view)
  ratchet-ui token [--read] [--data DIR]
      --read        print the read-only token (the server accepts it only with --read-token)
  ratchet-ui projects add PATH [--state DIR] [--operate] [--sessions DIR]... [--ratchet ENTRY]
                               [--cache-home DIR] [--env NAME=VALUE]...   [--data DIR]
      --sessions    an agent session store to read transcripts from (may repeat)
      --ratchet     the Ratchet entry point (.../bin/ratchet.mjs) commands run with
      --cache-home  XDG_CACHE_HOME for this project's Ratchet processes
      --env         an extra environment variable for those processes (may repeat)
  ratchet-ui projects list | remove ID   [--data DIR]
  ratchet-ui service print|install|uninstall [--host H] [--port N] [--require-login] [--observe-only]
                                             [--preview-port N] [--data DIR]
`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    host: { type: 'string' },
    port: { type: 'string' },
    'require-login': { type: 'boolean' },
    'observe-only': { type: 'boolean' },
    'read-token': { type: 'boolean' },
    read: { type: 'boolean' },
    data: { type: 'string' },
    'preview-port': { type: 'string' },
    user: { type: 'string' },
    state: { type: 'string' },
    operate: { type: 'boolean' },
    sessions: { type: 'string', multiple: true },
    ratchet: { type: 'string' },
    'cache-home': { type: 'string' },
    env: { type: 'string', multiple: true },
    help: { type: 'boolean', short: 'h' },
  },
})

function settings(): ServerSettings {
  return loadSettings({
    host: values.host,
    port: values.port,
    requireLogin: values['require-login'],
    observeOnly: values['observe-only'],
    readToken: values['read-token'],
    data: values.data,
    previewPort: values['preview-port'],
    user: values.user,
  })
}

async function serve(): Promise<void> {
  const ui = await startRatchetUi({ settings: settings() })
  console.log(`ratchet-ui listening on ${ui.server.url}`)
  if (ui.loginRequired) console.log('ratchet-ui: a login is required; "ratchet-ui token" prints the token')
  if (ui.observeOnly) console.log('ratchet-ui: observe-only: every project is only watched; none can be operated')
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void ui.close().then(() => process.exit(0))
    })
  }
}

/** `NAME=VALUE` of an `--env` option; a word without `=` is kept whole as the name, for the schema to refuse. */
function envPair(word: string): [string, string] {
  const at = word.indexOf('=')
  return at < 0 ? [`${word}=`, ''] : [word.slice(0, at), word.slice(at + 1)]
}

async function projects(command: string | undefined, argument: string | undefined): Promise<number> {
  const db = openDatabase(settings().dataDir)
  const registry = await Registry.load({
    db,
    systemdDirs: defaultSources().systemdDirs,
    open: async () => Promise.reject(new Error('not opened from the command line')),
  })
  try {
    if (command === 'list') {
      for (const { project } of registry.stored()) console.log(`${project.id}\t${project.mode}\t${project.repo}`)
      return 0
    }
    if (command === 'add' && argument !== undefined) {
      const request = v.safeParse(AddProjectRequestSchema, {
        repo: resolve(argument),
        ...(values.state ? { stateDir: resolve(values.state) } : {}),
        mode: values.operate ? 'operate' : 'observe',
        ...(values.sessions ? { sessionsRoots: values.sessions.map((root) => resolve(root)) } : {}),
        ...(values.ratchet || values['cache-home'] || values.env
          ? {
              ratchet: {
                ...(values.ratchet ? { entry: resolve(values.ratchet) } : {}),
                ...(values['cache-home'] ? { cacheHome: resolve(values['cache-home']) } : {}),
                ...(values.env ? { env: Object.fromEntries(values.env.map(envPair)) } : {}),
              },
            }
          : {}),
      })
      if (!request.success) {
        console.error(
          `ratchet-ui: ${request.issues.map((issue) => `${v.getDotPath(issue) ?? 'input'}: ${issue.message}`).join('; ')}`,
        )
        return 3
      }
      const project = await registry.add(request.output)
      console.log(`added ${project.id} (${project.mode}); a running server shows it after a restart`)
      return 0
    }
    if (command === 'remove' && argument !== undefined) {
      if (!registry.remove(argument)) {
        console.error(`ratchet-ui: no project ${argument}`)
        return 3
      }
      console.log(`removed ${argument}; its files were not touched`)
      return 0
    }
    console.error(USAGE)
    return 3
  } catch (error) {
    if (error instanceof RegistryError) {
      console.error(`ratchet-ui: ${error.message}`)
      return 3
    }
    throw error
  } finally {
    registry.close()
    db.close()
  }
}

function service(command: string | undefined): number {
  const s = settings()
  const unit = {
    host: s.host,
    port: s.port,
    dataDir: s.dataDir,
    requireLogin: s.requireLogin,
    observeOnly: s.observeOnly,
    readToken: s.readToken === true,
    previewPort: s.previewPort,
  }
  if (command === 'print') process.stdout.write(unitText(unit))
  else if (command === 'install') for (const line of installService(unit, realServiceIo())) console.log(line)
  else if (command === 'uninstall') for (const line of uninstallService(realServiceIo())) console.log(line)
  else {
    console.error(USAGE)
    return 3
  }
  return 0
}

async function main(): Promise<number> {
  if (values.help) {
    console.log(USAGE)
    return 0
  }
  const [command, sub, argument] = positionals
  switch (command) {
    case undefined:
    case 'serve':
      await serve()
      return 0
    case 'token':
      console.log(loadOrCreateToken(settings().dataDir, values.read === true ? READ_TOKEN_FILE : undefined))
      return 0
    case 'projects':
      return projects(sub, argument)
    case 'service':
      return service(sub)
    default:
      console.error(USAGE)
      return 3
  }
}

try {
  const code = await main()
  if (code !== 0) process.exitCode = code
} catch (error) {
  console.error(`ratchet-ui: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
