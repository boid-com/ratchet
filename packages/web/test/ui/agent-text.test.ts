import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import AgentText from '../../src/lib/ui/AgentText.svelte'
import { parseAgentMarkdown, safeHref } from '../../src/lib/ui/agent-markdown.ts'

const HOSTILE = [
  'Done. <script>window.__pwned = 1</script>',
  '<img src="https://evil.example/x.png" onerror="window.__pwned = 2">',
  '<a href="#" onclick="window.__pwned = 3">click</a>',
  '[open me](javascript:window.__pwned=4) and [data](data:text/html,<b>x</b>) and [ok](https://example.org/doc)',
  '![chart](https://evil.example/tracker.png)',
  '<iframe src="https://evil.example"></iframe><style>body{display:none}</style>',
].join('\n\n')

function assertInert(root: HTMLElement): void {
  expect(root.querySelector('script, iframe, style, img, object, embed, svg, form')).toBeNull()
  for (const el of root.querySelectorAll('*')) {
    for (const attr of el.attributes) expect(attr.name.startsWith('on'), `${el.tagName} has ${attr.name}`).toBe(false)
  }
  for (const a of root.querySelectorAll('a')) {
    expect(a.getAttribute('href')).toMatch(/^https:\/\//)
    expect(a.getAttribute('rel')).toContain('noopener')
  }
  expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined()
}

describe('AgentText renders agent text inert (WP B1.2, TESTING §4.5, SEC-4)', () => {
  it('as plain text: every tag is shown as its characters', () => {
    render(AgentText, { props: { text: HOSTILE, testid: 'agent' } })
    const root = screen.getByTestId('agent')
    assertInert(root)
    expect(root.textContent).toContain('<script>window.__pwned = 1</script>')
    expect(root.querySelector('a')).toBeNull()
  })

  it('as Markdown: scripts, handlers, javascript: links and remote images are none of them active', () => {
    render(AgentText, { props: { text: HOSTILE, markdown: true, testid: 'agent' } })
    const root = screen.getByTestId('agent')
    assertInert(root)
    expect(root.textContent).toContain('<script>')
    expect(root.textContent).toContain('open me')
    expect(root.textContent).toContain('[image: chart]')
    const links = [...root.querySelectorAll('a')]
    expect(links.map((a) => a.textContent)).toEqual(['ok'])
    expect(links[0]?.getAttribute('target')).toBe('_blank')
  })

  it('keeps ordinary Markdown structure', () => {
    render(AgentText, {
      props: {
        text: '## Result\n\nThe check **passes** now; see `npm test`.\n\n- one\n- two\n\n```\nok 1 - jumps\n```',
        markdown: true,
        testid: 'agent',
      },
    })
    const root = screen.getByTestId('agent')
    expect(root.querySelector('strong')?.textContent).toBe('passes')
    expect(root.querySelector('code')?.textContent).toBe('npm test')
    expect(root.querySelectorAll('li')).toHaveLength(2)
    expect(root.querySelector('pre')?.textContent).toBe('ok 1 - jumps')
  })

  it('attributes the text and cuts long text with a control for the rest', async () => {
    const text = `${'word '.repeat(600)}end`
    render(AgentText, { props: { text, author: 'The reviewer wrote:', maxChars: 200, testid: 'agent' } })
    const root = screen.getByTestId('agent')
    expect(root.textContent).toContain('The reviewer wrote:')
    expect(root.textContent).not.toContain('end')
    await fireEvent.click(screen.getByRole('button', { name: /Show all \(3,003 characters\)/ }))
    expect(root.textContent).toContain('end')
  })
})

describe('safeHref', () => {
  it.each([
    ['https://example.org/a', 'https://example.org/a'],
    ['http://127.0.0.1:8780/x', 'http://127.0.0.1:8780/x'],
    ['javascript:alert(1)', null],
    ['JAVASCRIPT:alert(1)', null],
    ['java\tscript:alert(1)', null],
    ['data:text/html,x', null],
    ['vbscript:x', null],
    ['/relative/path', null],
    ['', null],
  ])('%s → %s', (href, expected) => {
    expect(safeHref(href)).toBe(expected)
  })
})

describe('parseAgentMarkdown', () => {
  it('turns raw HTML into text and never throws', () => {
    const tree = parseAgentMarkdown('<div onclick="x">hi</div>')
    expect(JSON.stringify(tree)).toContain('<div onclick=\\"x\\">hi</div>')
    expect(() => parseAgentMarkdown('\u0000'.repeat(10))).not.toThrow()
  })
})
