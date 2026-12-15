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
  if (event.key === '/' && !event.target.closest('input, select, textarea, video')) {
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

// Visitors advance the clock, never a real job. The delivery task stays on
// hold across the independent subtotal check until the visitor answers it.
const demo = document.querySelector('.example')
if (demo) {
  const steps = [
    {
      time: '6 pm',
      role: 'planner',
      jobs: ['Ready', 'Queued', 'Queued'],
      text: 'You write down that three $4 notebooks should still cost $12 after a reload. The planner splits checkout into jobs.',
    },
    {
      time: '9 pm',
      role: 'worker',
      jobs: ['First try stalled', 'Queued', 'Ready'],
      text: 'The worker keeps changing the save button. The same error comes back. Ratchet stops this attempt and keeps its log.',
    },
    {
      time: '10 pm',
      role: 'coach',
      jobs: ['Passed on retry', 'Next', 'Ready'],
      text: 'A coach spots that the saved data already says three. A new worker fixes how the page reads it. The reload check passes.',
    },
    {
      time: '1 am',
      role: 'worker',
      jobs: ['Accepted', 'Needs your answer', 'Running'],
      text: 'What should delivery cost? That job has to wait. Another worker can add up the notebooks without knowing the fee.',
    },
    {
      time: '8 am',
      role: 'auditor',
      jobs: ['Accepted', 'Needs your answer', 'Accepted'],
      text: 'The subtotal check found $12 after reload. You have two changes to review. Should the shop open with free pickup only?',
    },
    {
      time: '8:05 am',
      role: 'planner',
      jobs: ['Accepted', 'Revise the plan', 'Accepted'],
      text: 'Your decision goes into the next brief. The planner can propose a pickup check. The earlier fixes stay on the integration branch.',
    },
    {
      time: '8:05 am',
      role: 'manager',
      jobs: ['Accepted', 'Still waiting', 'Accepted'],
      text: 'Delivery stays on hold. You can review the other two changes now. The shop still has no delivery policy.',
    },
  ]
  const forward = byId('action')
  const skip = byId('skip')
  const reset = byId('reset')
  let step = 0
  let timer
  const morning = 4
  function show(index, play = false) {
    clearTimeout(timer)
    step = index
    const state = steps[step]
    byId('time').textContent = state.time
    const actor = byId('actor')
    actor.href = `agents.html#${state.role}`
    actor.textContent = state.role[0].toUpperCase() + state.role.slice(1)
    actor.dataset.role = state.role
    for (const [i, id] of ['basket', 'delivery', 'subtotal'].entries()) {
      const label = byId(id)
      label.textContent = state.jobs[i]
      label.dataset.tone =
        state.jobs[i].startsWith('Accept') || state.jobs[i].startsWith('Passed')
          ? 'pass'
          : state.jobs[i].match(/answer|waiting|stalled/)
            ? 'wait'
            : 'normal'
    }
    byId('result').textContent = state.text
    forward.textContent =
      step > morning
        ? 'Revisit decision'
        : step === morning
          ? 'Free pickup only'
          : play
            ? 'Pause clock'
            : step
              ? 'Continue the shift'
              : 'Run the night shift'
    skip.hidden = step > morning
    skip.textContent = step === morning ? 'Decide later' : 'Skip to morning'
    reset.hidden = step === 0
    timer = play && step < morning ? setTimeout(() => show(step + 1, step + 1 < morning), 5100) : undefined
  }
  forward.addEventListener('click', () => {
    if (step >= morning) show(step === morning ? 5 : morning)
    else if (timer) show(step)
    else show(step + 1, step + 1 < morning)
  })
  skip.addEventListener('click', () => {
    show(step === morning ? 6 : morning)
    forward.focus({ preventScroll: true })
  })
  reset.addEventListener('click', () => {
    show(0)
    forward.focus({ preventScroll: true })
  })
  // Stop at the current event if the visitor switches tabs.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && timer) show(step)
  })
  show(0)
  demo.hidden = false
}

const movie = document.querySelector('.screen video')
if (movie) {
  const seek = document.querySelector('.seek')
  const scene = byId('scene')
  const button = byId('play')
  seek.hidden = false
  const play = async () => {
    movie.currentTime = Number(scene.value)
    movie.scrollIntoView({ block: 'center' })
    movie.focus({ preventScroll: true })
    try {
      await movie.play()
    } catch {
      // Playback may require a second gesture. Leave native controls in reach.
    }
  }
  button.addEventListener('click', play)

  // The transcript remains ordinary Markdown when read on GitHub or without JS.
  const labels = new Map(Array.from(scene.options, (option) => [option.textContent.replace(/\s+/g, ' '), option.value]))
  for (const heading of document.querySelectorAll('#transcript ~ p > strong:only-child')) {
    const value = labels.get(heading.textContent)
    if (!value) continue
    const link = document.createElement('a')
    link.textContent = heading.textContent
    link.href = '#film'
    link.addEventListener('click', (event) => {
      event.preventDefault()
      scene.value = value
      play()
    })
    heading.replaceChildren(link)
  }
}

const pipeline = byId('pipeline')
if (pipeline) {
  // The second reviewer slot opens only after the first review has finished.
  // A dependency keeps job B off the worker until A is accepted.
  function compareJobs() {
    const coding = 6
    const review = Number(byId('review-minutes').value)
    const dependent = byId('needs-first').checked
    const canOverlap = byId('overlap').checked && !dependent
    const firstDone = coding + review
    const secondStart = canOverlap ? coding : firstDone
    const nextReview = Math.max(firstDone, secondStart + coding)
    const finish = nextReview + review
    const serial = 2 * firstDone
    const slots = [
      [
        [0, coding],
        [secondStart, secondStart + coding],
      ],
      [
        [coding, firstDone],
        [nextReview, finish],
      ],
    ]
    // Keep a fixed time scale for the two schedules so saved time stays visible.
    const x = (minute) => (minute * 480) / serial
    for (const [i, lane] of pipeline.querySelectorAll('.lane').entries()) {
      const windows = slots[i]
      const ranges = []
      for (const [j, rect] of lane.querySelectorAll('rect').entries()) {
        const [start, end] = windows[j]
        rect.setAttribute('x', x(start) + 1)
        rect.setAttribute('width', x(end - start) - 2)
        rect.nextElementSibling.setAttribute('x', x((start + end) / 2))
        ranges.push(`${rect.dataset.job} ${start}–${end} min`)
      }
      byId(`lane-${i}`).textContent = ranges.join(' / ')
    }
    const reason = dependent
      ? 'Job B has to wait for A to pass review.'
      : canOverlap
        ? `Overlapping work saves ${serial - finish} minutes here.`
        : 'The worker waits for review between jobs.'
    byId('elapsed').textContent = `Both jobs finish in ${finish} minutes. ${reason}`
  }
  pipeline.addEventListener('change', compareJobs)
  compareJobs()
  pipeline.hidden = false
}
