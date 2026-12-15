/**
 * A sandbox's processes are found by its root as a whole path (lane I, FU2). The always-on demo's sandbox is
 * `…/sandboxes/demo`; a gate's demo tests make `…/sandboxes/demo-test-…` beside it. Matched as text, every
 * restart of the demo killed the test sandboxes' cycles and agents that ran at that moment (a gate failed
 * that way at 16:16 on 19 Nov), and disposing one sandbox could kill a sibling whose name began the same.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { killStragglers } from '../index.ts'
import { namesPath, pidsNaming } from '../isolation.ts'

const children: ChildProcess[] = []
const dirs: string[] = []
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A process whose command line names `path`, the way a sandbox's Ratchet and agents name their sandbox. */
async function naming(path: string): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)', '--', '--repo', path], {
    stdio: 'ignore',
  })
  children.push(child)
  await new Promise((settle) => child.once('spawn', settle))
  return child.pid as number
}

describe("a sandbox's processes, by its root as a whole path", () => {
  it('names the path itself and what is under it, never a sibling whose name begins the same', () => {
    const root = '/home/u/.cache/ratchet-ui/sandboxes/demo'
    expect(namesPath(`node\0agent.ts\0--plan\0${root}/agents/plan.json\0`, root)).toBe(true)
    expect(namesPath(`ratchet\0tick\0--repo\0${root}\0`, root)).toBe(true)
    expect(namesPath(`ratchet\0--repo=${root}`, root)).toBe(true)
    expect(namesPath(`ratchet\0--repo\0${root}-test-123-abc/repo\0`, root)).toBe(false)
    expect(namesPath(`ratchet\0--repo\0${root}-real/repo\0`, root)).toBe(false)
    expect(namesPath(`ratchet\0--repo\0${root}2/repo\0`, root)).toBe(false)
    expect(namesPath(`ratchet\0--repo\0${root}.old/repo\0`, root)).toBe(false)
    expect(namesPath('a+b(c)', 'a+b(c)')).toBe(true)
  })

  it("finds and kills only the sandbox's own processes, not a sibling's", async () => {
    const parent = mkdtempSync(join(tmpdir(), 'ratchet-ui-processes-'))
    dirs.push(parent)
    const demo = join(parent, 'demo')
    const sibling = join(parent, 'demo-test-1')
    mkdirSync(demo)
    mkdirSync(sibling)
    const own = await naming(join(demo, 'repo'))
    const other = await naming(join(sibling, 'repo'))
    expect(pidsNaming(demo)).toEqual([own])
    expect(pidsNaming(sibling)).toEqual([other])
    expect(killStragglers(demo)).toEqual([own])
    expect(pidsNaming(sibling)).toEqual([other])
  })
})
