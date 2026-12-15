/**
 * Agent-written Markdown, reduced to a small tree that can only describe inert content (SEC-4,
 * ARCHITECTURE §9.2). marked's lexer reads the text; this module keeps headings, paragraphs, emphasis,
 * code, lists, quotes, rules, tables and links, and turns everything else into plain text:
 *
 * - raw HTML (`<script>`, `<img onerror=…>`, …) becomes its literal text;
 * - a link keeps its target only when it is `http:` or `https:`; any other scheme (`javascript:`, `data:`,
 *   relative paths that mean nothing here) leaves only the link's words;
 * - an image is never loaded: it becomes the words "image: <alt text>".
 *
 * The Svelte components render this tree with text interpolation only, never `{@html}`.
 */
import { lexer, type Token, type Tokens } from 'marked'

export type Inline =
  | { k: 'text'; text: string }
  | { k: 'strong' | 'em' | 'del'; children: Inline[] }
  | { k: 'code'; text: string }
  | { k: 'link'; href: string | null; children: Inline[] }
  | { k: 'image'; alt: string }
  | { k: 'br' }

export type Block =
  | { k: 'heading'; level: number; children: Inline[] }
  | { k: 'paragraph'; children: Inline[] }
  | { k: 'code'; text: string; lang: string }
  | { k: 'list'; ordered: boolean; start: number; items: Block[][] }
  | { k: 'quote'; children: Block[] }
  | { k: 'rule' }
  | { k: 'table'; header: Inline[][]; rows: Inline[][][] }

/** A link target safe to open from the interface, or null. */
export function safeHref(href: string | undefined | null): string | null {
  if (!href) return null
  const trimmed = href.trim()
  // Browsers ignore control characters and whitespace inside a scheme; refuse anything that has them.
  for (const char of trimmed) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x20 || code === 0x7f) return null
  }
  try {
    const url = new URL(trimmed)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

function inlines(tokens: Token[] | undefined, fallback: string): Inline[] {
  if (!tokens || tokens.length === 0) return fallback ? [{ k: 'text', text: fallback }] : []
  const out: Inline[] = []
  for (const token of tokens) {
    switch (token.type) {
      case 'strong':
      case 'em':
      case 'del': {
        const t = token as Tokens.Strong | Tokens.Em | Tokens.Del
        out.push({ k: token.type, children: inlines(t.tokens, t.text) })
        break
      }
      case 'codespan':
        out.push({ k: 'code', text: (token as Tokens.Codespan).text })
        break
      case 'link': {
        const t = token as Tokens.Link
        out.push({ k: 'link', href: safeHref(t.href), children: inlines(t.tokens, t.text) })
        break
      }
      case 'image':
        out.push({ k: 'image', alt: (token as Tokens.Image).text || 'no description' })
        break
      case 'br':
        out.push({ k: 'br' })
        break
      case 'text': {
        const t = token as Tokens.Text
        if (t.tokens && t.tokens.length > 0) out.push(...inlines(t.tokens, t.text))
        else out.push({ k: 'text', text: unescapeEntities(t.text) })
        break
      }
      case 'escape':
        out.push({ k: 'text', text: (token as Tokens.Escape).text })
        break
      default:
        // html, tags and anything unknown: the literal source, as text.
        out.push({ k: 'text', text: token.raw })
    }
  }
  return out
}

/** marked escapes some characters in text tokens; the tree holds the characters themselves. */
function unescapeEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39);/g, (entity) => {
    const map: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }
    return map[entity] ?? entity
  })
}

function blocks(tokens: Token[]): Block[] {
  const out: Block[] = []
  for (const token of tokens) {
    switch (token.type) {
      case 'space':
        break
      case 'heading': {
        const t = token as Tokens.Heading
        out.push({ k: 'heading', level: Math.min(6, Math.max(1, t.depth)), children: inlines(t.tokens, t.text) })
        break
      }
      case 'paragraph': {
        const t = token as Tokens.Paragraph
        out.push({ k: 'paragraph', children: inlines(t.tokens, t.text) })
        break
      }
      case 'text': {
        const t = token as Tokens.Text
        out.push({ k: 'paragraph', children: inlines(t.tokens, t.text) })
        break
      }
      case 'code': {
        const t = token as Tokens.Code
        out.push({ k: 'code', text: t.text, lang: t.lang ?? '' })
        break
      }
      case 'list': {
        const t = token as Tokens.List
        out.push({
          k: 'list',
          ordered: t.ordered,
          start: typeof t.start === 'number' ? t.start : 1,
          items: t.items.map((item) => blocks(item.tokens)),
        })
        break
      }
      case 'blockquote':
        out.push({ k: 'quote', children: blocks((token as Tokens.Blockquote).tokens) })
        break
      case 'hr':
        out.push({ k: 'rule' })
        break
      case 'table': {
        const t = token as Tokens.Table
        out.push({
          k: 'table',
          header: t.header.map((cell) => inlines(cell.tokens, cell.text)),
          rows: t.rows.map((row) => row.map((cell) => inlines(cell.tokens, cell.text))),
        })
        break
      }
      default:
        // html blocks, definitions and anything unknown: the literal source, as a paragraph of text.
        if (token.raw.trim() !== '') out.push({ k: 'paragraph', children: [{ k: 'text', text: token.raw.trimEnd() }] })
    }
  }
  return out
}

/** Parse agent-written Markdown into an inert tree. Never throws: unparseable text comes back as text. */
export function parseAgentMarkdown(source: string): Block[] {
  try {
    return blocks(lexer(source, { gfm: true }))
  } catch {
    return [{ k: 'paragraph', children: [{ k: 'text', text: source }] }]
  }
}
