import { describe, expect, it } from 'vitest'
import { readConfig } from '../src/ratchet/read/config.ts'
import { readLock, readQuestion, readTask } from '../src/ratchet/read/records.ts'
import { REDACTED, redactConfig, redactJournalEvent, redactRecord, redactText } from '../src/redact.ts'

/** Secrets planted in records the way they occur in a real project. None may survive. */
const PLANTED = {
  runnerEnv: 'pk-runner-env-value-0042',
  projectEnv: 'project-env-value-7719',
  capacityKey: 'capacity-key-91c2e7',
  executionKey: 'run-example-run',
  lockToken: 'a15358015cf2e41dff900c434f7cba06',
  leaseToken: 'b26469126d03f52e00a1145d5f8dcb17',
  chargeToken: 'c37570237e14063f11b2256e6a9edc28',
  anthropicKey: 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz012345',
  openaiKey: 'sk-proj-ZyXwVuTsRqPoNmLkJiHgFeDcBa98765',
  githubToken: 'ghp_1234567890abcdefghijABCDEFGHIJ123456',
  bearer: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlLXNpZ25hdHVyZQ',
  configValue: 'DEEPSEEK_API_KEY=dsk-config-journal-value',
  argvKey: 'argv-api-key-value-5531',
  privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----',
} as const

const config = {
  version: 1,
  env: { OSIS_LLM_KEY: PLANTED.projectEnv, PATH_EXTRA: '/opt/bin' },
  execution: { key: PLANTED.executionKey, slots: 2 },
  roles: { worker: ['local'], verifier: 'judge' },
  runners: {
    local: {
      preset: 'dsh',
      where: 'runner-01',
      capacityKey: PLANTED.capacityKey,
      env: { DSH_TOKEN: PLANTED.runnerEnv },
    },
    judge: {
      preset: 'command',
      frontier: true,
      argv: ['codex', 'exec', '--api-key', PLANTED.argvKey, `--header=Authorization: Bearer ${PLANTED.bearer}`],
    },
  },
  limits: { attemptSeconds: 3600 },
  sizing: { budget: { toolCalls: 70, outputTokens: 24000 } },
}

describe('WP A2.4: no planted secret survives redaction', () => {
  it('a runner argv with credentials in a URL', () => {
    const read = readConfig(
      JSON.stringify({
        runners: { mirror: { preset: 'command', argv: ['git', 'clone', 'https://bot:s3cr3t-pass@git.example/r.git'] } },
      }),
    )
    expect(JSON.stringify(read.redacted)).not.toContain('s3cr3t-pass')
  })

  it('configuration: environments, keys, capacity keys, argv secrets', () => {
    const read = readConfig(JSON.stringify(config))
    const text = JSON.stringify(read.redacted)
    for (const [name, secret] of Object.entries(PLANTED)) expect(text, name).not.toContain(secret)
    // What is not secret stays readable.
    expect(read.redacted).toMatchObject({
      env: { OSIS_LLM_KEY: REDACTED, PATH_EXTRA: REDACTED },
      runners: { local: { preset: 'dsh', where: 'runner-01' } },
      limits: { attemptSeconds: 3600 },
      sizing: { budget: { outputTokens: 24000 } },
    })
    expect(read.facts.runners.judge?.frontier).toBe(true)
  })

  it('lock and lease tokens, open charges', () => {
    const lock = readLock(JSON.stringify({ pid: 1, host: 'h', mode: 'tick', token: PLANTED.lockToken }))
    expect(JSON.stringify(lock)).not.toContain(PLANTED.lockToken)
    const task = readTask(
      JSON.stringify({
        id: 'T1',
        title: 't',
        goal: 'g',
        kind: 'change',
        priority: 1,
        origin: 'human',
        status: 'running',
        lease: { lockToken: PLANTED.leaseToken, attempt: 1, startedAt: 'x' },
      }),
    )
    expect(JSON.stringify(task)).not.toContain(PLANTED.leaseToken)
    const charges = redactRecord({ openCharges: [{ id: 'c', lockToken: PLANTED.chargeToken, usd: 0.5 }] })
    expect(JSON.stringify(charges)).not.toContain(PLANTED.chargeToken)
    expect(charges.openCharges[0]?.usd).toBe(0.5)
  })

  it('a configuration change in the journal keeps the setting’s name and loses its values', () => {
    const event = redactJournalEvent({
      ts: 't',
      seq: 43,
      type: 'human.action',
      action: 'config',
      key: 'runners.judge.env',
      value: { OPENAI_API_KEY: PLANTED.openaiKey },
      before: PLANTED.configValue,
    })
    expect(JSON.stringify(event)).not.toContain(PLANTED.openaiKey)
    expect(JSON.stringify(event)).not.toContain('dsk-config-journal-value')
    expect(event.key).toBe('runners.judge.env')
    const counts = redactJournalEvent({ ts: 't', seq: 44, type: 'attempt.end', outputTokens: 8809, toolCalls: 17 })
    expect(counts).toMatchObject({ outputTokens: 8809, toolCalls: 17 })
  })

  it('key-like strings anywhere in a record or text', () => {
    const question = readQuestion(
      JSON.stringify({
        id: 'E0001',
        kind: 'infra',
        taskId: null,
        question: `The runner failed: export ANTHROPIC_API_KEY=${PLANTED.anthropicKey}`,
        recommendation: `Rotate ${PLANTED.githubToken}`,
        status: 'open',
        context: {
          output: `curl -H "Authorization: Bearer ${PLANTED.bearer}"\n${PLANTED.privateKey}`,
          env: { HOME: '/home/x' },
        },
      }),
    )
    const text = JSON.stringify(question)
    for (const [name, secret] of Object.entries(PLANTED)) expect(text, name).not.toContain(secret)
    expect(question.question).toContain('The runner failed')
    expect(redactText('no secrets here, tokens: 12 used')).toBe('no secrets here, tokens: 12 used')
    expect(redactConfig({ keep: 5 })).toEqual({ keep: 5 })
  })
})

// var/night/issues/redact-mangles-agent-code.md: a value named like a secret is masked only when it looks like
// one, so agents' code stays readable, and names are matched in any case.
describe('redaction leaves agent code readable and still masks credentials', () => {
  const code = [
    'const UI_CONFIRM_KEY: int = KEY_ENTER',
    'var JUMP_KEY = KEY_SPACE',
    'MAX_TOKENS = 4096',
    '{"key": "ui_left"}',
    '"key": "6b60aefd870fbeda0fc592c91621b5aa6b60aefd870fbeda0fc592c91621b5aa"',
    '--keyframes=12',
    'a basic understanding of the token verification flow',
    'Token verification happens first',
    'self.api_key = config.api_key',
    'api_key = os.environ["API_KEY"]',
    'bindings [InputEventKey: keycode=4194306 (Tab), mods=none]',
    '\\tevent.keycode = KEY_ESCAPE\\n\\tevent.physical_keycode = KEY_ESCAPE\\n',
    'const tokenizer = new Tokenizer(options)',
    'password: <redacted>',
    'password: must be at least twelve characters',
    'password: string;',
    'password = None',
    'self.secret = config.secret',
    'var F_KEY = KEY_F12',
    'mysql -u root -p -h db',
    'see https://example.com/a:b@c',
    'ssh -o HostKeyAlias=stage-node example@host',
    // A quoted sentence is a passphrase only for a name that ends in the word.
    'password_error = "Passwords do not match"',
    'const secretLabel = "Shown only once"',
    'password = prompt("Enter the password")',
    // A phrase after a strong name is masked whole only when its first word is a secret.
    'password: must be at least 12 characters long',
    'self.secret = config.secret or fallback',
    'secret: none set yet, see the notes',
  ]
  it.each(code)('leaves %s as it is', (text) => {
    expect(redactText(text)).toBe(text)
  })

  const credentials: [string, string, string][] = [
    ['password: hunter22', 'hunter22', 'password: ‹redacted›'],
    ['PASSWORD=hunter22', 'hunter22', 'PASSWORD=‹redacted›'],
    ['export ANTHROPIC_API_KEY=abc123def456', 'abc123def456', 'export ANTHROPIC_API_KEY=‹redacted›'],
    ['"apiKey": "AbCdEf123456"', 'AbCdEf123456', '"apiKey": "‹redacted›"'],
    ["api_key='zz9-plural-z-alpha'", 'zz9-plural-z-alpha', "api_key='‹redacted›'"],
    ['--token=deadbeef1234', 'deadbeef1234', '--token=‹redacted›'],
    ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz', 'Authorization: Basic ‹redacted›'],
    [
      '"lockToken": "a15358015cf2e41dff900c434f7cba06"',
      'a15358015cf2e41dff900c434f7cba06',
      '"lockToken": "‹redacted›"',
    ],
    ['secret_key = qwertyuiopasdfghjklzxcvbnmqwerty', 'qwertyuiopasdfghjklzxcvbnmqwerty', 'secret_key = ‹redacted›'],
    // r-lane-a-pass-3.md item 3: short and word-like values of strong names, short keys and tokens.
    ['PASSWORD=hunter2', 'hunter2', 'PASSWORD=‹redacted›'],
    ['DB_PASSWORD=correcthorsebattery', 'correcthorsebattery', 'DB_PASSWORD=‹redacted›'],
    ['export GITHUB_TOKEN=abc123', 'abc123', 'export GITHUB_TOKEN=‹redacted›'],
    ['api_key: devkey1', 'devkey1', 'api_key: ‹redacted›'],
    ['secret=p@ss', 'p@ss', 'secret=‹redacted›'],
    ['mysql -u root -pS3cretPass', 'S3cretPass', 'mysql -u root -p‹redacted›'],
    // A quoted passphrase has spaces (lane R, 08:20: these three went through unmasked).
    ['PASSWORD="two words here"', 'two words here', 'PASSWORD="‹redacted›"'],
    ["DB_PASSPHRASE='correct horse battery staple'", 'correct horse battery staple', "DB_PASSPHRASE='‹redacted›'"],
    ['"client_secret": "open sesame please"', 'open sesame please', '"client_secret": "‹redacted›"'],
    // An unquoted secret with spaces is masked whole, not up to the space (AUDIT-1 SEC-5, low).
    ['secret=p@ss w0rd', 'w0rd', 'secret=‹redacted›'],
    ['password: c0rrect horse battery', 'horse battery', 'password: ‹redacted›'],
    ['\\tDB_PASSPHRASE=s3cret sauce\\n', 'sauce', '\\tDB_PASSPHRASE=‹redacted›\\n'],
    // …up to where the line goes on with something else.
    ['secret=p@ss w0rd user=bob', 'w0rd', 'secret=‹redacted› user=bob'],
    ['DB_PASSWORD=s3cr3t two && make test', 'two', 'DB_PASSWORD=‹redacted› && make test'],
    // Item 1: credentials inside a URL, in a transcript line and in a runner's argv.
    ['curl https://user:hunter2pass@host.example/v1', 'hunter2pass', 'curl https://user:‹redacted›@host.example/v1'],
    [
      'git clone https://oauth2:glpat_abc123def@gitlab.example/x.git',
      'glpat_abc123def',
      'git clone https://oauth2:‹redacted›@gitlab.example/x.git',
    ],
  ]
  it.each(credentials)('masks %s', (text, secret, masked) => {
    expect(redactText(text)).toBe(masked)
    expect(redactText(text)).not.toContain(secret)
  })

  /** Exercise several hundred distinct synthetic files before planting credentials. */
  function fixtureTexts(): Map<string, string> {
    const texts = new Map<string, string>()
    for (let n = 1; n <= 128; n++) {
      const task = 'T' + String(n).padStart(4, '0')
      const phase = n % 2 ? 'running' : 'ready'
      const message = 'Check basket totals for item ' + n + '.'
      texts.set(task + '/brief.md', '# Task ' + task + '\n\n' + message)
      texts.set(task + '/task.json', JSON.stringify({ task, status: phase, goal: message }))
      texts.set(task + '/worker.out', JSON.stringify({ type: 'text', text: message }) + '\n')
      texts.set(
        task + '/journal.jsonl',
        JSON.stringify({ seq: n, type: 'task.status', taskId: task, to: phase }) + '\n',
      )
    }
    return texts
  }

  it('changes none of the generated files, and every one with a credential planted in it', () => {
    const texts = fixtureTexts()
    expect(texts.size).toBeGreaterThan(500)
    // The generated baseline contains only ordinary text.
    const changed = [...texts].filter(([, text]) => redactText(text) !== text).map(([path]) => path)
    expect(changed).toEqual([])

    // The same files with a credential planted the ways they appear in agent output: every one is caught.
    const plants = [
      (value: string) => `\nexport OPENAI_API_KEY=${value}\n`,
      (value: string) => `\\n\\tpassword: ${value}\\n`,
      (value: string) => `{"accessToken": "${value}"}`,
      (value: string) => ` --api-key=${value} `,
      (value: string) => `curl -H "Authorization: Bearer ${value}"`,
    ]
    const transcripts = [...texts.keys()].filter((path) => /worker\.out$|\.jsonl$/.test(path)).slice(0, 20)
    expect(transcripts.length).toBe(20)
    transcripts.forEach((path, i) => {
      const value = `planted-${i}-Xy9${'q'.repeat(i)}`
      const text = texts.get(path) ?? ''
      const at = Math.floor(text.length / 2)
      const planted = `${text.slice(0, at)}${plants[i % plants.length]?.(value)}${text.slice(at)}`
      expect(redactText(planted), path).not.toContain(value)
    })
  })
})
