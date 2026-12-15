/**
 * A real supervisor, a temporary shop, and a scripted worker. Do not inherit
 * the operator's project list, model profile, or listening address.
 */
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { type RatchetUi, startRatchetUi } from '../packages/server/src/compose.ts'
import { createSandbox, type Sandbox } from './sandbox/index.ts'

const lifetime = 30 * 60_000

async function launch() {
  const stop = new AbortController()
  const finish = () => stop.abort()
  process.once('SIGINT', finish)
  process.once('SIGTERM', finish)
  const timeout = setTimeout(finish, lifetime)
  timeout.unref()
  let project: Sandbox | undefined
  let ui: RatchetUi | undefined
  try {
    project = await createSandbox({ template: 'basket', agents: 'scripted', workerFormat: 'dsh-json' })
    await project.addTask('empty')
    await project.tickToEnd()
    await project.addTask('quantities', { worker: 'solve-slowly', steps: 30, stepMs: 950 })
    await project.addTask('checkout', { worker: 'solve-slowly', steps: 22, stepMs: 850 })
    if (stop.signal.aborted) return

    ui = await startRatchetUi({
      settings: {
        host: '127.0.0.1',
        port: 0,
        allowedHosts: [],
        previewPort: 0,
        user: 'demo',
        requireLogin: false,
        observeOnly: false,
        dataDir: join(project.root, 'ui'),
        // Never fall back to a paid console executable installed on the host.
        consoleClaude: join(project.root, 'console-disabled'),
      },
      candidates: { searchRoots: [], systemdDirs: [], ratchetCache: project.cacheHome },
      commands: { scheduleAllowed: () => false },
    })
    const registered = await ui.registry.add({
      repo: project.repo,
      mode: 'operate',
      sessionsRoots: [join(project.dshHome, 'sessions')],
      ratchet: { cacheHome: project.cacheHome },
    })
    ui.registry.patch(registered.id, { name: 'Basket' })
    console.log(`\nOpen ${ui.server.url}/p/${registered.id}/now\n`)
    console.log('One task has passed. Watch the next one, open its changes, or send feedback.')
    console.log('The demo worker follows a script. It records your guidance but cannot interpret it.')
    console.log('Press Ctrl+C to delete the demo. It closes automatically after 30 minutes.\n')

    // Limit the demo to the two remaining attempts, even if the operator
    // adds work. A pause, hold or rejection is an outcome to inspect.
    for (let n = 0; n < 2 && !stop.signal.aborted; n++) {
      const cycle = project.tick()
      const result = await Promise.race([
        cycle.done,
        wait(lifetime, null, { signal: stop.signal, ref: false }).catch(() => null),
      ])
      if (result?.code !== 0) {
        if (result) console.log(`Cycle stopped (exit ${result.code}). Inspect the project for details.`)
        break
      }
    }
    if (!stop.signal.aborted) {
      console.log('The example has stopped running. The workspace will stay open for review.')
      await new Promise<void>((resolve) => stop.signal.addEventListener('abort', () => resolve(), { once: true }))
    }
  } finally {
    clearTimeout(timeout)
    finish()
    try {
      await ui?.close()
    } finally {
      await project?.dispose()
    }
    process.off('SIGINT', finish)
    process.off('SIGTERM', finish)
  }
}

await launch()
