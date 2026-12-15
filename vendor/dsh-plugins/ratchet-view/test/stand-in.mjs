/**
 * A stand-in Ratchet UI server on loopback (port 0), answering the routes the Host half reads as the real one does
 * (`packages/server`): `/api/projects`, `/api/projects/p1/status` and `/api/projects/p1/journal?after=&limit=`.
 * With `token`, a login (`POST /api/login`) sets a cookie that every read then needs; with `readToken`, a read needs
 * `Authorization: Bearer <readToken>` instead. `state` is live: a test changes it between reads.
 */
import { createServer } from 'node:http'
import { after } from 'node:test'

const servers = []
after(() => {
  for (const server of servers) server.close()
})

/**
 * @param {{ token?: string | null, readToken?: string | null, tasks?: { status: string }[] }} [options]
 */
export async function standIn({ token = null, readToken = null, tasks = [{ status: 'accepted' }, { status: 'running' }, { status: 'ready' }] } = {}) {
  const state = {
    tasks,
    rev: 1,
    seq: 100,
    events: [],
    forYou: [],
    text: 'demo-lib: Working, 1 agent for 5 min.',
    progress: 'demo-lib: 1 of 3 tasks done.',
    run: {
      repo: '/tmp/demo-lib',
      halted: null,
      integration: 'abc1234',
      sealedIntegration: 'abc1234',
      capabilities: ['task.priority'],
      ratchet: { argv: ['node', '/r/bin/ratchet.mjs', '--repo', '/tmp/demo-lib'], line: 'node /r/bin/ratchet.mjs --repo /tmp/demo-lib' },
    },
    delayMs: 0,
    logins: 0,
    seen: [],
  }
  const server = createServer((request, response) => {
    state.seen.push({
      method: request.method,
      url: request.url,
      cookie: request.headers.cookie ?? null,
      authorization: request.headers.authorization ?? null,
    })
    const json = (status, body, headers = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers })
      response.end(JSON.stringify(body))
    }
    if (request.method === 'POST' && request.url === '/api/login') {
      let body = ''
      request.on('data', (chunk) => {
        body += chunk
      })
      request.on('end', () => {
        state.logins += 1
        if (JSON.parse(body).token !== token) return json(401, { error: { code: 'unauthorized' } })
        json(200, { authenticated: true }, { 'set-cookie': 'ratchet_ui=signed-session; HttpOnly; Path=/' })
      })
      return
    }
    if (readToken !== null && request.headers.authorization !== `Bearer ${readToken}`) return json(401, { error: { code: 'unauthorized' } })
    if (token !== null && request.headers.cookie !== 'ratchet_ui=signed-session') return json(401, { error: { code: 'unauthorized' } })
    const url = new URL(request.url, 'http://stand-in')
    if (url.pathname === '/api/projects') return json(200, { rev: 1, projects: [{ project: { id: 'p1', name: 'demo-lib' } }] })
    if (url.pathname === '/api/projects/p1/status') {
      const count = (...statuses) => state.tasks.filter((task) => statuses.includes(task.status)).length
      if (state.delayMs > 0) return setTimeout(() => json(200, { text: 'late', progress: 'late', counts: {} }), state.delayMs)
      return json(200, {
        rev: state.rev,
        seq: state.events.at(-1)?.seq ?? state.seq,
        project: { id: 'p1', name: 'demo-lib' },
        counts: { tasks: state.tasks.length, done: count('accepted', 'merged'), running: count('running'), questionsForYou: state.forYou.length },
        forYou: state.forYou,
        text: state.text,
        progress: state.progress,
        run: state.run,
      })
    }
    if (url.pathname === '/api/projects/p1/journal') {
      const after = Number(url.searchParams.get('after'))
      const limit = Number(url.searchParams.get('limit'))
      const events = state.events.filter((event) => event.seq > after).slice(0, limit)
      return json(200, { events, next: events.length === limit ? events.at(-1).seq : null, firstSeq: state.events[0]?.seq ?? null })
    }
    json(404, { error: { code: 'not_found' } })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  return { url: `http://127.0.0.1:${server.address().port}`, state }
}
