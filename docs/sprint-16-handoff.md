# Sprint 16 — Supervision and review

## Assignment

Read [AGENTS.md](../AGENTS.md), [plan.md](../plan.md) and this note completely. Implement Sprint 16 autonomously through focused Git commits, tests and documentation. Stop before Sprint 17. Use mock ACP and disposable local fixtures. Do not run live provider evaluations.

A user should be able to review a Study Contract, approve it, start and supervise Auto Mode, pause and steer ongoing work, review an immutable-path change, cancel an individual run and return to a concise morning summary. Applying a reviewed candidate must create only its intended review branch and leave `main` untouched.

## Starting point

- Baseline `f01645c` on local `main`. Check current status and history before editing. Offline checks pass type checking and 235 tests with zero skips. Independent re-review of Sprint 12.1 and sign-off for Sprint 13 remain pending.
- Sprint 15 added the [Experiment Inspector](workbench-history.md#version-a-workspace). Follow-up remediation in `e361c61` and `f01645c` addressed Astra's review findings (browser-safe projections and redaction across run/diff/log/report-data/SSE routes, effect-driven bounded polling and retry caps, terminal evidence reconciliation, step provenance from actual ingestion source, independent sink rendering, and empty-patch display). Independent sign-off on `f01645c` remains pending.
- Version A remains opt-in at `?ui=a`. Classic remains the default. Preserve both, including project isolation, private conversations, drafts, background work, scoped evidence, keyboard navigation and composer focus restoration.
- Workbench uses Antigravity ACP. Use `--mock-acp` throughout offline validation. Keep the optional Pi terminal and pinned dependencies intact.
- Start with `npm run check` and `npm test`. From the built checkout, launch `node dist/mlctl.js ui --project /absolute/path/to/disposable-repo --mock-acp`. Use an isolated `XDG_STATE_HOME` outside all repositories. Keep generated evidence and private state out of Git.

## Implementation sequence

1. **Trace the existing supervision controls.** Start in [App.tsx](../apps/workbench/src/App.tsx), [api.ts](../apps/workbench/src/api.ts), [ReadinessCard](../apps/workbench/src/components/ReadinessCard.tsx), [AutoModeBar](../apps/workbench/src/components/AutoModeBar.tsx) and [EvidenceAndDecision](../apps/workbench/src/components/EvidenceAndDecision.tsx). Reuse the project-scoped client, [HTTP handlers](../apps/workbench/server/http.ts), [approval bindings](../apps/workbench/server/approvals.ts), Engine and CLI operations. Preserve legacy launch-root routes.

2. **Surface readiness and approval.** Show a short readiness checklist in chat with access to the full contract. Include the goal, baseline and provenance, evaluation protocol, exact command arrays, mutable and immutable paths, limits, concurrency, sandbox and actionable blockers. Use Engine's `evaluateStudyReadiness`, `approved` and `can_start_auto_mode`. Keep approval and Start separate. Use the existing server-prepared, single-use approval challenge. Dismiss reviews on navigation and require fresh preparation on return.

3. **Review immutable-path changes.** Present the exact proposal, reason, affected paths, protocol epoch, pinned references and complete lossless patch. Support explicit approval or rejection. Bind both actions to the intended pending proposal so a delayed rejection cannot reject its replacement. Refuse truncated, invalid, stale or mismatched reviews. Refresh readiness, epoch, baseline and evidence after the decision.

4. **Connect Auto Mode supervision.** Show coordinator state, progress, budget consumption, active runs, CPU or GPU occupancy and queue reasons. Wire explicit Start, Pause, Resume and Stop through the existing controller. Explain that detached jobs continue independently. Start requires an available agent and valid authorization. Stop remains available when the provider is unavailable. Reconcile canonical state after reconnects and prevent duplicate dispatch.

5. **Separate individual cancellation.** Give each eligible active run a distinct cancellation action displaying its project, study and run identity. Validate ownership on the server. Distinguish cancellation requested from confirmed termination. Preserve the existing orphan-process approval boundary. Closing Experiments, cancelling chat, pausing a study or stopping its coordinator must never implicitly cancel a detached job.

6. **Preserve scoped steering notes.** Bind drafts and submissions to their originating project and study. Retain unsent notes across navigation and failed requests. Clear only the successfully submitted draft when its text is unchanged. Keep newer edits intact after delayed acknowledgements. Show pending, saved and failed states. Preserve Engine's transactional steering consumption and failure-retention behavior.

7. **Build the morning summary.** Use the read-only [decision report preview](../packages/autonomy/src/decision-report.ts). Summarize completed, failed and cancelled runs, budget use, baseline, recommended candidate, metric direction, delta, protocol epoch, provenance, uncertainty and caveats. Link to the exact comparison, logs and candidate patch. Distinguish the inspected run from the recommended run. Explain missing recommendations and insufficient evidence without manufacturing a winner.

8. **Apply the reviewed candidate safely.** Prepare a fresh server-bound review for the intended candidate. Show the exact project, study, run, destination branch, pinned base and candidate commits, complete patch, changed files and patch digest. Require explicit confirmation and revalidate the binding at execution. Reuse Engine's `prepareStudyRunApply` and `applyStudyRunToBranch`. Publish only to an absent review branch, normally `mlstack/apply-<run_id>`. Report the actual returned branch and commit. Preserve the current checkout, index, working files and `main`.

## Acceptance evidence

Add focused interaction and server tests alongside the existing [Inspector tests](../apps/workbench/test/inspector.test.tsx), [project isolation tests](../test/sprint13.test.ts) and [approval regressions](../test/sprint11-remediation.test.ts). Prefer deterministic clocks, delayed responses and disposable Git repositories.

| Scenario | Required observation |
| --- | --- |
| Readiness | Blocked, partially ready, ready and approved states match Engine. Approval alone launches nothing. |
| Approval integrity | Expired, replayed, mismatched and navigation-invalidated challenges fail safely. Changed source, configuration, command, epoch or references require fresh review. |
| Immutable unlock | Exact preview and explicit decision. Invalid patches and replaced proposals fail safely. Successful approval updates the expected protocol epoch. Rejection leaves unrelated work unchanged. |
| Auto Mode | Start, queue, pause during active work, steer, resume and stop produce correct coordinator state. No duplicate dispatch or post-stop launch. Detached jobs remain independent. |
| Individual cancellation | Only the selected owned run receives cancellation. Wrong-project and wrong-study requests fail. Requested and terminal states remain distinct. |
| Steering | Two projects share study IDs. Failed submissions retain their text. Delayed acknowledgements cannot clear newer edits or another study's draft. |
| Morning summary | Recommendations, deltas, caveats and evidence links match the decision report. Missing or incompatible evidence produces an honest explanation. Preview reads create no exports. |
| Apply | A reviewed candidate creates exactly its review branch with the verified tree. Stale references, patch changes, existing destinations and concurrent writers fail safely. `main`, HEAD, index and working files remain unchanged. |
| Browser | Exercise the complete supervision flow with mock ACP. Check desktop, 390 × 844, both themes, keyboard focus, reconnects, navigation during review and classic UI fallback. |

## Exit and safety boundaries

Keep ledger schemas 2 and 3 readable. Preserve read-only Discuss, host-controlled permissions, exact approval binding, digest revalidation, canonical paths, private history, scoped events, detached job ownership and existing GPU coordination. Never replay refusals, infer approval from a mode change, silently substitute a provider or automatically retry a launch.

Run `npm run check`, `npm test` and `git diff --check` after implementation. Record fixture provenance, exact results, skipped checks and remaining limitations in [plan.md](../plan.md). Update the workbench guide. Report focused commits and outstanding risks.

Mark Sprint 16 complete only after demonstrating that stale or mismatched confirmations fail safely and a reviewed candidate applies exclusively to its review branch. Synthetic fixtures establish software behavior only.

**Stop before Sprint 17.** Keep Classic as the default. Full cutover, release qualification and rollback validation belong to Sprint 17.
