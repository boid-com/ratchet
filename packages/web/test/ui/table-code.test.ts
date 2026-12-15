import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import CodeBlock from '../../src/lib/ui/CodeBlock.svelte'
import Table from '../../src/lib/ui/Table.svelte'
import type { Column } from '../../src/lib/ui/types.ts'

interface Row {
  id: string
  title: string
  tries: number
}

const rows: Row[] = [
  { id: 'T0002', title: 'Beetle enemy', tries: 3 },
  { id: 'T0001', title: 'Jump', tries: 1 },
  { id: 'T0003', title: 'Checkpoints', tries: 12 },
]
const columns: Column<Row>[] = [
  { id: 'id', label: 'Task', value: (r) => r.id },
  { id: 'title', label: 'Title' },
  { id: 'tries', label: 'Tries', value: (r) => r.tries, align: 'end' },
]
const cell = createRawSnippet((row: () => Row, column: () => Column<Row>) => ({
  render: () => `<span>${String(row()[column().id as keyof Row])}</span>`,
}))

const order = () =>
  screen
    .getAllByRole('row')
    .slice(1)
    .map((tr) => tr.getAttribute('data-key'))

describe('Table', () => {
  it('sorts by a sortable column, toggles direction and states it with aria-sort', async () => {
    render(Table<Row>, { props: { columns, rows, key: (r: Row) => r.id, cell, caption: 'Tasks' } })
    expect(order()).toEqual(['T0002', 'T0001', 'T0003'])
    const tries = screen.getByRole('columnheader', { name: /Tries/ })
    expect(tries.getAttribute('aria-sort')).toBe('none')
    expect(screen.getByRole('columnheader', { name: 'Title' }).getAttribute('aria-sort')).toBeNull()
    await fireEvent.click(within(tries).getByRole('button'))
    expect(tries.getAttribute('aria-sort')).toBe('ascending')
    expect(order()).toEqual(['T0001', 'T0002', 'T0003'])
    await fireEvent.click(within(tries).getByRole('button'))
    expect(tries.getAttribute('aria-sort')).toBe('descending')
    expect(order()).toEqual(['T0003', 'T0002', 'T0001'])
  })

  it('moves between rows with the keyboard and opens one with Enter', async () => {
    const onactivate = vi.fn()
    render(Table<Row>, { props: { columns, rows, key: (r: Row) => r.id, cell, caption: 'Tasks', onactivate } })
    const [first, second] = screen.getAllByRole('row').slice(1) as HTMLElement[]
    first?.focus()
    await fireEvent.keyDown(first as HTMLElement, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(second)
    await fireEvent.keyDown(second as HTMLElement, { key: 'k' })
    expect(document.activeElement).toBe(first)
    await fireEvent.keyDown(first as HTMLElement, { key: 'Enter' })
    expect(onactivate).toHaveBeenCalledWith(rows[0])
  })

  it('names itself for assistive technology and shows an empty state', () => {
    const empty = createRawSnippet(() => ({ render: () => '<p>No tasks yet</p>' }))
    render(Table<Row>, { props: { columns, rows: [], key: (r: Row) => r.id, cell, caption: 'Tasks', empty } })
    expect(screen.getByRole('table', { name: 'Tasks' })).toBeTruthy()
    expect(screen.getByText('No tasks yet')).toBeTruthy()
  })
})

describe('CodeBlock', () => {
  const code = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n')

  it('shows the first lines and offers the rest', async () => {
    render(CodeBlock, { props: { code, label: 'check output', maxLines: 10 } })
    expect(document.querySelector('pre')?.textContent).not.toContain('line 11')
    await fireEvent.click(screen.getByRole('button', { name: 'Show 20 more lines' }))
    expect(document.querySelector('pre')?.textContent).toContain('line 30')
    await fireEvent.click(screen.getByRole('button', { name: 'Show fewer lines' }))
    expect(document.querySelector('pre')?.textContent).not.toContain('line 30')
  })

  it('copies the whole text', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    render(CodeBlock, { props: { code, label: 'check output', maxLines: 5 } })
    await fireEvent.click(screen.getByRole('button', { name: 'Copy the check output' }))
    expect(writeText).toHaveBeenCalledWith(code)
  })
})
