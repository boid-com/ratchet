/** Build the handbook as plain HTML. Only the chapters and assets named here
 * are published. Private working notes beside the checkout never become pages. */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Marked, Renderer } from 'marked'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = join(root, 'docs')
const site = join(root, 'dist', 'docs')
const repository = 'https://github.com/boid-com/ratchet'
const groups = [
  ['Start here', ['index', 'walkthrough', 'detailed', 'first-project', 'long-runs']],
  ['Operate', ['workspace', 'agents', 'checks', 'operations']],
  ['Build and extend', ['architecture', 'trace', 'cli', 'automation', 'development']],
  ['Reference', ['safety', 'troubleshooting', 'glossary']],
]
const chapters = groups.flatMap(([, names]) => names)
const escapeText = (value) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const slug = (title) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, '')
    .trim()
    .replace(/ +/g, '-')
const refs = []
const checkedHref = (href, file) => {
  if (href.startsWith('https://')) return href
  if (href.startsWith('../') && /^\.\.\/[\w./-]+(?:#[\w-]+)?$/.test(href)) {
    if (href.slice(3).includes('..')) throw Error('Invalid relative link')
    const relative = href.slice(3).split('#')[0]
    const dest = join(root, relative)
    if (!existsSync(dest)) throw Error(`Missing repository reference ${href} in ${file}`)
    const kind = statSync(dest).isDirectory() ? 'tree' : 'blob'
    return `${repository}/${kind}/main/${href.slice(3)}`
  }
  if (/^assets\/[\w.-]+$/.test(href)) return href
  const [name, anchor] = href.split('#')
  const target = name ? name.replace(/\.md$/, '') : file
  if (!chapters.includes(target)) throw Error(`${file} has an unknown link ${href}`)
  refs.push({ file, target, anchor })
  return (name ? `${target}.html` : '') + (anchor ? `#${anchor}` : '')
}
function chapter(file) {
  const text = readFileSync(join(source, `${file}.md`), 'utf8')
  const title = /^# (.+)$/m.exec(text)?.[1]
  if (!title) throw Error(`${file} needs a title`)
  const toc = []
  const ids = new Set()
  const renderer = new Renderer()
  renderer.heading = function ({ depth, tokens, text }) {
    const id = slug(text)
    if (!id || ids.has(id)) throw Error(`${file} has a duplicate heading ${id}`)
    ids.add(id)
    if (depth === 2) toc.push({ id, label: text.replaceAll('`', '') })
    const extra = file === 'long-runs' && id === 'how-to-enable-overlap' ? pipelineExample() : ''
    return `${extra}<h${depth} id="${id}">${this.parser.parseInline(tokens)}</h${depth}>`
  }
  renderer.link = function (token) {
    return Renderer.prototype.link.call(this, { ...token, href: checkedHref(token.href, file) })
  }
  renderer.image = function (token) {
    if (!/^assets\/[\w.-]+$/.test(token.href)) throw Error(`${file} requires a local image`)
    // Keep the GitHub illustration intact. In the handbook each robot links
    // to its job description and the labels stay readable on narrow phones.
    if (file === 'agents' && token.href === 'assets/crew.webp') {
      const crew = ['Planner', 'Worker', 'Coach', 'Verifier', 'Manager', 'Auditor']
      const links = crew.map((name) => `<a href="${checkedHref(`#${slug(name)}`, file)}">${name}</a>`)
      return `<span class="crew" role="group" aria-label="Choose an agent role">${links.join('')}</span>`
    }
    return Renderer.prototype.image.call(this, token)
  }
  renderer.html = ({ text }) => escapeText(text)
  const html = new Marked({ renderer }).parse(text, { async: false })
  return { file, title, ids, toc, html }
}

const pages = chapters.map(chapter)
for (const { file, target, anchor } of refs) {
  if (anchor && !pages.find((p) => p.file === target)?.ids.has(anchor))
    throw Error(`Missing anchor in ${file} → ${target}#${anchor}`)
}
function navLink(page, active, label = page.title) {
  return `<a href="${page.file}.html"${active ? ' aria-current="page"' : ''}>${escapeText(label)}</a>`
}
// One set of cue times drives both native chapter support and the seek menu.
function video({ file, title }) {
  const prefix = file === 'detailed' ? 'detailed-' : ''
  const cues = readFileSync(join(source, `assets/${prefix}chapters.vtt`), 'utf8')
    .trim()
    .split(/\r?\n\r?\n/)
    .slice(1)
  const options = cues.map((cue) => {
    const [range, title] = cue.split(/\r?\n/)
    const start = range.split(' --> ')[0]
    const seconds = start.split(':').reduce((total, v) => total * 60 + Number(v), 0)
    if (!Number.isFinite(seconds) || !title) throw Error('Invalid film chapter')
    const stamp = new Date(Math.round(seconds) * 1000).toISOString().slice(14, 19)
    return `<option value="${seconds}">${stamp} &nbsp; ${escapeText(title)}</option>`
  })
  return `<figure class="screen" id="film">
 <video controls playsinline preload="metadata" poster="assets/${prefix}poster.webp" width="1920" height="1080" aria-label="${escapeText(title)}">
 <source src="assets/${prefix}ratchet.mp4" type="video/mp4">
 <track kind="captions" src="assets/${prefix}ratchet.vtt" srclang="en" label="English" default>
 <track kind="chapters" src="assets/${prefix}chapters.vtt" srclang="en" label="Chapters">
 <a href="assets/${prefix}ratchet.mp4">Download the video</a></video>
 <figcaption class="seek" hidden><label for="scene">Jump to a scene</label>
 <select id="scene">${options.join('')}</select><button id="play" type="button">Play scene</button></figcaption></figure>`
}

// Leave the worked example intact for Markdown readers and without JavaScript.
function pipelineExample() {
  const lanes = ['Local worker', 'Remote reviewer'].map(
    (label, i) =>
      `<div class="lane">
      <div>${label}</div>
      <svg aria-hidden="true" viewBox="0 0 480 46">
       ${['A', 'B'].map((name) => `<rect data-job="${name}" y="2" rx="4" height="42"/><text text-anchor="middle" y="32">${name}</text>`).join('')}
      </svg>
      <div class="lane-times" id="lane-${i}"></div>
    </div>`,
  )
  return `<section id="pipeline" aria-label="Compare two job schedules" hidden>
    <div class="clock-setting">
      <label for="review-minutes">Review time per job</label>
      <select id="review-minutes">
       <option value="2">2 min</option>
       <option value="6">6 min</option>
       <option value="10" selected>10 min</option>
       <option value="15">15 min</option>
      </select>
    </div>
    <label class="choice"><input type="checkbox" id="overlap" checked> Enable pipelining</label>
    <label class="choice"><input type="checkbox" id="needs-first"> Job B needs the fix in job A</label>
    <p class="key">A fixes the basket. B calculates the subtotal. Each needs six minutes of coding.</p>
    ${lanes.join('')}
    <p id="elapsed" role="status" aria-atomic="true"></p>
    <p class="small">Example timings. Changing these controls leaves your project alone.</p>
  </section>`
}

function interactive() {
  return `<section class="example" id="night" aria-label="Simulate a night at the shop" hidden>
  <div class="shift-heading"><span>Paper Co.</span><span id="time"></span></div>
  <div class="shift-rows">
    <div><span>Basket</span><strong id="basket"></strong></div>
    <div><span>Delivery</span><strong id="delivery"></strong></div>
    <div><span>Subtotal</span><strong id="subtotal"></strong></div>
  </div>
  <div class="handoff" role="status" aria-atomic="true">
    <a id="actor" href="agents.html#planner">Planner</a><div id="result"></div>
  </div>
  <div class="controls">
    <button id="action" type="button">Run the night shift</button>
    <button id="skip" type="button" class="quiet">Skip to morning</button>
    <button id="reset" type="button" class="quiet" hidden>Reset</button>
  </div>
  <p class="small">A simulation in your browser. Nothing runs on your repository.</p>
 </section>`
}
function render(page, i) {
  const { title, file, html, toc } = page
  const nav = groups
    .map(
      ([label, files]) =>
        `<section><h2>${escapeText(label)}</h2>${files.map((f) => navLink(pages[chapters.indexOf(f)], f === file)).join('')}</section>`,
    )
    .join('')
  const local = toc.map(({ id, label }) => `<a href="#${id}">${escapeText(label)}</a>`).join('')
  const extra = file === 'index' ? interactive() : ['walkthrough', 'detailed'].includes(file) ? video(page) : ''
  const article = html.replace('</p>', () => `</p>${extra}`)
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; font-src 'self'; style-src 'self'; script-src 'self'; media-src 'self'; base-uri 'none'; form-action 'none'">
<title>${escapeText(title)} · Ratchet</title>
<link rel="icon" href="assets/mark.svg"><link rel="preload" href="assets/atkinson.woff2" as="font" type="font/woff2" crossorigin><link rel="stylesheet" href="style.css"><script defer src="guide.js"></script></head>
<body>
<a class="skip" href="#article">Skip to content</a>
<header><div class="bar"><a class="brand" href="index.html"><img src="assets/mark.svg" width="33" height="33" alt="">Ratchet</a><span class="version">Alpha</span>
<button id="menu" aria-expanded="false" aria-controls="chapters">Guide</button>
<a class="home" href="${repository}">GitHub</a></div></header>
<div class="layout">
<nav id="chapters" aria-label="Handbook"><label for="filter">Find a chapter</label>
<input type="search" id="filter" autocomplete="off" placeholder="Search the guide">
<p id="empty" role="status" hidden>No matching chapters.</p>
${nav}</nav>
<main id="article"><article>${article}</article>
<nav class="pages" aria-label="Previous and next chapter">${i > 0 ? navLink(pages[i - 1], false, `← ${pages[i - 1].title}`) : '<span></span>'}${i + 1 < pages.length ? navLink(pages[i + 1], false, `${pages[i + 1].title} →`) : ''}</nav>
<footer><a href="${repository}/blob/main/docs/${file}.md">Read the Markdown</a> · <a href="safety.html">Alpha safety guide</a></footer></main>
<aside><h2>On this page</h2>${local}</aside></div></body></html>`
}

const assets = readdirSync(join(source, 'assets'), { withFileTypes: true })
  .filter((f) => f.isFile() && /^[\w-]+\.(svg|webp|png|mp4|vtt|glb)$/.test(f.name))
  .map((f) => f.name)
// The handbook and application use the same mark and local typefaces.
const branding = ['mark.svg', 'atkinson.woff2', 'barlow.woff2', 'fonts.txt']
const rendered = pages.map(render)
for (const html of rendered)
  for (const [, file] of html.matchAll(/(?:href|src|poster)="assets\/([^"]+)"/g)) {
    if (!assets.includes(file) && !branding.includes(file)) throw Error(`Missing asset ${file}`)
  }
rmSync(site, { recursive: true, force: true })
mkdirSync(join(site, 'assets'), { recursive: true })
for (const f of assets) copyFileSync(join(source, 'assets', f), join(site, 'assets', f))
for (const f of branding) copyFileSync(join(root, 'packages/web/public', f), join(site, 'assets', f))
for (const f of ['style.css', 'guide.js']) copyFileSync(join(source, 'theme', f), join(site, f))
// Stable file names keep direct links working. A returning viewer should
// never get new captions with a cached cut of the film.
const revisions = new Map()
function stampAsset(_tag, attr, file) {
  if (!revisions.has(file)) {
    revisions.set(
      file,
      createHash('sha256')
        .update(readFileSync(join(site, file)))
        .digest('hex')
        .slice(0, 12),
    )
  }
  return `${attr}="${file}?v=${revisions.get(file)}"`
}
for (const [i, p] of pages.entries()) {
  const html = rendered[i].replace(/(src|poster|href)="(assets\/[\w.-]+|guide\.js|style\.css)"/g, stampAsset)
  writeFileSync(join(site, `${p.file}.html`), html)
}
writeFileSync(join(site, '.nojekyll'), '')
console.log(`Built ${pages.length} chapters and verified ${refs.length} handbook links in dist/docs`)
