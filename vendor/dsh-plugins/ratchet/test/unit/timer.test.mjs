import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { exitCodeFor } from '../../src/errors.mjs'
import { DEFAULT_TIMER_INTERVAL_SEC, cliScript, installTimer, timerPlan, timerSlug, timerText, uninstallTimer } from '../../src/timer.mjs'

const dirs = []
after(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ratchet timer ')))
  dirs.push(dir)
  return dir
}

const REPO = '/Users/someone/My Projects/the repo'
const STATE = `${REPO}/.ratchet`
const NODE = '/opt/node dir/bin/node'
const SCRIPT = '/opt/ratchet/bin/ratchet.mjs'
const PATH = '/opt/tools & more/bin:/usr/bin:/bin'

function plan(over = {}) {
  return timerPlan({ repo: REPO, stateDir: STATE, node: NODE, script: SCRIPT, uid: 501, env: { HOME: '/Users/someone', PATH }, platform: 'darwin', ...over })
}

/** An `exec` that records the commands and answers from a table. */
function recorder(answers = {}) {
  const calls = []
  const exec = async (argv) => {
    calls.push(argv.join(' '))
    const hit = Object.entries(answers).find(([needle]) => argv.join(' ').includes(needle))
    return hit ? hit[1] : { state: 'pass', detail: '', stderr: '' }
  }
  return { calls, exec }
}

describe('timer: the plan (section 11)', () => {
  test('macOS: a launchd agent that runs tick with the absolute node path, this project and the caller\'s PATH', () => {
    const p = plan()
    assert.equal(p.kind, 'launchd')
    assert.equal(p.intervalSec, DEFAULT_TIMER_INTERVAL_SEC)
    assert.deepEqual(p.command, [NODE, SCRIPT, 'tick', '--repo', REPO, '--state', STATE])
    assert.equal(p.files.length, 1)
    const [file] = p.files
    assert.equal(file.path, `/Users/someone/Library/LaunchAgents/${p.name}.plist`)
    assert.match(p.name, /^local\.ratchet\.tick\.the-repo-[0-9a-f]{8}$/)
    const xml = file.content
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'))
    assert.ok(xml.includes(`<string>${p.name}</string>`))
    for (const arg of [NODE, SCRIPT, 'tick', '--repo', REPO, '--state', STATE]) assert.ok(xml.includes(`<string>${arg}</string>`), `the plist has the argument ${arg}`)
    assert.ok(xml.includes('<key>PATH</key>\n    <string>/opt/tools &amp; more/bin:/usr/bin:/bin</string>'), 'PATH is carried, escaped for XML')
    assert.ok(xml.includes(`<key>StartInterval</key>\n  <integer>${DEFAULT_TIMER_INTERVAL_SEC}</integer>`))
    assert.ok(xml.includes(`<key>WorkingDirectory</key>\n  <string>${REPO}</string>`))
    assert.ok(xml.includes(`<string>${STATE}/timer.log</string>`))
    assert.deepEqual(p.install.map((step) => step.argv), [
      ['launchctl', 'bootout', `gui/501/${p.name}`],
      ['launchctl', 'bootstrap', 'gui/501', file.path],
    ])
    assert.deepEqual(p.install.map((step) => step.optional), [true, false])
    assert.deepEqual(p.uninstall.map((step) => step.argv), [['launchctl', 'bootout', `gui/501/${p.name}`]])
  })

  test('macOS: XML special characters in paths are escaped', () => {
    const p = plan({ repo: '/tmp/a<b>&c', stateDir: '/tmp/a<b>&c/.ratchet' })
    assert.ok(p.files[0].content.includes('<string>/tmp/a&lt;b&gt;&amp;c</string>'))
    assert.ok(!p.files[0].content.includes('a<b>'))
  })

  test('Linux: a systemd user service and timer, quoted for systemd', () => {
    const p = plan({ platform: 'linux', repo: '/home/u/my repo 100%', stateDir: '/home/u/my repo 100%/.ratchet', env: { HOME: '/home/u', PATH: '/opt/a "b"/bin:/usr/bin:$HOME/bin' }, intervalSec: 90 })
    assert.equal(p.kind, 'systemd')
    assert.match(p.name, /^ratchet-tick-my-repo-100-[0-9a-f]{8}$/)
    assert.deepEqual(p.files.map((file) => file.path), [`/home/u/.config/systemd/user/${p.name}.service`, `/home/u/.config/systemd/user/${p.name}.timer`])
    const [service, timer] = p.files.map((file) => file.content)
    assert.ok(service.includes('Type=oneshot'))
    assert.ok(service.includes(`ExecStart="${NODE}" "${SCRIPT}" "tick" "--repo" "/home/u/my repo 100%%" "--state" "/home/u/my repo 100%%/.ratchet"`), service)
    assert.ok(service.includes('Environment="PATH=/opt/a \\"b\\"/bin:/usr/bin:$HOME/bin"'), 'PATH is carried; quotes are escaped and $ is left alone in Environment=')
    assert.ok(service.includes('WorkingDirectory=/home/u/my repo 100%%'))
    assert.ok(service.includes('SuccessExitStatus=2'), 'a halted or paused supervisor is not a failed unit')
    assert.ok(timer.includes('OnActiveSec=90s') && timer.includes('OnUnitInactiveSec=90s'))
    assert.ok(timer.includes(`Unit=${p.name}.service`))
    assert.ok(timer.includes('WantedBy=timers.target'))
    assert.deepEqual(p.install.map((step) => step.argv.join(' ')), ['systemctl --user daemon-reload', `systemctl --user enable --now ${p.name}.timer`])
    assert.deepEqual(p.uninstall.map((step) => step.argv.join(' ')), [`systemctl --user disable --now ${p.name}.timer`, 'systemctl --user daemon-reload'])
  })

  test('Linux: $ in an ExecStart argument is escaped, and XDG_CONFIG_HOME is honoured when absolute', () => {
    const p = plan({ platform: 'linux', repo: '/srv/$money', stateDir: '/srv/$money/.ratchet', env: { HOME: '/home/u', XDG_CONFIG_HOME: '/home/u/cfg', PATH: '/usr/bin' } })
    assert.ok(p.files[0].content.includes('"--repo" "/srv/$$money"'))
    assert.ok(p.files[0].path.startsWith('/home/u/cfg/systemd/user/'))
    const relative = plan({ platform: 'linux', env: { HOME: '/home/u', XDG_CONFIG_HOME: 'cfg', PATH: '/usr/bin' } })
    assert.ok(relative.files[0].path.startsWith('/home/u/.config/systemd/user/'))
  })

  test('the name is stable for a project and differs between projects and between state directories', () => {
    assert.equal(timerSlug(REPO, STATE), timerSlug(REPO, STATE))
    assert.notEqual(timerSlug(REPO, STATE), timerSlug(REPO, '/elsewhere/state'))
    assert.notEqual(timerSlug(REPO, STATE), timerSlug('/other/the repo', '/other/the repo/.ratchet'))
    assert.match(timerSlug('/', '/x'), /^project-[0-9a-f]{8}$/)
  })

  test('--interval sets the period; a fractional value is rounded for launchd', () => {
    assert.ok(plan({ intervalSec: 45 }).files[0].content.includes('<integer>45</integer>'))
    assert.ok(plan({ intervalSec: 1.4 }).files[0].content.includes('<integer>1</integer>'))
  })

  test('the defaults are the running node binary and this checkout\'s bin/ratchet.mjs', () => {
    const p = timerPlan({ repo: REPO, stateDir: STATE, env: { HOME: '/Users/someone', PATH }, platform: 'darwin' })
    assert.equal(p.command[0], process.execPath)
    assert.ok(isAbsolute(p.command[0]))
    assert.equal(p.command[1], cliScript())
    assert.ok(cliScript().endsWith(join('bin', 'ratchet.mjs')) && existsSync(cliScript()))
  })

  test('refusals: a bad interval, an unsupported platform, a path a unit cannot hold (all exit 3)', () => {
    for (const intervalSec of [0, -5, 0.5, Number.NaN, Infinity, '60']) {
      assert.throws(() => plan({ intervalSec }), (error) => error.code === 'E_USAGE_INTERVAL' && exitCodeFor(error) === 3, `interval ${intervalSec}`)
    }
    assert.throws(() => plan({ platform: 'win32' }), (error) => error.code === 'E_PRECONDITION_PLATFORM' && exitCodeFor(error) === 3)
    assert.throws(() => plan({ repo: '/tmp/a\nb' }), (error) => error.code === 'E_USAGE_TIMER_PATH' && exitCodeFor(error) === 3)
    assert.throws(() => plan({ env: { HOME: '/h', PATH: '/usr/bin\n/evil' } }), (error) => error.code === 'E_USAGE_TIMER_PATH')
  })
})

describe('timer: print (section 11)', () => {
  test('timerText shows every unit file with its path and the commands install would run, and installs nothing', () => {
    const home = tmp()
    const p = plan({ env: { HOME: home, PATH } })
    const text = timerText(p)
    assert.ok(text.includes(`# ${p.files[0].path}`))
    assert.ok(text.includes(NODE), 'the unit names the node binary')
    assert.ok(text.includes('/opt/tools &amp; more/bin'), "the unit carries the caller's PATH")
    assert.ok(text.includes('<string>tick</string>'))
    assert.ok(text.includes(`launchctl bootstrap gui/501 ${p.files[0].path}`))
    assert.ok(text.includes('Only PATH is carried into the timer'))
    assert.deepEqual(readdirSync(home), [], 'planning and printing write nothing')

    const linux = timerText(plan({ platform: 'linux', env: { HOME: home, PATH } }))
    assert.ok(linux.includes('.service') && linux.includes('.timer') && linux.includes('systemctl --user enable --now'))
    assert.deepEqual(readdirSync(home), [])
  })
})

describe('timer: install and uninstall', () => {
  test('install writes the unit file, then unloads any old unit and loads the new one', async () => {
    const home = tmp()
    const p = plan({ env: { HOME: home, PATH } })
    const { calls, exec } = recorder({ bootout: { state: 'fail', detail: 'exit code 3', stderr: 'Boot-out failed: 3: No such process' } })
    const done = await installTimer(p, { exec })
    assert.deepEqual(done.files, [p.files[0].path])
    assert.equal(readFileSync(p.files[0].path, 'utf8'), p.files[0].content)
    assert.deepEqual(calls, [`launchctl bootout gui/501/${p.name}`, `launchctl bootstrap gui/501 ${p.files[0].path}`])
    assert.deepEqual(done.commands.map((command) => command.state), ['fail', 'pass'], 'unloading a unit that was never loaded may fail')
  })

  test('install fails with exit 4 when the unit cannot be loaded, naming the command', async () => {
    const home = tmp()
    const p = plan({ env: { HOME: home, PATH } })
    const { exec } = recorder({ bootstrap: { state: 'fail', detail: 'exit code 5', stderr: 'Bootstrap failed: 5: Input/output error' } })
    await assert.rejects(installTimer(p, { exec }), (error) => {
      assert.equal(error.code, 'E_NO_TIMER')
      assert.equal(exitCodeFor(error), 4)
      assert.ok(error.message.includes('launchctl bootstrap') && error.message.includes('Input/output error'))
      return true
    })
    assert.ok(existsSync(p.files[0].path), 'the file stays, so uninstall can remove it')
  })

  test('an undetermined command (launchctl missing) is not a success', async () => {
    const p = plan({ env: { HOME: tmp(), PATH } })
    const { exec } = recorder({ bootstrap: { state: 'undetermined', detail: 'could not be started', stderr: '' } })
    await assert.rejects(installTimer(p, { exec }), (error) => error.code === 'E_NO_TIMER')
  })

  test('uninstall unloads the unit and removes its file; a timer that was never installed is not an error', async () => {
    const home = tmp()
    const p = plan({ env: { HOME: home, PATH } })
    const none = recorder({ bootout: { state: 'fail', detail: 'exit code 3', stderr: '' } })
    assert.deepEqual((await uninstallTimer(p, { exec: none.exec })).removed, [])

    await installTimer(p, { exec: recorder().exec })
    const { calls, exec } = recorder()
    const done = await uninstallTimer(p, { exec })
    assert.deepEqual(done.removed, [p.files[0].path])
    assert.equal(existsSync(p.files[0].path), false)
    assert.deepEqual(calls, [`launchctl bootout gui/501/${p.name}`])
  })

  test('systemd: install reloads and enables; uninstall disables before the files go and reloads after', async () => {
    const home = tmp()
    const p = plan({ platform: 'linux', env: { HOME: home, PATH } })
    const installing = recorder()
    await installTimer(p, { exec: installing.exec })
    for (const file of p.files) assert.equal(readFileSync(file.path, 'utf8'), file.content)
    assert.deepEqual(installing.calls, ['systemctl --user daemon-reload', `systemctl --user enable --now ${p.name}.timer`])

    const seen = []
    const exec = async (argv) => {
      seen.push({ command: argv.join(' '), filesPresent: p.files.filter((file) => existsSync(file.path)).length })
      return { state: 'pass' }
    }
    const done = await uninstallTimer(p, { exec })
    assert.deepEqual(done.removed, p.files.map((file) => file.path))
    assert.deepEqual(seen, [
      { command: `systemctl --user disable --now ${p.name}.timer`, filesPresent: 2 },
      { command: 'systemctl --user daemon-reload', filesPresent: 0 },
    ])
  })

  test('without an exec, the real tool is looked up in the PATH of the given environment', async () => {
    const home = tmp()
    const shims = tmp()
    const log = join(tmp(), 'calls.log')
    mkdirSync(shims, { recursive: true })
    writeFileSync(join(shims, 'launchctl'), `#!/bin/sh\necho "launchctl $*" >> '${log}'\nexit 0\n`)
    chmodSync(join(shims, 'launchctl'), 0o755)
    const env = { HOME: home, PATH: `${shims}:/usr/bin:/bin` }
    const p = plan({ env })
    await installTimer(p, { env })
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [`launchctl bootout gui/501/${p.name}`, `launchctl bootstrap gui/501 ${p.files[0].path}`])
    await uninstallTimer(p, { env })
    assert.equal(existsSync(p.files[0].path), false)
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 3)
  })
})
