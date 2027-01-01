# R6 matched trial report

**1 January 2027 · Release decision pending.** The December trials produced 48 completed jobs across eight ledgers. The repaired loop produced no candidate on either dataset. The [strict replay](validation-v2/r6-replay.json) found no eligible checkpoint-based result. These records cannot rank the three search methods or establish an improvement in model quality.

## What was measured

The [protocol](r6-trial-protocol.md) called for one trial per method and five paired confirmation seeds. The shared baseline used seeds 201–205. The initial seed-101 run is included in each search count. Changes count the exporter's intended and implemented changes across attempts. A zero denominator leaves the rate undefined.

| Dataset | Arm | Jobs / planned cap | Changes implemented / intended | Ledger span (s) | GPU-hours |
| --- | --- | ---: | ---: | ---: | ---: |
| California Housing | Shared baseline | 5 / 5 | 0 / 0 | 48.111 | 0.01189 |
| California Housing | Conventional | 14 / 13 | 8 / 8 | 315.757 | 0.03760 |
| California Housing | Repaired | 1 / 13 | 0 / 0 | 7.747 | 0.00216 |
| California Housing | Earlier | 1 / 13 | 0 / 0 | 6.115 | 0.00171 |
| CIFAR-100 | Shared baseline | 5 / 5 | 0 / 0 | 264.172 | 0.07189 |
| CIFAR-100 | Conventional | 12 / 11 | 6 / 6 | 852.462 | 0.23189 |
| CIFAR-100 | Repaired | 1 / 11 | 0 / 0 | 51.031 | 0.01418 |
| CIFAR-100 | Earlier | 9 / 11 | 2 / 2 | 719.310 | 0.11404 |

The exporter counted 1,747.263 seconds (0.48535 GPU-hours) using elapsed worker time with GPU allocation or telemetry evidence. This measures occupied time, not GPU utilization. The JSON records costs by opaque attempt. No reliable mapping to unique hypotheses was recorded. Ledger span runs from the first attempt start to the last attempt end. It excludes waits outside that interval. The California Housing runner reset its clock on resume, so its final 1.24-second conventional figure cannot represent the full arm. No fixed-elapsed comparison is available.

## Why the trials stopped short

- **Provider enforcement.** The repaired arms stopped after their initial runs with HTTP 409. The trial daemon used a temporary state directory without a verified record. A separate service-account probe of Mistral Vibe 3.2.7 observed two provider-local reads without a host permission callback. Successful sign-in does not resolve this. The earlier loop produced no California Housing candidate and confirmed one CIFAR-100 candidate whose recorded source digest matched the initial run. Legacy startup verification remains unknown.
- **Interrupted setup.** The California Housing log records one rejected conventional command and three fatal startup errors involving registry privacy, study authority and provider verification. These occurred after the ledgers existed. Keep them separate from the empty pre-ledger setup registers and the zero interrupted training jobs. Resuming the runner does not prove recovery of the blocked arm.
- **Budget.** The runner added one anchor on top of the exploration allowance. The conventional arms reached their configured limits of 14 and 12, one above each preregistered limit. This is a protocol deviation. Dropping a run after seeing the results cannot repair it.
- **Evidence.** The original export omitted the strict checkpoint flag. Twenty-three attempts had recorded checkpoints with matching bytes but lacked explicit split-use and frozen finalist records. Another 25 had no registered checkpoint reference. Strict replay therefore reports all 48 outcomes as unresolved. Its unresolved job count includes evidence downgrades even though all processes ended. Time to first verified result and confirmed quality are unavailable.
- **Launch audit.** All 48 starts link to distinct jobs, with no repeated start event for a job. Of these, 38 have matching approval, queue and run digests. The ten earlier jobs lack queue digests. Eight match their prior approval events and two CIFAR-100 exploratory runs differ. The rc.1 supervisor could replace a run digest after preparing a mutable worktree. These observations cannot certify grant validity at execution or exclude launches outside the ledger. Unauthorized launches, wasted compute, restart recovery, silent input loss and protected-evaluation regressions remain unmeasured.
- **Protected data.** The old runner computed holdout summaries despite failed exports. Neither holdout is fresh for a new blind claim. Do not reuse these summaries for selection or promotion. Future external evaluation needs separately isolated, previously unseen data and verified frozen finalists. Study 4 remains excluded.
- **Uncertainty.** No valid three-way effect estimate or interval can be reported. Even a complete five-pair comparison has a minimum two-sided exact permutation p-value of 0.0625. One trial per arm cannot measure variability across independent searches.

## Additional inspection of model files

A CPU-only inventory inspected the ZIP metadata in all 48 local `outputs/model.pt` files. Python's `pickletools.genops` read the opcode stream in each `data.pkl` without deserializing the model or running its code. Each contained a matching sequence of epoch count, seed from the saved run spec and SHA-256 digest of the public split file. This corroborates the files’ own declarations. It cannot establish which examples the evaluator used, reconstruct a missing approval-time binding, or supply an independent split-use record. The strict outcomes remain unchanged.

## Reproduction and next trial

Run the [read-only replay](../benchmarks/README.md#r6-matched-trial-diagnostics) against the original trial root. It does not load model code, open holdouts, call providers or mutate ledgers. The blocked exit is expected. Preserve the original records unchanged.

The [offline staging command](../benchmarks/README.md#stage-a-new-validation-trial) prepared two new source trees and eight proposed contracts. A second pass reproduced the files byte for byte. The current and legacy validators accepted their respective contracts. All Python sources compiled, and the seed and split checks accepted matching synthetic metadata and rejected missing or changed values on both datasets. No checkpoint was deserialized. These checks do not establish runtime compatibility or model quality.

Before the next trial, pin the repaired revision, verify the exact provider and service account, and require a real mediated callback with no provider bypass. Plan fresh studies under separate directories. Compare the generated contracts with the approved limits and review each through the normal human approval flow. Capture every required checkpoint, verify the exact split against the immutable evaluator, and record the initial wall-clock deadline through restarts. Stop on missing evidence or a changed configuration. Keep blind evaluation separate until an eligible cohort and fresh external split exist.
