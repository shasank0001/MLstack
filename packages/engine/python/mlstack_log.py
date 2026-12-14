"""Zero-dependency MLStack streaming metrics logger.

Usage (3-line PyTorch onboarding):
    from mlstack_log import log
    log(step=epoch, train_loss=loss.item(), val_acc=acc)
"""
import json
import math
import os
import time


def _default_path() -> str:
    if os.environ.get("MLSTACK_METRICS_JSONL_PATH"):
        return os.environ["MLSTACK_METRICS_JSONL_PATH"]
    path = os.environ.get("MLSTACK_METRICS_PATH", "metrics.jsonl")
    return path[:-5] + ".jsonl" if path.endswith(".json") else path


def log(step: int, metrics: dict | None = None, *, path: str | None = None, **kwargs: float) -> None:
    if isinstance(step, bool) or not isinstance(step, int) or step < 0:
        raise ValueError(f"step must be a nonnegative integer (got {step!r})")
    values = {**(metrics or {}), **kwargs}
    ts = int(time.time() * 1000)
    lines: list[str] = []
    for name, val in values.items():
        num = float(val)
        if not math.isfinite(num):
            raise ValueError(f"Metric {name!r} at step {step} is not finite: {val!r}")
        lines.append(json.dumps({"name": str(name), "value": num, "step": step, "timestamp": ts}) + "\n")
    if not lines:
        return
    target = path or _default_path()
    os.makedirs(os.path.dirname(os.path.abspath(target)), exist_ok=True)
    with open(target, "a", encoding="utf-8") as fh:
        fh.writelines(lines)
        fh.flush()


def log_slices(slices: list[dict], *, path: str | None = None) -> None:
    """Write bounded per-slice evaluation diagnostics (`eval_slices.json`, max 16 KiB)."""
    target = path or os.environ.get("MLSTACK_ERROR_SLICES_PATH", "eval_slices.json")
    cleaned: list[dict] = []
    for item in slices[:64]:
        if not isinstance(item, dict):
            continue
        name = str(item.get("slice", "")).strip()
        metric = str(item.get("metric", "")).strip()
        val = float(item.get("value"))
        count = int(item.get("count", 0))
        if not name or not metric or not math.isfinite(val) or count < 0:
            continue
        entry: dict = {"slice": name[:80], "metric": metric[:80], "value": val, "count": count}
        worst = item.get("worst_examples")
        if isinstance(worst, list):
            entry["worst_examples"] = [str(x)[:120] for x in worst[:5]]
        cleaned.append(entry)
    payload = json.dumps({"schema_version": 1, "slices": cleaned}, indent=2)
    if len(payload.encode("utf-8")) > 16384:
        raise ValueError("eval_slices.json payload exceeds 16 KiB limit")
    os.makedirs(os.path.dirname(os.path.abspath(target)), exist_ok=True)
    with open(target, "w", encoding="utf-8") as fh:
        fh.write(payload)
        fh.flush()
