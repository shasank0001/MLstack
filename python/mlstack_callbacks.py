"""Zero-dependency MLStack callbacks for PyTorch Lightning and Hugging Face Trainer.

Both callbacks lazily inherit from their framework base classes when installed
and cleanly fall back to ``object`` otherwise, so this module imports and runs
anywhere in Python 3 with zero mandatory third-party dependencies.
"""
from __future__ import annotations

from collections.abc import Iterable, Mapping
import math
import numbers
from typing import Any

try:
    import mlstack_log
except ImportError:  # pragma: no cover - package-relative import fallback
    from . import mlstack_log  # type: ignore[no-redef]

try:
    from lightning.pytorch.callbacks import Callback as _LightningCallbackBase  # type: ignore[import-not-found]
except ImportError:
    try:
        from pytorch_lightning.callbacks import Callback as _LightningCallbackBase  # type: ignore[import-not-found]
    except ImportError:
        class _LightningCallbackBase:  # type: ignore[no-redef]
            """Fallback base class when PyTorch Lightning is not installed."""


try:
    from transformers import TrainerCallback as _HFTrainerCallbackBase  # type: ignore[import-not-found]
except ImportError:
    class _HFTrainerCallbackBase:  # type: ignore[no-redef]
        """Fallback base class when Hugging Face Transformers is not installed."""


__all__ = ["MLStackLightningCallback", "MLStackHFCallback"]


def _resolve_nonnegative_int(value: Any, label: str, *, default: int = 0) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{label} must be a nonnegative integer (got {value!r})")
    return value


def _coerce_scalar(name: str, value: Any, step: int) -> float | None:
    """Convert a numeric or 0-d tensor-like value to a finite float.

    Non-numeric metadata values (str, bool, None, multi-element tensors, dicts)
    return ``None`` and are skipped. Any non-finite numeric/tensor scalar
    (``NaN``, ``+Inf``, ``-Inf``) raises ``ValueError`` immediately so corrupt
    training metrics fail loudly instead of being silently dropped.
    """
    if value is None or isinstance(value, bool):
        return None

    candidate = value
    detach = getattr(candidate, "detach", None)
    if callable(detach):
        candidate = detach()
    cpu = getattr(candidate, "cpu", None)
    if callable(cpu):
        candidate = cpu()
    item = getattr(candidate, "item", None)
    if callable(item):
        try:
            candidate = item()
        except (ValueError, RuntimeError, TypeError):
            # Non-scalar tensor or non-convertible object: ignore as non-scalar metadata.
            return None

    if candidate is None or isinstance(candidate, bool):
        return None

    if isinstance(candidate, numbers.Real):
        num = float(candidate)
        if not math.isfinite(num):
            raise ValueError(f"Metric {name!r} at step {step} is not finite: {value!r}")
        return num

    return None


def _extract_metrics(
    raw: Mapping[str, Any] | None,
    step: int,
    *,
    ignore_keys: frozenset[str] = frozenset(),
    metric_prefix: str = "",
) -> dict[str, float]:
    if raw is None or not isinstance(raw, Mapping):
        return {}
    cleaned: dict[str, float] = {}
    for key, val in raw.items():
        name = str(key).strip()
        if not name or name in ignore_keys:
            continue
        full_name = f"{metric_prefix}{name}" if metric_prefix else name
        num = _coerce_scalar(full_name, val, step)
        if num is not None:
            cleaned[full_name] = num
    return cleaned


class MLStackLightningCallback(_LightningCallbackBase):
    """Stream PyTorch Lightning ``trainer.callback_metrics`` into ``mlstack_log``.

    Parameters
    ----------
    path:
        Optional explicit JSONL output path. Defaults to ``mlstack_log``'s
        standard environment resolution (``MLSTACK_METRICS_JSONL_PATH`` /
        ``MLSTACK_METRICS_PATH`` / ``metrics.jsonl``).
    log_every_n_steps:
        When ``> 0``, also log ``trainer.callback_metrics`` inside
        ``on_train_batch_end`` whenever ``trainer.global_step % log_every_n_steps == 0``
        (emitting with the resolved step, which respects ``use_epoch_as_step``).
        Defaults to ``0`` (epoch-end logging only).
    use_epoch_as_step:
        When ``True``, map ``trainer.current_epoch`` as the MLStack step instead
        of ``trainer.global_step``.
    ignore_keys:
        Optional metric keys to exclude before logging.
    metric_prefix:
        Optional prefix prepended to emitted metric names.
    """

    def __init__(
        self,
        path: str | None = None,
        *,
        log_every_n_steps: int = 0,
        use_epoch_as_step: bool = False,
        ignore_keys: Iterable[str] | None = None,
        metric_prefix: str = "",
    ) -> None:
        super().__init__()
        if isinstance(log_every_n_steps, bool) or not isinstance(log_every_n_steps, int) or log_every_n_steps < 0:
            raise ValueError(f"log_every_n_steps must be a nonnegative integer (got {log_every_n_steps!r})")
        self.path = path
        self.log_every_n_steps = log_every_n_steps
        self.use_epoch_as_step = bool(use_epoch_as_step)
        self.ignore_keys = frozenset(str(k).strip() for k in (ignore_keys or ()))
        self.metric_prefix = str(metric_prefix)

    def _should_skip(self, trainer: Any) -> bool:
        if getattr(trainer, "sanity_checking", False):
            return True
        if not getattr(trainer, "is_global_zero", True):
            return True
        return False

    def _resolve_step(self, trainer: Any) -> int:
        if self.use_epoch_as_step:
            epoch = getattr(trainer, "current_epoch", None)
            if epoch is not None:
                return _resolve_nonnegative_int(epoch, "trainer.current_epoch")
            return _resolve_nonnegative_int(getattr(trainer, "global_step", 0), "trainer.global_step")
        global_step = getattr(trainer, "global_step", None)
        if global_step is not None:
            return _resolve_nonnegative_int(global_step, "trainer.global_step")
        return _resolve_nonnegative_int(getattr(trainer, "current_epoch", 0), "trainer.current_epoch")

    def _emit_callback_metrics(self, trainer: Any) -> dict[str, float]:
        if self._should_skip(trainer):
            return {}
        step = self._resolve_step(trainer)
        raw = getattr(trainer, "callback_metrics", None)
        cleaned = _extract_metrics(
            raw,
            step,
            ignore_keys=self.ignore_keys,
            metric_prefix=self.metric_prefix,
        )
        if cleaned:
            mlstack_log.log(step=step, metrics=cleaned, path=self.path)
        return cleaned

    def on_train_epoch_end(self, trainer: Any, pl_module: Any) -> None:
        self._emit_callback_metrics(trainer)

    def on_validation_epoch_end(self, trainer: Any, pl_module: Any) -> None:
        self._emit_callback_metrics(trainer)

    def on_train_batch_end(
        self,
        trainer: Any,
        pl_module: Any,
        outputs: Any,
        batch: Any,
        batch_idx: int,
    ) -> None:
        if self.log_every_n_steps <= 0 or self._should_skip(trainer):
            return
        global_step = _resolve_nonnegative_int(getattr(trainer, "global_step", 0), "trainer.global_step")
        if global_step % self.log_every_n_steps != 0:
            return
        step = self._resolve_step(trainer)
        raw = getattr(trainer, "callback_metrics", None)
        cleaned = _extract_metrics(
            raw,
            step,
            ignore_keys=self.ignore_keys,
            metric_prefix=self.metric_prefix,
        )
        if cleaned:
            mlstack_log.log(step=step, metrics=cleaned, path=self.path)


class MLStackHFCallback(_HFTrainerCallbackBase):
    """Stream Hugging Face ``Trainer`` log and evaluation events into ``mlstack_log``.

    Parameters
    ----------
    path:
        Optional explicit JSONL output path. Defaults to ``mlstack_log``'s
        standard environment resolution.
    ignore_keys:
        Optional keys to exclude (e.g. ``{"epoch"}`` if you do not want epoch
        counters logged as metrics).
    metric_prefix:
        Optional prefix prepended to emitted metric names.
    only_world_process_zero:
        When ``True`` (default), skips logging when
        ``state.is_world_process_zero`` is explicitly ``False``.
    """

    def __init__(
        self,
        path: str | None = None,
        *,
        ignore_keys: Iterable[str] | None = None,
        metric_prefix: str = "",
        only_world_process_zero: bool = True,
    ) -> None:
        super().__init__()
        self.path = path
        self.ignore_keys = frozenset(str(k).strip() for k in (ignore_keys or ()))
        self.metric_prefix = str(metric_prefix)
        self.only_world_process_zero = bool(only_world_process_zero)

    def _emit(self, state: Any, payload: Mapping[str, Any] | None) -> dict[str, float]:
        if self.only_world_process_zero and not getattr(state, "is_world_process_zero", True):
            return {}
        step = _resolve_nonnegative_int(getattr(state, "global_step", 0), "state.global_step")
        cleaned = _extract_metrics(
            payload,
            step,
            ignore_keys=self.ignore_keys,
            metric_prefix=self.metric_prefix,
        )
        if cleaned:
            mlstack_log.log(step=step, metrics=cleaned, path=self.path)
        return cleaned

    def on_log(
        self,
        args: Any,
        state: Any,
        control: Any,
        logs: Mapping[str, Any] | None = None,
        **kwargs: Any,
    ) -> Any:
        self._emit(state, logs)
        return control

    def on_evaluate(
        self,
        args: Any,
        state: Any,
        control: Any,
        metrics: Mapping[str, Any] | None = None,
        **kwargs: Any,
    ) -> Any:
        payload = metrics if metrics is not None else kwargs.get("logs")
        self._emit(state, payload)
        return control
