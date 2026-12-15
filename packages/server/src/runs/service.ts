/**
 * The runs feature of the server: one run index and one transcript store per project, made on first use; the
 * stores share one cache of transcripts, so its budget holds for the whole server.
 */
import { join } from 'node:path'
import type { ProjectContext } from '../module.ts'
import { stateLayout } from '../ratchet/paths.ts'
import { workerInboxes } from '../ratchet/read/inbox.ts'
import { inboxGuidance, liveTold } from './guidance.ts'
import { RunIndex, type RunIndexOptions } from './index.ts'
import { Followers, type FollowOptions } from './tail.ts'
import { TranscriptCache, TranscriptStore } from './transcript.ts'

export interface RunsServiceOptions extends RunIndexOptions {
  /** Masks secrets in transcript text (lane A's `redact.ts`; RULINGS 6). */
  mask: (text: string) => string
  follow?: FollowOptions
}

export class RunsService {
  private readonly options: RunsServiceOptions
  private readonly indexes = new Map<string, RunIndex>()
  private readonly stores = new Map<string, TranscriptStore>()
  /** One cache of transcripts for every project: one budget of events for the whole server. */
  private readonly cache = new TranscriptCache()
  private readonly followerSets = new Map<string, Followers>()

  constructor(options: RunsServiceOptions) {
    this.options = options
  }

  index(project: ProjectContext): RunIndex {
    let index = this.indexes.get(project.project.id)
    if (index === undefined) {
      index = new RunIndex(project.files, { id: project.project.id, stateDir: project.project.stateDir }, this.options)
      this.indexes.set(project.project.id, index)
    }
    return index
  }

  transcripts(project: ProjectContext): TranscriptStore {
    let store = this.stores.get(project.project.id)
    if (store === undefined) {
      const stateDir = project.project.stateDir
      store = new TranscriptStore(project.files, this.options.mask, {
        shared: { cache: this.cache, scope: project.project.id },
        // What a worker was given while it ran, as Ratchet recorded it after the run.
        guidanceFile: (run) =>
          run.role === 'worker' && run.taskId !== null && run.attempt !== null
            ? join(stateDir, 'evidence', run.taskId, String(run.attempt), 'steer.jsonl')
            : null,
        // And while it runs, from the receipts its runner writes into its inbox.
        guidanceInbox: async (run) => {
          const { taskId, attempt } = run
          if (run.role !== 'worker' || taskId === null || attempt === null) return null
          const layout = stateLayout(stateDir)
          const worker = workerInboxes(await project.files.read(layout.activity)).find(
            (entry) => entry.taskId === taskId && entry.attempt === attempt,
          )
          if (worker === undefined) return null
          return {
            dir: worker.inbox,
            told: () => liveTold(project.index, taskId),
            read: (told) => inboxGuidance(project.files, worker.inbox, layout.task(taskId), attempt, told),
          }
        },
      })
      this.stores.set(project.project.id, store)
    }
    return store
  }

  followers(project: ProjectContext): Followers {
    let followers = this.followerSets.get(project.project.id)
    if (followers === undefined) {
      followers = new Followers(project.files, this.index(project), this.transcripts(project), this.options.follow)
      this.followerSets.set(project.project.id, followers)
    }
    return followers
  }
}
