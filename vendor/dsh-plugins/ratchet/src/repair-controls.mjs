/** A stale harness may pass after repair only if it still distinguishes pinned good/bad code. */
import { runSetup } from './gate.mjs'
import { runStep, stepReceipt } from './regression.mjs'

export async function verifyRepairControls(ctx, { task, fix, commit, contractCommit, signal = null }) {
  const controls = ctx.config.testFixes.controls?.[task.check.cmd]
  if (!controls) return { passed: false, reason: 'no pinned positive and negative controls' }
  const results = {}
  for (const [kind, ref] of Object.entries(controls)) {
    const base = await ctx.git.resolveCommit(ref)
    if (!base) return { passed: false, reason: `missing ${kind} control` }
    const take = []
    if (commit && fix.files.length) take.push({ from: commit, paths: fix.files })
    if (contractCommit && fix.contractFiles.length) take.push({ from: contractCommit, paths: fix.contractFiles })
    const candidate = await ctx.git.buildCommit({ base, parents: [], take, message: 'ratchet: harness repair control' })
    results[kind] = await ctx.git.withScratch({ commit: candidate.commit, dir: ctx.paths.scratch({ purpose: 'repair-control' }) }, async (cwd) => {
      const setup = await runSetup(ctx, { cwd, signal })
      if (!['pass', 'skipped'].includes(setup.state)) return { state: 'undetermined' }
      return stepReceipt(await runStep(ctx, { cmd: task.check.cmd, cwd, timeoutSec: task.check.timeoutSec, signal }))
    })
  }
  return { passed: results.good?.state === 'pass' && results.bad?.state === 'fail', controls, results }
}
