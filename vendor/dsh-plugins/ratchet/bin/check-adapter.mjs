#!/usr/bin/env node
/** Usage: node check-adapter.mjs /protected/spec.json. No shell pipeline; full status retained. */
import { readFileSync, lstatSync, createReadStream } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { runArgv } from '../src/exec.mjs'
import { createHash } from 'node:crypto'
import { EVENT_PREFIX, artifactDigest, relativeArtifact } from '../src/evidence.mjs'
import { assessJourney, PLAYABLE_SLICE } from '../src/journey.mjs'
const specFile = resolve(process.argv[2] ?? '')
if (process.argv.includes('--help')) {
  console.log('check-adapter.mjs SPEC.json: {argv, timeoutSec, mode:"godot-tests"|"journey", steps?, artifacts?, context?}. Protect spec and adapter code. Emits v1 evidence using RATCHET_CHECK_RUN_ID. Journey input: RATCHET_OBSERVATION JSON lines.')
} else {
  const spec = JSON.parse(readFileSync(specFile, 'utf8'))
  if (!['godot-tests', 'journey'].includes(spec.mode)) throw new Error('unknown adapter mode')
  const runId = process.env.RATCHET_CHECK_RUN_ID
  if (!runId) throw new Error('run this adapter through a configured Ratchet check')
  const cwd = process.cwd()
  const emit = (event) => console.log(EVENT_PREFIX + JSON.stringify({ version: 1, runId, ...event }))
  let buildProof = null
  if (spec.build) {
    if (!relativeArtifact(spec.build) || !Array.isArray(spec.buildArgv) || !spec.buildArgv.length) throw new Error('a packaged check requires a relative build path and managed buildArgv')
    const startedAt = Date.now()
    const built = await runArgv({ argv: spec.buildArgv, cwd, timeoutSec: spec.timeoutSec, maxCaptureBytes: 8 * 1024 * 1024, env: process.env })
    console.log(built.stdout + '\n' + built.stderr)
    if (built.state !== 'pass') throw new Error('packaging did not complete successfully')
    let path = cwd
    for (const part of spec.build.split('/')) { path = resolve(path, part); if (lstatSync(path).isSymbolicLink()) throw new Error('packaged check cannot follow build symlinks') }
    const before = lstatSync(path)
    if (!before.isFile() || before.size === 0 || before.size > 1024 * 1024 * 1024 || before.mtimeMs < startedAt) throw new Error('build output is stale, empty or oversized')
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(path)) digest.update(chunk)
    const after = lstatSync(path)
    if (before.mtimeMs !== after.mtimeMs || before.size !== after.size) throw new Error('build changed while hashing')
    buildProof = { sha256: digest.digest('hex'), sourceTree: process.env.RATCHET_SOURCE_TREE ?? 'unknown', bytes: after.size }
  }
  const result = await runArgv({ argv: spec.argv, cwd, timeoutSec: spec.timeoutSec, maxCaptureBytes: 8 * 1024 * 1024, env: { ...process.env, RATCHET_ADAPTER_SPEC_DIR: dirname(specFile) } })
  const output = result.stdout + '\n' + result.stderr
  // Retain raw diagnostics for the outer collector; no grep/tail to turn an error into success.
  console.log(output)
  let passed = result.state === 'pass' && !/SCRIPT ERROR|SHADER ERROR|ERROR: Failed to load script/.test(output)
  const context = { ...spec.context, platform: process.platform, renderer: 'unknown', sourceTree: process.env.RATCHET_SOURCE_TREE ?? 'unknown' }
  if (buildProof) { context.buildSha256 = buildProof.sha256; context.buildSourceTree = buildProof.sourceTree }
  const renderer = output.match(/(?:OpenGL|Vulkan).*?(?:radeonsi|NVIDIA|Apple|llvmpipe|Dummy).*$/mi)?.[0]
  if (renderer) context.renderer = /Dummy/i.test(renderer) ? 'dummy' : /llvmpipe/i.test(renderer) ? 'software' : 'hardware'
  context.rendererDetail = renderer ?? ''
  context.engineVersion = output.match(/Godot Engine v([^\s]+)/)?.[1] ?? 'unknown'
  emit({ type: 'context', values: context })
  if (spec.mode === 'godot-tests') {
    let count = 0
    for (const match of output.matchAll(/^\s*ok\s+(\S+)\s+(\d+) checks\s*$/gm)) {
      count++
      const status = Number(match[2]) > 0 ? 'pass' : 'skip'
      emit({ type: 'assertion', id: match[1], status })
    }
    passed &&= count > 0 && /SUMMARY \d+\/\d+ passed, 0 failed/.test(output)
  } else {
    const observations = []
    for (const line of output.split('\n')) if (line.startsWith('RATCHET_OBSERVATION ')) {
      try { observations.push(JSON.parse(line.slice('RATCHET_OBSERVATION '.length))) } catch { passed = false }
    }
    const proof = assessJourney({ steps: spec.steps ?? PLAYABLE_SLICE, observations })
    passed &&= proof.passed
    for (const assertion of proof.assertions) emit({ type: 'assertion', ...assertion })
  }
  for (const path of spec.artifacts ?? []) {
    try { emit({ type: 'artifact', ...artifactDigest(cwd, path) }) } catch { passed = false }
  }
  emit({ type: 'complete', status: passed ? 'pass' : 'fail' })
  process.exitCode = passed ? 0 : result.timedOut ? 124 : 1
}
