/**
 * The settings module (WP G2; PRODUCT SET-1…3; ARCHITECTURE §11): `GET /api/projects/:p/settings`. Reads
 * only, through the read-only files and the live index's journal; observe-only projects get the same
 * answer (with no command release, since this interface runs none for them). Every change of a setting is
 * the catalogue's `config.set`.
 */
import { errorBody, type SettingsView } from '@ratchet-ui/shared'
import { suiteRuns } from '../history/queries.ts'
import { HistoryStore } from '../history/store.ts'
import type { ProjectContext, ServerModule } from '../module.ts'
import { vendoredEntry } from '../ratchet/cli.ts'
import { ratchetOf } from '../ratchet/command-line.ts'
import { stateLayout } from '../ratchet/paths.ts'
import { readConfig } from '../ratchet/read/config.ts'
import { journalFrom, otherLimits, type SuiteTimes, settingFields } from './fields.ts'
import { cyclesLackNewOptions, releaseMismatches, releaseRefs } from './releases.ts'
import { runnerViews } from './runners.ts'

/**
 * The runs of the full suite this server saw end, from its history (lane F's recorder samples each activity
 * when it ends); null when there is no history of the project.
 */
export function suiteTimes(history: HistoryStore | null, projectId: string, nowMs: number): SuiteTimes | null {
  const since = history?.startsAt(projectId) ?? null
  if (history === null || since === null) return null
  const seconds = suiteRuns(history, projectId, 0, nowMs).map((run) => (run.toMs - run.fromMs) / 1000)
  return { seconds, since: new Date(since).toISOString() }
}

/** The settings of one project as they are now. */
export async function settingsOf(
  context: ProjectContext,
  vendored = vendoredEntry(),
  suite: SuiteTimes | null = null,
): Promise<SettingsView> {
  const layout = stateLayout(context.project.stateDir)
  const [configBytes, overlay] = await Promise.all([
    context.files.read(layout.config),
    context.files.readText(`${layout.stateDir}/dsh/worker.patch.yml`),
  ])
  const config = readConfig(configBytes)
  const { events, firstSeq } = context.index.events(-1, Number.MAX_SAFE_INTEGER)
  // Ruling 41: the project's one Ratchet, the same the commands service runs every command with.
  const release = ratchetOf({ ...context.project, mode: context.mode }, vendored)
  const releases = releaseRefs({
    schedule: context.project.ratchet.schedule,
    commands: context.mode === 'operate' ? release.entry : null,
    unused: release.unused,
    vendored,
    overlay,
  })
  const lacking = cyclesLackNewOptions(releases)
  return {
    fields: settingFields(config.redacted, events, (capability) => (lacking ? capability : null)),
    otherLimits: otherLimits(config.facts, events, suite),
    runners: runnerViews(config.redacted),
    releases,
    mismatches: releaseMismatches(releases),
    scheduleUnit: context.project.scheduleUnit,
    configProblem: config.problem ?? null,
    journalFrom: journalFrom(events, firstSeq),
    budgetToday: budgetToday(context),
    // Whether a notification command is set; never the command, which may hold a secret (RS-3, S10).
    notify: { configured: config.facts.notify.cmd.trim() !== '' },
  }
}

/** The budget day's use as the live index read it from Ratchet's state; null before it has read one. */
function budgetToday(context: ProjectContext): SettingsView['budgetToday'] {
  const { budget } = context.index.view().supervisor
  return budget.day === null && budget.calls === 0 && budget.usd === 0
    ? null
    : { day: budget.day, calls: budget.calls, usd: budget.usd }
}

export function settingsModule(): ServerModule {
  let history: HistoryStore | null = null
  return {
    name: 'settings',
    start(server) {
      history = server.db === null ? null : new HistoryStore(server.db)
    },
    stop() {
      history = null
    },
    routes(api, server) {
      api.get('/projects/:p/settings', async (c) => {
        const context = server.project(c.req.param('p'))
        if (context === null) return c.json(errorBody('not_found', 'No such project.'), 404)
        const suite = suiteTimes(history, context.project.id, server.now().getTime())
        return c.json(await settingsOf(context, vendoredEntry(), suite))
      })
    },
  }
}
