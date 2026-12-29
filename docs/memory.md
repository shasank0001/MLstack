# Preferences, project context and research

MLStack stores preferences and reviewed [research cards](#research-memory-in-desktop) in local SQLite (`context.sqlite`). Keep long-form research in ordinary Markdown (`research/**/*.md`). Experiment measurements and artifacts remain in the ledger and configured telemetry sinks.

## Use memory in Desktop

In a conversation for an initialized project, open **Saved preferences** beside the file attachment button. Desktop reads the same SQLite database as the CLI. Choose **This project** for repository-specific instructions or **All projects** for shared preferences. Search matches terms in the key and text. Each page shows up to 25 entries with their source and update time.

- Choose **New preference** to add a key. Use **Edit** to correct an existing entry. If another window or the CLI changed it, go **Back** and reopen the current entry before editing.
- Choose **Attach** to put a copy in the composer. Inspect the copy and remove it if necessary. Sending the message shares the selected key, scope, source and text with that provider through the usual text attachment path. Each copy uses one of the four attachment slots. The next message starts without that copy.
- Choose **Forget** and then **Forget preference** to delete an entry. A copy attached in another window or an earlier response quoting the text can still contain the old value.

Saving a preference is an explicit local action. It does not send a message or enable automatic prompt injection in chat or Auto Mode. Only Desktop can use this preference API. Browser, phone and coordinator sessions cannot read or modify it.

## Research memory in Desktop

Open a study conversation or the Automation panel before a fresh start. Choose **Research memory**. Studies in this project share a library. The library lives in the local context database alongside preferences, in a separate table. The ledger remains the source for measured results.

For example, save a **Constraint** called “GPU capacity” with the text “Leave 1 GB of VRAM free for the display.” Pin it. Select **Share pinned**, then **Preview**. You can check the exact text before sending a message or starting the coordinator. Choose **Sharing off** to stop adding research memory to future requests.

### Review and manage cards

- **New lesson**, **New hypothesis** and **New constraint** create manual notes. Choose a distinct title. Editing changes the text and keeps the five most recent previous values. If another window changed a card, choose **Reload** for the current version. In an editor, copy any text you want to keep before choosing **Discard draft and reload**.
- **Message suggestions** are generated when you open the library. The scan covers up to 500 lines from the last 50 user messages, giving recent messages priority. Local English rules look for durable statements such as “Remember that…” and “My hypothesis…”. They suggest up to eight excerpts. Review and edit each one before saving. Filtering for secrets, logs and code is imperfect. Keep private information out of shared cards.
- **Evidence candidates** come from managed validation training runs across the project. The library offers up to 200 candidates and examines up to 500 recent runs per study, starting with the selected study. Search by title, metric, run ID or conditions. Each observation uses the final primary value from verified metric evidence and checks required startup verification. An execution failure gives no conclusion about the hypothesis. Imported, reported, evaluation-only and protected results are excluded.
- **Pin** gives a card priority when sharing is enabled. Pinning never overrides an evidence exclusion or the context limit. Evidence cards retain their original content. Add an interpretation as a separate lesson.
- **Forget** deletes the card and its local revision history. Earlier messages, provider records, external backups, Markdown and underlying run evidence remain. A forgotten observation can appear again as a suggestion.

### Choose what to share

Sharing starts off. **Share pinned** includes eligible pins. **Pinned + relevant** also matches words in the current draft, study title and hypothesis against card titles and text. Title matches carry more weight. Auto Mode uses the study title and hypothesis. The local daemon considers up to 64 distinct terms from the first 4,000 characters of the query. It uses no embedding service or additional model calls.

**Preview** shows the exact research block, selection reasons and excluded cards. The 4,000-character budget includes the framing and references. A card must fit in full. The chat preview also lists attached files and estimates text usage at four characters per token. This estimate excludes images, study context, provider instructions, chat history and other provider overhead.

In chat, relevant matches update as you type. Switching provider or model resets sharing. Visiting Monitor or Review preserves the sharing setting for the mounted conversation. If the selected context changes before a send, restore the message and check the refreshed preview.

In Auto Mode, sharing applies to a fresh attempt. The daemon keeps the set of cards included at startup and rechecks their contents and eligibility before each provider call. Newly eligible findings wait for the next attempt. If the block changes or cannot be verified, the coordinator stops with `research_context_changed` before spending a turn. Review the current preview before starting a fresh attempt. Recovery resumes without the extra memory. Research sharing grants no additional tool or execution permissions.

Only Desktop can use the research API. The private library, excluded cards and revision history stay out of the recall block. Shared text goes to the selected provider, which can quote it in its response. Avoid adding sensitive material.

### When evidence is excluded

The library rechecks saved run references even when the runs no longer appear in suggestions. Missing or changed evidence, an outdated source protocol epoch, or a mismatch with the target study excludes a card from recall. The comparison uses recorded dataset and split identities, split digests when present, evaluation protocol, metric, direction and platform. It uses the latest eligible training run with a verified metric or a recorded execution failure in the current epoch. If none exists, a verified adopted baseline can supply the comparison conditions. Baseline verification checks startup requirements in both studies and reads the metric evidence. Unknown comparison conditions also exclude the card.

These checks cannot detect unrecorded changes to data or installed packages. Matching metadata alone does not establish scientific comparability or confirm a hypothesis. Manual notes have no automatic evidence checks.

## Save or correct a preference

After `npm run build`, use `mlstack memory` through the root CLI. The commands below run the same entry point from a checkout. They work offline without model credentials. Check the exit status of `record` and `forget` before assuming the change was saved.

```bash
npm start -- --project /path/to/project memory record \
  --scope user --key response-style --text "Use concise explanations with concrete examples."
npm start -- --project /path/to/project memory record \
  --scope project --key training-environment --text "Use /path/to/training-env/bin/python."
```

Use user scope for defaults across projects, project scope for this project's stable facts and constraints. Prefer explicit durable statements; do not store temporary plans, raw transcripts, credentials or numeric research findings here. Agent-created entries are labeled with their source, rather than treated as confirmed user statements automatically.

A record has an ID, scope, stable key, text, source and update time. Keys are 1–120 characters and text is 1–4,000 characters. Recording the same key in the same scope updates the current value and retains its ID. The preference store does not keep correction history. Reusing an operation ID through the API is idempotent; reusing it for different content fails.

```bash
npm start -- --project /path/to/project memory status
npm start -- --project /path/to/project memory list --scope all
npm start -- --project /path/to/project memory search training environment --scope project
npm start -- --project /path/to/project memory forget MEMORY_ID --scope project
```

Search is ordinary case-insensitive text matching over key and text: every query term must occur. There is no semantic similarity ranking. Status reports the actual database path and any read/write error. Writes commit synchronously or report failure; no background retry queue is implied.

Forget removes the active record and its operation receipts. It does not remove external backups, filesystem snapshots or earlier text already present in an open conversation. No application-level preference correction history is stored.

## Storage and scope

The default database is:

```text
~/.config/mlstack/memory/context.sqlite
```

`XDG_CONFIG_HOME` changes the configuration base. `MLSTACK_HOME` overrides the MLStack home directly, making the database `$MLSTACK_HOME/memory/context.sqlite`.

The database contains one user namespace and separate project namespaces keyed by MLStack's persistent project ID. Opening another project does not expose its project-scoped entries. Keeping the same project state preserves that identity when reopening; copying `.mlstack` also copies its identity and should be treated deliberately.

List/search/status/snapshot use read-only access and do not create a missing memory database or directory. Recording the first entry initializes storage. This is separate from opening a project, which can initialize its project-local `.mlstack` execution state.

## Context snapshots

The memory integration provides `ContextMemory.snapshot()` for callers that need bounded context. Its default budget is 6,000 characters. Project entries appear first and override user entries with the same key in the snapshot. List and search still show both scopes. The snapshot reports omissions and access failures.

The CLI manages stored preferences separately from [Workbench conversations](workbench-history.md). Saving a preference does not automatically insert it into an ACP prompt.

## Research stays flexible

Create any useful Markdown files under `research/`, including subdirectories:

```text
research/data-notes.md
research/learning-rate.md
research/evaluation/validation-protocol.md
```

There is no mandatory document template, required heading set or research schema. The agent can reorganize files as work evolves. Include run/evidence references where a conclusion depends on measurements, and retain limitations when correcting an interpretation. MLStack does not automatically prove that a written claim follows from an artifact.

The memory integration can build a bounded research index with paths, titles and modification times. It skips symlinks and limits file size, traversal and result count.

Plan mode permits exact project-relative `research/**/*.md` writes, plus the named planning documents in [the workflow guide](workflows.md). Canonical paths are required; aliases and escaping paths are rejected. Discuss remains read-only.

## Legacy research

During migration from `state.sqlite` to `ledger.db`, the engine exports legacy research to `research/legacy/` before dropping the old memory tables. It preserves edited generated files and gives changed source records distinct digest-suffixed filenames. The export leaves preference memory untouched.
