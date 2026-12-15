<script lang="ts">
  import {
    type Attempt,
    COUNTEREXAMPLE_WORDS,
    OUTCOME_WORDS,
    type Outcome,
    RUN_OUTCOME_WORDS,
    type Task,
    workerRunId,
  } from '@ratchet-ui/shared'
  import { formatDuration } from '../../lib/format/time.ts'
  import { capital } from '../../lib/transcript/format.ts'
  import AgentText from '../../lib/ui/AgentText.svelte'
  import Skeleton from '../../lib/ui/Skeleton.svelte'
  import StatePill from '../../lib/ui/StatePill.svelte'
  import { pathOf } from '../../router.ts'
  import EvidenceBlock from './EvidenceBlock.svelte'
  import { type Listing, type Loaded, useEvidence, useEvidenceList } from './evidence.svelte.ts'
  import { useLastMessage } from './last-message.svelte.ts'
  import { readCoaching, readGate, readReport, readVerdict } from './result.ts'
  import type { TaskRuns } from './task-runs.svelte.ts'

  /**
   * TSK-4: what the worker claimed; what the automatic check and the reviewer found (with the violated
   * acceptance statement and the reproduced output); the coach's diagnosis of this try.
   */
  let {
    projectId,
    task,
    attempt,
    next,
    runs,
  }: { projectId: string; task: Task; attempt: Attempt; next: Attempt | null; runs: TaskRuns } = $props()

  // The try's own listing: the task snapshot's `files` can be empty until the server has listed them.
  const listing = useEvidenceList(
    () => projectId,
    () => task.id,
    () => attempt.n,
  )
  const nextListing = useEvidenceList(
    () => projectId,
    () => task.id,
    () => next?.n ?? null,
  )
  const listed = (name: string, of: Attempt | null, list: Listing) =>
    of !== null && (list.names?.includes(name) === true || of.files.includes(name))
  const json = (name: string, of: () => Attempt | null, list: Listing) =>
    useEvidence(
      () => projectId,
      () => task.id,
      () => of()?.n ?? null,
      () => (listed(name, of(), list) ? name : null),
    )
  const reportFile = json('report.json', () => attempt, listing)
  const gateFile = json('gate.json', () => attempt, listing)
  const verifyFile = json('verify.json', () => attempt, listing)
  const coachFile = json('coach.json', () => next, nextListing)
  const parsed = (file: { file: { text: string } | null }) => {
    if (file.file === null) return null
    try {
      return JSON.parse(file.file.text) as unknown
    } catch {
      return null
    }
  }
  const report = $derived(readReport(parsed(reportFile)))
  const gate = $derived(readGate(parsed(gateFile)))
  const verdict = $derived(readVerdict(parsed(verifyFile)))
  const coaching = $derived(readCoaching(parsed(coachFile)))
  /**
   * What is known of one record: read (`present`), being read, not readable, not in the try's records
   * (`absent`: the directory is listed and the file is not in it), or the whole directory not on file.
   */
  type RecordState = 'present' | 'reading' | 'problem' | 'unreadable' | 'absent' | 'gone'
  function recordState(loaded: Loaded, value: unknown, name: string): RecordState {
    if (value !== null) return 'present'
    if (loaded.file !== null) return 'unreadable'
    if (listed(name, attempt, listing))
      return loaded.problem !== null ? 'problem' : loaded.missing ? 'absent' : 'reading'
    if (listing.state === 'reading') return 'reading'
    if (listing.state === 'problem') return 'problem'
    return listing.state === 'gone' ? 'gone' : 'absent'
  }
  const reportState = $derived(recordState(reportFile, report, 'report.json'))
  const gateState = $derived(recordState(gateFile, gate, 'gate.json'))
  const verdictState = $derived(recordState(verifyFile, verdict, 'verify.json'))
  /** Where no report was filed, the worker's last message says what it would have (a decline, a blocker). */
  const workerRun = $derived(workerRunId(task.id, attempt.n))
  const lastWords = useLastMessage(
    () => projectId,
    () => (report === null && reportState === 'absent' && !attempt.running ? workerRun : null),
  )
  const retry = (file: Loaded) => {
    listing.retry()
    file.retry()
  }
  const reviewer = $derived(runs.of(attempt.n, 'verify'))
  const coach = $derived(next === null ? null : runs.of(next.n, 'coach'))
  const runHref = (id: string) => pathOf('p', projectId, 'runs', id)
  const plural = (n: number | null, one: string, many: string) =>
    n === null ? `? ${many}` : `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
  const stateTone = (state: string | null) => (state === 'pass' ? 'ok' : state === 'fail' ? 'bad' : 'mute')
  const gateWords = (result: string) => {
    const words = OUTCOME_WORDS[result as Outcome] ?? RUN_OUTCOME_WORDS[result]
    return words === undefined ? null : capital(words)
  }
  /** "Violated" only when the supervisor's re-run reproduced the failure. */
  const violationLabel = (statement: number, classification: string | null) =>
    classification === 'reproduced'
      ? `Violated acceptance statement ${statement}:`
      : classification === null
        ? `The reviewer says acceptance statement ${statement} is violated:`
        : `The reviewer says acceptance statement ${statement} is violated; the supervisor's re-run did not confirm it:`
</script>

{#snippet missing(state: RecordState, file: Loaded, what: string, absent: string)}
  {#if state === 'reading'}
    <Skeleton lines={1} label={`Reading ${what.toLowerCase()}`} />
  {:else if state === 'problem'}
    <p class="problem" role="alert">
      {what} could not be read{file.problem ?? listing.problem ? `: ${file.problem ?? listing.problem}` : ''}.
      <button type="button" class="retry" onclick={() => retry(file)}>Try again</button>
    </p>
  {:else if state === 'unreadable'}
    <p class="none">{what} is on file but cannot be read as a record.</p>
  {:else if state === 'gone'}
    <p class="none">Not on file.</p>
  {:else}
    <p class="none">{absent}</p>
  {/if}
{/snippet}

<div class="result" data-testid="result-tab">
  {#if listing.state === 'gone' && attempt.files.length === 0}
    <p class="gone" data-testid="result-gone">
      This try's records are not on file{attempt.toolCalls ? `; Ratchet's journal says its worker made ${attempt.toolCalls.toLocaleString('en-US')} tool calls` : ''}.
    </p>
  {/if}

  <section data-testid="result-claim">
    <h3>What the worker claimed</h3>
    {#if report === null}
      {@render missing(reportState, reportFile, "The worker's report", attempt.running ? 'The worker has not reported yet.' : 'No report was filed in this try.')}
      {#if reportState === 'absent' && lastWords.text !== null}
        <div class="last" data-testid="result-last-message">
          <AgentText text={lastWords.text} markdown author="Its last message, which is not a report:" />
          <a href={runHref(workerRun)}>The whole conversation</a>
        </div>
      {/if}
    {:else}
      <p>
        <StatePill tone={report.status === 'done' ? 'ok' : 'warn'} label={report.status === 'done' ? 'Says it is done' : report.status === 'blocked' ? 'Says it is blocked' : (report.status ?? 'Reported')} size="sm" />
      </p>
      {#if report.summary}<AgentText text={report.summary} markdown author="The worker wrote:" />{/if}
      {#if report.blocker}<AgentText text={report.blocker} author="What blocks it:" />{/if}
      {#if report.request}<AgentText text={report.request} author="What it asks for:" />{/if}
      {#if report.verification.length > 0}
        <p class="sub">How it says it checked:</p>
        <ul>{#each report.verification as line, index (index)}<li><AgentText text={line} maxChars={600} /></li>{/each}</ul>
      {/if}
    {/if}
  </section>

  <section data-testid="result-check">
    <h3>The automatic check</h3>
    {#if gate === null}
      {@render missing(gateState, gateFile, "The check's record", attempt.running ? 'The check runs when the worker has finished.' : 'The check did not run in this try.')}
    {:else}
      <p>
        <StatePill tone={gate.result === 'pass' ? 'ok' : 'bad'} label={gate.result === 'pass' ? 'Passed' : gate.result === null ? 'No result' : 'Did not pass'} size="sm" />
        {#if gate.result !== null && gate.result !== 'pass' && gateWords(gate.result) !== null}<span>{gateWords(gate.result)}</span>{/if}
        {#if gate.changed}<span class="faint">{plural(gate.changed.files, 'file', 'files')}, {plural(gate.changed.lines, 'line', 'lines')} changed</span>{/if}
      </p>
      {#if gate.detail !== null && gate.result !== 'pass'}
        <!-- Why, in Ratchet's own words: the limit it measured against (TSK-4, lane R's audit). -->
        <p class="detail" data-testid="gate-detail">{gate.detail}</p>
      {/if}
      <ul class="checks">
        {#each [gate.check, ...gate.extraChecks].filter((check) => check !== null) as check (check.id)}
          <li>
            <StatePill tone={stateTone(check.state)} label={check.state === null ? 'not run' : (RUN_OUTCOME_WORDS[check.state] ?? check.state)} size="sm" />
            <span class="id">{check.id === 'check' ? "the task's check" : `${check.id}${check.origin === 'verifier' ? ' (added by a review)' : ''}`}</span>
            {#if check.exitCode !== null && check.exitCode !== 0}<span class="faint">exit {check.exitCode}</span>{/if}
            {#if check.ms !== null}<span class="faint">{formatDuration(check.ms, { seconds: true })}</span>{/if}
          </li>
        {/each}
      </ul>
      {#if gate.tamper.length > 0}<p class="warn">Changed the tests it is judged by: {gate.tamper.join(', ')}</p>{/if}
      {#if gate.strays.length > 0}<p class="faint">Stray files dropped: {gate.strays.join(', ')}</p>{/if}
      {#if attempt.files.includes('check.out')}
        <EvidenceBlock {projectId} taskId={task.id} attempt={attempt.n} name="check.out" label="Output of the task's check" bad={gate.check?.state === 'fail'} />
      {/if}
      {#each attempt.files.filter((name) => /^extra-.+\.out$/.test(name)) as name (name)}
        <EvidenceBlock {projectId} taskId={task.id} attempt={attempt.n} {name} label="Output of an added check" />
      {/each}
    {/if}
  </section>

  <section data-testid="result-review">
    <h3>
      The independent review
      {#if reviewer !== null}<a class="run" href={runHref(reviewer.id)}>its conversation</a>{/if}
    </h3>
    {#if verdict === null}
      {@render missing(
        verdictState,
        verifyFile,
        "The review's record",
        reviewer?.status === 'running'
          ? 'The review is under way: its verdict shows here when it ends.'
          : attempt.running
            ? 'A review comes after the check.'
            : 'No review ran for this try.',
      )}
    {:else}
      <p>
        <StatePill
          tone={verdict.decision === 'verified' ? 'ok' : verdict.decision === 'verify-fail' ? 'bad' : 'warn'}
          label={capital(RUN_OUTCOME_WORDS[verdict.decision ?? ''] ?? verdict.decision ?? 'no decision')}
          size="sm"
        />
      </p>
      {#each verdict.counterexamples as example, index (index)}
        <div class="counterexample" data-testid="counterexample">
          {#if example.title}<AgentText text={example.title} author="The reviewer's case:" />{/if}
          {#if example.acceptance !== null && task.acceptance[example.acceptance] !== undefined}
            <p class="violated" class:unconfirmed={example.classification !== 'reproduced'} data-testid="violated-statement">
              <span class="label">{violationLabel(example.acceptance + 1, example.classification)}</span>
              {task.acceptance[example.acceptance]}
            </p>
          {/if}
          {#if example.classification}<p class="faint">{capital(COUNTEREXAMPLE_WORDS[example.classification] ?? example.classification)}.</p>{/if}
          {#if example.violations.length > 0}
            <pre class="violations">{example.violations.join('\n')}</pre>
          {/if}
          {#if example.output !== null && attempt.files.includes(example.output)}
            <EvidenceBlock {projectId} taskId={task.id} attempt={attempt.n} name={example.output} label="The reproduced output" bad />
          {/if}
        </div>
      {/each}
      {#if verdict.ambiguities.length > 0}
        <p class="sub">What the reviewer found unclear in the task:</p>
        <ul>{#each verdict.ambiguities as line, index (index)}<li><AgentText text={line} maxChars={600} /></li>{/each}</ul>
      {/if}
    {/if}
  </section>

  {#if attempt.feedback !== null && attempt.outcome !== 'accepted' && attempt.outcome !== null}
    <section data-testid="result-feedback">
      <h3>What Ratchet told the next try</h3>
      <AgentText text={attempt.feedback} maxChars={1200} author="Ratchet wrote:" />
    </section>
  {/if}

  {#if coaching !== null}
    <section data-testid="result-coach">
      <h3>
        The coach's diagnosis, before try {next?.n}
        {#if coach !== null}<a class="run" href={runHref(coach.id)}>its conversation</a>{/if}
      </h3>
      {#if coaching.diagnosis}<AgentText text={coaching.diagnosis} markdown author="Diagnosis:" />{/if}
      {#if coaching.approach}<AgentText text={coaching.approach} markdown author="Advice for the next try:" />{/if}
      {#if coaching.files.length > 0}<p class="faint">Files to look at: {coaching.files.join(', ')}</p>{/if}
      {#if coaching.startFrom}<p class="faint">Start from: {coaching.startFrom === 'previous' ? 'the previous change' : coaching.startFrom}</p>{/if}
    </section>
  {/if}
</div>

<style>
  .last {
    display: grid;
    gap: var(--sp-1);
    justify-items: start;
  }
  .result {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
    padding: var(--sp-3) 0;
  }
  section {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding-bottom: var(--sp-3);
    border-bottom: 1px solid var(--border);
  }
  h3 {
    margin: 0;
    font-size: var(--fs-14);
    display: flex;
    gap: var(--sp-3);
    align-items: baseline;
  }
  p {
    margin: 0;
  }
  .none,
  .faint,
  .sub {
    color: var(--text-dim);
    font-size: var(--fs-13);
  }
  .faint {
    color: var(--text-faint);
  }
  .warn {
    color: var(--warn);
  }
  .detail {
    font-size: var(--fs-13);
  }
  ul {
    margin: 0;
    padding-left: var(--sp-6);
  }
  .checks {
    list-style: none;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  .checks li {
    display: flex;
    gap: var(--sp-2);
    align-items: center;
    flex-wrap: wrap;
  }
  .id {
    font-family: var(--mono);
    font-size: var(--fs-13);
  }
  .run {
    color: var(--accent);
    font-size: var(--fs-12);
    font-weight: var(--fw);
  }
  .counterexample {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border-left: 3px solid var(--bad);
    background: var(--bad-bg);
    border-radius: var(--radius);
  }
  .violated .label {
    font-weight: var(--fw-strong);
  }
  .counterexample:has(.unconfirmed) {
    border-left-color: var(--warn);
    background: var(--surface-2);
  }
  .gone {
    color: var(--text-dim);
    font-size: var(--fs-13);
    padding: var(--sp-2) var(--sp-3);
    border-left: 3px solid var(--border-strong, var(--border));
  }
  .problem {
    color: var(--bad);
    font-size: var(--fs-13);
  }
  .retry {
    margin-left: var(--sp-2);
    font: inherit;
    color: var(--accent);
    background: none;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 0 var(--sp-2);
    cursor: pointer;
  }
  .retry:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }
  .violations {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-size: var(--fs-12);
  }
</style>
