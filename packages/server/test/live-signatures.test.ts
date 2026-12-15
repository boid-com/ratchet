import { expect, it } from 'vitest'
import { StateSignatures } from '../src/live/signatures.ts'
import { stateLayout } from '../src/ratchet/paths.ts'

it('lists each directory once per pass and preserves known tasks through read failures', async () => {
  const layout = stateLayout('/example')
  const file = `${layout.tasksDir}/one.json`
  const counts = new Map<string, number>()
  let denied = false
  let revision = 1
  let names = ['one.json']
  const signatures = new StateSignatures(
    {
      async list(path) {
        counts.set(path, (counts.get(path) ?? 0) + 1)
        if (path !== layout.tasksDir) return []
        if (denied) throw Object.assign(Error('temporarily unreadable'), { code: 'EACCES' })
        return names
      },
      async stat(path) {
        return path === file ? { size: 30, ino: 1, mtimeMs: revision, isFile: true, isDirectory: false } : null
      },
    },
    layout,
  )
  await signatures.changed()
  expect(Math.max(...counts.values())).toBe(1)
  expect(await signatures.changed()).toEqual(new Set())
  revision++
  denied = true
  expect(await signatures.changed()).toEqual(new Set([file, layout.tasksDir]))
  denied = false
  expect(await signatures.changed()).toEqual(new Set([layout.tasksDir]))
  names = []
  expect(await signatures.changed()).toEqual(new Set([layout.tasksDir]))
  names = ['one.json']
  expect(await signatures.changed()).toEqual(new Set([file, layout.tasksDir]))
  revision++
  await signatures.changed(new Set([layout.config]))
  expect(await signatures.changed()).toEqual(new Set([file]))
})
