/**
 * Host half of `ratchet-view`: the DSH adapter. It registers the bridge's routes on DSH's owner-authenticated API
 * channel (stage 0), and, each behind its own setting and off by default (stage 1b), the status tools, the
 * `/ratchet` command, the `ratchet-status` skill, the wake-ups and the guard. Everything else is in `lib.js`,
 * `status.js`, `wakeups.js` and `guard.js`. A failure of the bridge shows as a message; this plugin never fails a
 * DSH start (its row is optional).
 *
 * Each feature waits for the DSH service it needs (`ctx.inject`), so a host without one mounts the rest.
 * No imports from Harness packages: the plugin may be loaded by file path, where they do not resolve.
 */
import { guardHook } from './guard.js'
import { linkLine } from './links.js'
import {
  createBridge,
  createRunFacts,
  PLUGIN_NAME,
  readConfig,
  SESSIONS_PATH,
  sessionsRoute,
  STREAM_PATH,
  streamRoute,
  SUMMARY_PATH,
  summaryRoute,
} from './lib.js'
import { statusCommand, statusSkill, statusTools } from './status.js'
import { deliverTo, startWakeups } from './wakeups.js'

export const name = PLUGIN_NAME

/** `connection` registers the exact routes under `/api`, which only owner Peers reach. */
export const inject = ['connection']

const log = (message) => console.warn(`[${PLUGIN_NAME}] ${message}`)

/**
 * @param {object} ctx Plugin context.
 * @param {object} [rawConfig] Row configuration (`readConfig` in `lib.js` lists the settings).
 */
export function apply(ctx, rawConfig) {
  const config = readConfig(rawConfig)
  if (config.problem !== null) log(config.problem)
  for (const note of config.notes) log(note)
  const bridge = createBridge(config)
  ctx.effect(
    () => ctx.connection.fetch.register({ path: SUMMARY_PATH, methods: ['GET'], requestBody: 'buffered', fetch: summaryRoute(bridge) }),
    'ratchet-view: summary route',
  )
  ctx.effect(
    () => ctx.connection.fetch.register({ path: STREAM_PATH, methods: ['GET'], requestBody: 'buffered', fetch: streamRoute(bridge, config) }),
    'ratchet-view: stream route',
  )
  // Looked up per request: a host without the service answers with a message instead of failing to mount.
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: SESSIONS_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: sessionsRoute(() => ctx.get('sessionQuery')),
      }),
    'ratchet-view: sessions route',
  )

  if (config.statusTools) {
    ctx.inject(['tools'], (tools) => {
      for (const tool of statusTools(bridge, config)) tools.tools.register(tool)
    })
  }
  if (config.statusCommand) ctx.inject(['commands'], (commands) => commands.commands.register(statusCommand(bridge, config)))
  if (config.statusSkill) ctx.inject(['skills'], (skills) => skills.skills.register(statusSkill()))

  const { operatorSession } = config
  if (config.wakeups.enabled && operatorSession !== null) {
    ctx.inject(['agents'], (host) => {
      host.effect(() => {
        const wakeups = startWakeups({
          bridge,
          config,
          deliver: deliverTo(host.agents, operatorSession, config.wakeups.delivery),
          log,
        })
        return () => wakeups.stop()
      }, 'ratchet-view: wake-ups')
    })
  }
  if (config.guard && operatorSession !== null) {
    ctx.inject(['agents'], (host) => {
      // Prepended, so the refusal is decided before listeners that are already registered (as ratchet-gate's).
      // A refusal is read by the model and drawn as markdown on Android: a markdown link, to the project the bridge
      // read last when the row names none.
      const link = (page, id) => linkLine(config.website, page, config.project ?? bridge.knownProject, { form: 'markdown', id })
      // The remedies fit the run in view: its release, and whether it is stopped (remedies.js).
      const run = createRunFacts(bridge, config)
      host.on('tools/pre-execute', guardHook({ operatorSession, getAgent: (id) => host.agents.get(id), log, link, run }), { prepend: true })
    })
  }
}
