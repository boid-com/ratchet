/**
 * The runs module: REST routes for agent runs and their transcripts (WP C2), the `run` topic (WP C3), and
 * the evidence files of a try (WP C5).
 */
import { evidenceRoutes } from '../api/evidence.ts'
import { runRoutes } from '../api/runs.ts'
import type { ServerContext, ServerModule, TopicProvider } from '../module.ts'
import { RunsService, type RunsServiceOptions } from './service.ts'

export function runsModule(options: RunsServiceOptions): ServerModule {
  const service = new RunsService(options)
  let server: ServerContext | null = null

  /** `{ k: 'run', p, run, after? }`: a page of the run's events, then each new event while it runs. */
  const runTopic: TopicProvider<'run'> = {
    kind: 'run',
    async open(topic, _options, sink) {
      const project = server?.project(topic.p) ?? null
      if (project === null) {
        sink.error('not_found', `no project ${topic.p}`)
        return { close: () => {} }
      }
      const unsubscribe = await service.followers(project).follow(
        topic.run,
        {
          snapshot: (page) => sink.snapshot(page.events.at(-1)?.seq ?? -1, page),
          events: (events) => sink.events(events),
          gone: (reason) => sink.gone(reason),
        },
        topic.after ?? null,
      )
      return { close: unsubscribe }
    },
  }

  return {
    name: 'runs',
    routes: (api, context) => {
      server = context
      runRoutes(api, context, service)
      evidenceRoutes(api, context, options.mask)
    },
    topics: [runTopic],
    start: (context) => {
      server = context
    },
  }
}
