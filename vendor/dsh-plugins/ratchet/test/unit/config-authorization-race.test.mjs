import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { main } from '../../src/cli.mjs'
import { cleanup, makeProject } from '../helpers/unit-project.mjs'

after(cleanup)

for (const variant of ['set', 'file', 'preset']) {
  test(`concurrent config activation cannot be overwritten by config ${variant}`, async () => {
    const project = await makeProject()
    const initial = structuredClone(project.ctx.config)
    project.ctx.integrity.writeJson(project.ctx.paths.config(), initial)
    const activated = structuredClone(initial)
    activated.project.regression.migration = { cmd: 'node test/discovery.cjs', timeoutSec: 20, baseline: project.head }
    const file = join(project.root, 'old-config.json')
    writeFileSync(file, JSON.stringify(initial))

    let injected = false
    const original = project.ctx.integrity
    const integrity = { ...original, update(path, fn) {
      if (!injected && path === project.ctx.paths.config()) {
        injected = true
        original.writeJson(path, activated)
      }
      return original.update(path, fn)
    } }
    const ctx = { ...project.ctx, integrity }
    const args = variant === 'set' ? ['config', 'set', 'project.regression.migration', 'null']
      : variant === 'file' ? ['config', 'set', '--file', file]
        : ['config', 'preset', 'unattended']
    let output = ''
    let errors = ''
    const code = await main(args, { cwd: project.repo, env: { ...project.ctx.env, RATCHET_ROLE: 'worker' },
      stdout: { write: (text) => { output += text } }, stderr: { write: (text) => { errors += text } },
      cycle: { ctx, signal: null, waitedMs: 1 } })
    assert.equal(injected, true, output + errors)
    assert.notEqual(code, 0, output + errors)
    assert.match(errors, /changed while this command was being authorized/)
    assert.deepEqual(JSON.parse(readFileSync(project.ctx.paths.config(), 'utf8')).project.regression.migration, activated.project.regression.migration)
  })
}

test('configuration paths are limited to project-owned keys', async () => {
  const project = await makeProject()
  const { ctx } = project
  ctx.integrity.writeJson(ctx.paths.config(), ctx.config)
  const before = readFileSync(ctx.paths.config(), 'utf8')
  let stderr = ''
  const code = await main(['config', 'set', 'env.__proto__', 'value'], {
    cwd: project.repo, env: ctx.env, stdout: { write() {} }, stderr: { write(text) { stderr += text } },
  })
  assert.equal(code, 3)
  assert.match(stderr, /config set expects a key of the configuration/)
  assert.equal(readFileSync(ctx.paths.config(), 'utf8'), before)
})
