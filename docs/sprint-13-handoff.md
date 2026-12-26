# MLStack Sprint 13 handoff — Multi-project server and private conversations

Implement Sprint 13 in MLstack-V1 on Linux. Work autonomously through implementation, offline verification, documentation and focused commits. Use at most one subagent at a time to conserve quota. Do not start parallel reviews or live provider evaluations.

**Exit criterion.** After restart, opening a saved conversation restores the correct project, study and thread. Two repositories may use identical study and run IDs. No message, approval, cancellation, evidence read, launch or resource reservation may cross their boundaries.

## Start here

1. Read [AGENTS.md](../AGENTS.md), the [migration boundaries](../plan-history.md#reuse-and-migration-boundaries), [private storage rules](../plan-history.md#private-storage-and-interactive-context), [delivery checklist](../plan-history.md#delivery-checklist) and [Sprint 12.1 fixes](../plan-history.md#sprint-121-remediation). Inspect the approved Version A prototype at `work/ui-concepts/mlstack.html` if present. It is ignored by Git and was present locally at handoff.
2. Run `git status -sb` and `git log -1 --oneline`. The last verified implementation is `7daa083` on `main`, with validation recorded in `b16616a`. Preserve subsequent changes. The independent review at `185a848` withheld sign-off. Sprint 12.1 addressed all six findings and three risks. Independent re-review remains pending.
3. Run `npm run check` and `npm test`. The last full run passed 222 tests with no failures, skips or import cycles. Record any differences. Use Node 22.19+ and built-in `node:sqlite`. Do not automatically install packages. Preserve Pi 1.3.0 and the undici and zod overrides.
4. For manual offline checks, use a disposable initialized project with `node dist/mlctl.js ui --project <dir> --mock-acp`. Open the printed URL with `?chat=assistant` for the assistant-ui panel. Keep the original UI as default. This host previously exposed only the Snap desktop launcher. Never launch it as ACP or silently switch providers.

## Implementation order

### 1. Project registration and request ownership

Start in [server/http.ts](../apps/workbench/server/http.ts) and [server/index.ts](../apps/workbench/server/index.ts). The server currently captures one root, and its active chat map uses the turn ID alone. Introduce a server-owned project registry and explicit per-project context. Register the launch root first. Require a deliberate local action to add another root. Reject symlinks, ambiguous paths and duplicates. Store an opaque stable ID and validate checkout identity before use. Mark missing or replaced roots offline until explicitly relinked. Never attach prior history solely by pathname.

Use the proposed `/api/projects` and `/api/projects/:projectId/…` routes. Preserve unscoped endpoints for the original root only. Resolve the project once per request and verify ownership of every nested ID. Bind stores, working directories, patch reads, evidence, ACP requests, approvals, jobs and Auto Mode controllers to that context. Keep loopback binding, strict Host checks and per-launch CSRF protection. Protect private history reads with workbench-session access checks.

### 2. Private SQLite and thread lifecycle

Use `$XDG_STATE_HOME/mlstack/workbench.sqlite` with Linux fallback `~/.local/state/mlstack/workbench.sqlite`. Require a private 0700 directory and 0600 files including SQLite sidecars. Reject unsafe locations and paths inside repositories. If private storage fails, explain the error and offer a clearly marked temporary session. Never write chat into a project.

Create a versioned schema transactionally with foreign keys, scoped uniqueness and stable IDs. Store projects, threads with optional study for onboarding, turns, ordered visible messages, safe evidence references and scoped preferences/drafts. Support creation, listing, reopening, renaming, archiving and explicit history clearing. Keep forgetting a project separate and block it while work is active. Neither action may delete the repository or experiment ledger. Reject unknown newer schemas and back up before upgrades. Leave existing repository transcripts and ledger schemas 2 and 3 untouched.

**Discuss must perform zero writes and raise no approval prompts.** Keep Discuss messages, drafts and request deduplication in memory during the read-only operation. Show unsaved state and provide a separate explicit save action. Do not let timestamps, preference updates, retry bookkeeping or implicit thread creation bypass this rule. Test it before enabling automatic persistence in other modes.

### 3. Scoped events, retries and restart

Extend [api.ts](../apps/workbench/src/api.ts), [state.ts](../apps/workbench/src/state.ts), [types.ts](../apps/workbench/src/types.ts) and [App.tsx](../apps/workbench/src/App.tsx). Keep [AgentChat.tsx](../apps/workbench/src/components/AgentChat.tsx) as a projection of authoritative server state. Key drafts, modes, messages, pending turns and cancellation by their full scope. Keep tab identity separate from durable thread identity.

Include project, study, source and applicable thread, turn and run IDs on events. Maintain per-project ledger cursors and per-turn sequence numbers. Handle duplicate events, gaps, reconnects, delayed responses and stale navigation. Closing or switching views must not stop a job. Bind retry IDs to the original scope and request payload. Concurrent identical submissions must invoke the adapter once. Reject conflicting reuse. Mark unfinished persisted turns interrupted on restart. Never replay commands, approvals, prompts or native sessions when restoring history.

### 4. Interactive context and execution boundaries

Extend [AgentTurnRequest](../packages/autonomy/src/adapter.ts) and [ACP context assembly](../integrations/agents/antigravity/context.ts) with a bounded selection of the current thread’s visible prior messages plus current study state. Treat old text as untrusted. Exclude hidden reasoning, secrets, raw tool payloads, provider diagnostics and approval authority. Keep interactive transcript suppression and per-turn streaming redaction. Autonomous iterations must continue using fresh study packets without chat history.

Review [approvals.ts](../apps/workbench/server/approvals.ts), [auto-mode-controller.ts](../apps/workbench/server/auto-mode-controller.ts) and [Auto Mode dispatch](../packages/autonomy/src/auto-mode.ts). Invalidate pending confirmations on navigation and revalidate exact reviewed state at execution. Preserve Plan restrictions and Engine-only job dispatch. ACP refusals and incomplete responses cannot launch proposals or consume steering. Coordinate shared physical GPU reservations across project ledgers. Queue conflicts with a visible reason until safe concurrent scheduling is verified.

### 5. Minimal usable UI and validation

Expose enough controls to register and switch projects, manage and reopen threads, explicitly save Discuss content, and see offline, unsaved, temporary and interrupted states. Defer the full Version A layout to Sprint 14. Leave inspector redesign, supervision redesign, default cutover, SSH and Codex integration out of scope.

Add deterministic Node and component tests using disposable roots, isolated XDG state, fake ACP processes and simulated GPUs. Preserve all prior suites, especially Sprint 11 hardening/remediation, Sprint 12 ACP/chat/Git/workbench safety, Auto Mode and package boundaries.

| Scenario | Required evidence |
| --- | --- |
| Two roots with identical study/run IDs and two tabs | Correct reads, mutations, approvals, streams and cancellation. Legacy URLs remain on the launch root. |
| Switch during streaming, reconnect and delayed completion | No cross-thread content, duplicate reply or lost draft. Closing a view leaves managed jobs alone. |
| Duplicate requests and restart | One adapter invocation per accepted request, conflicting payload rejected, interrupted state visible, no automatic replay. |
| Missing, replaced, symlinked or duplicate roots | Fail closed and preserve history for explicit relinking. |
| Discuss, private storage failure and schema recovery | No implicit writes, explicit save works, permissions and sidecars checked, temporary mode visible, no repository fallback. |
| Concurrent GPU requests and active project removal | No double reservation, visible queue reason and blocked removal until work settles. |
| Interactive follow-up and autonomous iteration | Bounded same-thread context only, no hidden events or reused authority, fresh autonomous packet. |

Finish with `npm run check`, `npm test`, `git diff --check` and a clean status. Update [plan.md](../plan.md) with actual results, limitations and review status. Report commits, changed files, storage and recovery behavior, test counts and any remaining blockers. Keep independent sign-off separate from implementation completion.
