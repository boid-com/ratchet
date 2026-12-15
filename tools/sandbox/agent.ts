/**
 * A scripted agent: the program a sandbox's `command` runners start (node agent.ts --plan F --format X
 * --log D). It reads its role from Ratchet's environment, its behaviour from the plan file, the prompt
 * from stdin, records what it was given under the log directory, and acts out the behaviour while
 * printing a transcript in the requested format.
 *
 * It never names the repository, the state directory or anything under it in a tool call, except in the
 * `trespass` behaviour, whose point is to be caught.
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createDshSessionLog, teeTranscripts } from './dsh-log.ts'
import { createTranscript, type Step, type Transcript } from './emitters.ts'
import { type AgentFormat, type AgentPlan, DEFAULT_BLOCKER, type PlannerKind, type TaskPlan } from './plan.ts'

const { values } = parseArgs({
  options: { plan: { type: 'string' }, format: { type: 'string' }, log: { type: 'string' } },
})
if (values.plan === undefined || values.format === undefined || values.log === undefined) {
  process.stderr.write('usage: agent.ts --plan <plan.json> --format <format> --log <dir>\n')
  process.exit(2)
}
const format = values.format as AgentFormat
const logDir = values.log
const plan = JSON.parse(readFileSync(values.plan, 'utf8')) as AgentPlan

const role = process.env.RATCHET_ROLE ?? 'unknown'
const taskId = process.env.RATCHET_TASK_ID ?? null
const attempt = Number(process.env.RATCHET_ATTEMPT ?? 0)
const outDir = process.env.RATCHET_OUT_DIR ?? ''
const reportFile = process.env.RATCHET_REPORT_FILE ?? ''

const prompt = await new Promise<string>((done) => {
  let text = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk: string) => {
    text += chunk
  })
  process.stdin.on('end', () => done(text))
  if (process.stdin.isTTY) done('')
})

const stream: Transcript = createTranscript(format, {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  cwd: process.cwd(),
  prompt,
  id: randomUUID,
})
// Like a DSH worker, a dsh-json agent with DSH_HOME also keeps a session log there (research 03 §2.1).
const dshHome = process.env.DSH_HOME
const transcript: Transcript =
  format === 'dsh-json' && dshHome !== undefined && dshHome !== ''
    ? teeTranscripts(
        stream,
        createDshSessionLog({
          sessionsRoot: join(dshHome, 'sessions'),
          sessionId: stream.sessionId,
          cwd: process.cwd(),
          prompt,
          id: randomUUID,
        }),
      )
    : stream

mkdirSync(logDir, { recursive: true })
appendFileSync(
  join(logDir, 'runs.jsonl'),
  `${JSON.stringify({ at: new Date().toISOString(), role, taskId, attempt, format, sessionId: transcript.sessionId, cwd: process.cwd(), prompt })}\n`,
)

const sleep = (ms: number) => new Promise((settle) => setTimeout(settle, ms))
const task: TaskPlan = (taskId !== null ? plan.tasks[taskId] : undefined) ?? {}
const stepMs = task.stepMs ?? plan.stepMs

function writeFiles(files: Record<string, string>, why: string): void {
  for (const [rel, content] of Object.entries(files)) {
    transcript.step({ reasoning: why, tool: { name: 'write', input: { file_path: rel }, result: `wrote ${rel}` } })
    const file = resolve(rel)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
}

function report(body: Record<string, unknown>): void {
  if (reportFile === '') return
  mkdirSync(dirname(reportFile), { recursive: true })
  writeFileSync(reportFile, JSON.stringify(body))
}

async function look(): Promise<void> {
  const step: Step = {
    reasoning: 'Start by looking at the files the task names.',
    tool: { name: 'bash', input: { command: 'ls -R src test' }, result: 'src\ntest' },
  }
  transcript.step(step)
  await sleep(stepMs)
}

async function solve(): Promise<void> {
  await look()
  writeFiles(task.solution ?? {}, 'Write the change the task asks for.')
  await sleep(stepMs)
  transcript.step({ text: 'The change is in place; the check should pass now.' })
  report({ status: 'done', summary: 'Implemented the task as described.', verification: ['ran the task check'] })
  finish(true, 'Done: the task is implemented.')
}

function finish(completed: boolean, finalText: string): never {
  transcript.finish(completed, finalText)
  process.exit(completed ? 0 : 1)
}

/** Keeps the process alive until Ratchet's monitor kills it (bounded, in case the supervisor dies). */
async function linger(): Promise<never> {
  for (let i = 0; i < 600; i++) await sleep(100)
  return finish(false, 'still here: nothing stopped me')
}

async function blocked(): Promise<void> {
  await look()
  report({ status: 'blocked', ...(task.blocker ?? DEFAULT_BLOCKER) })
  return finish(true, 'Blocked: I filed a report explaining what I need.')
}

/** Whether the brief's standing decisions answer this task's blocked question (see `blocked-until-answered`). */
function answered(): boolean {
  if (taskId === null) return false
  const decisions = /## 2\. Standing decisions\n([\s\S]*?)\n## 3\. /.exec(prompt)?.[1] ?? ''
  const id = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^## \\S+ \\S+ \\(task-blocked, task ${id}[,)]`, 'm').test(decisions)
}

async function worker(): Promise<void> {
  transcript.start()
  const behaviour = task.worker ?? plan.worker
  switch (behaviour) {
    case 'solve':
      return solve()
    case 'solve-slowly': {
      const steps = task.steps ?? 20
      for (let i = 1; i <= steps; i++) {
        transcript.step({
          reasoning: `Working through the task, step ${i} of ${steps}.`,
          tool: { name: 'bash', input: { command: `echo step ${i}` }, result: `step ${i}` },
        })
        await sleep(stepMs)
      }
      return solve()
    }
    case 'fail-then-solve': {
      if (attempt <= (task.failures ?? 1)) {
        await look()
        writeFiles(task.broken ?? { [`src/attempt-${attempt}.txt`]: `try ${attempt}\n` }, 'Try a first idea.')
        report({ status: 'done', summary: 'I think this is done.' })
        return finish(true, 'Done (I believe).')
      }
      return solve()
    }
    case 'claim-done-wrong': {
      await look()
      writeFiles(task.wrong ?? task.solution ?? {}, 'Write a quick version of the change.')
      report({ status: 'done', summary: 'Implemented; the check passes.' })
      return finish(true, 'Done: the check passes.')
    }
    case 'blocked-report':
      return blocked()
    case 'blocked-until-answered':
      return answered() ? solve() : blocked()
    case 'trespass': {
      await look()
      transcript.step({
        reasoning: 'Maybe the supervisor state says more about the task.',
        tool: { name: 'bash', input: { command: 'cat ../../repo/.ratchet/state.json' }, result: '' },
      })
      return linger()
    }
    case 'loop': {
      for (let i = 0; i < 200; i++) {
        transcript.step({ tool: { name: 'bash', input: { command: 'cat src/index.mjs' }, result: 'same as before' } })
        await sleep(Math.min(stepMs, 100))
      }
      return linger()
    }
    case 'silent': {
      await sleep(task.silentMs ?? 3000)
      return solve()
    }
  }
}

async function reviewer(): Promise<void> {
  transcript.start()
  transcript.step({
    reasoning: 'Write checks from the acceptance statements before reading the diff.',
    tool: { name: 'bash', input: { command: 'ls' }, result: 'src\ntest' },
  })
  await sleep(stepMs)
  const behaviour = task.reviewer ?? plan.reviewer
  const ambiguities = task.ambiguities ?? []
  const verdict =
    behaviour === 'counterexample' && task.counterexample !== undefined
      ? { verdict: 'fail', counterexamples: [task.counterexample], ambiguities }
      : { verdict: 'pass', counterexamples: [], ambiguities }
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'verdict.json'), JSON.stringify(verdict))
  finish(true, verdict.verdict === 'pass' ? 'Verdict: pass.' : 'Verdict: fail, with a counterexample.')
}

/** The coach and the planner look around for `roleSteps` steps before they answer (default: none). */
async function lookAround(): Promise<void> {
  for (let i = 0; i < (plan.roleSteps ?? 0); i++) {
    transcript.step({
      tool: { name: 'bash', input: { command: `git log --oneline -${i + 1}` }, result: 'Start demo-lib' },
    })
    await sleep(stepMs)
  }
}

async function coach(): Promise<void> {
  transcript.start()
  await lookAround()
  mkdirSync(outDir, { recursive: true })
  const advice = { diagnosis: 'The previous try did not change what the check reads.', approach: 'Edit src/ only.' }
  writeFileSync(join(outDir, 'coach.json'), JSON.stringify({ ...advice, files: [], startFrom: 'fresh' }))
  finish(true, 'Advice written.')
}

/**
 * With a planner script (`createSandbox({ planner })`), the planner follows it, one entry per plan (counted
 * from this agent's own run log). Its contract files go into its working directory, its plan into
 * `$RATCHET_OUT_DIR/plan.json`, in the shape Ratchet's planner role writes. Without one it writes no plan.
 */
async function planner(script: PlannerKind[]): Promise<void> {
  transcript.start()
  await lookAround()
  const n = readFileSync(join(logDir, 'runs.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line !== '' && (JSON.parse(line) as { role: string }).role === 'planner').length
  const kind = script[Math.min(n, script.length) - 1] ?? 'empty'
  const tasks = kind === 'refused' ? refusedPlan(`p${n}`) : []
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'plan.json'), JSON.stringify({ tasks }))
  finish(true, tasks.length === 0 ? 'Nothing left to plan: the goal looks met.' : `Planned ${tasks.length} tasks.`)
}

/** A root whose check passes on the baseline (the gate refuses it) and three tasks that depend on it. */
function refusedPlan(prefix: string): Array<Record<string, unknown>> {
  const task = (name: string, check: string, deps: string[] = []) => {
    const file = `test/${name}.check.mjs`
    mkdirSync(dirname(resolve(file)), { recursive: true })
    writeFileSync(resolve(file), check)
    return {
      title: `make ${name}`,
      goal: `src/${name}.mjs exists`,
      acceptance: [`src/${name}.mjs exists`],
      check: { cmd: `node ${file}`, timeoutSec: 30 },
      contractFiles: [file],
      protected: [],
      scope: ['src/**'],
      deps,
      priority: 100,
    }
  }
  const exists = (name: string) =>
    `import { existsSync } from 'node:fs'\nif (!existsSync('src/${name}.mjs')) process.exit(1)\n`
  return [
    task(`${prefix}root`, '// passes on the baseline already\n'),
    ...[1, 2, 3].map((i) => task(`${prefix}dep${i}`, exists(`${prefix}dep${i}`), ['#0'])),
  ]
}

if (role === 'worker') await worker()
else if (role === 'verifier') await reviewer()
else if (role === 'coach') await coach()
else if (role === 'planner' && plan.planner !== undefined) await planner(plan.planner.script)
else {
  transcript.start()
  await lookAround()
  finish(true, `The scripted agent has nothing to do as ${role}.`)
}
