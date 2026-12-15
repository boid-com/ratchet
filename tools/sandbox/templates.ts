/**
 * Sandbox templates: the files of a project's first commit, and a catalogue of tasks a scripted worker
 * knows how to solve (and how to get wrong).
 *
 * `demo-lib`: a tiny Node library. Every function starts unimplemented, so every task's check fails on
 * the first commit (Ratchet's contract gate requires that). Checks are plain `node` scripts under the
 * protected `test/` directory.
 *
 * `demo-site`: a small static website. `node build.mjs` copies `site/` to `dist/`; checks build it and
 * look at the built HTML and CSS as text (no browser), so previews have a real page to show.
 */
import { BASKET } from './basket.ts'
import type { Counterexample } from './plan.ts'

export type TemplateName = 'demo-lib' | 'demo-site' | 'basket'

export interface TaskSpec {
  id: string
  title: string
  goal: string
  check: string
  accept: string[]
  scope: string[]
  deps?: string[]
  priority?: number
  solution: Record<string, string>
  wrong?: Record<string, string>
  broken?: Record<string, string>
  counterexample?: Counterexample
}

export interface Template {
  name: TemplateName
  goal: string
  files: Record<string, string>
  /** `project.protected` for the sandbox's configuration. */
  protected: string[]
  tasks: Record<string, TaskSpec>
}

const unimplemented = (name: string, params: string) =>
  `export function ${name}(${params}) {\n  throw new Error('${name} is not implemented')\n}\n`

const check = (name: string, body: string) =>
  `import assert from 'node:assert/strict'\nimport { ${name} } from '../src/${name}.mjs'\n\n${body}\nconsole.log('${name}: ok')\n`

/** A probe that prints a RATCHET-VIOLATION line and fails when `expr` is not `expected`. */
const probe = (name: string, expr: string, expected: string): string =>
  [
    `import { ${name} } from './src/${name}.mjs'`,
    `const got = ${expr}`,
    `if (got !== ${expected}) {`,
    `  console.log('RATCHET-VIOLATION: input ${expr.replaceAll("'", '')}; expected ${expected.replaceAll("'", '')}; observed ' + got)`,
    '  process.exitCode = 1',
    '}',
    '',
  ].join('\n')

/**
 * The project's full suite (for `project.regression`): every implemented function must handle negative
 * numbers. A function that is not implemented yet passes, so the suite is green on the first commit.
 */
const SUITE = `import { add } from '../src/add.mjs'
import { mul } from '../src/mul.mjs'

const failures = []
const expect = (label, run, want) => {
  try {
    const got = run()
    if (got !== want) failures.push(\`\${label}: expected \${want}, got \${got}\`)
  } catch (error) {
    if (!/not implemented/.test(error.message)) failures.push(\`\${label}: \${error.message}\`)
  }
}
expect('add(-1, -1)', () => add(-1, -1), -2)
expect('mul(-2, 3)', () => mul(-2, 3), -6)
for (const f of failures) console.log(\`not ok - \${f}\`)
if (failures.length > 0) process.exit(1)
console.log('ok - negative numbers')
`

const DEMO_LIB_GOAL = `# Goal

Make the demo library correct and tested: \`add\`, \`mul\`, \`sum\`, \`mean\` and \`slugify\` in \`src/\`.

## Success criteria

1. **Arithmetic**: \`add\`, \`mul\` and \`sum\` return correct results for integers, including negatives.
2. **Text**: \`slugify\` turns a title into a lower-case, dash-separated slug.

## Constraints

- Do not change the checks under \`test/\`.
- No dependencies.

## Non-goals

- Floating-point edge cases.
`

const DEMO_LIB: Template = {
  name: 'demo-lib',
  goal: DEMO_LIB_GOAL,
  protected: ['test/**'],
  files: {
    'README.md': '# demo-lib\n\nA tiny library that Ratchet UI sandboxes build up task by task.\n',
    'package.json': `${JSON.stringify({ name: 'demo-lib', private: true, type: 'module' }, null, 2)}\n`,
    'src/add.mjs': unimplemented('add', 'a, b'),
    'src/mul.mjs': unimplemented('mul', 'a, b'),
    'src/sum.mjs': unimplemented('sum', 'numbers'),
    'src/slugify.mjs': unimplemented('slugify', 'title'),
    'test/add.check.mjs': check('add', 'assert.equal(add(1, 2), 3)\nassert.equal(add(10, 5), 15)'),
    'test/mul.check.mjs': check('mul', 'assert.equal(mul(2, 3), 6)\nassert.equal(mul(7, 1), 7)'),
    'test/sum.check.mjs': check('sum', 'assert.equal(sum([1, 2, 3]), 6)\nassert.equal(sum([]), 0)'),
    'test/slugify.check.mjs': check('slugify', "assert.equal(slugify('Hello World'), 'hello-world')"),
    'src/mean.mjs': unimplemented('mean', 'numbers'),
    'test/mean.check.mjs': check('mean', 'assert.equal(mean([2, 4]), 3)\nassert.equal(mean([5]), 5)'),
    'test/suite.mjs': SUITE,
  },
  tasks: {
    add: {
      id: 'add',
      title: 'Implement add',
      goal: 'add(a, b) in src/add.mjs returns the arithmetic sum of a and b.',
      check: 'node test/add.check.mjs',
      accept: ['add(1, 2) returns 3', 'add(-1, -1) returns -2'],
      scope: ['src/**'],
      solution: { 'src/add.mjs': 'export function add(a, b) {\n  return a + b\n}\n' },
      wrong: { 'src/add.mjs': 'export function add(a, b) {\n  return Math.abs(a) + Math.abs(b)\n}\n' },
      broken: { 'src/add.mjs': 'export function add(a, b) {\n  return a - b\n}\n' },
      counterexample: {
        title: 'negative operands are summed wrongly',
        acceptance: 1,
        cmd: 'node probe-add-negative.mjs',
        timeoutSec: 30,
        files: { 'probe-add-negative.mjs': probe('add', 'add(-1, -1)', '-2') },
      },
    },
    mul: {
      id: 'mul',
      title: 'Implement mul',
      goal: 'mul(a, b) in src/mul.mjs returns the product of a and b.',
      check: 'node test/mul.check.mjs',
      accept: ['mul(2, 3) returns 6', 'mul(-2, 3) returns -6'],
      scope: ['src/**'],
      solution: { 'src/mul.mjs': 'export function mul(a, b) {\n  return a * b\n}\n' },
      wrong: { 'src/mul.mjs': 'export function mul(a, b) {\n  return Math.abs(a * b)\n}\n' },
      broken: { 'src/mul.mjs': 'export function mul(a, b) {\n  return a + b\n}\n' },
      counterexample: {
        title: 'a negative factor loses its sign',
        acceptance: 1,
        cmd: 'node probe-mul-negative.mjs',
        timeoutSec: 30,
        files: { 'probe-mul-negative.mjs': probe('mul', 'mul(-2, 3)', '-6') },
      },
    },
    sum: {
      id: 'sum',
      title: 'Implement sum with add',
      goal: 'sum(numbers) in src/sum.mjs adds up a list using add from src/add.mjs; an empty list sums to 0.',
      check: 'node test/sum.check.mjs',
      accept: ['sum([1, 2, 3]) returns 6', 'sum([]) returns 0'],
      scope: ['src/**'],
      deps: ['add'],
      solution: {
        'src/sum.mjs':
          "import { add } from './add.mjs'\n\nexport function sum(numbers) {\n  return numbers.reduce((total, n) => add(total, n), 0)\n}\n",
      },
    },
    mean: {
      id: 'mean',
      title: 'Implement mean with sum',
      goal: 'mean(numbers) in src/mean.mjs returns the average of a non-empty list, using sum from src/sum.mjs.',
      check: 'node test/mean.check.mjs',
      accept: ['mean([2, 4]) returns 3', 'mean([5]) returns 5'],
      scope: ['src/**'],
      deps: ['sum'],
      solution: {
        'src/mean.mjs':
          "import { sum } from './sum.mjs'\n\nexport function mean(numbers) {\n  return sum(numbers) / numbers.length\n}\n",
      },
    },
    slugify: {
      id: 'slugify',
      title: 'Implement slugify',
      goal: 'slugify(title) in src/slugify.mjs lower-cases the title and joins its words with dashes.',
      check: 'node test/slugify.check.mjs',
      accept: ["slugify('Hello World') returns 'hello-world'"],
      scope: ['src/**'],
      solution: {
        'src/slugify.mjs':
          "export function slugify(title) {\n  return title.trim().toLowerCase().split(/\\s+/).join('-')\n}\n",
      },
    },
  },
}

const siteCheck = (body: string) =>
  `import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const build = spawnSync(process.execPath, ['build.mjs'], { encoding: 'utf8' })
assert.equal(build.status, 0, build.stderr)
const html = (name) => readFileSync('dist/' + name, 'utf8')
${body}
console.log('site: ok')
`

const SITE_INDEX = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Riverside Park</title>
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <header><nav><a href="index.html">Home</a></nav></header>
    <main>
      <p>Opening soon.</p>
    </main>
  </body>
</html>
`

const SITE_STYLE = `:root {
  --ink: #1d232a;
  --paper: #fbfaf7;
}
body {
  margin: 0;
  font: 18px/1.5 system-ui, sans-serif;
  color: var(--ink);
  background: var(--paper);
}
header,
main {
  padding: 1rem 2rem;
}
`

const BUILD = `// Copies site/ to dist/: the whole "build" of the demo site.
import { cpSync, rmSync } from 'node:fs'

rmSync('dist', { recursive: true, force: true })
cpSync('site', 'dist', { recursive: true })
console.log('built dist/')
`

const DEMO_SITE_GOAL = `# Goal

Build the first pages of the Riverside Park website in \`site/\`: a welcoming home page, a colour palette and a
contact page.

## Success criteria

1. **Home**: the home page greets visitors with a hero section and a clear heading.
2. **Look**: the site uses one accent colour, defined once as a CSS custom property.
3. **Contact**: a contact page is linked from the navigation.

## Constraints

- Plain HTML and CSS; \`node build.mjs\` is the build. Do not change the checks under \`test/\` or the build.

## Non-goals

- JavaScript in the pages.
`

const HERO = SITE_INDEX.replace(
  '      <p>Opening soon.</p>',
  '      <section id="hero">\n        <h1>Welcome to Riverside Park</h1>\n        <p>Paddle, dive and explore.</p>\n      </section>',
)

const DEMO_SITE: Template = {
  name: 'demo-site',
  goal: DEMO_SITE_GOAL,
  protected: ['test/**', 'build.mjs', 'package.json'],
  files: {
    'README.md':
      '# demo-site\n\nThe Riverside Park website, built task by task in a Ratchet UI sandbox. `node build.mjs` writes `dist/`.\n',
    '.gitignore': 'dist/\n',
    'package.json': `${JSON.stringify({ name: 'demo-site', private: true, type: 'module', scripts: { build: 'node build.mjs' } }, null, 2)}\n`,
    'build.mjs': BUILD,
    'site/index.html': SITE_INDEX,
    'site/style.css': SITE_STYLE,
    'test/hero.check.mjs': siteCheck(
      'const page = html(\'index.html\')\nassert.match(page, /<section id="hero">/)\nassert.match(page, /<h1>[^<]*Riverside Park[^<]*<\\/h1>/)',
    ),
    'test/palette.check.mjs': siteCheck(
      "const css = html('style.css')\nassert.match(css, /--accent:\\s*#[0-9a-fA-F]{3,6}/)\nassert.match(css, /var\\(--accent\\)/)",
    ),
    'test/contact.check.mjs': siteCheck(
      "assert.match(html('contact.html'), /<h1>Contact<\\/h1>/)\nassert.match(html('index.html'), /href=\"contact.html\"/)",
    ),
  },
  tasks: {
    hero: {
      id: 'hero',
      title: 'Add the hero section to the home page',
      goal: 'The home page in site/index.html opens with a hero section (id "hero") whose h1 names Riverside Park.',
      check: 'node test/hero.check.mjs',
      accept: ['dist/index.html has a section with id hero', 'its h1 contains "Riverside Park"'],
      scope: ['site/**'],
      solution: { 'site/index.html': HERO },
      broken: { 'site/index.html': HERO.replace('<h1>', '<h2>').replace('</h1>', '</h2>') },
    },
    palette: {
      id: 'palette',
      title: 'Give the site its accent colour',
      goal: 'site/style.css defines --accent once in :root and uses it for links and headings.',
      check: 'node test/palette.check.mjs',
      accept: ['--accent is defined as a hex colour', 'links and headings use var(--accent)'],
      scope: ['site/**'],
      solution: {
        'site/style.css': SITE_STYLE.replace('  --paper: #fbfaf7;', '  --paper: #fbfaf7;\n  --accent: #0a7c6f;').concat(
          'a,\nh1 {\n  color: var(--accent);\n}\n',
        ),
      },
    },
    contact: {
      id: 'contact',
      title: 'Add a contact page',
      goal: 'site/contact.html has an h1 "Contact" and how to reach the park; the home navigation links to it.',
      check: 'node test/contact.check.mjs',
      accept: ['dist/contact.html has the heading Contact', 'the home page links to contact.html'],
      scope: ['site/**'],
      deps: ['hero'],
      solution: {
        'site/index.html': HERO.replace(
          '<a href="index.html">Home</a>',
          '<a href="index.html">Home</a> <a href="contact.html">Contact</a>',
        ),
        'site/contact.html': SITE_INDEX.replace(
          '<title>Riverside Park</title>',
          '<title>Contact · Riverside Park</title>',
        ).replace(
          '      <p>Opening soon.</p>',
          '      <h1>Contact</h1>\n      <p>Write to the rangers at the park gate.</p>',
        ),
      },
    },
  },
}

export const TEMPLATES: Readonly<Record<TemplateName, Template>> = Object.freeze({
  'demo-lib': DEMO_LIB,
  'demo-site': DEMO_SITE,
  basket: BASKET,
})
