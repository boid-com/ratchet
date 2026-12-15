import type { TaskSpec, Template } from './templates.ts'

/** Every claim in the guided example has an executable check in the initial
 * commit. The scripted worker receives changes for src/ only. */
function step(id: string, title: string, goal: string, accept: string[], solution: string): TaskSpec {
  const file = `src/${id}.mjs`
  return { id, title, goal, accept, scope: [file], check: `node test/${id}.mjs`, solution: { [file]: `${solution}\n` } }
}

const empty = step(
  'empty',
  'Show an empty basket',
  'Explain what to do when the basket is empty. Remove the message once an item is added.',
  ['An empty basket invites the shopper to add an item.', 'A full basket hides the message.'],
  "export const emptyMessage = count => count === 0 ? 'Add an item to get started.' : ''",
)
const quantities = step(
  'quantities',
  'Keep quantities on refresh',
  'Restore the basket from a saved copy when the page opens. Discard invalid quantities.',
  ['Three notebooks still show a quantity of three.', 'A negative count is discarded.'],
  `export function restore(saved) {
  let items
  try { items = JSON.parse(saved) } catch { return [] }
  return Array.isArray(items) ? items.filter(item =>
    typeof item?.name === 'string' && Number.isSafeInteger(item.quantity) && item.quantity > 0
  ) : []
}`,
)
const checkout = step(
  'checkout',
  'Add a checkout button',
  'Disable checkout when there is nothing to buy. Show the number of items in the button.',
  ['The empty basket disables checkout.', 'The button shows the total quantity.'],
  `export function checkout(items) {
  const count = items.reduce((sum, item) => sum + item.quantity, 0)
  return {label: 'Checkout (' + count + ')', disabled: count === 0}
}`,
)

const assertImport = "import assert from 'node:assert/strict'\n"
export const BASKET: Template = {
  name: 'basket',
  goal: `# Goal

Build the shopping basket for a stationery shop.

## Success criteria

Show an empty state, keep valid quantities across refreshes and disable checkout for an empty basket.

## Constraints

Protect the checks in test/. Keep the example offline and dependency free.

## Non-goals

No payments, customer accounts or network calls.
`,
  protected: ['test/**'],
  files: {
    'README.md': '# Basket\n\nA disposable example shop. All products and actions are fictional.\n',
    'src/empty.mjs': "export const emptyMessage = () => ''\n",
    'src/quantities.mjs': 'export const restore = saved => JSON.parse(saved).map(item => ({ ...item, quantity: 1 }))\n',
    'src/checkout.mjs': "export const checkout = () => ({label: 'Checkout', disabled: false})\n",
    'test/empty.mjs':
      assertImport +
      `import {emptyMessage} from '../src/empty.mjs'
assert.equal(emptyMessage(0), 'Add an item to get started.')
assert.equal(emptyMessage(1), '')
`,
    'test/quantities.mjs':
      assertImport +
      `import {restore} from '../src/quantities.mjs'
const notebooks = {name: 'Notebook', quantity: 3}
const saved = JSON.stringify([notebooks, {name: 'Pencil', quantity: -1}])
assert.deepEqual(restore(saved), [notebooks])
assert.deepEqual(restore('not JSON'), [])
assert.deepEqual(restore('null'), [])
`,
    'test/checkout.mjs':
      assertImport +
      `import {checkout} from '../src/checkout.mjs'
assert.deepEqual(checkout([]), {label: 'Checkout (0)', disabled: true})
assert.deepEqual(checkout([{quantity: 3},{quantity: 1}]), {label:'Checkout (4)', disabled: false})
`,
  },
  tasks: { empty, quantities, checkout },
}
