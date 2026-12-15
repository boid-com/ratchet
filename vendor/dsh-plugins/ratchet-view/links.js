/**
 * Links into the Ratchet UI website (stage 1b, the owner's decision of 21 November: phone and computer both use the
 * website, so the conversation leads to it). With `websiteUrl` set, the status, each wake-up notice and each guard
 * refusal end with one link to the page that shows the matter; without it, no link is written.
 *
 * `PAGES` is the one table of the pages this plugin links to. `packages/web/test/ratchet-view-links.test.ts` matches
 * every entry against the UI's own route table (`packages/web/src/routes.ts`) and the question anchor against the id
 * the question card carries, so a renamed route fails a test instead of leaving a dead link.
 *
 * A link carries no token and nothing secret: the website asks for its own sign-in.
 */

const enc = encodeURIComponent

/** The website's pages, by what they show. Paths only; `websiteLink` puts the origin in front. */
export const PAGES = Object.freeze({
  projects: () => '/',
  now: (project) => `/p/${enc(project)}/now`,
  work: (project) => `/p/${enc(project)}/work`,
  task: (project, task) => `/p/${enc(project)}/tasks/${enc(task)}`,
  question: (project, question) => `/p/${enc(project)}/now#question-${enc(question)}`,
  review: (project) => `/p/${enc(project)}/review`,
  steer: (project) => `/p/${enc(project)}/steer`,
  settings: (project) => `/p/${enc(project)}/settings`,
})

/** What each page is called in a link. */
const TITLES = Object.freeze({
  projects: 'the project list',
  now: 'the Now page',
  work: 'the Work page',
  task: 'the task',
  question: 'the question',
  review: 'the Review page',
  steer: 'the Steer page',
  settings: 'the Settings page',
})

/**
 * The website's origin from the setting. Empty: no links. Anything but an `http:` or `https:` origin is refused with
 * a reason, so a sign-in, a query or a fragment (which could carry something secret) is never written into a message.
 * @param {unknown} value
 * @returns {{ origin: string | null, problem: string | null }}
 */
export function websiteOrigin(value) {
  if (value === undefined || value === null || value === '') return { origin: null, problem: null }
  let url
  try {
    url = new URL(String(value))
  } catch {
    return { origin: null, problem: 'websiteUrl is not a URL; no links are written' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { origin: null, problem: 'websiteUrl must be an http or https address; no links are written' }
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || url.pathname !== '/') {
    return { origin: null, problem: 'websiteUrl must be the website’s address only (as https://host:port); no links are written' }
  }
  return { origin: url.origin, problem: null }
}

/**
 * One line that ends a message with a link, or null when there is no website or no project to link into.
 * `markdown` for text a model reads and Android draws as markdown (tool results, guard refusals); `plain` for text
 * every client draws as it is (command output, notices). See VIEW1 1a (ii), (iii) and (i).
 * @param {string | null} origin from `websiteOrigin`
 * @param {keyof typeof PAGES} page
 * @param {string | null} project the UI's project id; null links to the project list
 * @param {{ form: 'markdown' | 'plain', id?: string }} options `id`: the task or question
 */
export function linkLine(origin, page, project, { form, id } = { form: 'plain' }) {
  if (origin === null) return null
  const where = project === null ? 'projects' : page
  const url = `${origin}${PAGES[where](project, id)}`
  const title = TITLES[where]
  return form === 'markdown' ? `Open [${title}](${url}) in the Ratchet UI.` : `Open ${title} in the Ratchet UI: ${url}`
}
