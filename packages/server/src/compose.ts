/**
 * The whole server: settings → data directory, database, token, registry, access control and every
 * module, in the order their routes must be registered.
 */
import type { DatabaseSync } from 'node:sqlite'
import { coreModule } from './api/core.ts'
import { registryModule } from './api/registry.ts'
import { type RunningServer, startServer } from './app.ts'
import { createAccess } from './auth/access.ts'
import { loadOrCreateToken, READ_TOKEN_FILE } from './auth/token.ts'
import { type CommandsModuleOptions, commandsModule, sandboxCacheHome } from './commands/module.ts'
import type { ServerSettings } from './config.ts'
import { type ConsoleModuleOptions, consoleModule } from './console/module.ts'
import { openDatabase } from './db.ts'
import { directivesModule } from './directives/module.ts'
import { guidanceModule } from './guidance/module.ts'
import { historyModule } from './history/module.ts'
import type { ProcReader } from './live/proc.ts'
import type { ServerModule } from './module.ts'
import { redactText } from './redact.ts'
import { type CandidateSources, defaultSources } from './registry/candidates.ts'
import { Registry } from './registry/registry.ts'
import { reviewModule } from './review/module.ts'
import { runsModule } from './runs/module.ts'
import { settingsModule } from './settings/module.ts'
import { setupModule } from './setup/module.ts'

export interface UiOptions {
  settings: ServerSettings
  /** Where projects' schedule units and other candidates are looked for (tests pass temporary ones). */
  candidates?: CandidateSources
  /** Overrides for the commands module (tests pass a fake Ratchet). */
  commands?: Partial<CommandsModuleOptions>
  /** Overrides for the operator console (tests pass a scripted `claude`). */
  console?: Partial<Omit<ConsoleModuleOptions, 'commands'>>
  /** Modules added after the standard ones (tests). */
  extraModules?: readonly ServerModule[]
  /** The built web client (default: `packages/web/dist`). */
  webRoot?: string
  /**
   * The server's clock, for the server, the browser (its hello) and every project it reads. The default is the
   * real one; a fixed one reads a kept copy of a run as its owner saw it then (the demo's run states, RS-5).
   */
  now?: () => Date
  /**
   * How the processes a project's records name are judged (default: this machine's). A kept copy of a run judges
   * none here: they ran elsewhere, at another time (the demo's kept runs).
   */
  proc?: ProcReader
}

export interface RatchetUi {
  server: RunningServer
  registry: Registry
  db: DatabaseSync
  loginRequired: boolean
  observeOnly: boolean
  close(): Promise<void>
}

export async function startRatchetUi(options: UiOptions): Promise<RatchetUi> {
  const { settings } = options
  const db = openDatabase(settings.dataDir)
  const token = loadOrCreateToken(settings.dataDir)
  const readToken = settings.readToken === true ? loadOrCreateToken(settings.dataDir, READ_TOKEN_FILE) : null
  const candidates = { ...defaultSources(), ...options.candidates }
  const log = (level: 'info' | 'warn' | 'error', message: string) =>
    (level === 'info' ? console.log : console.error)(`ratchet-ui: ${level === 'info' ? '' : `${level}: `}${message}`)
  const registry = await Registry.load({
    db,
    systemdDirs: candidates.systemdDirs,
    log,
    observeOnly: settings.observeOnly,
    ...(options.now ? { now: options.now } : {}),
    ...(options.proc ? { proc: options.proc } : {}),
  })
  const access = createAccess({
    host: settings.host,
    port: settings.port,
    requireLogin: settings.requireLogin,
    token,
    readToken,
    user: settings.user,
    observeOnly: settings.observeOnly,
    allowedHosts: settings.allowedHosts,
    db,
  })
  // Guidance is sent through the command queue, so it comes after the commands module.
  const commands = commandsModule({ dataDir: settings.dataDir, ...options.commands })
  try {
    const server = await startServer({
      ...(options.webRoot ? { webRoot: options.webRoot } : {}),
      ...(options.now ? { now: options.now } : {}),
      host: settings.host,
      port: settings.port,
      user: settings.user,
      db,
      access,
      projects: registry,
      modules: [
        // The registry's `/projects/candidates` must come before the core module's `/projects/:p`.
        registryModule(registry, candidates),
        // History answers `?at=` and rotated-away journal pages on the core module's paths, so it comes first.
        historyModule(),
        coreModule(),
        commands,
        guidanceModule(commands),
        reviewModule({ dataDir: settings.dataDir, previewHost: settings.host, previewPort: settings.previewPort ?? 0 }),
        runsModule({ mask: redactText }),
        directivesModule(),
        settingsModule(),
        consoleModule({
          dataDir: settings.dataDir,
          commands: () => commands.service(),
          ...(settings.consoleClaude === undefined ? {} : { claude: settings.consoleClaude }),
          ...(settings.consoleModel === undefined ? {} : { model: settings.consoleModel }),
          ...options.console,
        }),
        setupModule({
          dataDir: settings.dataDir,
          cacheHomeFor: (repo) => sandboxCacheHome({ repo }),
          observeOnly: settings.observeOnly,
        }),
        ...(options.extraModules ?? []),
      ],
    })
    // Starting or stopping the schedule (SET-4) changes a unit file, not Ratchet's state: read it again.
    const stopFollowingSchedule = commands.service()?.onChange((command) => {
      if ((command.action === 'schedule.start' || command.action === 'schedule.stop') && command.state === 'done')
        registry.refreshSchedules()
    })
    return {
      server,
      registry,
      db,
      loginRequired: access.loginRequired,
      observeOnly: settings.observeOnly,
      async close() {
        stopFollowingSchedule?.()
        await server.close()
        registry.close()
        db.close()
      },
    }
  } catch (error) {
    registry.close()
    db.close()
    throw error
  }
}
