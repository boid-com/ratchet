#!/usr/bin/env node
/**
 * The address of a preview job (FLOW.md F9.2): a TCP forwarder on a fixed loopback port that sends each
 * new connection to the instance the job's `current.json` names, so the owner's address stays the same
 * while builds come and go. HTTP and WebSockets pass alike; a connection keeps the instance it opened on.
 *
 * The runner that starts it records its pid and start time; it writes nothing itself.
 *
 *   job-forward.mjs <port> <current.json>
 */
import { readFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'

const [port, currentFile] = process.argv.slice(2)

function target() {
  try {
    const { port: to } = JSON.parse(readFileSync(currentFile, 'utf8'))
    return Number.isInteger(to) ? to : null
  } catch {
    return null
  }
}

const server = createServer((socket) => {
  const to = target()
  if (to === null) {
    socket.destroy()
    return
  }
  const upstream = connect(to, '127.0.0.1')
  const close = () => {
    socket.destroy()
    upstream.destroy()
  }
  socket.on('error', close)
  upstream.on('error', close)
  socket.on('close', close)
  upstream.on('close', close)
  socket.pipe(upstream)
  upstream.pipe(socket)
})

process.on('SIGHUP', () => {})
server.listen(Number(port), '127.0.0.1')
