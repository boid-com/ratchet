import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { type APIRequestContext, expect, type Page, test } from '@playwright/test'
import { REPO_ROOT, startUiServer, type UiServer } from './support/server.ts'

/**
 * WP B9, the New project wizard (PRJ-4), in the browser against the product server and the vendored
 * Ratchet. The folder is a temporary sandbox: Ratchet's cache stays inside it (ruling 1), agents are never
 * started (`doctor` only looks for the `claude` program, so a fake one is on the PATH), and the schedule
 * goes into a systemd folder inside the sandbox with a fake `systemctl` (ruling 2).
 */
let root = ''
let ui: UiServer | null = null

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ratchet-ui-wizard-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n')
  writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\necho "$@" >> '${join(root, 'systemctl.log')}'\nexit 0\n`)
  chmodSync(join(bin, 'claude'), 0o755)
  chmodSync(join(bin, 'systemctl'), 0o755)
  ui = await startUiServer({ env: { PATH: `${bin}:${process.env.PATH ?? ''}`, XDG_CONFIG_HOME: join(root, 'config') } })
})

test.afterEach(async () => {
  await ui?.close()
  ui = null
  rmSync(root, { recursive: true, force: true })
})

const step = (page: Page, name: string) => page.getByTestId(`setup-step-${name}`)

async function runStep(page: Page, name: string, state: 'Done' | 'Needs attention' = 'Done') {
  await step(page, name).getByTestId(`setup-run-${name}-press`).click()
  await expect(page.getByTestId(`setup-state-${name}`)).toHaveText(state, { timeout: 30_000 })
}

test('B9 a new project is created end to end from the Projects page: every step shows its real command and result, a failing health check is fixed and run again, and the project opens', async ({
  page,
}) => {
  if (!ui) throw new Error('no server')
  const repo = join(root, 'repo')
  await page.goto(ui.url)
  await page.getByTestId('projects-empty').getByTestId('new-project-open').click()
  await expect(page).toHaveURL(/\/projects\/new$/)

  await page.getByTestId('setup-path').fill(repo)
  await expect(page.getByTestId('setup-found')).toContainText('does not exist yet')
  await page.getByTestId('setup-start').click()
  await expect(page).toHaveURL(/\/projects\/new\?setup=/)
  await expect(page.getByTestId('setup-folder')).toHaveText(repo)

  await runStep(page, 'repository')
  await expect(step(page, 'repository')).toContainText('$ git init')

  await expect(step(page, 'init').getByTestId('setup-main-branch')).toHaveValue('main')
  await runStep(page, 'init')
  await expect(step(page, 'init')).toContainText('ratchet init --main=main')
  // Keyboard users keep their place: focus moved on to the next step.
  await expect(step(page, 'goal').locator(':focus')).toHaveCount(1)

  // The server's own check of the input is shown on the step, and nothing ran.
  await step(page, 'goal').getByTestId('setup-run-goal-press').click()
  await expect(step(page, 'goal').getByRole('alert')).toContainText('Write the goal first.')
  // A goal that names what would stop an agent is flagged as it is typed (the server refuses it too).
  await step(page, 'goal').getByTestId('setup-goal-text').fill('Keep the heldout checks green.')
  await expect(step(page, 'goal')).toContainText('An agent that repeats it is stopped at once')
  await step(page, 'goal')
    .getByTestId('setup-goal-text')
    .fill('# Goal\n\nA small library that adds numbers, with tests.')
  await runStep(page, 'goal')
  await expect(step(page, 'goal')).toContainText('ratchet goal set')

  const configure = step(page, 'configure')
  await configure.getByTestId('setup-regression').fill('false')
  await configure.getByTestId('setup-worker').getByText('Claude Haiku').click()
  await runStep(page, 'configure')

  // The suite fails on main: the health check says so in Ratchet's words and can be run again.
  await runStep(page, 'doctor', 'Needs attention')
  const doctor = step(page, 'doctor')
  // A step that did not work keeps the focus on its result, so its reason is read first.
  await expect(doctor.getByTestId('setup-run-doctor')).toBeFocused()
  await expect(doctor).toContainText('The health check found 1 problem')
  await expect(doctor.locator('[data-testid="doctor-check"][data-status="fail"]')).toContainText('Test suite on main')
  await expect(page.getByTestId('setup-state-schedule')).toHaveText('After the steps above')

  await configure.getByRole('button', { name: 'Change and run again' }).click()
  await configure.getByTestId('setup-regression').fill('true')
  await runStep(page, 'configure')
  await doctor.getByTestId('setup-run-doctor-press').click()
  await expect(page.getByTestId('setup-state-doctor')).toHaveText('Done', { timeout: 30_000 })
  await expect(doctor.locator('[data-testid="doctor-check"][data-status="fail"]')).toHaveCount(0)

  // The session is the server's: a reload shows the same steps and results.
  await page.reload()
  await expect(page.getByTestId('setup-state-doctor')).toHaveText('Done')
  await expect(page.getByTestId('setup-state-goal')).toHaveText('Done')

  await runStep(page, 'schedule')
  await expect(step(page, 'schedule')).toContainText('ratchet timer install --interval=60')
  expect(existsSync(join(root, 'config', 'systemd', 'user'))).toBe(true)

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])

  await page.getByTestId('setup-open').click()
  await expect(page).toHaveURL(/\/p\/repo-[0-9a-f]{8}\/now$/)
  await expect(page.getByTestId('now-page')).toBeVisible()
})

test('PRJ-4 an existing repository is picked: its branch and test command are suggested, nothing of it is re-made, and the health check passes on its own suite', async ({
  page,
}) => {
  if (!ui) throw new Error('no server')
  const repo = join(root, 'lib')
  mkdirSync(join(repo, 'test'), { recursive: true })
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'lib', scripts: { test: 'node test/run.js' } }))
  writeFileSync(join(repo, 'test', 'run.js'), 'process.exit(0)\n')
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@x',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@x',
      },
    })
  git('init', '--quiet', '--initial-branch=trunk')
  git('add', '.')
  git('commit', '--quiet', '-m', 'A library')
  const before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

  await page.goto(`${ui.url}/projects/new`)
  await page.getByTestId('setup-path').fill(repo)
  await expect(page.getByTestId('setup-found')).toContainText('A git repository on the branch "trunk"')
  await page.getByTestId('setup-start').click()
  // No repository step: the folder already is one.
  await expect(step(page, 'repository')).toHaveCount(0)
  await expect(step(page, 'init').getByTestId('setup-main-branch')).toHaveValue('trunk')
  await runStep(page, 'init')
  await expect(step(page, 'init')).toContainText('ratchet init --main=trunk')
  await step(page, 'goal').getByTestId('setup-goal-text').fill('# Goal\n\nThe library keeps passing its tests.')
  await runStep(page, 'goal')

  const configure = step(page, 'configure')
  await expect(configure.getByTestId('setup-regression')).toHaveValue('npm test')
  await expect(configure.getByTestId('setup-prepare')).toHaveValue('npm install')
  await expect(configure.getByTestId('setup-protected')).toHaveValue('test/**\npackage.json')
  // The library needs nothing installed.
  await configure.getByTestId('setup-prepare').fill('')
  await runStep(page, 'configure')
  const config = JSON.parse(readFileSync(join(repo, '.ratchet', 'config.json'), 'utf8')) as {
    project: { regression: { cmd: string }; protected: string[] }
  }
  expect(config.project.regression.cmd).toBe('npm test')
  expect(config.project.protected).toEqual(['test/**', 'package.json'])

  await runStep(page, 'doctor')
  await expect(step(page, 'doctor').locator('[data-testid="doctor-check"][data-status="fail"]')).toHaveCount(0)
  // The repository's own history is untouched.
  expect(execFileSync('git', ['rev-parse', 'trunk'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(before)
})

test('B9 a folder that already holds a Ratchet project is refused before anything runs', async ({ page, request }) => {
  if (!ui) throw new Error('no server')
  // Made a Ratchet project through the wizard's own routes (nothing of ours writes inside .ratchet/).
  const repo = join(root, 'existing')
  const headers = { 'x-ratchet-ui': '1', 'content-type': 'application/json' }
  const started = await request.post(`${ui.url}/api/setup`, { headers, data: { path: repo } })
  const { session } = (await started.json()) as { session: { id: string } }
  for (const [name, data] of [
    ['repository', {}],
    ['init', { mainBranch: 'main' }],
  ] as const) {
    const ran = await request.post(`${ui.url}/api/setup/${session.id}/${name}`, { headers, data })
    expect(ran.ok()).toBe(true)
  }
  await page.goto(`${ui.url}/projects/new`)
  await page.getByTestId('setup-path').fill(join(root, 'other-folder'))
  await expect(page.getByTestId('setup-start')).toBeEnabled()
  // A previously approved folder must not leave the next one enabled during inspection.
  let release!: () => void
  const inspection = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/setup/inspect**', async (route) => {
    await inspection
    await route.continue()
  })
  try {
    await page.getByTestId('setup-path').fill(repo)
    await expect(page.getByTestId('setup-start')).toBeDisabled()
    await expect(page.getByTestId('setup-found')).toHaveCount(0)
  } finally {
    release()
  }
  await expect(page.getByTestId('setup-found')).toContainText('A Ratchet project already lives here')
  await expect(page.getByTestId('setup-start')).toBeDisabled()
})

function selectHumanReview(repo: string) {
  execFileSync(
    process.execPath,
    [
      join(REPO_ROOT, 'vendor/dsh-plugins/ratchet/bin/ratchet.mjs'),
      '--repo',
      repo,
      'config',
      'set',
      'authorization.mode',
      'human',
    ],
    { env: { ...cleanEnv(), XDG_CACHE_HOME: join(root, 'cache') } },
  )
}

test('a new discovery project records standing authorization without opening human questions', async ({
  page,
  request,
}) => {
  if (!ui) throw new Error('no server')
  const repo = join(root, 'autonomous-shop')
  const headers = { 'x-ratchet-ui': '1', 'content-type': 'application/json' }
  const started = await request.post(`${ui.url}/api/setup`, { headers, data: { path: repo } })
  const { session } = (await started.json()) as { session: { id: string } }
  for (const [name, data] of [
    ['repository', {}],
    ['init', { mainBranch: 'main' }],
    ['goal', { kind: 'discovery', brief: 'A small shop for second-hand bicycles.' }],
  ] as const) {
    expect((await request.post(`${ui.url}/api/setup/${session.id}/${name}`, { headers, data })).ok()).toBe(true)
  }
  const config = JSON.parse(readFileSync(join(repo, '.ratchet', 'config.json'), 'utf8'))
  expect(config.authorization.mode).toBe('project')
  const discovery = JSON.parse(readFileSync(join(repo, '.ratchet', 'discovery.json'), 'utf8'))
  expect(discovery.questions).toEqual([])
  const added = await request.post(`${ui.url}/api/projects`, { headers, data: { repo, mode: 'operate' } })
  const { project } = (await added.json()) as { project: { id: string } }
  await page.goto(`${ui.url}/p/${project.id}/now`)
  await expect(page.getByTestId('now-page')).toBeVisible()
  await expect(page.locator('[data-testid^="question-discovery:"]')).toHaveCount(0)
})

test('NOW-2 explicit human discovery asks its product questions on Now, and one is answered from its card', async ({
  page,
  request,
}) => {
  if (!ui) throw new Error('no server')
  const repo = join(root, 'shop')
  const headers = { 'x-ratchet-ui': '1', 'content-type': 'application/json' }
  const started = await request.post(`${ui.url}/api/setup`, { headers, data: { path: repo } })
  const { session } = (await started.json()) as { session: { id: string } }
  for (const [name, data] of [
    ['repository', {}],
    ['init', { mainBranch: 'main' }],
    ['goal', { kind: 'discovery', brief: 'A small shop for second-hand bicycles.' }],
  ] as const) {
    const ran = await request.post(`${ui.url}/api/setup/${session.id}/${name}`, { headers, data })
    expect(ran.ok()).toBe(true)
    if (name === 'init') selectHumanReview(repo)
  }
  const added = await request.post(`${ui.url}/api/projects`, { headers, data: { repo, mode: 'operate' } })
  const { project } = (await added.json()) as { project: { id: string } }

  await page.goto(`${ui.url}/p/${project.id}/now`)
  const card = page.getByTestId('question-discovery:outcome')
  await expect(card).toBeVisible({ timeout: 10_000 })
  await expect(page.getByTestId('lane-you').locator('[data-testid^="question-discovery:"]')).toHaveCount(6)
  await expect(card.getByTestId('decision-subject')).toHaveText('Product discovery')
  await card.getByTestId('answer-open').click()
  await card.getByTestId('answer-text').fill('People who sell and buy used bicycles in one town.')
  await card.getByTestId('answer-discovery-press').click()
  // Answered: Ratchet no longer asks it, and the record holds the user's words.
  await expect(card).toHaveCount(0, { timeout: 15_000 })
  await expect(page.getByTestId('lane-you').locator('[data-testid^="question-discovery:"]')).toHaveCount(5)
  const record = JSON.parse(readFileSync(join(repo, '.ratchet', 'discovery.json'), 'utf8')) as {
    questions: { id: string; answer: string | null }[]
  }
  expect(record.questions.find((q) => q.id === 'outcome')?.answer).toBe(
    'People who sell and buy used bicycles in one town.',
  )
})

/** A sandbox project whose product plan waits for approval: brief, intake answered, a draft imported. */
async function planInReview(request: APIRequestContext) {
  if (!ui) throw new Error('no server')
  const repo = join(root, 'shop')
  const headers = { 'x-ratchet-ui': '1', 'content-type': 'application/json' }
  const brief = 'A small shop for second-hand bicycles.'
  const started = await request.post(`${ui.url}/api/setup`, { headers, data: { path: repo } })
  const { session } = (await started.json()) as { session: { id: string } }
  for (const [name, data] of [
    ['repository', {}],
    ['init', { mainBranch: 'main' }],
    ['goal', { kind: 'discovery', brief }],
  ] as const) {
    expect((await request.post(`${ui.url}/api/setup/${session.id}/${name}`, { headers, data })).ok()).toBe(true)
    if (name === 'init') selectHumanReview(repo)
  }
  const added = await request.post(`${ui.url}/api/projects`, { headers, data: { repo, mode: 'operate' } })
  const { project } = (await added.json()) as { project: { id: string } }
  // Ratchet approves a plan only once every intake question is answered: through this server's commands.
  const intake = ['outcome', 'scope', 'experience', 'constraints', 'priorities', 'review']
  for (const id of intake) {
    const posted = await request.post(`${ui.url}/api/projects/${project.id}/commands`, {
      headers,
      data: { action: 'discovery.answer', params: { questionId: id, answer: `An answer about ${id}.` } },
    })
    expect(posted.ok()).toBe(true)
  }
  const discovery = () =>
    JSON.parse(readFileSync(join(repo, '.ratchet', 'discovery.json'), 'utf8')) as {
      questions: { answer: string | null }[]
    }
  await expect.poll(() => discovery().questions.every((q) => q.answer !== null), { timeout: 20_000 }).toBe(true)
  // Ratchet's own CLI on this sandbox (its cache inside it, ruling 1): a draft without any agent, previews.
  const ratchet = (args: string[]) =>
    execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'vendor/dsh-plugins/ratchet/bin/ratchet.mjs'), ...args, '--repo', repo],
      {
        env: { ...cleanEnv(), XDG_CACHE_HOME: join(root, 'cache') },
        encoding: 'utf8',
      },
    )
  const draft = join(root, 'draft.json')
  writeFileSync(
    draft,
    JSON.stringify({
      summary: 'A list of bicycles for sale.',
      finalReview: 'shop',
      requirements: [
        {
          id: 'R1',
          source: 'second-hand bicycles',
          disposition: 'required',
          acceptance: ['A visitor sees the bicycles'],
        },
      ],
      elements: [
        {
          id: 'shop',
          title: 'The shop page',
          outcome: 'Bicycles are listed',
          isolation: 'One page',
          requirements: ['R1'],
          dependsOn: [],
          scope: ['src/**'],
          criteria: ['Every bicycle shows a price', 'Sold bicycles are marked'],
          reviewSteps: ['Open the page', 'Look at a sold bicycle'],
          checks: [],
          required: true,
        },
      ],
    }),
  )
  ratchet(['discovery', 'import', draft])
  return { repo, projectId: project.id, ratchet }
}

async function approvePlan(page: Page, projectId: string): Promise<void> {
  if (!ui) throw new Error('no server')
  await page.goto(`${ui.url}/p/${projectId}/now`)
  const card = page.getByTestId('question-discovery:plan')
  await expect(card).toBeVisible({ timeout: 10_000 })
  await expect(card.getByTestId('decision-subject')).toHaveText('The product plan')
  // Nothing to approve until the plan is read on the card (lane R, NOW-2 high, part 2): Ratchet's own plan.
  await expect(card.getByTestId('decision-approve-open')).toHaveCount(0)
  await card.getByTestId('plan-reading').locator('summary').click()
  await expect(card.getByTestId('plan-reading')).toContainText('A list of bicycles for sale.')
  await expect(card.getByTestId('plan-requirements')).toContainText('A visitor sees the bicycles')
  await expect(card.getByTestId('plan-elements')).toContainText('The shop page')
  await expect(card.getByTestId('plan-elements')).toContainText('Sold bicycles are marked')
  await card.screenshot({ path: 'test-results/shots/now/plan-reading.png' })
  await card.getByTestId('decision-approve-open').click()
  await card.getByTestId('decision-words').fill('I read the plan; go ahead.')
  await card.getByTestId('decision-approve-press').click()
  await page.getByTestId('decision-approve-confirm').getByTestId('confirm-button').click()
  await expect(card).toHaveCount(0, { timeout: 15_000 })
}

test('NOW-2 the product plan is approved from its card: Ratchet pins the goal from exactly the revision shown', async ({
  page,
  request,
}) => {
  const { repo, projectId } = await planInReview(request)
  await approvePlan(page, projectId)
  expect(readFileSync(join(repo, '.ratchet', 'GOAL.md'), 'utf8')).toContain('# Product brief')
  expect(existsSync(join(repo, '.ratchet', 'goal.lock.json'))).toBe(true)
})

test('NOW-2 a preview is sent back from its card with the change wanted; the next is accepted criterion by criterion, after reading how to check it (lane R audit, high)', async ({
  page,
  request,
}) => {
  const { projectId, ratchet } = await planInReview(request)
  await approvePlan(page, projectId)
  // Ratchet's element presents a preview (what an agent would do), on the integration commit.
  const present = (text: string, name: string) => {
    const listing = join(root, name)
    writeFileSync(listing, text)
    const commit = (JSON.parse(ratchet(['status', '--json'])) as { integration: string }).integration
    const preview = join(root, 'preview.json')
    writeFileSync(
      preview,
      JSON.stringify({ commit, artifacts: [{ path: listing, label: 'The list', kind: 'document' }] }),
    )
    ratchet(['discovery', 'present', 'shop', '--file', preview])
  }
  const state = () =>
    (
      JSON.parse(ratchet(['discovery', 'show', '--json'])) as { elements: { id: string; state: string }[] }
    ).elements.find((e) => e.id === 'shop')?.state

  // The first preview is sent back with what should change.
  present('bicycle 1: 120 EUR\nbicycle 2\n', 'listing-1.txt')
  const first = page.getByTestId('question-discovery:shop')
  await expect(first).toBeVisible({ timeout: 15_000 })
  await first.getByTestId('decision-change-open').click()
  await first.getByTestId('decision-words').fill('Mark the sold bicycle.')
  await first.getByTestId('decision-change-press').click()
  const sendBack = page.getByTestId('decision-change-confirm')
  if (await sendBack.isVisible()) await sendBack.getByTestId('confirm-button').click()
  await expect.poll(state, { timeout: 15_000 }).toBe('changes-requested')
  await expect(first).toHaveCount(0)

  // The second is accepted box by box.
  present('bicycle 1: 120 EUR\nbicycle 2: sold\n', 'listing-2.txt')
  const card = page.getByTestId('question-discovery:shop')
  await expect(card).toBeVisible({ timeout: 15_000 })
  await card.getByTestId('decision-accept-open').click()
  await expect(card.getByTestId('decision-steps')).toContainText('Look at a sold bicycle')
  const criteria = card.getByTestId('decision-criteria-list')
  await expect(criteria).toContainText('1. Every bicycle shows a price')
  await expect(criteria).toContainText('2. Sold bicycles are marked')
  await card.getByTestId('decision-words').fill('Prices and the sold mark are there.')
  await card.getByTestId('decision-criterion-1').check()
  await expect(card.getByTestId('decision-accept-press')).toHaveCount(0)
  await card.getByTestId('decision-criterion-2').check()
  await card.screenshot({ path: 'test-results/shots/now/preview-accept.png' })
  await card.getByTestId('decision-accept-press').click()
  const confirm = page.getByTestId('decision-accept-confirm')
  if (await confirm.isVisible()) await confirm.getByTestId('confirm-button').click()
  await expect(card).toHaveCount(0, { timeout: 15_000 })
  expect(state()).toBe('accepted')
})

/** This process's environment without GIT_* and RATCHET_* (as the server gives Ratchet). */
function cleanEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !/^(GIT_|RATCHET_)/.test(entry[0]),
    ),
  )
}
