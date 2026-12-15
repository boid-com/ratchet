import assert from 'node:assert/strict'
import { test } from 'node:test'
import { suitePending } from '../../src/batch.mjs'

const config = { project: { regression: { schedule: 'batched', cmd: 'run' } } }
const finished = (id, commit, status = 'accepted') => ({ id, status, accepted: { commit } })
const records = (tasks, green = 'green') => ({ tasks, state: { batch: { green } } })

test('one merged-ref query covers many tasks by their accepted commits', async () => {
  const tasks = Array.from({ length: 250 }, (_, i) => finished('T' + i, 'sha' + i, i % 2 ? 'accepted' : 'merged'))
  let queries = 0
  const git = {
    async listRefs(prefix, { merged }) {
      queries += 1
      assert.equal(prefix, 'refs/heads/ratchet/task/')
      assert.equal(merged, 'green')
      return tasks.map((task) => ({ ref: prefix + task.id, sha: task.accepted.commit }))
    },
    isAncestor() { assert.fail('covered commits need no individual Git process') },
  }
  assert.deepEqual(await suitePending({ config, git }, records(tasks)), new Set())
  assert.equal(queries, 1)
})

test('a moved or absent task ref falls back to the recorded acceptance, once per distinct commit', async () => {
  const asked = []
  const git = {
    async listRefs(prefix) { return [{ ref: prefix + 'T1', sha: 'different' }] },
    async isAncestor(commit, green) {
      assert.equal(green, 'green')
      asked.push(commit)
      return commit === 'covered'
    },
  }
  const tasks = [finished('T1', 'pending'), finished('T2', 'covered'), finished('T3', 'pending'), finished('T4', 'skip', 'rejected')]
  assert.deepEqual([...(await suitePending({ config, git }, records(tasks)))], ['T1', 'T3'])
  assert.deepEqual(asked, ['pending', 'covered'])
})

test('a missing green tip or accepted commit is pending, unrelated Git errors still surface', async () => {
  const fail = Error('cannot read history')
  const tasks = [finished('one', 'A'), finished('two', 'B')]
  const git = {
    async listRefs() { throw fail },
    async objectExists(sha) { return sha !== 'green' },
    async isAncestor() { throw fail },
  }
  assert.deepEqual([...(await suitePending({ config, git }, records(tasks)))], ['one', 'two'])
  git.objectExists = async () => true
  await assert.rejects(suitePending({ config, git }, records(tasks)), fail)
  git.listRefs = async () => []
  git.objectExists = async (sha) => sha !== 'A'
  assert.deepEqual([...(await suitePending({ config, git }, records(tasks.slice(0, 1))))], ['one'])
  await assert.rejects(suitePending({ config, git }, records(tasks.slice(1))), fail)
  assert.deepEqual([...(await suitePending({ config, git: {} }, records(tasks, null)))], ['one', 'two'])
})

test('a mixed queue needs at most two ref walks when all accepted commits have refs', async () => {
  const tasks = Array.from({ length: 200 }, (_, i) => finished('T' + i, 'sha' + i))
  const filters = []
  const git = {
    async listRefs(prefix, filter) {
      filters.push(filter)
      return tasks.filter((task, i) => filter.merged ? i < 50 : i >= 50)
        .map((task) => ({ ref: prefix + task.id, sha: task.accepted.commit }))
    },
    isAncestor() { assert.fail('Git already reported whether every commit was included') },
  }
  assert.deepEqual([...(await suitePending({ config, git }, records(tasks)))], tasks.slice(50).map((task) => task.id))
  assert.deepEqual(filters, [{ merged: 'green' }, { unmerged: 'green' }])
})
