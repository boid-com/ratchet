/**
 * Links into the website (stage 1b, the owner's decision of 21 November): the setting takes the website's address
 * only; the status, each notice and each guard refusal end with one link to the page that shows the matter, a
 * markdown link where a model reads it first and the bare address where every client draws plain text; nothing
 * secret is ever in a link; without the setting there is none. That the pages exist in the website is
 * `packages/web/test/ratchet-view-links.test.ts`.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { checkOperatorCall } from '../guard.js'
import { createBridge, readConfig } from '../lib.js'
import { linkLine, websiteOrigin } from '../links.js'
import { statusCommand, statusTools } from '../status.js'
import { composeNotice, journalCandidate, questionCandidate } from '../wakeups.js'
import { standIn } from './stand-in.mjs'

const SITE = 'https://runner.example.net:8780'

describe('the websiteUrl setting', () => {
  test('takes an http or https origin; empty means no links; anything that could carry a secret is refused', () => {
    assert.deepEqual(websiteOrigin(''), { origin: null, problem: null })
    assert.deepEqual(websiteOrigin(undefined), { origin: null, problem: null })
    assert.equal(websiteOrigin(`${SITE}/`).origin, SITE)
    assert.equal(websiteOrigin('http://192.0.2.123:8780').origin, 'http://192.0.2.123:8780')
    for (const value of [
      'https://owner:secret@site.example',
      'https://site.example/?token=abc',
      'https://site.example/#token',
      'https://site.example/ratchet',
      'ftp://site.example',
      'not a url',
    ]) {
      const { origin, problem } = websiteOrigin(value)
      assert.equal(origin, null, value)
      assert.match(problem, /no links are written/, value)
    }
    assert.deepEqual(readConfig({ websiteUrl: 'https://site.example/?token=abc' }).notes, [
      'websiteUrl must be the website’s address only (as https://host:port); no links are written',
    ])
    assert.equal(readConfig({ websiteUrl: SITE }).website, SITE)
  })

  test('a link line: markdown or plain; the task or question it names; the project list when no project is known', () => {
    assert.equal(linkLine(null, 'now', 'p1', { form: 'plain' }), null)
    assert.equal(linkLine(SITE, 'now', 'p1', { form: 'markdown' }), `Open [the Now page](${SITE}/p/p1/now) in the Ratchet UI.`)
    assert.equal(linkLine(SITE, 'task', 'p 1', { form: 'plain', id: 'T0132' }), `Open the task in the Ratchet UI: ${SITE}/p/p%201/tasks/T0132`)
    assert.equal(linkLine(SITE, 'question', 'p1', { form: 'plain', id: 'E0077' }), `Open the question in the Ratchet UI: ${SITE}/p/p1/now#question-E0077`)
    assert.equal(linkLine(SITE, 'settings', null, { form: 'plain' }), `Open the project list in the Ratchet UI: ${SITE}/`)
  })
})

describe('the status leads to the website', () => {
  test('the tools end with a markdown link (status: Now, progress: Work), the command with the bare address; none without the setting', async () => {
    const { url, state } = await standIn({ readToken: 'read-token-1' })
    const config = readConfig({ uiUrl: url, readToken: 'read-token-1', token: 'login-token-1', websiteUrl: SITE })
    const bridge = createBridge(config)
    const [status, progress] = statusTools(bridge, config)
    assert.equal(await status.execute({}), `${state.text}\nOpen [the Now page](${SITE}/p/p1/now) in the Ratchet UI.`)
    assert.equal(await progress.execute({}), `${state.progress}\nOpen [the Work page](${SITE}/p/p1/work) in the Ratchet UI.`)
    const command = await statusCommand(bridge, config).handler({ rawInput: '' })
    assert.equal(command.text, `${state.text}\nOpen the Now page in the Ratchet UI: ${SITE}/p/p1/now`)
    for (const text of [await status.execute({}), command.text]) {
      assert.ok(!text.includes('read-token-1') && !text.includes('login-token-1'), 'no token in a link')
    }
    const plain = readConfig({ uiUrl: url, readToken: 'read-token-1' })
    assert.equal(await statusTools(createBridge(plain), plain)[0].execute({}), state.text)
  })
})

describe('a wake-up leads to the page that shows it', () => {
  const project = { id: 'p1', name: 'platformer' }
  const stop = journalCandidate({ seq: 5766, type: 'halt', reason: 'integrity: state.json' }, Date.now())
  const question = questionCandidate({ id: 'E0077', kind: 'task-blocked', summary: 'A task needs your decision.' })

  test('one question: the question; a stop, a stall or several things: the Now page; no website: no link', () => {
    assert.equal(
      composeNotice({ candidates: [question], dropped: 0 }, project, SITE).text.split('\n').at(-1),
      `Open the question in the Ratchet UI: ${SITE}/p/p1/now#question-E0077`,
    )
    assert.equal(composeNotice({ candidates: [stop], dropped: 0 }, project, SITE).text.split('\n').at(-1), `Open the Now page in the Ratchet UI: ${SITE}/p/p1/now`)
    assert.equal(composeNotice({ candidates: [question, stop], dropped: 0 }, project, SITE).text.split('\n').at(-1), `Open the Now page in the Ratchet UI: ${SITE}/p/p1/now`)
    assert.doesNotMatch(composeNotice({ candidates: [stop], dropped: 0 }, project, null).text, /Ratchet UI:/)
  })
})

describe('a guard refusal leads to the page that shows the matter', () => {
  const link = (page, id) => linkLine(SITE, page, 'p1', { form: 'markdown', id })
  const refused = (name, args) => checkOperatorCall(name, args, { link }).message.split('\n').at(-1)

  test('Settings, the task, the question, Steer, Review, Now', () => {
    assert.equal(refused('write', { file_path: '/r/.ratchet/config.json' }), `Open [the Settings page](${SITE}/p/p1/settings) in the Ratchet UI.`)
    assert.equal(refused('edit', { file_path: '.ratchet/tasks/T0132.json' }), `Open [the task](${SITE}/p/p1/tasks/T0132) in the Ratchet UI.`)
    assert.equal(refused('write', { file_path: '.ratchet/escalations/E0076.json' }), `Open [the question](${SITE}/p/p1/now#question-E0076) in the Ratchet UI.`)
    assert.equal(refused('write', { file_path: '.ratchet/DECISIONS.md' }), `Open [the Steer page](${SITE}/p/p1/steer) in the Ratchet UI.`)
    assert.equal(refused('bash', { command: 'git branch -f ratchet/integration HEAD' }), `Open [the Review page](${SITE}/p/p1/review) in the Ratchet UI.`)
    assert.equal(refused('bash', { command: 'rm .ratchet/HALT' }), `Open [the Now page](${SITE}/p/p1/now) in the Ratchet UI.`)
  })

  test('without a website the refusal is as before, and a read is still let through', () => {
    const message = checkOperatorCall('write', { file_path: '.ratchet/config.json' }).message
    assert.doesNotMatch(message, /in the Ratchet UI[.:]/)
    assert.equal(checkOperatorCall('bash', { command: 'cat .ratchet/state.json' }, { link }).allow, true)
  })
})
