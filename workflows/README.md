# Workflows

Standalone, agent-agnostic workflow definitions, skill/profile discovery, and mode/request parsing live here:

- [index.ts](index.ts): The five core routes (`define`, `onboard`, `experiment`, `review`, `resume`), bundled skill manifest (`bundledSkills`), planning document allowlist, `tokenize`, `parseWorkflow`, `workflowPrompt`, and `workflowHelp`. Zero dependencies on Pi, SQLite, or `@mlstack/engine`.
- [profiles.ts](profiles.ts): Bundled profile discovery (`researcher`, `perf-optimizer`, `data-curator`) and Markdown/YAML loaders.

Their portable Markdown playbooks live in [skills/ml-research/SKILL.md](../skills/ml-research/SKILL.md), its [references](../skills/ml-research/references/), and [profiles/](../profiles/). Interactive Pi slash-command completions (`workflowCompletions`) and host-mode permission enforcement live under [integrations/pi/](../integrations/pi/). See the [workflow guide](../docs/workflows.md) for invocation and permissions.
