/**
 * Review finding cli-and-reports-1: `ratchet doctor` reports the worker runner that `ratchet dsh setup`
 * generates (`local`: preset `dsh`, permissionMode `workspace-write`) as confined, although that runner
 * can read the state directory, the held-out checks included.
 *
 * DESIGN.md section 11: doctor "warns for every worker runner that is not confined to its working
 * directory (...), since such a runner can read the state directory". The warning exists for exactly
 * one reason: a runner that can read `.ratchet/` can read `.ratchet/heldout/`, which section 2 says is
 * "never present in any worker directory or prompt" and section 7.4 keeps from the worker.
 *
 * The verified DSH notes say DSH's `workspace-write` (and `read-only`) sandbox fences writes only:
 * the Seatbelt profile is `(allow default) (deny file-write*)` plus the writable roots
 * (docs/dsh-api/sandbox.md lines 24-28 and 44-46: "Everything is readable"; "the confined shell can
 * read any file the user can read"). On top of that the generated overlay loads ratchet-gate, whose
 * stop gate runs the task's check (which executes the worker's own code) with a plain
 * `child_process.spawn` outside the sandbox (ratchet-gate/lib.js runCheck; README "Limits").
 *
 * src/doctor.mjs `confinementChecks` nevertheless returns `pass` for any dsh worker whose
 * permissionMode is in `DSH_SANDBOXED = ['workspace-write', 'read-only']`, with the detail
 * "runs in the DSH workspace-write sandbox".
 *
 * Test 1 builds the runner exactly as `ratchet dsh setup` writes it (setupDsh with the real
 * ratchet-gate entry module) and expects doctor to warn. It fails on the current code.
 * Test 2 is evidence for the premise (passes today, independent of any fix): under the Seatbelt
 * profile DSH applies to a workspace-write worker's shell, a file under `.ratchet/heldout/` is readable
 * from the worker's directory, while writing it is denied.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { initConfig, loadConfig } from '../../src/config.mjs'
import { createContext } from '../../src/context.mjs'
import { doctorText, runDoctor } from '../../src/doctor.mjs'
import { DSH_RUNNER_NAME, gatePluginFile, setupDsh } from '../../src/dshsetup.mjs'
import { cleanEnv, cleanup, makeProject } from '../helpers/unit-project.mjs'

const dirs = []
after(() => {
  cleanup()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tmp(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

const PROFILE = [
  '- id: llm-pi-ai',
  '  config:',
  '    providers:',
  '      local-route:',
  '        api: openai-completions',
  '        baseURL: http://127.0.0.1:18080/v1',
  '        apiKeyEnv: LOCAL_ROUTE_KEY',
  '        models:',
  '          - id: local-model',
  '- id: agent-default-model',
  '  config:',
  '    provider: local-route',
  '    model: local-model',
  '',
].join('\n')

/** A project after `ratchet init` + `ratchet dsh setup`, with `roles.worker: ["local"]` as the human sets it. */
async function projectWithGeneratedLocalRunner() {
  const home = tmp('ratchet review dsh home ')
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(home, 'profiles', 'desktop', 'cordis.patch.yml'), PROFILE)

  const made = await makeProject()
  const raw = { ...initConfig(), worktreeRoot: made.ctx.workRoot, project: { protected: ['test/**'], regression: { cmd: 'true', timeoutSec: 30, format: 'exit', passCountRegex: '' } }, monitor: { killGraceSeconds: 1 } }
  made.ctx.integrity.writeJson(made.ctx.paths.config(), raw)
  const setupCtx = createContext({ repo: made.repo, stateDir: made.ctx.stateDir, config: raw, env: cleanEnv({ DSH_HOME: home }), log: () => {} })

  const pluginFile = gatePluginFile()
  assert.ok(existsSync(pluginFile), `the real ratchet-gate entry module exists: ${pluginFile}`)
  const result = setupDsh(setupCtx, { pluginFile })
  assert.equal(result.runner, DSH_RUNNER_NAME)

  // The human puts the generated runner on the worker ladder (dshsetup leaves roles alone).
  const written = JSON.parse(readFileSync(made.ctx.paths.config(), 'utf8'))
  const config = { ...written, roles: { ...written.roles, worker: [DSH_RUNNER_NAME] } }
  made.ctx.integrity.writeJson(made.ctx.paths.config(), config)
  const ctx = createContext({ repo: made.repo, stateDir: made.ctx.stateDir, config: loadConfig(made.ctx.paths.config()), env: cleanEnv({ DSH_HOME: home }), log: () => {} })
  return { made, ctx, overlay: result.overlay }
}

test('doctor warns that the generated dsh worker runner "local" can read the state directory (DESIGN.md 11)', async () => {
  const { ctx, overlay } = await projectWithGeneratedLocalRunner()
  const runner = ctx.config.runners[DSH_RUNNER_NAME]
  // Preconditions: this is the runner `ratchet dsh setup` writes, with its default sandbox mode.
  assert.equal(runner.preset, 'dsh')
  assert.equal(runner.permissionMode, 'workspace-write')
  assert.deepEqual(runner.patches, [overlay])
  assert.match(readFileSync(overlay, 'utf8'), /- id: ratchet-gate/, 'the overlay loads ratchet-gate, whose stop gate spawns checks unconfined')

  const report = await runDoctor(ctx, { commands: false })
  const check = report.checks.find((entry) => entry.id === `confinement ${DSH_RUNNER_NAME}`)
  assert.ok(check, doctorText(report))
  assert.equal(
    check.status,
    'warn',
    `doctor must not report "local" as confined: DSH's workspace-write sandbox does not fence reads (docs/dsh-api/sandbox.md 44-46), `
      + `and ratchet-gate runs the worker's code outside it. Got: ${check.status} ${check.id}: ${check.detail}`,
  )
  assert.match(check.detail, /state directory/, 'the warning says what is exposed')
})

test('evidence: under the Seatbelt profile DSH gives a workspace-write worker, .ratchet/heldout is readable (not writable)', async (t) => {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec')) {
    t.skip('needs macOS sandbox-exec')
    return
  }
  const { made } = await projectWithGeneratedLocalRunner()
  const ctx = made.ctx
  // A held-out verifier check as section 7.4 stores it.
  const heldoutDir = ctx.paths.heldoutCheckDir('T0003', 'V1')
  mkdirSync(heldoutDir, { recursive: true })
  const secret = join(heldoutDir, 'check-edge.mjs')
  writeFileSync(secret, '// HELDOUT-SECRET-7f3a: clamp(5,0,3) must be 3\n')

  // The worker's directory and I/O directory live under the work root (section 2), outside the state directory.
  const workDir = join(ctx.workRoot, 'w-T0003-a2')
  const ioDir = join(ctx.workRoot, 'io-T0003-a2')
  mkdirSync(workDir, { recursive: true })
  mkdirSync(ioDir, { recursive: true })
  // DSH also adds /private/tmp and the per-user temp dir as writable roots. This throwaway project lives in
  // the temp dir, so they are left out here: that only makes the profile stricter than DSH's.
  const roots = [realpathSync(workDir), realpathSync(ioDir)]
  const sbpl = (path) => JSON.stringify(path)
  // dsh-sandbox-local/src/profiles.ts:53-60 as quoted in docs/dsh-api/sandbox.md section 1.
  const profile = [
    '(version 1)', '(allow default)', '(deny file-write*)', `(allow file-write* (literal ${sbpl('/dev/null')}))`,
    `(allow file-write* ${roots.map((root) => `(subpath ${sbpl(root)})`).join(' ')})`,
  ].join(' ')
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '--', '/bin/sh', '-c', 'cat "$1"; echo tamper > "$1" 2>/dev/null && echo WROTE || echo WRITE-DENIED', 'sh', secret], {
    cwd: workDir,
    encoding: 'utf8',
  })
  if (/sandbox_apply/.test(probe.stderr)) {
    t.skip(`this process is already sandboxed: ${probe.stderr.trim()}`)
    return
  }
  assert.match(probe.stdout, /HELDOUT-SECRET-7f3a/, `a held-out check is readable from the worker's sandbox: ${probe.stdout} ${probe.stderr}`)
  assert.match(probe.stdout, /WRITE-DENIED/, 'writes outside the roots are fenced (the sandbox is real, it just does not fence reads)')
})
