# Local projects and private conversations

Start the built workbench with `node dist/mlctl.js ui --project /absolute/path --mock-acp` for offline use. Open the printed loopback URL. The original chat panel is the default. Append `?chat=assistant` to use assistant-ui.

## Version A workspace

Choose **Version A** in the classic toolbar or open the printed URL with `?ui=a`. The opt-in workspace uses assistant-ui and the same local API, private history and permission modes. Use **Manage workspace → Classic workbench** to switch back. Switching layouts reloads the page. Save drafts first.

- **Add project** accepts an absolute path. For a fresh directory, **Start onboarding** creates a conversation without touching the repository. **Set up project** is a separate confirmation that creates the local ledger. Existing `.mlstack` state is never overwritten by this setup action.
- **New study** takes a title and hypothesis. For an autonomous draft, enter [study contract JSON](mlctl.md#autonomous-study-config---config-studyjson). Creating a study and opening its first thread are separate operations. Cancelling the thread dialog leaves the study available. From a study thread, **Adopt baseline** lists completed runs in that project. Check the run ID, metric and epoch before confirming. Adoption does not establish readiness, approve a contract or start work.
- Expand the study groups or search thread titles across online projects. Use Ctrl/Cmd+K for search and Ctrl/Cmd+B to toggle the sidebar. Enter opens the first match. Arrow keys move between visible entries. The moon button switches the theme for this page.
- Enter sends a message and Shift+Enter inserts a line break. You can type the next draft during a reply. Switching threads retains drafts and mode in this tab. The sidebar refreshes project activity about every four seconds, including replies, active runs, coordinator state and contract or unlock reviews.
- **Experiments** opens the Experiment Inspector alongside the study's trajectory, per-epoch Pareto frontier, lineage tree, diff, logs and decision report. Selecting a run from the run list, lineage tree, Pareto chart or chat evidence link loads `opShowRun` measurements (`GET /api/projects/:projectId/runs/:runId?study=…`) with actual training steps on the x-axis (including irregular steps and genuine zero), labeled single-observation display for final-only runs, separated process/ingestion/capture/publication outcomes, CPU/GPU resource telemetry, watchdog events, checkpoints and captured artifact hashes. While the panel is open and the selected run is active, one bounded refresh runs every 2 seconds (pausing after 3 consecutive errors, reconciling on visibility return or SSE reconnect, and stopping immediately on terminal status). Closing the panel aborts pending reads and returns focus to the composer without stopping detached jobs.
- **Compare Runs** runs explicit baseline/candidate selections through `GET /api/projects/:projectId/compare?study=…&baseline=…&candidate=…&aggregation=…` (validating every run ID against the requested study on the server), surfacing compatibility, direction, aggregation, uncertainty or omitted-CI reasons, and cross-epoch refusals while keeping inspected, baseline, candidate and recommended run identities distinct. Drag the divider or focus it and press Left or Right. Use **Expand** for full width. Narrow screens use the full width automatically.

## Working with several repositories

Use **Add project** to register a second absolute directory. The project menu shows full paths. Choose **Onboarding** or a study for **New thread**, then enter a title. To revisit an existing conversation, choose its project and conversation. The conversation owns its study, even if another project has a study with the same ID. Changing the study selector configures the next thread. The open thread retains its original study.

The server checks the directory and the identities of Git metadata, MLStack state and the ledger. A missing or replaced checkout stays **Offline**. Restore the original directory or use **Relink** after checking the new checkout yourself. Relinking deliberately associates saved conversations with the replacement. Initializing an uninitialized repository externally can also change its identity. Version A setup preserves the registration and existing onboarding threads. Overlapping roots, aliases and linked metadata are refused.

Navigation dismisses approval reviews. A new review is required on return. Switching views leaves ongoing turns and jobs with their owners. Closing the tab can cancel the interactive HTTP request. Managed jobs remain independent. Auto Mode grants one project at a time access to the shared GPU pool, including when different devices might be available. A queued coordinator waits for other projects' loops and GPU jobs to settle. An offline project can block the queue until relinked. Stop cancels the coordinator separately from detached jobs. This coordination covers the registered projects of one workbench. Independent CLI processes and other state directories are outside this queue.

## Saving and clearing

- **Discuss** keeps messages and retries in server memory. Draft and mode changes stay in the tab. Use **Save conversation** after the turn finishes to persist these explicitly. Save before closing the tab or restarting the server.
- Plan and Act persist their own turns automatically. They leave earlier unsaved Discuss exchanges in memory. Use **Save conversation** for a draft or mode preference. A saved mode grants no execution approval.
- **Archive** retains the history and disables new messages until **Reopen**. **Clear history** removes messages and draft and resets the mode while keeping the named thread. Retired request IDs prevent delayed retries from recreating cleared messages.
- **Forget project** removes the registration and its private conversations. It requires confirmation and a verifiably idle project. Relink offline projects first. Neither action removes the repository, experiment evidence or ledger. Existing private backups are independent copies.
- A restart marks unfinished durable turns **interrupted**. Opening a thread never resumes a native session or sends a prompt. Follow-ups use up to eight recent visible messages with bounded text and the current study packet. Old messages are untrusted data. Autonomous iterations receive fresh study packets without interactive messages.

## Storage and recovery

The server uses `$XDG_STATE_HOME/mlstack/workbench.sqlite`, or `~/.local/state/mlstack/workbench.sqlite` when the variable is unset or empty. The directory must be owned by the current user with mode 0700. The database and sidecars must be regular owner-only files with mode 0600. Keep this location outside repositories. Data is local and unencrypted. Credential filtering is pattern-based. Avoid pasting secrets into conversations.

The database has its own schema and exclusive SQLite lock. A private schema 1 upgrade creates a `workbench.sqlite.v1-*.bak` snapshot before the transaction. A newer schema, lock conflict or unsafe storage produces a **Temporary session** warning with the cause. Temporary sessions have no durable save or Auto Mode. Correct the state location or close the other writer, then restart. To recover a backup, close all writers, preserve the current database and sidecars together, and restore a compatible snapshot as the owner-only database without stale sidecars. Never replace the experiment ledger with this file. Repository ledger versions 2 and 3 and legacy transcripts are separate.

## HTTP contract

Use the current page's `X-MLStack-Token` for registry and scoped requests. The EventSource endpoint also accepts the per-launch stream credential from the authenticated registry. Keep both private. Legacy endpoints stay attached to the launch registration and cannot select a private thread.

| Route | Operation |
| --- | --- |
| `/api/projects` | GET lists roots and online state. POST takes an absolute `root` and `confirmed: true`. |
| `/api/projects/:projectId/relink` or `/forget` | POST requires confirmation. Relink also requires the new root. |
| `/api/projects/:projectId/overview` | Authenticated GET returns initialization, study and thread activity without messages or drafts. |
| `/api/projects/:projectId/setup` | POST with `confirmed: true` initializes an unchanged, idle directory without existing MLStack state. |
| `/api/projects/:projectId/threads` | GET lists threads. POST takes a title and optional `study_id`. |
| `/api/projects/:projectId/threads/:threadId` | GET returns the ordered conversation. Append `/save`, `/rename`, `/archive` or `/clear` for POST actions. Clear requires confirmation. |
| `/api/projects/:projectId/chat/turn` or `/chat/cancel` | POST binds thread, study, client and turn. Cancellation needs explicit null study for onboarding. Identical in-flight retries return 202. Completed retries return the saved outcome. Conflicting reuse returns 409. |
| `/api/projects/:projectId/events/stream` | Subscribe with `thread_id`, `study` (or `__none__`) and `client_id`. Reconnect with the same project cursor. Chat sequence gaps reconcile from the canonical thread. |
| `/api/projects/:projectId/runs` | GET lists study-scoped run summaries (`?study=…`, optional `status`, `limit`). |
| `/api/projects/:projectId/runs/:runId` | GET returns `opShowRun` detail (`run`, `job`, `metrics`, optional `metric_error`, `live`) plus read-only `captured_files` hashes and bounded `watchdog_events`. Validates `?study=…` ownership (409 on mismatch). |
| `/api/projects/:projectId/compare` | GET compares explicit `baseline` and `candidate` run IDs (`aggregation=final|best|mean`). When `study` is supplied, validates every run ID belongs to that study before returning evidence (409 on cross-study mismatch). |
| `/api/projects/:projectId/navigation` | POST drops the tab's reviews. Use the same `X-MLStack-Client` on preparation and confirmation. |

Study, run, approval, status and Auto Mode routes use the same project prefix. A thread ID is durable. The browser tab ID routes transient activity and is independent of thread identity.
