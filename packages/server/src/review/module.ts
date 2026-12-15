/**
 * The review module (lane E): REST routes for the work graph, timeline and previews; the `review` topic
 * that keeps the graph and timeline live; and the preview origin, a second HTTP server for the bytes of
 * previews (RULINGS 19). One `ProjectReview` and one previews index per registered project, created on
 * first use. Without a data directory there are no previews (and nothing is written anywhere).
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { captureRoutes } from '../api/captures.ts'
import { feedbackRoutes } from '../api/feedback.ts'
import { previewRoutes } from '../api/previews.ts'
import { reviewRoutes } from '../api/review.ts'
import { createReadonlyGit } from '../git/readonly.ts'
import type { ProjectContext, ServerContext, ServerModule, TopicProvider } from '../module.ts'
import { commandVia, createFeedbackService, type FeedbackService } from './feedback/service.ts'
import { createFeedbackStore, type FeedbackStore } from './feedback/store.ts'
import { createProjectReview, type ProjectReview } from './live.ts'
import { CaptureRunner } from './previews/capture.ts'
import { createPreviewIndex, type PreviewIndex } from './previews/index.ts'
import { type PreviewServer, startPreviewServer } from './previews/server.ts'
import { FolderRegistry } from './previews/sources/folders.ts'
import { createSigner } from './previews/token.ts'

export interface ReviewModuleOptions {
  /** This server's data directory (ARCHITECTURE §8); previews live under `previews/`. */
  dataDir?: string
  /** Where the preview origin listens: the main server's host, its own port (0: any free port). */
  previewHost?: string
  previewPort?: number
  /** How long a preview address works. Default 10 minutes. */
  previewTtlSeconds?: number
}

interface Project {
  context: ProjectContext
  review: ProjectReview
  previews: PreviewIndex | null
  feedback: FeedbackService
}

export function reviewModule(options: ReviewModuleOptions = {}): ServerModule {
  const projects = new Map<string, Project>()
  const signer = createSigner()
  const origins = new Set<string>()
  let server: ServerContext | null = null
  let previewServer: PreviewServer | null = null
  let feedbackStore: FeedbackStore | null = null
  let unsubscribeProjects: (() => void) | null = null

  const cacheDirOf = (projectId: string): string | null =>
    options.dataDir ? join(options.dataDir, 'previews', projectId.replace(/[^A-Za-z0-9_.-]/g, '_')) : null

  /**
   * A project with a capture recipe is followed from the start, with or without a browser: its recipe must
   * run when the branch moves (lane F, E8).
   */
  const openRecipeProjects = () => {
    for (const context of server?.projects() ?? []) {
      const dir = cacheDirOf(context.project.id)
      if (dir !== null && existsSync(join(dir, 'captures', 'recipe.json')))
        void open(context.project.id)
          ?.review.snapshot()
          .catch(() => {})
    }
  }

  const open = (projectId: string): Project | null => {
    const existing = projects.get(projectId)
    if (existing) return existing
    const context = server?.project(projectId)
    if (!context || !server) return null
    const ctx = server
    const cacheDir = cacheDirOf(projectId)
    const git = createReadonlyGit(context.project.repo, { exportRoots: cacheDir ? [cacheDir] : [] })
    // Capture recipes (lane F, E8): run only in operate mode; a finished run refreshes the review state.
    let review: ProjectReview | null = null
    const captures = cacheDir
      ? new CaptureRunner({
          dir: join(cacheDir, 'captures'),
          git,
          operate: () => ctx.project(projectId)?.mode === 'operate',
          onChange: () => void review?.refresh().catch(() => {}),
          now: () => ctx.now(),
          log: ctx.log,
        })
      : null
    const previews =
      options.dataDir && cacheDir
        ? createPreviewIndex({
            context,
            git,
            cacheDir,
            folders: new FolderRegistry(options.dataDir, projectId),
            captures,
          })
        : null
    const created = createProjectReview(context, { git, now: () => ctx.now(), previews })
    review = created
    feedbackStore ??= createFeedbackStore(ctx.db)
    const feedback = createFeedbackService({
      context,
      store: feedbackStore,
      previews,
      command: (id) => commandVia(ctx.request, projectId, id),
      author: () => ctx.user,
      now: () => ctx.now(),
    })
    const project = { context, review: created, previews, feedback }
    projects.set(projectId, project)
    return project
  }

  const topic: TopicProvider<'review'> = {
    kind: 'review',
    open(topic, _options, sink) {
      const project = open(topic.p)
      if (!project) {
        sink.error('not_found', `no project ${topic.p}`)
        return { close: () => {} }
      }
      return { close: project.review.subscribe(sink) }
    },
  }

  return {
    name: 'review',
    routes(api, context) {
      server = context
      reviewRoutes(api, (id) => open(id)?.review ?? null)
      feedbackRoutes(api, (id) => open(id)?.feedback ?? null)
      captureRoutes(api, context, async (id) => {
        const project = open(id)
        if (!project?.previews?.captures) return null
        await project.review.snapshot() // the runner learns the branch's moves with the first build
        return project.previews.captures
      })
      previewRoutes(api, {
        now: () => context.now(),
        exists: (id) => open(id) !== null,
        async lookup(id) {
          const project = open(id)
          if (!project?.previews) return null
          await project.review.snapshot() // the index fills with the first build
          // A folder may overlap no project this server knows, not only this one.
          const roots = [project.context, ...context.projects()].flatMap(({ project: p }) => [
            p.repo,
            p.stateDir,
            p.workRoot ?? '',
          ])
          return {
            index: project.previews,
            refresh: () => project.review.refresh(),
            forbidden: [...new Set(roots)].filter(Boolean),
            files: project.context.files,
          }
        },
        access(id, previewId, hostname, origin) {
          if (!previewServer) return null
          origins.add(origin)
          const exp = Math.floor(context.now().getTime() / 1000) + (options.previewTtlSeconds ?? 600)
          const record = projects.get(id)?.previews?.get(previewId)
          const file =
            record && record.locator.kind !== 'export'
              ? encodeURIComponent((record.preview.name ?? 'preview').split('/').at(-1) ?? 'preview')
              : ''
          return {
            url: `${previewServer.base(hostname)}/v/${signer.sign({ project: id, preview: previewId, exp })}/${file}`,
            expiresAt: new Date(exp * 1000).toISOString(),
          }
        },
      })
    },
    topics: [topic],
    async start(context) {
      server = context
      if (!options.dataDir) return
      previewServer = await startPreviewServer({
        host: options.previewHost ?? '127.0.0.1',
        port: options.previewPort ?? 0,
        signer,
        now: () => context.now().getTime(),
        frameAncestors: () => [...origins],
        async resolve(projectId, previewId) {
          const project = open(projectId)
          const record = project?.previews?.get(previewId)
          if (!project?.previews || !record) return null
          const index = project.previews
          return { record, files: project.context.files, siteDir: () => index.siteDir(record) }
        },
      })
      openRecipeProjects()
      unsubscribeProjects = context.onProjectsChanged?.(openRecipeProjects) ?? null
    },
    async stop() {
      unsubscribeProjects?.()
      unsubscribeProjects = null
      for (const project of projects.values()) {
        project.previews?.captures?.close()
        project.review.close()
      }
      projects.clear()
      await previewServer?.close()
      previewServer = null
    },
  }
}
