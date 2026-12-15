const byId = (id) => document.getElementById(id)
const chapters = byId('chapters')
const menu = byId('menu')

function toggleMenu(open) {
  menu.setAttribute('aria-expanded', String(open))
  chapters.classList.toggle('open', open)
}
menu.addEventListener('click', () => toggleMenu(!chapters.classList.contains('open')))
const filter = byId('filter')
filter.addEventListener('input', () => {
  const query = filter.value.toLowerCase().trim()
  let count = 0
  for (const group of chapters.querySelectorAll('section')) {
    for (const a of group.querySelectorAll('a')) {
      a.hidden = !a.textContent.toLowerCase().includes(query)
      if (!a.hidden) count++
    }
    group.hidden = !group.querySelector('a:not([hidden])')
  }
  byId('empty').hidden = count > 0
})
document.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return
  if (event.key === '/' && event.target !== filter) {
    event.preventDefault()
    if (menu.offsetWidth) toggleMenu(true)
    filter.focus()
  }
  if (event.key === 'Escape') {
    if (chapters.classList.contains('open')) {
      toggleMenu(false)
      menu.focus()
    } else if (event.target === filter) filter.blur()
  }
})
for (const code of document.querySelectorAll('pre > code.language-bash')) {
  if (!navigator.clipboard) break
  const button = document.createElement('button')
  button.textContent = 'Copy'
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(code.textContent.trimEnd())
      button.textContent = 'Copied'
    } catch {
      button.textContent = 'Select text to copy'
    }
    setTimeout(() => {
      button.textContent = 'Copy'
    }, 2000)
  })
  code.parentElement.prepend(button)
}

const demo = document.querySelector('.example')
if (demo) {
  // Keep the same acceptance rule in the passing and failing cases.
  const scenarios = [
    [1, 'A shopper saved three notebooks. One survived the refresh. Can this change ship?', 'Run the check'],
    [1, 'Check failed. Expected 3, got 1. The agent can now reproduce the bug.', 'Apply the fix'],
    [3, 'The candidate now reads the saved count. Run the same check on this version.', 'Check again'],
    [3, 'Check passed. The candidate is ready for you to inspect. The original branch has not moved.', 'Start over'],
  ]
  let step = 0
  function show(n) {
    step = n
    const [value, note, action] = scenarios[n]
    byId('quantity').textContent = value
    byId('result').textContent = note
    byId('action').textContent = action
    demo.dataset.step = n
  }
  byId('action').addEventListener('click', () => show((step + 1) % scenarios.length))
  byId('reset').addEventListener('click', () => show(0))
  demo.hidden = false
  show(0)
}
