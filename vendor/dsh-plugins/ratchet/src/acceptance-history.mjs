/**
 * Resolve the exact accepted commits reachable from one fixed tip. The report,
 * housekeeping and closing invariant all need this same ancestry decision.
 */
import { TASK_REF_PREFIX } from './ledger.mjs'

/**
 * Ask Git for whole groups of refs rather than starting a process per task. A ref is
 * only an accelerator. Trust the commit hash from the acceptance record, regardless
 * of which task branch currently points at it.
 *
 * @param {object} ctx
 * @param {Iterable<string>} commits accepted commit IDs
 * @param {string | null} tip exact main, integration, or last-green commit
 * @returns {Promise<Set<string>>} the supplied commits proven reachable from tip
 */
export async function reachableAcceptances(ctx, commits, tip) {
  const found = new Set()
  const unresolved = new Set(commits)
  if (tip === null || unresolved.size === 0) return found

  if (unresolved.size > 1) {
    try {
      const included = await ctx.git.listRefs(TASK_REF_PREFIX, { merged: tip })
      for (const { sha } of included) if (unresolved.delete(sha)) found.add(sha)

      // A long review queue can have hundreds of branches still outside main.
      // Ask for negative proof too, but only when it saves individual lookups.
      if (unresolved.size > 1) {
        const excluded = await ctx.git.listRefs(TASK_REF_PREFIX, { unmerged: tip })
        for (const { sha } of excluded) unresolved.delete(sha)
      }
    } catch (error) {
      if (!(await ctx.git.objectExists(tip))) return new Set()
      throw error
    }
  }

  // Missing or moved refs, copied ledgers and single-task queries still use the
  // recorded SHA directly. A pruned object cannot prove coverage. Fail on other errors.
  for (const commit of unresolved) {
    try {
      if (await ctx.git.isAncestor(commit, tip)) found.add(commit)
    } catch (error) {
      if (!(await ctx.git.objectExists(tip))) return new Set()
      if (await ctx.git.objectExists(commit)) throw error
    }
  }
  return found
}
