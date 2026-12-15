#!/usr/bin/env node
/**
 * `npm run dev`: the API/WebSocket server (restarting on change) and the Vite dev server together.
 * Open http://127.0.0.1:5173/ ; Vite proxies /api and /ws to the server on 8780.
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const children = [
  spawn(process.execPath, ['--watch', 'packages/server/src/main.ts'], { cwd: root, stdio: 'inherit' }),
  spawn('npm', ['run', 'dev', '-w', '@ratchet-ui/web'], { cwd: root, stdio: 'inherit' }),
]

let stopping = false
function stop(code) {
  if (stopping) return
  stopping = true
  for (const child of children) child.kill('SIGTERM')
  process.exitCode = code
}

for (const child of children) child.once('exit', (code) => stop(code ?? 1))
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop(0))
