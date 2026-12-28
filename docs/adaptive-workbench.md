# Adaptive Workbench · Version C

## Using Version C

Run `node dist/mlctl.js ui --project /absolute/path --mock-acp` after building, or start Desktop. Both live and offline mock sessions use the Adaptive Workbench layout (the legacy Classic layout and `?ui=classic` toggle have been retired). A paired phone opens the supervision view. Conversations outside a study keep their chat layout.

Open the command palette with **Ctrl+K** or **Cmd+K** and type the destination name. In a study, choose **Chat**, **Monitor**, **Review** or **Auto Mode**. Choose **Charts & lineage** for the full study history. **Settings**, **Setup guide** and **Inbox** are also available in the sidebar. Press **Ctrl+Shift+F** to focus search or **Ctrl+B** to toggle the sidebar.

- **Settings** separates General, Providers and Shortcuts. Search **Provider settings** or **Keyboard shortcuts** in the palette to open a section directly. **Retry** on a provider-list error reloads the list. Verifying a provider is a separate action.
- **Setup guide** reopens the six-step checklist from the sidebar. Inside a study, adoption and onboarding chat target that study. **Got it** records that you read the approval guidance for this project until the page reloads. It grants no permissions.
- **New study → Autonomous draft** lets you switch between structured fields and **Advanced JSON**. If conversion would change contract fields, the editor keeps your original draft and identifies those fields. You can continue editing in JSON. If you press **Escape** or **Cancel** after editing, choose **Keep editing** to return to the form or **Discard draft** to close it. Reloading the page still discards an unsaved study. Saving a draft grants no execution approval.
- **Adopt baseline** searches completed project runs by name, ID, study, metric, exact seed (`seed:1`) or epoch (`epoch:2`). Protected runs and results from a different protocol epoch are excluded. Check the source study and metric before confirming. Changing the search clears your selection. Resolve pending unlocks first. Frozen finalists lock the baseline.
- **Chat** opens the most recently visited available conversation for the study during this page session. Use the title menu to switch and **+** to start another. Archived conversations remain available through search and the archive toggle. Draft text, mode and agent choices stay in memory when switching conversations. Save the conversation for durable changes. Optional reload recovery only restores text in this tab. Reattach files after switching conversations or reloading.
- **Monitor → Runs & comparison** shows shared metrics below the comparison results. If you adopted a baseline from another study, you can select it on either side of the comparison. It stays out of the current study’s run list. Pick a metric and tap or hover over the chart, or focus it and use the arrow keys, Home, End or Escape. Large series draw a subset of recorded endpoints and extrema. Inspection uses the full series and marks missing observations. Compare again to refresh a live snapshot. Mismatched axes, incompatible protocols or ingestion errors can prevent plotting. Use the comparison report to judge the evidence.
- **Auto Mode → Before you can start** lists current blockers. Jump to readiness checks, provider settings or the invalid attempt limit. Review the selected agent and limits before starting.
- **Auto Mode → Prepare a draft for this study** is available on Desktop for interactive and assisted workflows. Candidate and contract drafts stay separate in memory when switching tabs or inspecting a run. Returning to Auto Mode requires a fresh preview. Copy unfinished work before changing threads, leaving the study or reloading. **Go to error** selects the problem in malformed JSON when the parser provides a reliable location. Preview again after changing the workflow or editing the draft. Review the current and proposed contract fields before attaching an unapproved contract. **Inspect run** opens the saved proposal. Saving leaves execution subject to approval.
- **Auto Mode → Review reconciliation** appears on Desktop when a listed run exited before finalization finished. **Reconcile project** checks jobs across all studies in the project, just like running `mlctl reconcile` in the project folder. It can finish ingestion and artifact capture, apply configured promotion and pruning, dispatch pending telemetry and mark expired publications as errors. It does not restart training. The result counts listed runs with a finalization record. Inspect individual runs for exit status, ingestion and publication outcomes.
- **Auto Mode** keeps intermediate completions from opening Review while the coordinator is working. After an observed stop, Follow run can open Review when training has completed, point to Monitor for outstanding runs, or point to Auto Mode for errors and approval gates. While inspecting details, editing or using another tool, follow the offered link when ready. The stop reason and navigation remain available in Auto Mode and Review.
- **Review → Morning Summary → How to read this comparison** explains the reported protocol epochs, seed pairing, bootstrap interval and paired permutation test. Promotion eligibility appears separately when the report supplies it. **Compare representative run** uses final measurements even if you previously selected best or mean in Monitor. A representative pair can differ from the group means in the summary.
- **Review → Morning Summary → Plan replication** appears with a completed training baseline and candidate in the current study. Select the candidate, then copy the request or draft it in an open, writable conversation with an empty composer. Review the text before sending. The request leaves the current mode and baseline unchanged. Branch preparation, approval and apply remain separate.

### Find a conversation or run

Press **Ctrl+Shift+F** to search the sidebar by project path, study, conversation title or ID. Combine words across levels, for example `/two/model calibration schedule` to find a Schedule conversation under the Calibration study in that checkout. Search temporarily expands matching groups and includes archived conversations. Clear the search to restore your collapsed studies. Enter `has:draft` in the sidebar or command palette to find unsent text in this tab, including recoverable drafts when enabled. Only draft status is searchable. Draft contents stay out of search.

Use **Ctrl+K** to jump directly to a result. Search by checkout path and study title together to distinguish conversations in projects with the same folder name. Selecting the current conversation keeps its attached files. **Retry conversation** reopens the selected thread after a read failure. Choose **Runs** in the category menu to see every loaded run in the current study. The unfiltered palette initially shows up to 20 runs. A search such as `accuracy completed seed:1 epoch:2` checks all loaded runs. Seed and epoch filters match exact numbers. Use `baseline` or `recommended` to find those runs by role.

In **Chat**, select the magnifier beside the connection status or press **Ctrl+F** with focus in the conversation. Search visits each occurrence in prompts and rendered replies. **Enter** moves forward, **Shift+Enter** moves back and **Escape** closes search. Hover over a prompt or focus its actions to **Copy** or **Reuse text**. Reuse appends text to the current draft and keeps the current mode. Reattach any files you want to send.

Select a pending attachment to preview the local image, plain text or saved preference. **Done** keeps it attached. **Remove attachment** takes it out of the next message. Check the file count and any skipped files before sending. Each message accepts up to four files, 256 KiB each and 512 KiB total.

### Review coordinator activity

Open **Auto Mode → Coordinator activity**. Search the latest 200 study events by displayed event title, reason, run ID or known run name. Enter `#142` for one exact ledger event. Filters apply before the initial five-row limit. **Warnings only** combines with search, and **Show all** expands matching rows. **Retry** keeps the filter and previously loaded entries while requesting fresh data.

### Inspect a long study

With focus inside the run browser, logs or expanded comparison form, **Ctrl+F** selects that panel’s search field.

Open **Run overview** from the inspector or command palette to return to the summary while keeping your filters and comparison choices. Status counts include all search matches. Select a status to narrow the list and highlighted runs, or select it again to clear it.

1. Open **Monitor → Runs & comparison**. Search for `loss seed:1` to match seed 1 exactly. Combine search with a status filter or sort by name, seed or creation time. Clearing filters reveals a hidden selection without changing the inspected run.
2. Press **↓** from the search field to focus the first row. Use **↑** and **↓** to move between rows and **Enter** to open a run or expand a group. Use **Copy** beside the run ID or select the parent name to inspect its source run within the study. On narrow screens, **Back to runs** returns to the selected row or the filter if the row is hidden.
3. Tap the measurement plot or focus it and use the arrow keys to inspect recorded samples. **Home** selects the first sample. **End** or **Escape** returns to the latest. The readout shows the raw measurement alongside the exponential moving average when smoothing is enabled.
4. In **Logs**, search the loaded tails of stdout, stderr and supervisor output. **Enter** and **Shift+Enter** move between matching lines. **Wrap** controls long lines. **Copy** copies a stream’s loaded tail. Turn on **Matches only** to display and copy just the matching lines. Clear the search to restore the full tail. Earlier output may be missing when a tail is truncated. On a live run, choose **Follow** beside a stream to keep its latest lines in view during run updates. Scrolling back or searching pauses following. Hiding the page pauses refreshes. Follow stops when the run ends.
5. Select **Choose runs to compare** to focus comparison search. **Escape** clears the search while keeping both selections. Search both pickers by name, ID, status, `seed:1` or `epoch:2`. Selected runs stay available outside the search. Use the inspected run for either side or **Swap runs**, then choose **Compare**. These controls only change the comparison inputs. The study baseline stays unchanged.

**Group replicates** groups runs by name after removing the seed suffix and separates different protocol epochs, metrics, splits, job kinds and evidence sources. The mean and sample standard deviation use only completed runs in the filtered list with successfully ingested, finite measurements. The count is a count of runs, so repeated seeds can appear more than once. Check the comparison report for seed pairing. Protected test and holdout scores stay out of the list summaries. Open an individual run to inspect its evidence.

In **Monitor → Charts & lineage**, search by run name, ID, status, epoch or diagnostic. **Flagged** narrows the tree to runs with diagnostic warnings. The tree keeps parent runs visible for context and restores collapsed branches when you clear the filters. Select a row to inspect the run.

### Check activity

**Inbox** lists current reviews first. Search by project, study, alert text or severity. Press **Escape** in the search field to clear it. **Clear activity** includes filtered-out alerts and preserves alerts received after you opened the confirmation. The sidebar count shows alerts received since the Inbox was last closed. **Warnings and errors** filters recent activity while leaving active studies and reviews visible. Activity covers up to 50 alerts from open studies during the page session. Clearing this list or reloading leaves the study history intact.

### Interactive run proposals

In an active interactive study, choose **Act** and ask for a single run proposal. For example, ask the agent to inspect the training entrypoint and propose one baseline with a fixed seed and timeout. In offline mock sessions, paste a single JSON run spec into Act chat. Adapt the [example](../skills/mlstack-workflows/SKILL.md) to your project first. The mock provider echoes the draft. A confirmed launch still runs the real command.

1. Select **Propose run** on the reply to save the specification. Monitor opens the selected run.
2. In Desktop, choose **Review & launch**. Check the working directory, exact argument array, source digest and full specification.
3. Choose **Approve & launch** to start this one job, or **Cancel** to leave it proposed. Follow status and logs in Monitor, then inspect the evidence in Review.

Local browsers can propose runs. Phones retain supervision controls. Only Desktop can approve and launch from the Workbench. Auto Mode has a separate study contract and start action.

### Provider recovery

If a provider, model or effort disappears from a populated list, the picker keeps the unavailable value visible. Choose an available option before sending, retrying or starting Auto Mode. If the study agent settings could not be read or saved, choose **Reload study agent** and check the returned selection. Pause and other supervision controls remain independent of the settings request.

### Approvals and paired sessions

On Desktop, review the study contract or unlock in **Auto Mode**. For an eligible recommendation, choose **Review Change** in **Review** to inspect the candidate, pinned source, patch and destination branch. Applying requires a separate confirmation. If a review expires or the current study, protocol or proposal changes, close the dialog and prepare a fresh review. Switching destinations dismisses the review and requests invalidation of its single-use approval. The daemon still checks permissions, source digests and the exact binding when you confirm.

A phone paired through Desktop opens the adaptive study monitor, even when the project has saved conversations. Use **Monitor** and **Review** to check progress and evidence. The paired role can pause, steer, resume and stop within the daemon's allowed scope. Use Desktop for chat, setup, starting Auto Mode and approving or applying changes. If **Pairing ended** appears, pair again using a fresh QR code from Desktop.

### Loading and recovery

- If a project overview temporarily fails, the Workbench retries and keeps the current conversation mounted. The last visible details may be stale until recovery. Keep the tab open to preserve unsent attachments.
- **Monitor → Charts & lineage** loads the full study metrics and run tree on demand. If one request fails, the other panel remains available. Choose **Retry charts** to reload both.
- A patch first appears in the built-in viewer. Syntax highlighting and its worker pool load on demand for unified or split patches in supported browsers. For multi-file Git diffs, **Jump to file** scrolls to one file and leaves the others visible. **Raw** and **Copy** use the entire loaded patch. If the preview is truncated, load the full patch before copying. Workers are shared and released after two minutes without a consumer.

## Offline design prototype

Open [the offline walkthrough](../prototypes/adaptive.html) or [the three-layout comparison](../prototypes/workbench.html) directly in a browser. These earlier simulations require no build or account. The walkthrough below describes the prototype. The production application gives Auto Mode its own destination.

The current project, study and selected conversation remain in place while users move between Chat, Monitor and Review. In the prototype Auto Mode is an action on a study. Discuss, Plan and Act remain permissions for a conversation. Switching views never expands them.

| Destination | Primary task | Controls revealed on demand |
| --- | --- | --- |
| Chat | Ask about a study, inspect activity and propose the next experiment | Run references, attachments, provider verification, effort, permission mode |
| Monitor | Compare runs against a reference, inspect a failure and supervise a live trial | Accuracy or loss, lineage, logs, files, resource use, pause, steering and resume |
| Review | Decide whether evidence warrants a change | Protocol and provenance, diff, replication plan, branch preparation and explicit apply |

Use one compact status strip for training and an inbox for events that happen elsewhere. At 940 CSS pixels or below, the sidebar becomes an overlay. Search with Ctrl K or the magnifier. Show the active model and permission mode beside the composer even with the sidebar closed.

## Walkthrough for design review

1. In Settings choose Set up project. Loading the sample replaces the current demo. Choose imported history, inspect the sample and try Auto Mode. Establish the managed reference before reviewing the contract.
2. Open the model picker and select an unverified provider. Simulate sign-in and verify. Start a new conversation, add a sample file and a run reference, then switch away and return. Check draft restoration before sending.
3. Review the objective, budget and protected files. Approve the demo plan, then start separately. Pause, save a steering note and resume. The note concerns a future turn and does not change a running job.
4. Simulate an out-of-memory failure. Review the proposed smaller batch and retry. Check the comparability warning in Review. The changed batch prevents attributing the full gain to the learning-rate schedule.
5. During training, open Chat and type without sending. Wait for completion. The draft should keep focus and the status strip should offer Review. With Follow run disabled, every automatic destination is offered instead of selected.
6. Inspect the proposed change, plan a replication or prepare a demo branch. Try the last option from a Remote session and then Desktop. Approval and apply are separate steps. Reset between decision paths.

## Navigation contract

| Event | Default destination | Interruption rule |
| --- | --- | --- |
| Start or retry | Monitor, trial selected | Keep current view when follow is off or work is in progress |
| Pause, steer, resume | Current view | Preserve scroll, selected run and draft |
| Failure | Monitor with diagnostics | Offer a jump when interrupted |
| Trial complete | Review | Preserve focused input, drafts, open dialogs, other runs and detailed inspection |
| Manual navigation | Requested destination | Clear the pending jump without changing run state |

Production should key follow preferences and pending destinations by project and study. Background studies must never steal focus. Persist drafts separately from saved chat history, respecting read-only Discuss mode. Treat unavailable attachment bytes explicitly and never send a partial retry silently. Desktop preferences need storage independent of the daemon port.

## Scope and release criteria

The offline prototype is a single-study simulation. It uses seeded CIFAR-10 records, scripted replies, sample filenames, synthetic curves, a 20-epoch timer and tab-session storage where available. Budgets and commands are illustrative. There is no actual filesystem access, authentication, provider call, training, permission enforcement, branch creation or pairing. The session selector previews decision boundaries only. Real authorization must stay in the daemon.

The Adaptive Workbench is now the sole Workbench layout (Classic layout and `?ui=classic` are retired). The daemon continues to enforce source and command bindings, protocol checks, and Desktop-only review decisions across all sessions.

Run `node --test prototypes/adaptive.test.cjs` for transition coverage. Browser walkthroughs used 1366, 728 and 390 CSS pixel widths. These checks validate interaction behavior only.
