/**
 * The progress page of `ratchet serve` (DESIGN.md section 10.2): one self-contained HTML document with
 * inline style and script and no external resource.
 *
 * `renderBody(state, now)` turns the `/api/state` document into the page's HTML. It is pure and uses
 * nothing outside itself, so the page's script carries its source text and runs the same function in the
 * browser every 5 seconds, and tests and `ratchet serve --once` run it in Node. Every text from the
 * records (titles, questions, reasons, stream lines) is escaped.
 *
 * The page's words are plain: none of ratchet's internal terms (`progress.INTERNAL_TERMS`).
 */
import { createHash } from 'node:crypto'

/**
 * The page's HTML for one state document.
 * @param {object} state the `/api/state` document (`serve.pageState`)
 * @param {number} now epoch milliseconds the relative times are measured from
 * @returns {string}
 */
export function renderBody(state, now) {
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
  const timeOf = (iso) => {
    const t = typeof iso === 'string' ? Date.parse(iso) : Number.NaN
    return Number.isFinite(t) ? t : null
  }
  const dur = (value) => {
    const minutes = Math.round(Math.max(0, value) / 60000)
    if (minutes < 1) return 'under a minute'
    if (minutes < 60) return `${minutes} min`
    const hours = Math.floor(minutes / 60)
    return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`
  }
  const ago = (iso) => (timeOf(iso) === null ? '' : `${dur(now - timeOf(iso))} ago`)
  const clock = (iso) => (timeOf(iso) === null ? '?' : new Date(timeOf(iso)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
  const num = (n) => (Number.isFinite(n) ? n.toLocaleString('en-US') : '-')
  const pct = (x) => (typeof x === 'number' && Number.isFinite(x) ? `${Math.round(x * 100)}%` : '-')
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`
  const who = (kind) => (kind === 'frontier' ? 'frontier model' : 'local model')
  const out = []

  // Header and summary.
  const head = state.headline ?? { state: 'idle', words: '' }
  out.push(`<header class="top"><h1>${esc(state.project)} <span class="sub">progress</span></h1>`)
  out.push(`<p class="pill s-${esc(head.state)}">${esc(head.words)}</p>`)
  out.push(`<p class="muted small">As of ${esc(clock(state.at))}; the page refreshes every 5 seconds.</p></header>`)
  out.push(`<section class="card summary">${(state.summary ?? []).map((line) => `<p>${esc(line)}</p>`).join('')}</section>`)

  const discovery = state.progress?.discovery
  // Explicit product decisions and run operations go to different audiences.
  const stops = state.stops ?? { holds: [], notices: [] }
  const waitingItems = []
  const productDecisions = state.progress?.needsYou ?? []
  out.push(`<section class="card"><h2>Waiting for you</h2>${productDecisions.length === 0
    ? '<p class="good">Nothing waits for you.</p>'
    : productDecisions.map((decision) => `<p>${esc(decision.question)}</p>`).join('')}</section>`)
  if (stops.halted) {
    waitingItems.push(`<div class="alert bad"><strong>ratchet stopped all work</strong>${stops.halted.at ? ` ${esc(ago(stops.halted.at))}` : ''}. The reason it gives: "${esc(stops.halted.reason)}". When it is safe, <code>ratchet unhalt</code> lets it work again.</div>`)
  }
  if (stops.paused) waitingItems.push('<div class="alert warn"><strong>Paused.</strong> No new work starts until you run <code>ratchet resume</code>; work already running finishes.</div>')
  for (const stop of stops.holds ?? []) waitingItems.push(`<div class="alert bad"><strong>New work is stopped:</strong> ${esc(stop.words)}${stop.since ? ` (for ${esc(dur(now - timeOf(stop.since)))})` : ''}.</div>`)
  for (const question of state.questions ?? []) {
    waitingItems.push([
      '<div class="question">',
      `<p class="q-about">${esc(question.about)}${question.taskTitle ? `: ${esc(question.taskTitle)}` : ''}</p>`,
      `<p class="q-text">${esc(question.question)}</p>`,
      question.recommendation ? `<p class="muted">Suggested answer: ${esc(question.recommendation)}</p>` : '',
      `<p class="small">Answer with <code>${esc(question.command)}</code>${question.createdAt ? ` <span class="muted">(asked ${esc(ago(question.createdAt))})</span>` : ''}</p>`,
      '</div>',
    ].join(''))
  }
  const review = state.review?.waiting ?? 0
  if (review > 0) waitingItems.push(`<div class="item">${esc(plural(review, 'finished change is', 'finished changes are'))} available for operator review: <code>ratchet review list</code>.</div>`)
  for (const notice of stops.notices ?? []) waitingItems.push(`<div class="item muted">${esc(notice.words)}.</div>`)
  if (waitingItems.length > 0) out.push(`<section class="card"><details><summary>Run operator details</summary>${waitingItems.join('')}</details></section>`)

  // Right now.
  const current = state.now ?? { activities: [] }
  const nowItems = []
  for (const activity of current.activities ?? []) {
    const started = timeOf(activity.startedAt)
    const lines = [`<div class="activity"><p class="act-head"><span class="dot"></span><strong>${esc(activity.words)}</strong>`]
    if (activity.place) lines.push(` <span class="chip">${esc(activity.place)}</span>`)
    if (started !== null) lines.push(` <span class="muted">for ${esc(dur(now - started))}</span>`)
    lines.push('</p>')
    if (activity.title || activity.taskId) lines.push(`<p>${esc(activity.title ?? activity.taskId)}${activity.attempt ? ` <span class="muted">(try ${esc(activity.attempt)})</span>` : ''}</p>`)
    if (activity.runner) lines.push(`<p class="muted small">By the ${esc(who(activity.runnerKind))} (${esc(activity.runner)}).</p>`)
    if (activity.detail) lines.push(`<p class="muted small">${esc(activity.detail)}</p>`)
    if (activity.stream) {
      const calls = `${num(activity.stream.toolCalls)} tool calls${activity.stream.toolBudget ? ` of about ${num(activity.stream.toolBudget)} it has time for` : ''}${activity.stream.partial ? ' (counted in the latest part only)' : ''}`
      lines.push(`<p class="small">${esc(calls)}; its latest steps:</p>`)
      lines.push(`<pre class="stream">${activity.stream.lines.length === 0 ? 'nothing yet' : activity.stream.lines.map(esc).join('\n')}</pre>`)
    }
    lines.push('</div>')
    nowItems.push(lines.join(''))
  }
  const holder = current.lock
  if (nowItems.length === 0) {
    nowItems.push(holder?.alive
      ? `<p>${esc(holder.words)} (process ${esc(holder.pid)}) has been busy since ${esc(clock(holder.startedAt))}, between steps.</p>`
      : '<p>Nothing is running right now.</p>')
  } else if (holder?.alive) {
    nowItems.push(`<p class="muted small">Part of ${esc(holder.words)} (process ${esc(holder.pid)}), busy since ${esc(clock(holder.startedAt))}.</p>`)
  }
  const waiting = state.waiting ?? []
  if (waiting.length > 0) {
    nowItems.push('<h3>Commands waiting for ratchet</h3><ul class="plain">')
    for (const entry of waiting) {
      const since = timeOf(entry.since)
      nowItems.push(`<li><code>ratchet ${esc(entry.command ?? '(a command)')}</code> has waited ${esc(since === null ? 'a while' : dur(now - since))} for the current run to finish <span class="muted">(process ${esc(entry.pid)})</span></li>`)
    }
    nowItems.push('</ul>')
  }
  out.push(`<section class="card"><h2>Right now</h2>${nowItems.join('')}</section>`)

  if (discovery) {
    const labels = { accepted: 'Accepted by client', 'specification-review': 'Specification needs approval', 'waiting-for-dependencies': 'Waiting for an earlier review', 'changes-requested': 'Changes requested', 'client-review': 'Ready for your review', 'ready-to-build': 'Ready to build in isolation', 'technical-failed': 'Technical checks need fixing', 'preview-changed': 'A fresh preview is needed' }
    out.push('<section class="card review-plan"><h2>Product plan and isolated reviews</h2><p>' + esc(discovery.summary) + '</p>')
    out.push('<details id="discovery-brief"><summary>Original client brief</summary><pre class="client-brief">' + esc(discovery.brief ?? '') + '</pre></details>')
    if (discovery.revision) out.push('<p class="small">Plan revision: <code>' + esc(discovery.revision.slice(0, 12)) + '</code></p>')
    out.push('<details id="discovery-questions"' + (discovery.questions.some((q) => q.required && !q.answer) ? ' open' : '') + '><summary>Client questions and decisions</summary>')
    for (const q of discovery.questions) out.push('<p><strong>' + esc(q.prompt) + '</strong><br>' + esc(q.answer ?? (q.required ? 'Your answer is needed.' : 'Optional detail.')) + '</p>')
    out.push('</details><details id="discovery-requirements"><summary>Requirements and exclusions</summary><ul>')
    for (const r of discovery.requirements ?? []) out.push('<li><strong>' + esc(r.id) + ' (' + esc(r.disposition) + ')</strong>: ' + esc(r.source) + '<ul>' + r.acceptance.map((a) => '<li>' + esc(a) + '</li>').join('') + '</ul></li>')
    out.push('</ul></details>')
    for (const e of discovery.elements) {
      out.push('<details class="area" id="discovery-element-' + esc(e.id) + '"' + (['client-review', 'ready-to-build', 'changes-requested'].includes(e.state) ? ' open' : '') + '><summary><strong>' + esc(e.title) + '</strong> — ' + esc(e.state === 'accepted' && e.acceptedBy === 'checks' ? 'Accepted by delegated checks' : labels[e.state] ?? e.state) + '</summary>')
      out.push('<p class="small"><strong>Review decision:</strong> ' + (e.reviewBy === 'checks' ? 'Delegated to the declared technical checks' : 'Client') + '</p>')
      out.push('<p>' + esc(e.outcome) + '</p><p><strong>Review in isolation:</strong> ' + esc(e.isolation) + '</p>')
      if (e.constraints?.length) out.push('<p class="small">Constraints: ' + esc(e.constraints.map((id) => discovery.requirements.find((r) => r.id === id)?.source ?? id).join('; ')) + '</p>')
      if (e.dependsOn.length) out.push('<p class="small">Builds on: ' + esc(e.dependsOn.map((id) => discovery.elements.find((parent) => parent.id === id)?.title ?? id).join(', ')) + '</p>')
      out.push('<h3>Acceptance checklist</h3><ol>' + e.criteria.map((c) => '<li>' + esc(c) + '</li>').join('') + '</ol>')
      out.push('<h3>Try it yourself</h3><ol>' + e.reviewSteps.map((s) => '<li>' + esc(s) + '</li>').join('') + '</ol>')
      for (const a of e.artifacts) {
        const href = '/api/discovery/artifact/' + encodeURIComponent(e.presentation) + '/' + encodeURIComponent(a.sha256)
        out.push('<p><a href="' + href + '" target="_blank" rel="noopener">Open preserved preview: ' + esc(a.label) + '</a></p>')
        if (a.kind === 'image' && /\.(png|jpe?g|webp|gif)$/i.test(a.stored)) out.push('<img class="review-image" src="' + href + '" alt="' + esc(a.label) + '">')
        if (a.url && /^https?:\/\//i.test(a.url)) out.push('<p><a href="' + esc(a.url) + '" target="_blank" rel="noopener noreferrer">Open interactive demo</a> <span class="muted small">Live demo; the preserved preview above identifies the reviewed version.</span></p>')
      }
      if (e.presentation) out.push('<p class="small">Preview ' + esc(e.presentation.slice(0, 12)) + '. Technical checks: ' + (e.checkCount === 0 ? 'client judgment only; none specified.' : e.technicalPassed ? 'passed.' : 'not passed; this cannot be accepted yet.') + '</p>')
      if (e.feedback) out.push('<p><strong>Your feedback:</strong> ' + esc(e.feedback) + '</p>')
      out.push('</details>')
    }
    out.push('<p class="muted small">Approving the specification does not approve the built result. Tell your planning agent which preview and checklist items you accept, or what should change.</p></section>')
  }

  // Progress toward the goal.
  const progress = state.progress ?? { areas: [], struggling: [], pace: null }
  const goal = ['<section class="card"><h2>Progress toward the goal</h2>']
  if (progress.requirements) {
    const required = progress.requirements.filter((r) => r.disposition === 'required')
    goal.push(`<p><strong>${required.filter((r) => r.state === 'pass').length}/${required.length} required behaviors verified on the current version</strong></p>`)
    goal.push('<ul>' + progress.requirements.map((r) => `<li>${esc(r.source)}: ${esc(r.state)}</li>`).join('') + '</ul>')
  }
  if (progress.manager?.result?.summary) goal.push(`<p><strong>Hourly manager:</strong> ${esc(progress.manager.result.summary)}</p>`)
  if (progress.areas.length === 0) goal.push('<p>No tasks yet.</p>')
  for (const area of progress.areas) {
    const total = area.done + area.now.length + area.queued
    const parts = [`${area.done} finished`]
    if (area.awaitingOperatorReview > 0) parts.push(`${area.awaitingOperatorReview} available for operator review`)
    if (area.now.length > 0) parts.push(`${area.now.length} being built`)
    if (area.queued > 0) parts.push(`${area.queued} planned`)
    const width = (n) => (total === 0 ? 0 : (n / total) * 100).toFixed(2)
    const doneWidth = width(area.done)
    const nowWidth = width(area.now.length)
    goal.push(`<div class="area"><p class="area-head"><strong>${esc(area.name)}</strong> <span class="muted">${esc(parts.join(', '))}</span></p>`)
    goal.push(`<svg class="bar" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true"><rect class="b-rest" x="0" y="0" width="100" height="4"/><rect class="b-done" x="0" y="0" width="${doneWidth}" height="4"/><rect class="b-now" x="${doneWidth}" y="0" width="${nowWidth}" height="4"/></svg>`)
    const items = []
    for (const task of area.recent.slice(0, 4)) items.push(`<li><span class="tag t-done">done ${esc(ago(task.at))}</span> ${esc(task.title)}</li>`)
    if (area.recent.length > 4) items.push(`<li class="muted">and ${esc(area.recent.length - 4)} more finished today</li>`)
    for (const task of area.now) items.push(`<li><span class="tag t-now">being built${task.startedAt ? ` for ${esc(dur(now - timeOf(task.startedAt)))}` : ''}</span> ${esc(task.title)}</li>`)
    for (const task of area.next.slice(0, 3)) items.push(`<li><span class="tag t-next">next</span> ${esc(task.title)}</li>`)
    if (items.length > 0) goal.push(`<ul class="plain">${items.join('')}</ul>`)
    goal.push('</div>')
  }
  if ((progress.struggling ?? []).length > 0) {
    goal.push('<h3>Not going well</h3><ul class="plain">')
    for (const task of progress.struggling) goal.push(`<li>${esc(task.title)}: ${esc(plural(task.attempts, 'try', 'tries'))}; last time ${esc(task.reason)}</li>`)
    goal.push('</ul>')
  }
  if (progress.pace) {
    const pace = progress.pace
    goal.push(`<p>Pace: ${esc(pace.finished)} finished in the last ${esc(pace.sinceHours)} hours${pace.lastFinishedMinutesAgo === null ? '' : `; the latest ${esc(dur(pace.lastFinishedMinutesAgo * 60000))} ago`}.</p>`)
  }
  goal.push('</section>')
  out.push(goal.join(''))

  // The last 24 hours.
  const tries = state.timeline?.tries ?? []
  const start = timeOf(state.timeline?.since) ?? now - 86400000
  const span = Math.max(1, now - start)
  const strip = ['<svg class="strip" viewBox="0 0 1000 34" preserveAspectRatio="none" aria-hidden="true"><rect class="lane" x="0" y="4" width="1000" height="18"/>']
  for (let hour = 6; hour < 24; hour += 6) strip.push(`<line class="grid" x1="${hour * 1000 / 24}" y1="0" x2="${hour * 1000 / 24}" y2="26"/>`)
  for (const entry of tries) {
    const from = Math.max(start, timeOf(entry.startedAt) ?? start)
    const to = entry.endedAt === null ? now : Math.max(from, timeOf(entry.endedAt) ?? from)
    const x = ((from - start) / span) * 1000
    const w = Math.max(3, ((to - from) / span) * 1000)
    strip.push(`<rect class="r-${esc(entry.result)}" x="${x.toFixed(1)}" y="4" width="${w.toFixed(1)}" height="18"><title>${esc(entry.title)}: ${esc(entry.words)}</title></rect>`)
  }
  strip.push('</svg>')
  const axis = '<p class="axis small muted"><span>24 h ago</span> <span>18 h</span> <span>12 h</span> <span>6 h</span> <span>now</span></p>'
  const legend = `<p class="legend small">${[['done', 'kept'], ['failed', 'failed'], ['waiting', 'waiting for review'], ['other', 'interrupted or not counted'], ['running', 'running']].map(([result, words]) => `<span class="entry"><span class="key r-${result}"></span>${words}</span>`).join(' ')}</p>`
  const rows = tries.map((entry) => [
    `<li class="try"><span class="when">${esc(clock(entry.startedAt))} to ${entry.endedAt === null ? 'now' : esc(clock(entry.endedAt))}:</span>`,
    `<span class="what"><span class="key r-${esc(entry.result)}"></span>${esc(entry.title)}</span>`,
    `<span class="how muted small">${esc(entry.words)}; ${esc(who(entry.runnerKind))}${entry.runner ? ` (${esc(entry.runner)})` : ''}${Number.isFinite(entry.toolCalls) && entry.toolCalls > 0 ? `, ${esc(num(entry.toolCalls))} tool calls` : ''}</span></li>`,
  ].join(' '))
  out.push(`<section class="card"><h2>The last 24 hours</h2>${strip.join('')}${axis}${legend}${tries.length === 0 ? '<p>No tries in the last 24 hours.</p>' : `<details id="tries"${tries.length <= 8 ? ' open' : ''}><summary>${esc(plural(tries.length, 'try', 'tries'))}, newest first</summary><ul class="plain tries">${rows.join('')}</ul></details>`}</section>`)

  // Who did the work.
  const share = state.share?.last24h
  const work = ['<section class="card"><h2>Who did the work</h2>']
  if (share) {
    const row = (label, pick, show) => `<tr><th scope="row">${label}</th><td>${esc(show(pick(share.local)))}</td><td>${esc(show(pick(share.frontier)))}</td></tr>`
    work.push('<table><thead><tr><th>Last 24 hours</th><th>Local model</th><th>Frontier model</th></tr></thead><tbody>')
    work.push(row('Tries', (r) => r.attempts, num))
    work.push(row('Tool calls', (r) => r.toolCalls, num))
    work.push(row('Output tokens', (r) => r.outputTokens, num))
    work.push(row('Time writing code', (r) => r.ms, (ms) => (ms > 0 ? dur(ms) : '-')))
    work.push(row('Changes kept', (r) => r.accepted, num))
    work.push('</tbody></table>')
    const local = share.localShare
    work.push(local.toolCalls === null && local.accepted === null
      ? '<p>No work was done in the last 24 hours.</p>'
      : `<p>The local model did ${esc(pct(local.toolCalls))} of the tool calls and ${esc(pct(local.accepted))} of the kept changes (the aim is about 90%).</p>`)
    const all = state.share.allTime?.localShare
    if (all && all.toolCalls !== null) work.push(`<p class="muted small">Over the whole record: ${esc(pct(all.toolCalls))} of the tool calls and ${esc(pct(all.accepted))} of the kept changes by the local model.</p>`)
  }
  const today = state.share?.frontierToday
  if (today) {
    work.push(`<p>Frontier model today: ${esc(num(today.calls))} calls${today.maxCalls ? ` of ${esc(num(today.maxCalls))}` : ''}, about $${esc(Number(today.usd).toFixed(2))}${today.maxUsd ? ` of $${esc(Number(today.maxUsd).toFixed(2))}` : ''} (planning, review and any coding).</p>`)
  }
  if (state.localBusy) work.push(`<p>Estimated local model activity: ${esc(pct(state.localBusy.share))} of the last 24 hours (${esc(dur(state.localBusy.ms))}); this is not measured GPU utilization.</p>`)
  const stopped = state.stoppedForHuman
  if (stopped && discovery) {
    work.push(`<p>Time stopped for operator action: ${esc(dur(stopped.ms))} in the last 24 hours. Planned product reviews are listed above.</p>`)
  } else if (stopped) {
    work.push(stopped.ms === 0
      ? '<p>Work never stopped for operator action in the last 24 hours.</p>'
      : `<p>Work stopped for operator action for ${esc(dur(stopped.ms))} in the last 24 hours${stopped.now ? ', and does now' : ''}.</p>`)
  }
  work.push('</section>')
  out.push(work.join(''))
  return out.join('\n')
}

/** The page's style sheet. */
const STYLE = `
:root { color-scheme: light dark; --bg: #f6f7f9; --card: #ffffff; --ink: #1d2330; --muted: #5d6675; --line: #e2e5ea;
  --good: #1f8a4c; --bad: #c0392b; --warn: #b7791f; --now: #2f6fde; --rest: #d9dde3; --other: #8a94a3; --code: #eef1f5; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #12151b; --card: #1b1f27; --ink: #e6e9ee; --muted: #9aa3b2; --line: #2b313c;
    --good: #3fbf74; --bad: #ef6b5b; --warn: #e2a84b; --now: #5b93f0; --rest: #343b47; --other: #6f7987; --code: #262b35; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
main { max-width: 920px; margin: 0 auto; padding: 16px; }
h1 { font-size: 1.4rem; margin: 0 0 6px; } h1 .sub { color: var(--muted); font-weight: 400; }
h2 { font-size: 1.05rem; margin: 0 0 10px; } h3 { font-size: .95rem; margin: 14px 0 6px; }
p { margin: 4px 0; } .small { font-size: .85rem; } .muted { color: var(--muted); } .good { color: var(--good); }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin: 12px 0; }
.summary p { margin: 2px 0; }
.pill { display: inline-block; padding: 4px 12px; border-radius: 999px; font-weight: 600; background: var(--rest); }
.s-working { background: var(--now); color: #fff; } .s-stopped { background: var(--bad); color: #fff; }
.s-paused { background: var(--warn); color: #fff; } .s-busy { background: var(--other); color: #fff; }
.alert { border-left: 4px solid var(--warn); padding: 6px 10px; margin: 8px 0; background: var(--code); border-radius: 4px; }
.alert.bad { border-color: var(--bad); }
.question { border-left: 4px solid var(--now); padding: 6px 10px; margin: 8px 0; background: var(--code); border-radius: 4px; }
.q-about { font-weight: 600; } .q-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.item { margin: 8px 0; }
code { background: var(--code); padding: 1px 5px; border-radius: 4px; font-size: .85em; overflow-wrap: anywhere; }
.review-plan { min-width: 0; overflow-wrap: anywhere; }
.client-brief { white-space: pre-wrap; overflow-wrap: anywhere; max-width: 100%; }
.review-image { max-width: 100%; max-height: 460px; object-fit: contain; border-radius: 8px; }
summary { cursor: pointer; padding: 8px 0; }
.activity { border-top: 1px solid var(--line); padding: 8px 0; } .activity:first-of-type { border-top: 0; }
.dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; background: var(--now); margin-right: 7px; animation: pulse 1.6s infinite; }
@keyframes pulse { 50% { opacity: .3; } }
@media (prefers-reduced-motion: reduce) { .dot { animation: none; } }
.chip { display: inline-block; font-size: .8rem; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--muted); }
pre.stream { background: var(--code); border-radius: 6px; padding: 8px 10px; font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
  max-height: 260px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; margin: 6px 0 0; }
ul.plain { list-style: none; padding: 0; margin: 6px 0; } ul.plain li { margin: 3px 0; overflow-wrap: anywhere; }
.area { margin: 10px 0 14px; } .area-head { margin-bottom: 4px; }
svg.bar { display: block; width: 100%; height: 8px; border-radius: 4px; overflow: hidden; }
.b-rest { fill: var(--rest); } .b-done { fill: var(--good); } .b-now { fill: var(--now); }
.tag { display: inline-block; font-size: .75rem; padding: 0 7px; border-radius: 4px; margin-right: 4px; color: #fff; }
.t-done { background: var(--good); } .t-now { background: var(--now); } .t-next { background: var(--other); }
svg.strip { display: block; width: 100%; height: 34px; }
.lane { fill: var(--rest); } .grid { stroke: var(--line); stroke-width: 2; }
.r-done { fill: var(--good); background: var(--good); } .r-failed { fill: var(--bad); background: var(--bad); }
.r-waiting { fill: var(--warn); background: var(--warn); } .r-other { fill: var(--other); background: var(--other); }
.r-running { fill: var(--now); background: var(--now); }
.axis { display: flex; justify-content: space-between; margin: 0 0 6px; }
.key { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin: 0 4px 0 8px; vertical-align: -1px; }
.legend .entry { white-space: nowrap; margin-right: 10px; } .legend .key { margin-left: 0; }
li.try { display: grid; grid-template-columns: max-content 1fr; column-gap: 10px; padding: 4px 0; border-top: 1px solid var(--line); }
li.try .when { white-space: nowrap; font-variant-numeric: tabular-nums; }
li.try .how { grid-column: 2; } li.try .what .key { margin-left: 0; }
details summary { cursor: pointer; color: var(--muted); margin: 6px 0; }
table { border-collapse: collapse; width: 100%; margin: 4px 0 8px; font-variant-numeric: tabular-nums; }
th, td { text-align: right; padding: 4px 8px; border-bottom: 1px solid var(--line); } th:first-child { text-align: left; }
thead th { color: var(--muted); font-weight: 500; }
#banner { background: var(--bad); color: #fff; padding: 8px 12px; border-radius: 8px; margin: 12px 0 0; }
@media (max-width: 560px) { li.try { grid-template-columns: 1fr; } li.try .how { grid-column: 1; } }
`

/** The page's script after `renderBody`: fetch the state, draw, repeat. */
const CLIENT = `
const root = document.getElementById('root')
const banner = document.getElementById('banner')
let last = null
let receivedAt = 0
function draw() {
  if (last === null) return
  const open = new Set(Array.from(document.querySelectorAll('details[id]')).filter((d) => d.open).map((d) => d.id))
  const closed = new Set(Array.from(document.querySelectorAll('details[id]')).filter((d) => !d.open).map((d) => d.id))
  root.innerHTML = renderBody(last, Date.parse(last.at) + (Date.now() - receivedAt))
  for (const d of document.querySelectorAll('details[id]')) {
    if (open.has(d.id)) d.open = true
    if (closed.has(d.id)) d.open = false
  }
  for (const pre of document.querySelectorAll('pre.stream')) pre.scrollTop = pre.scrollHeight
  document.title = last.project + ': ' + (last.headline ? last.headline.words : 'progress')
}
async function refresh() {
  try {
    const response = await fetch('/api/state', { cache: 'no-store' })
    const body = await response.json()
    if (!response.ok) throw new Error(body && body.error ? body.error.message : 'HTTP ' + response.status)
    last = body
    receivedAt = Date.now()
    banner.hidden = true
  } catch (error) {
    banner.hidden = false
    banner.textContent = 'The page cannot reach ratchet serve right now (' + (error && error.message ? error.message : error) + ').' + (last ? ' It shows what it last saw.' : '')
  }
  draw()
}
refresh()
setInterval(refresh, 5000)
`

/** The page's script: the renderer and the client loop. */
const SCRIPT = `${renderBody.toString()}\n${CLIENT}`

/**
 * The `sha256-...` sources of the page's inline script and style, for its content security policy.
 * @returns {{ script: string, style: string }}
 */
export function pageScriptHashes() {
  const hash = (text) => `sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}`
  return { script: hash(SCRIPT), style: hash(STYLE) }
}

/**
 * The whole page: `GET /` of `ratchet serve`.
 * @returns {string}
 */
export function pageHtml() {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex">',
    '<title>ratchet progress</title>',
    `<style>${STYLE}</style>`,
    '</head><body><main>',
    '<p id="banner" hidden></p>',
    '<div id="root"><p class="muted">Loading the progress page...</p></div>',
    '<noscript><p>This page needs JavaScript to show the progress.</p></noscript>',
    '</main>',
    `<script>${SCRIPT}</script>`,
    '</body></html>',
    '',
  ].join('\n')
}

/** Named HTML entities the renderer writes. */
const ENTITIES = Object.freeze({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" })

/**
 * HTML as plain text: tags removed (scripts, styles and, unless `drawings`, SVG drawings entirely),
 * entities decoded, one line per block.
 * @param {string} html
 * @param {{ drawings?: boolean }} [options] keep the text inside SVG drawings (their hover titles)
 * @returns {string}
 */
export function htmlText(html, { drawings = false } = {}) {
  const visible = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '')
  const text = (drawings ? visible : visible.replace(/<svg[\s\S]*?<\/svg>/g, ''))
    .replace(/<\/(p|div|li|h1|h2|h3|tr|section|header|summary|pre|title)>/g, '\n')
    .replace(/<(br|ul|table)\b[^>]*>/g, '\n')
    .replace(/<\/t[dh]>/g, '  ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity])
  return text.split('\n').map((line) => line.trimEnd()).filter((line, index, all) => line.trim() !== '' || (index > 0 && all[index - 1].trim() !== '')).join('\n').trim()
}

/**
 * The page as plain text, for `ratchet serve --once` and for tests of its words.
 * @param {object} state the `/api/state` document
 * @param {number} now epoch milliseconds
 * @returns {string}
 */
export function pageText(state, now) {
  return htmlText(renderBody(state, now))
}
