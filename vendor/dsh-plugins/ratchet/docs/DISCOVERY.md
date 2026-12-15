# Interactive product planning and isolated client reviews

## Project authorization (26 November 2026)

In project mode, initiation delegates routine work on the approved goal. New `ratchet init` projects record `authorization.mode: "project"`; `--authorization human` explicitly selects human checkpoints. The unattended preset selects project authorization and reviewer test repair. Existing configurations without the new field retain their prior behavior; migrate through `ratchet config set authorization.mode project` or the unattended preset. Re-running init is idempotent and does not change an existing policy.

An authorized operator agent may use decision commands without another human permission step. Ratchet's implementation/review roles still cannot self-approve. Decisions use sealed writes and retain actor identity in `authorization.used` journal entries. Project mode admits planner and auditor proposals through the contract gate, reviews test repairs independently against the original goal and decisions, and rejects weakened repairs. An unavailable reviewer remains due for technical recovery, without opening a human approval question. Existing pending repair questions are transferred to review on the next tick.

Discovery proposals are validated and approved under this authority; every element requires registered checks. Preserved previews are accepted by those checks, never by invented client confirmation. Failed checks, missing artifacts, budgets, pause/halt, integrity, scope, and evidence freshness still apply. Project authorization does not promise a failed technical task will succeed, or authorize a different project.

The historical human-only policies below apply to explicit human mode. Historical trial results remain evidence of what those exact earlier versions did.


Use string identifiers for every requirement, review element and follow-up question. Start with a letter or digit. Use at most 64 letters, digits, hyphens and underscores. Missing or non-string identifiers are rejected before saving a proposal.

Product discovery comes before unattended implementation. It turns a client's brief into explicit requirements and a small dependency graph of tangible elements they can inspect themselves. It is separate from `ratchet plan`, which proposes implementation tasks.

The same workflow applies to games, websites, business software, documents, devices and other products. An element describes an outcome and how to review it, not an engine-specific object or a source-file chore.

## The two approvals

1. **Specification approval:** “These are the requirements, boundaries, review criteria and sequence I want.” This activates an exact draft revision. It does not accept any built element.
2. **Preview acceptance:** “I inspected this version and it satisfies each numbered criterion.” This accepts exact preserved artifacts, their specification and approved dependencies. It unlocks the next elements. Failed technical checks cannot be overridden with a favorable visual opinion.

Client review is the default. An element may use `reviewBy: "checks"` only when the client explicitly delegates an objective checkpoint in the approved plan; at least one registered technical check is then required. The supervisor can accept a passing checkpoint automatically, labeled "accepted by delegated checks", never as client approval. A client change request overrides this delegation for the next preview until the client accepts it.

Only the operator commands record client decisions. The frontier model can ask questions and propose/refine a draft; worker, planner, verifier and manager roles cannot approve either kind of review. The operator records the client's actual answers and decisions, not an inferred “looks good.” This is the same trusted-operator boundary as existing goal/release approvals; it is not a separate identity/authentication system.

## Example: establish a character before building the game around it

| Element | Isolated deliverable | What the client checks | Prerequisite |
|---|---|---|---|
| Character design | Concept sheet or turntable | Silhouette, proportions, palette, personality | Approved product specification |
| Basic animations | Animation clips on a plain background | Idle/run/jump poses, timing, continuity, same approved character | Accepted character design |
| Engine actor | A controllable actor in a small test scene | Visibility, grounding, movement, animation transitions | Accepted animations |
| Another independent element | For example a menu style board | Its own checklist | May proceed alongside the character branch |
| Integrated product review | The required pieces working together | End-to-end use and original product goals | All required branches, transitively |

Actual dependencies are declared by the plan; this table is not hardcoded. A SaaS project could use copy → onboarding prototype → connected signup flow → integrated product. A document project could use outline → sample chapter → full draft → final review.

## Conversation and commands

Use the existing planning chat as the interactive interface. Ask two or three focused questions at a time, show concrete options/reference material where useful, and use `ratchet discovery` to persist answers and revisions. The progress page is a read-only companion where the client can open previews and inspect checklists. There is no requirement to answer CLI syntax personally.

After `ratchet init`, start from the client's original brief:

```sh
ratchet discovery start --file product-brief.md
ratchet discovery show
ratchet discovery answer outcome "The client's actual answer"
```

The initial questions cover audience/outcome, required/optional/excluded scope, experience/references, constraints, priorities and review/delegation preferences. Reuse facts the client already provided, recording their wording rather than asking again. An answer can explicitly delegate a choice or say a topic is not applicable. Do not invent an answer just to clear a required question.

Configure a frontier `roles.manager` or `roles.planner`, then ask it for unresolved domain-specific questions and a draft:

```sh
ratchet discovery propose
```

This is an explicit interactive operation, not an hourly loop that keeps asking the client questions. The model may return additional questions and no draft when information is still needed. It cannot overwrite existing questions/answers, mark anything approved, or start building. Required unanswered questions prevent approval. Show the original brief and derived requirements side by side; a literal source quotation is provenance, not proof that the interpretation is correct.

For a draft prepared in the planning conversation, use:

```sh
ratchet discovery import proposed-plan.json
ratchet discovery show
ratchet discovery approve --revision FULL_REVISION_HASH --confirm "The client's explicit approval"
```

Approval pins the complete brief, recorded client decisions and requirements into `GOAL.md`, and approves the element specifications. It replaces the separate manual `goal approve` step for this workflow. The generated goal is not silently truncated; the intake brief is bounded at 64 KiB and the complete approved goal at 256 KiB. Worker briefs use the approved element index and do not duplicate the intake transcript or import unapproved draft instructions. Ordinary manual goal approval retains its existing configured size limit.

Create implementation tasks for an element using `task add --element ID` or `element: "ID"` in imported/planner tasks. Task acceptance describes what that implementation slice can independently prove. Multiple tasks may contribute to one element; its full client checklist remains authoritative and cannot be replaced by a narrower task check. Ratchet assigns the element revision itself; an agent cannot claim it worked against a different revision. The revision covers the element, what it depends on, its checks and `project.setup.cmd`, not the setup's time limit (FLOW.md F25.4); a ready task that no longer fits it is named by the notice `dispatch-skipped`. The usual failing contract check, protected tests, independent verifier and integration rules still apply.

Tasks for downstream elements may be queued, but they cannot run until upstream client reviews are accepted. Once a valid preview is awaiting feedback, further edits to that element also wait; a client change request reopens it. Workers receive copies of the actual accepted reference artifacts in their private I/O area. They do not need access to supervisor state to inspect the approved design. An accepted element is closed to new work until the client requests changes or approves a changed specification.

## Draft format

Import either the draft object, or `{ "questions": [...], "draft": {...} }`:

```json
{
  "summary": "A character prototype, established in reviewable stages.",
  "finalReview": "actor",
  "requirements": [
    {
      "id": "character",
      "source": "EXACT QUOTATION FROM THE BRIEF OR A CLIENT ANSWER",
      "disposition": "required",
      "acceptance": ["The client can recognize and control the approved character."]
    }
  ],
  "elements": [
    {
      "id": "design",
      "title": "Character design",
      "outcome": "A concept sheet defining the character's appearance.",
      "isolation": "Review it against a plain background without levels or effects.",
      "requirements": ["character"],
      "dependsOn": [],
      "scope": ["assets/character/**"],
      "criteria": ["The silhouette and palette match the client's direction."],
      "reviewSteps": ["Open the concept sheet and inspect front, side and rear views."],
      "checks": [],
      "required": true
    },
    {
      "id": "actor",
      "title": "Controllable character prototype",
      "outcome": "The approved character moves and animates in a minimal scene.",
      "isolation": "A small test level with no unrelated gameplay systems.",
      "requirements": ["character"],
      "dependsOn": ["design"],
      "scope": ["assets/character/**", "src/character/**", "test-scene/**"],
      "criteria": ["The hero remains visible and grounded.", "Movement and animations follow the requested controls."],
      "reviewSteps": ["Open the pinned build, move in each direction, jump and stop."],
      "checks": ["actor-smoke"],
      "required": true
    }
  ]
}
```

Use an exact real source quotation. Register `actor-smoke` in the existing structured `checks` registry before presenting that element. A real project can insert a separate animation review between design and actor, as in the table above.

Every non-excluded requirement has explicit acceptance statements. Exclusions can be referenced as element `constraints`; mixed requirement/constraint references from a model are normalized into separate lists, and an exclusion alone can never authorize a feature. Every required requirement must be covered by a required element. Every element has an outcome, a visible review mode (`client` by default, or explicitly delegated `checks`), an isolation strategy, a bounded file scope, client-judgable criteria and concrete review steps. Dependencies must exist and be acyclic. `finalReview` must identify a required whole-product element that depends transitively on every other required element, so a pile of disconnected approved parts does not constitute completion. A one-element product can name itself as the final review. Final product acceptance is tied to the current integration commit: subsequent changes require a fresh final preview, while upstream concept approvals remain useful references. A purely client-judged project can complete without inventing a dummy executable goal check; all declared technical checks and required client reviews still have to pass.

`checks` contains registered technical check IDs. Empty checks are legitimate for client-judged creative work; they do not pretend to prove runtime behavior. Technical prototypes should declare the checks that must pass before client acceptance. Existing automated mission requirements and these client reviews are complementary: tasks covered by an approved client element need not invent a dummy automated requirement for a subjective design choice; configured automated mission requirements still gate final completion.

## Present and review a concrete version

After producing a reviewable result, provide a manifest:

```json
{
  "commit": "CURRENT_FULL_INTEGRATION_COMMIT",
  "artifacts": [
    { "path": "/absolute/path/to/concept.png", "kind": "image", "label": "Front, side and rear character views" }
  ]
}
```

```sh
ratchet discovery present design --file preview.json
ratchet discovery show
ratchet discovery accept design --presentation FULL_PREVIEW_HASH --criterion 1 --feedback "The client's acceptance"
```

For an element with multiple criteria, repeat `--criterion N` for every numbered item. Code/check completion is not client acceptance. Presenting an image is not proof of animation or interaction; choose evidence appropriate to the criterion.

Supported artifact kinds are image, video, audio, document, build and interactive. Every artifact is a real nonempty file preserved by hash, with a 64 MiB total preview-bundle limit. For larger products, use bounded review clips/screenshots/manifests plus a live demo URL. An optional `url` must be HTTP(S), without embedded credentials; it is a convenience locator, not an immutable proof of what the client reviewed. A pinned companion artifact is still required.

The manifest names the current integration commit. Technical checks run on a fresh copy of that revision. If they fail or are unavailable, the element is not ready for acceptance; fix them first. The read-only preview endpoint serves only registered, hash-verified artifacts, not arbitrary filesystem paths. Active content is sandboxed and unknown file types are downloaded.

To request changes:

```sh
ratchet discovery feedback design --presentation FULL_PREVIEW_HASH --feedback "The client's requested changes"
```

This reopens the element and prevents dependent work. If feedback changes the specification rather than asking the implementation to match it, import a revised draft and show that revision for approval. Scoped client feedback is retained as a requirement source and is passed to the relevant workers, together with the exact previous version needing changes. Pending draft instructions never replace the approved specification. Changes to an element invalidate its dependent review chain; an unrelated unchanged branch retains its approval and can continue. Changes to the original client answers or project-wide summary are treated conservatively as affecting the whole specification. Never relabel an old preview as a newer version.

## Automatic handoff to the client

An element may optionally declare `"preview": {"check": "render-concept", "manifest": "review/preview.json"}`. The check must be registered in the structured check registry. It runs in an isolated copy of the current integration revision and writes a JSON artifact manifest with paths relative to that copy. A producer cannot select files outside the copy or follow a manifest symlink.

The frontier manager can request `present-element` for this element. The supervisor runs the declared producer, preserves its actual outputs, runs remaining technical checks, and marks the preview as waiting for client review, or accepts it through the explicitly delegated technical checks. A producer also listed in `checks` is not run twice. The manager cannot supply an arbitrary command or substitute a different manifest, cannot declare the result accepted, and cannot repeatedly replace a preview while the client is reviewing it. Without a declared producer, the planning agent can present externally generated artifacts through the normal CLI command.

## Backward compatibility and verification

Discovery is activated by `discovery start`. Existing maintenance projects retain their existing behavior when no discovery record exists. For new product builds, the Ratchet operator skill selects discovery before unattended execution. This phase intentionally includes client checkpoints; the nonblocking unattended policy does not authorize a manager to fabricate those decisions. Independent unlocked branches can continue while one review waits.

Tests cover plan/preview separation, stale revisions, immutable previews, unanswered questions, source provenance, requirement coverage, cycles, final integration coverage, selective invalidation, technical failures, actual worker dispatch, element scope, approved-reference handoff, CLI interaction, read-only preview serving and a non-game example. Live frontier and browser validation supplement the deterministic tests.
