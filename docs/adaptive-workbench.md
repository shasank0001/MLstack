# Adaptive Workbench · Version C

## Using Version C

Run `node dist/mlctl.js ui --project /absolute/path --mock-acp` after building, or start Desktop with `--mock-acp`. A new offline workspace opens in Version C. Live sessions keep Version A by default. A paired phone always opens the supervision view. Conversations outside a study keep their chat layout.

Choose **Use adaptive layout** or **Use classic layout** in the sidebar or command palette to switch in place. Classic opens Version A. A saved choice from the earlier preview still works. New choices are saved separately for mock and live sessions. Browsers remember them for the current origin. Desktop saves them with its window settings so they survive a new loopback port. A bookmark with `?ui=adaptive` or `?ui=classic` takes precedence for that visit. Opening a bookmark leaves saved choices unchanged.

Open the command palette with **Ctrl+K** or **Cmd+K** and type the destination name. In a study, choose **Chat**, **Monitor**, **Review** or **Auto Mode**. Choose **Charts & lineage** for the full study history. **Settings**, **Setup guide** and **Inbox** are also available in the sidebar. Press **Ctrl+Shift+F** to focus search or **Ctrl+B** to toggle the sidebar.

- **Setup guide** reopens the six-step checklist from the sidebar. Inside a study, adoption and onboarding chat target that study. **Got it** records that you read the approval guidance for this project until the page reloads. It grants no permissions.
- **Chat** opens the most recently visited available conversation for the study during this page session. Use the title menu to switch and **+** to start another. Archived conversations remain available through search and the archive toggle. Draft text, mode and agent choices stay in memory when switching conversations. Save the conversation for durable changes. Optional reload recovery only restores text in this tab. Reattach files after switching conversations or reloading.
- **Monitor → Runs & comparison** shows shared metrics below the comparison results. Pick a metric and tap or hover over the chart, or focus it and use the arrow keys, Home, End or Escape. Large series draw a subset of recorded endpoints and extrema. Inspection uses the full series and marks missing observations. Compare again to refresh a live snapshot. Mismatched axes, incompatible protocols or ingestion errors can prevent plotting. Use the comparison report to judge the evidence.
- **Auto Mode** keeps intermediate completions from opening Review while the coordinator is working. After an observed stop, Follow run can open Review when training has completed, point to Monitor for outstanding runs, or point to Auto Mode for errors and approval gates. While inspecting details, editing or using another tool, follow the offered link when ready. The stop reason and navigation remain available in Auto Mode and Review.
- **Review → Morning Summary → Plan replication** appears with a completed training baseline and candidate in the current study. Select the candidate, then copy the request or draft it in an open, writable conversation with an empty composer. Review the text before sending. The request leaves the current mode and baseline unchanged. Branch preparation, approval and apply remain separate.

### Interactive run proposals

In Version C **Act** mode, a user can ask the assistant for a run proposal. The assistant returns one—and only one—fenced block labeled `mlstack-proposal`, containing one unwrapped JSON run-spec object in the shape of [the PyTorch baseline](../examples/pytorch-project/baseline.json). The reply alone stores, approves, and launches nothing.

1. Click **Propose run** on the reply to store the proposal.
2. Open **Monitor**, select the proposed run, and inspect its command, specification, and source scope.
3. On **Desktop only**, choose **Review & launch**, review the exact binding, then choose **Approve & launch** as a separate confirmation.

Browser-local sessions may propose but cannot approve or launch in this flow. Paired phones cannot propose; they retain only their permitted monitoring, review, and supervision controls. Never auto-launch or automatically approve through the CLI. After launch, use **Monitor** and **Review** for status, bounded logs, metrics, artifacts, and comparisons; process exit, metric ingestion, artifact capture, and sink publication are separate outcomes. Auto Mode remains a separately approved and explicitly started coordinator, not part of this per-run flow. See [MLStack workflows](../skills/mlstack-workflows/SKILL.md).

### Provider recovery

If a provider, model or effort disappears from a populated list, the picker keeps the unavailable value visible. Choose an available option before sending, retrying or starting Auto Mode. If the study agent settings could not be read or saved, choose **Reload study agent** and check the returned selection. Pause and other supervision controls remain independent of the settings request.

### Approvals and paired sessions

On Desktop, review the study contract or unlock in **Auto Mode**. For an eligible recommendation, choose **Review Change** in **Review** to inspect the candidate, pinned source, patch and destination branch. Applying requires a separate confirmation. If a review expires or the current study, protocol or proposal changes, close the dialog and prepare a fresh review. Switching destinations dismisses the review and requests invalidation of its single-use approval. The daemon still checks permissions, source digests and the exact binding when you confirm.

A phone paired through Desktop opens the adaptive study monitor, even when the project has saved conversations. Use **Monitor** and **Review** to check progress and evidence. The paired role can pause, steer, resume and stop within the daemon's allowed scope. Use Desktop for chat, setup, starting Auto Mode and approving or applying changes. If **Pairing ended** appears, pair again using a fresh QR code from Desktop.

### Loading and recovery

- If a project overview temporarily fails, the Workbench retries and keeps the current conversation mounted. The last visible details may be stale until recovery. Keep the tab open to preserve unsent attachments.
- **Monitor → Charts & lineage** loads the full study metrics and run tree on demand. If one request fails, the other panel remains available. Choose **Retry charts** to reload both.
- A patch first appears in the built-in viewer. Syntax highlighting and its worker pool load on demand for unified or split patches in supported browsers. **Raw** remains available if highlighting fails. Workers are shared and released after two minutes without a consumer.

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

The production rollout starts with offline mock sessions. Keep live sessions opt-in and Version A available pending physical phone and network testing, real-provider error and execution checks, and a human-approved Desktop apply walkthrough. The daemon enforces source and command bindings, protocol checks and Desktop-only review decisions in both layouts.

Run `node --test prototypes/adaptive.test.cjs` for transition coverage. Browser walkthroughs used 1366, 728 and 390 CSS pixel widths. These checks validate interaction behavior only.
