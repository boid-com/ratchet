import { describe, expect, it } from 'vitest'
import { useSandboxes } from '../vitest.ts'

const sandbox = useSandboxes()
describe('Basket walkthrough', () => {
  it('starts with three unsolved checks and accepts all three scripted changes', async () => {
    const s = await sandbox({ template: 'basket', agents: 'scripted' })
    for (const id of ['empty', 'quantities', 'checkout']) {
      const added = await s.addTask(id)
      expect(added.status).toBe('ready')
      await s.tickToEnd()
      expect(s.task(id).status).toBe('accepted')
    }
    expect(s.tasks().length).toBe(3)
  })
})
