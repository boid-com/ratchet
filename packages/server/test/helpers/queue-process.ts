/**
 * A command queue in a process of its own, so a test can kill it the way a server dies (SIGKILL) and
 * check that a restarted queue loses nothing and runs nothing twice (ACT-3).
 *
 * usage: node queue-process.ts <database> <project JSON> <data dir> <request JSON>
 * Prints `WAITING <command id>` once the command waits for the supervisor lock, then idles until killed.
 */
import { DatabaseSync } from 'node:sqlite'
import { CommandsService } from '../../src/commands/service.ts'
import { createRatchetCli, type RatchetProject, vendoredEntry } from '../../src/ratchet/cli.ts'

const [database, projectJson, dataDir, requestJson] = process.argv.slice(2)
if (!database || !projectJson || !dataDir || !requestJson)
  throw new Error('usage: queue-process.ts <db> <project> <dir> <request>')
const project = JSON.parse(projectJson) as RatchetProject
const cli = createRatchetCli({ entry: vendoredEntry() })
const service = new CommandsService({
  db: new DatabaseSync(database),
  projects: (id) => (id === project.id ? project : null),
  cli: () => cli,
  dataDir,
  lockWaitSeconds: 600,
})
let announced = false
service.onChange((command) => {
  if (command.state !== 'waiting-lock' || announced) return
  announced = true
  process.stdout.write(`WAITING ${command.id}\n`)
})
await service.issue(project.id, JSON.parse(requestJson), { actor: 'ui:owner' })
setInterval(() => {}, 60_000)
