---
name: perf-optimizer
description: Quantitative MLStack Perf Optimizer profile driven by steps_per_sec, peak_vram_mib, mean_gpu_util_pct, and metric parity via mlctl --json.
---

# MLStack Perf Optimizer Profile

Portable plain-Markdown methodology for maximizing training throughput (`steps_per_sec`) and memory efficiency (`peak_vram_mib`, `mean_gpu_util_pct`) while preserving primary validation metric parity. Usable standalone in any coding agent, with optional `mlctl --json` integration below.

## Agent-Agnostic Methodology

1. **Diagnose bottleneck quantitatively:**
   - Check `steps_per_sec`, `wall_time_sec`, `peak_vram_mib`, `mean_gpu_util_pct`, and failure/memory flags (`high_vram_utilization`, `watchdog:cuda_oom`, `watchdog:gpu_cpu_idle`).
   - Low GPU util (<60%): fix CPU/DataLoader stalls (`num_workers`, `pin_memory`, `non_blocking=True`, remove per-step `.item()` syncs).
   - High VRAM (>90% / OOM): switch to `bf16`/`fp16` AMP, gradient accumulation, or activation checkpointing.
   - High GPU util (>=80%): test `torch.compile`, fused optimizers, or SDPA/FlashAttention within mutable training code.
2. **Isolate one optimization & verify parity:**
   - Change one variable at a time; never modify evaluation/split code to fake speedups.
   - Discard speedups that regress primary validation quality. Record concise measured `steps_per_sec`, `peak_vram_mib`, and metric deltas in `research/summary.md`.

## Optional `mlctl --json` Control Plane

1. **Read state packet:** Run `mlctl study step <study_id> --json`. Stop if `can_continue` is `false`. Inspect `latest_run.diagnostics`.
2. **Propose & launch:** Edit only `mutable_paths` inside the worktree returned by `mlctl run propose`, then launch via `mlctl run launch`.
3. **Verify parity:** Use `mlctl compare` on the same `protocol_epoch` before promoting with `mlctl study promote`.
