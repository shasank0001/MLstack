"""Zero-dependency TensorBoard TFRecord scalar reader.

Reads ``events.out.tfevents.*`` files in a given ``--logdir`` using pure Python 3
stdlib only (no ``tensorboard`` or ``tensorflow`` required):

- Deterministically sorts discovered event files.
- Validates TFRecord length and masked CRC32C (Castagnoli) checksums on both the
  record length header and payload so corrupt or truncated files fail closed.
- Decodes TensorBoard ``Event`` protobufs: ``wall_time``, ``step``,
  ``summary.value[].tag`` + legacy ``simple_value`` (float32) AND TensorBoard 2.x
  ``tensor`` scalar encodings (``tensor_content`` and ``float_val`` /
  ``double_val`` / ``int_val`` / ``int64_val``).
- Preserves repeated steps in encounter order and rejects non-finite scalar
  values or negative steps with a nonzero exit code.
"""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import struct
import sys
from typing import Any

MAX_RECORD_BYTES = 64 * 1024 * 1024  # 64 MiB safety cap per TFRecord entry
_CRC32C_POLY = 0x82F63B78
_MASK_DELTA = 0xA282EAD8

# TensorFlow DataType enum constants (tensorflow/core/framework/types.proto)
_DT_FLOAT = 1
_DT_DOUBLE = 2
_DT_INT32 = 3
_DT_INT64 = 9
_DT_HALF = 19


def _make_crc32c_table() -> tuple[int, ...]:
    table: list[int] = []
    for i in range(256):
        crc = i
        for _ in range(8):
            if crc & 1:
                crc = (crc >> 1) ^ _CRC32C_POLY
            else:
                crc >>= 1
        table.append(crc)
    return tuple(table)


_CRC32C_TABLE = _make_crc32c_table()


def crc32c(data: bytes | memoryview) -> int:
    """Compute Castagnoli CRC32C checksum (RFC 3720 / TensorFlow TFRecord)."""
    crc = 0xFFFFFFFF
    table = _CRC32C_TABLE
    for b in data:
        crc = table[(crc ^ b) & 0xFF] ^ (crc >> 8)
    return crc ^ 0xFFFFFFFF


def mask_crc32c(crc: int) -> int:
    """Apply TensorFlow's TFRecord CRC32C masking transform."""
    return (((crc >> 15) | ((crc << 17) & 0xFFFFFFFF)) + _MASK_DELTA) & 0xFFFFFFFF


def masked_crc32c(data: bytes | memoryview) -> int:
    return mask_crc32c(crc32c(data))


# ---------------------------------------------------------------------------
# Minimal strict Protobuf wire decoder (pure stdlib)
# ---------------------------------------------------------------------------


def _read_varint(buf: bytes, pos: int, end: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        if pos >= end:
            raise ValueError("Truncated protobuf varint")
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7
        if shift >= 70:
            raise ValueError("Malformed protobuf varint exceeds 64 bits")


def _to_int64(val: int) -> int:
    val &= 0xFFFFFFFFFFFFFFFF
    return val - 0x10000000000000000 if val >= 0x8000000000000000 else val


def _to_int32(val: int) -> int:
    val &= 0xFFFFFFFF
    return val - 0x100000000 if val >= 0x80000000 else val


def _iter_proto_fields(buf: bytes, start: int = 0, end: int | None = None):
    pos = start
    limit = len(buf) if end is None else end
    while pos < limit:
        tag_varint, pos = _read_varint(buf, pos, limit)
        field_num = tag_varint >> 3
        wire_type = tag_varint & 0x07
        if field_num <= 0:
            raise ValueError(f"Invalid protobuf field number: {field_num}")
        if wire_type == 0:  # varint
            val, pos = _read_varint(buf, pos, limit)
            yield field_num, wire_type, val
        elif wire_type == 1:  # 64-bit
            if pos + 8 > limit:
                raise ValueError("Truncated protobuf 64-bit field")
            yield field_num, wire_type, buf[pos : pos + 8]
            pos += 8
        elif wire_type == 2:  # length-delimited
            length, pos = _read_varint(buf, pos, limit)
            if pos + length > limit:
                raise ValueError("Truncated protobuf length-delimited field")
            yield field_num, wire_type, buf[pos : pos + length]
            pos += length
        elif wire_type == 5:  # 32-bit
            if pos + 4 > limit:
                raise ValueError("Truncated protobuf 32-bit field")
            yield field_num, wire_type, buf[pos : pos + 4]
            pos += 4
        else:
            raise ValueError(f"Unsupported or corrupt protobuf wire type: {wire_type}")


def _decode_tensor_shape_element_count(buf: bytes) -> int | None:
    """Return total element count from ``TensorShapeProto`` (1 for scalar ``[]``)."""
    dims: list[int] = []
    unknown_rank = False
    for field_num, wire_type, payload in _iter_proto_fields(buf):
        if field_num == 2 and wire_type == 2:  # repeated Dim dim
            dim_size = 0
            for df, dw, dp in _iter_proto_fields(payload):
                if df == 1 and dw == 0:
                    dim_size = _to_int64(dp)
            dims.append(dim_size)
        elif field_num == 3 and wire_type == 0:  # bool unknown_rank
            unknown_rank = bool(payload)
    if unknown_rank:
        return None
    if not dims:
        return 1
    total = 1
    for d in dims:
        if d < 0:
            return None
        total *= d
    return total


def _decode_scalar_tensor_proto(buf: bytes) -> float | None:
    """Decode a scalar numeric value from a TensorBoard 2.x ``TensorProto``.

    Returns ``None`` for non-scalar or non-numeric tensors (e.g. images, text,
    histograms). Returns the raw float value (including ``NaN``/``Inf`` so the
    caller can fail closed on non-finite scalar metrics).
    """
    dtype: int = 0
    elem_count: int | None = 1
    tensor_content: bytes | None = None
    float_vals: list[float] = []
    double_vals: list[float] = []
    int_vals: list[int] = []
    int64_vals: list[int] = []

    for field_num, wire_type, payload in _iter_proto_fields(buf):
        if field_num == 1 and wire_type == 0:  # dtype
            dtype = int(payload)
        elif field_num == 2 and wire_type == 2:  # tensor_shape
            elem_count = _decode_tensor_shape_element_count(payload)
        elif field_num == 4 and wire_type == 2:  # tensor_content
            tensor_content = payload
        elif field_num == 5:  # repeated float float_val
            if wire_type == 5:
                float_vals.append(struct.unpack("<f", payload)[0])
            elif wire_type == 2:
                if len(payload) % 4 != 0:
                    raise ValueError("Corrupt packed float_val in TensorProto")
                for offset in range(0, len(payload), 4):
                    float_vals.append(struct.unpack("<f", payload[offset : offset + 4])[0])
        elif field_num == 6:  # repeated double double_val
            if wire_type == 1:
                double_vals.append(struct.unpack("<d", payload)[0])
            elif wire_type == 2:
                if len(payload) % 8 != 0:
                    raise ValueError("Corrupt packed double_val in TensorProto")
                for offset in range(0, len(payload), 8):
                    double_vals.append(struct.unpack("<d", payload[offset : offset + 8])[0])
        elif field_num == 7:  # repeated int32 int_val
            if wire_type == 0:
                int_vals.append(_to_int32(payload))
            elif wire_type == 2:
                p, limit = 0, len(payload)
                while p < limit:
                    v, p = _read_varint(payload, p, limit)
                    int_vals.append(_to_int32(v))
        elif field_num == 10:  # repeated int64 int64_val
            if wire_type == 0:
                int64_vals.append(_to_int64(payload))
            elif wire_type == 2:
                p, limit = 0, len(payload)
                while p < limit:
                    v, p = _read_varint(payload, p, limit)
                    int64_vals.append(_to_int64(v))

    if elem_count != 1:
        return None

    if tensor_content is not None and len(tensor_content) > 0:
        if dtype == _DT_FLOAT:
            if len(tensor_content) != 4:
                return None
            return float(struct.unpack("<f", tensor_content)[0])
        if dtype == _DT_DOUBLE:
            if len(tensor_content) != 8:
                return None
            return float(struct.unpack("<d", tensor_content)[0])
        if dtype == _DT_INT32:
            if len(tensor_content) != 4:
                return None
            return float(struct.unpack("<i", tensor_content)[0])
        if dtype == _DT_INT64:
            if len(tensor_content) != 8:
                return None
            return float(struct.unpack("<q", tensor_content)[0])
        if dtype == _DT_HALF:
            if len(tensor_content) != 2:
                return None
            return float(struct.unpack("<e", tensor_content)[0])
        return None

    if float_vals and dtype in (0, _DT_FLOAT):
        return float(float_vals[0]) if len(float_vals) == 1 else None
    if double_vals and dtype in (0, _DT_DOUBLE):
        return float(double_vals[0]) if len(double_vals) == 1 else None
    if int_vals and dtype in (0, _DT_INT32):
        return float(int_vals[0]) if len(int_vals) == 1 else None
    if int64_vals and dtype in (0, _DT_INT64):
        return float(int64_vals[0]) if len(int64_vals) == 1 else None
    return None


def _decode_summary_value(buf: bytes) -> tuple[str, float] | None:
    tag = ""
    has_simple = False
    simple_val = 0.0
    tensor_bytes: bytes | None = None

    for field_num, wire_type, payload in _iter_proto_fields(buf):
        if field_num == 1 and wire_type == 2:  # string tag
            try:
                tag = payload.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise ValueError(f"Invalid UTF-8 in Summary.Value.tag: {exc}") from exc
        elif field_num == 2 and wire_type == 5:  # float simple_value
            has_simple = True
            simple_val = float(struct.unpack("<f", payload)[0])
        elif field_num == 8 and wire_type == 2:  # TensorProto tensor
            tensor_bytes = payload

    if not tag:
        return None
    if has_simple:
        return tag, simple_val
    if tensor_bytes is not None:
        scalar = _decode_scalar_tensor_proto(tensor_bytes)
        if scalar is not None:
            return tag, scalar
    return None


def _decode_event(buf: bytes) -> tuple[float | None, int, list[tuple[str, float]]]:
    wall_time: float | None = None
    step: int = 0
    scalars: list[tuple[str, float]] = []

    for field_num, wire_type, payload in _iter_proto_fields(buf):
        if field_num == 1 and wire_type == 1:  # double wall_time
            wall_time = float(struct.unpack("<d", payload)[0])
        elif field_num == 2 and wire_type == 0:  # int64 step
            step = _to_int64(payload)
        elif field_num == 5 and wire_type == 2:  # Summary summary
            for sf, sw, sp in _iter_proto_fields(payload):
                if sf == 1 and sw == 2:  # repeated Summary.Value value
                    decoded = _decode_summary_value(sp)
                    if decoded is not None:
                        scalars.append(decoded)

    return wall_time, step, scalars


# ---------------------------------------------------------------------------
# TFRecord file + logdir reader
# ---------------------------------------------------------------------------


def read_tfevents_file(file_path: Path) -> tuple[int, list[dict[str, Any]], float | None, float | None]:
    """Read and checksum-verify all TFRecord ``Event`` entries in a single file."""
    if file_path.is_symlink():
        raise ValueError(f"Refusing to read symlinked TensorBoard event file: {file_path}")
    data = file_path.read_bytes()
    size = len(data)
    offset = 0
    event_count = 0
    metrics: list[dict[str, Any]] = []
    wall_start: float | None = None
    wall_end: float | None = None

    while offset < size:
        if offset + 12 > size:
            raise ValueError(f"Truncated TFRecord header in {file_path.name} at byte offset {offset}")
        length_bytes = data[offset : offset + 8]
        length = struct.unpack("<Q", length_bytes)[0]
        expected_len_crc = struct.unpack("<I", data[offset + 8 : offset + 12])[0]
        actual_len_crc = masked_crc32c(length_bytes)
        if actual_len_crc != expected_len_crc:
            raise ValueError(
                f"Corrupt TFRecord length CRC32C in {file_path.name} at byte offset {offset}: "
                f"expected 0x{expected_len_crc:08x}, got 0x{actual_len_crc:08x}"
            )
        if length > MAX_RECORD_BYTES:
            raise ValueError(f"TFRecord entry exceeds {MAX_RECORD_BYTES} bytes in {file_path.name} at offset {offset}")

        payload_start = offset + 12
        payload_end = payload_start + length
        if payload_end + 4 > size:
            raise ValueError(f"Truncated TFRecord payload in {file_path.name} at byte offset {offset}")

        payload = data[payload_start:payload_end]
        expected_data_crc = struct.unpack("<I", data[payload_end : payload_end + 4])[0]
        actual_data_crc = masked_crc32c(payload)
        if actual_data_crc != expected_data_crc:
            raise ValueError(
                f"Corrupt TFRecord data CRC32C in {file_path.name} at byte offset {offset}: "
                f"expected 0x{expected_data_crc:08x}, got 0x{actual_data_crc:08x}"
            )

        offset = payload_end + 4
        event_count += 1

        wall_time, step, scalars = _decode_event(payload)
        if wall_time is not None:
            if not math.isfinite(wall_time) or wall_time < 0:
                raise ValueError(f"Invalid wall_time {wall_time!r} in {file_path.name} at record {event_count}")
            if wall_start is None or wall_time < wall_start:
                wall_start = wall_time
            if wall_end is None or wall_time > wall_end:
                wall_end = wall_time

        if not scalars:
            continue

        if step < 0:
            raise ValueError(f"Negative step {step} in {file_path.name} at record {event_count}")
        ts_ms = int(round(wall_time * 1000)) if wall_time is not None else 0
        for tag, value in scalars:
            if not math.isfinite(value):
                raise ValueError(
                    f"Non-finite scalar metric {tag!r} at step {step} in {file_path.name}: {value!r}"
                )
            metrics.append({
                "name": tag,
                "step": int(step),
                "value": float(value),
                "timestamp": ts_ms,
            })

    return event_count, metrics, wall_start, wall_end


def discover_tfevents_files(logdir: Path) -> list[tuple[str, Path]]:
    """Deterministically discover ``events.out.tfevents.*`` files under ``logdir``."""
    discovered: list[tuple[str, Path]] = []
    for root, dirs, files in os.walk(logdir, followlinks=False):
        dirs[:] = sorted(d for d in dirs if d != ".mlstack")
        root_path = Path(root)
        for fname in sorted(files):
            if not fname.startswith("events.out.tfevents."):
                continue
            full_path = root_path / fname
            if full_path.is_symlink():
                raise ValueError(f"Refusing to read symlinked TensorBoard event file: {full_path}")
            rel = full_path.relative_to(logdir).as_posix()
            discovered.append((rel, full_path))
    discovered.sort(key=lambda item: item[0])
    return discovered


def read_tensorboard_logdir(logdir: str | os.PathLike[str]) -> dict[str, Any]:
    raw_path = Path(logdir)
    if not raw_path.exists():
        raise ValueError(f"TensorBoard logdir does not exist: {logdir}")
    if raw_path.is_symlink():
        raise ValueError(f"TensorBoard logdir must not be a symlink: {logdir}")
    if not raw_path.is_dir():
        raise ValueError(f"TensorBoard logdir is not a directory: {logdir}")

    resolved = raw_path.resolve()
    discovered = discover_tfevents_files(resolved)
    if not discovered:
        raise ValueError(f"No TensorBoard event files (events.out.tfevents.*) found in {resolved}")

    total_events = 0
    all_metrics: list[dict[str, Any]] = []
    wall_start: float | None = None
    wall_end: float | None = None
    tags: set[str] = set()
    min_step: int | None = None
    max_step: int | None = None

    for _rel, full_path in discovered:
        ev_count, file_metrics, f_start, f_end = read_tfevents_file(full_path)
        total_events += ev_count
        if f_start is not None and (wall_start is None or f_start < wall_start):
            wall_start = f_start
        if f_end is not None and (wall_end is None or f_end > wall_end):
            wall_end = f_end
        for pt in file_metrics:
            all_metrics.append(pt)
            tags.add(pt["name"])
            step = pt["step"]
            if min_step is None or step < min_step:
                min_step = step
            if max_step is None or step > max_step:
                max_step = step

    return {
        "schema_version": 1,
        "source": "tensorboard",
        "logdir": str(resolved),
        "files": [rel for rel, _ in discovered],
        "metrics": all_metrics,
        "run_metadata": {
            "event_count": total_events,
            "step_range": [min_step, max_step] if min_step is not None and max_step is not None else None,
            "wall_time_start": wall_start,
            "wall_time_end": wall_end,
            "tags": sorted(tags),
        },
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Zero-dependency TensorBoard TFRecord scalar reader.")
    parser.add_argument("--logdir", required=True, help="Directory containing events.out.tfevents.* files")
    args = parser.parse_args(argv)
    try:
        result = read_tensorboard_logdir(args.logdir)
        sys.stdout.write(json.dumps(result, allow_nan=False) + "\n")
        return 0
    except Exception as exc:
        sys.stderr.write(json.dumps({"error": str(exc)}) + "\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
