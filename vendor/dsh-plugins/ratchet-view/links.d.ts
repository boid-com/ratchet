/** Types of `links.js`, for the website's test that matches the pages against its routes. */
type Page = 'projects' | 'now' | 'work' | 'task' | 'question' | 'review' | 'steer' | 'settings'

export declare const PAGES: Readonly<Record<Page, (project: string, id?: string) => string>>
export declare function websiteOrigin(value: unknown): { origin: string | null; problem: string | null }
export declare function linkLine(
  origin: string | null,
  page: Page,
  project: string | null,
  options?: { form: 'markdown' | 'plain'; id?: string },
): string | null
