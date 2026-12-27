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
import hashlib
import json
import math
import os
from pathlib import Path
import stat
import struct
import sys
from typing import Any

MAX_RECORD_BYTES = 64 * 1024 * 1024  # 64 MiB safety cap per TFRecord entry
MAX_FILE_BYTES = 64 * 1024 * 1024  # 64 MiB safety cap per event file
_STREAM_CHUNK_BYTES = 1024 * 1024  # 1 MiB streaming read chunk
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
        if shift == 63 and b > 1:
            raise ValueError("Varint overflows uint64")
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7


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
    """Decode a ``Summary.Value`` using protobuf3 ``oneof value`` last-field-wins semantics."""
    tag = ""
    active_oneof: str | None = None
    simple_val = 0.0
    tensor_chunks: list[bytes] = []

    for field_num, wire_type, payload in _iter_proto_fields(buf):
        if field_num == 1 and wire_type == 2:  # string tag
            try:
                tag = payload.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise ValueError(f"Invalid UTF-8 in Summary.Value.tag: {exc}") from exc
        elif field_num == 2 and wire_type == 5:  # oneof value: float simple_value
            active_oneof = "simple_value"
            simple_val = float(struct.unpack("<f", payload)[0])
            tensor_chunks.clear()
        elif field_num == 8 and wire_type == 2:  # oneof value: TensorProto tensor
            if active_oneof != "tensor":
                tensor_chunks.clear()
            active_oneof = "tensor"
            tensor_chunks.append(payload)
        elif field_num in (3, 4, 5, 6) and wire_type == 2:  # other oneof value fields
            active_oneof = "other"
            tensor_chunks.clear()

    if not tag:
        return None
    if active_oneof == "simple_value":
        return tag, simple_val
    if active_oneof == "tensor" and tensor_chunks:
        scalar = _decode_scalar_tensor_proto(b"".join(tensor_chunks))
        if scalar is not None:
            return tag, scalar
    return None


def _decode_event(buf: bytes) -> tuple[float | None, int, list[tuple[str, float]]]:
    """Decode a TensorBoard ``Event`` using protobuf3 ``oneof what`` last-field-wins semantics."""
    wall_time: float | None = None
    step: int = 0
    active_what: str | None = None
    summary_chunks: list[bytes] = []

    for field_num, wire_type, payload in _iter_proto_fields(buf):
        if field_num == 1 and wire_type == 1:  # double wall_time
            wall_time = float(struct.unpack("<d", payload)[0])
        elif field_num == 2 and wire_type == 0:  # int64 step
            step = _to_int64(payload)
        elif field_num == 5 and wire_type == 2:  # oneof what: Summary summary
            if active_what != "summary":
                summary_chunks.clear()
            active_what = "summary"
            summary_chunks.append(payload)
        elif field_num in (3, 4, 6, 7, 8, 9) and wire_type == 2:  # other oneof what fields
            active_what = "other"
            summary_chunks.clear()

    scalars: list[tuple[str, float]] = []
    if active_what == "summary" and summary_chunks:
        for chunk in summary_chunks:
            for sf, sw, sp in _iter_proto_fields(chunk):
                if sf == 1 and sw == 2:  # repeated Summary.Value value
                    decoded = _decode_summary_value(sp)
                    if decoded is not None:
                        scalars.append(decoded)

    return wall_time, step, scalars


# ---------------------------------------------------------------------------
# TFRecord file + logdir reader
# ---------------------------------------------------------------------------


def _assert_no_symlink_components(raw_path: str | os.PathLike[str], label: str = "TensorBoard logdir") -> Path:
    raw_str = os.fspath(raw_path)
    if not raw_str or "\x00" in raw_str:
        raise ValueError(f"Invalid {label}: {raw_path!r}")
    p = Path(raw_str)
    if p.is_absolute():
        cur = Path(p.anchor)
        walk_parts = p.parts[1:]
    else:
        cwd = Path(os.getcwd())
        anc = Path(cwd.anchor)
        for part in cwd.parts[1:]:
            anc = anc / part
            if os.path.islink(anc):
                raise ValueError(f"{label} must not traverse a symlink: {anc}")
        cur = cwd
        walk_parts = p.parts
    for part in walk_parts:
        if part in ("", "."):
            continue
        cur = cur / part
        if part != ".." and os.path.islink(cur):
            raise ValueError(f"{label} must not traverse a symlink: {cur}")
    abs_path = Path(os.path.abspath(raw_str))
    anc = Path(abs_path.anchor)
    for part in abs_path.parts[1:]:
        anc = anc / part
        if os.path.islink(anc):
            raise ValueError(f"{label} must not traverse a symlink: {anc}")
    return abs_path


def _read_exact_hashed(
    fh,
    count: int,
    hasher: "hashlib._Hash",
    total_bytes: list[int],
    file_name: str,
) -> bytes:
    if count == 0:
        return b""
    chunks: list[bytes] = []
    remaining = count
    while remaining > 0:
        chunk = fh.read(min(remaining, _STREAM_CHUNK_BYTES))
        if not chunk:
            break
        total_bytes[0] += len(chunk)
        if total_bytes[0] > MAX_FILE_BYTES:
            raise ValueError(f"TensorBoard event file exceeds {MAX_FILE_BYTES} bytes: {file_name}")
        hasher.update(chunk)
        chunks.append(chunk)
        remaining -= len(chunk)
    if not chunks:
        return b""
    return chunks[0] if len(chunks) == 1 else b"".join(chunks)


def read_tfevents_file(
    file_path: Path,
) -> tuple[int, list[dict[str, Any]], float | None, float | None, int, str]:
    """Stream, checksum-verify, and SHA-256 hash all TFRecord ``Event`` entries in a single file."""
    if os.path.islink(file_path):
        raise ValueError(f"Refusing to read symlinked TensorBoard event file: {file_path}")
    open_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(os.fspath(file_path), open_flags)
    except OSError as exc:
        raise ValueError(f"Refusing to open TensorBoard event file {file_path}: {exc}") from exc

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"TensorBoard event file is not a regular file: {file_path}")
        if st.st_size > MAX_FILE_BYTES:
            raise ValueError(f"TensorBoard event file exceeds {MAX_FILE_BYTES} bytes: {file_path.name}")
    except Exception:
        os.close(fd)
        raise

    hasher = hashlib.sha256()
    total_bytes = [0]
    event_count = 0
    metrics: list[dict[str, Any]] = []
    wall_start: float | None = None
    wall_end: float | None = None

    with os.fdopen(fd, "rb") as fh:
        while True:
            offset = total_bytes[0]
            header = _read_exact_hashed(fh, 12, hasher, total_bytes, file_path.name)
            if not header:
                break
            if len(header) < 12:
                raise ValueError(f"Truncated TFRecord header in {file_path.name} at byte offset {offset}")

            length_bytes = header[:8]
            length = struct.unpack("<Q", length_bytes)[0]
            expected_len_crc = struct.unpack("<I", header[8:12])[0]
            actual_len_crc = masked_crc32c(length_bytes)
            if actual_len_crc != expected_len_crc:
                raise ValueError(
                    f"Corrupt TFRecord length CRC32C in {file_path.name} at byte offset {offset}: "
                    f"expected 0x{expected_len_crc:08x}, got 0x{actual_len_crc:08x}"
                )
            if length > MAX_RECORD_BYTES:
                raise ValueError(
                    f"TFRecord entry exceeds {MAX_RECORD_BYTES} bytes in {file_path.name} at offset {offset}"
                )
            if total_bytes[0] + length + 4 > MAX_FILE_BYTES:
                raise ValueError(f"TensorBoard event file exceeds {MAX_FILE_BYTES} bytes: {file_path.name}")

            payload = _read_exact_hashed(fh, length, hasher, total_bytes, file_path.name)
            if len(payload) < length:
                raise ValueError(f"Truncated TFRecord payload in {file_path.name} at byte offset {offset}")

            data_crc_bytes = _read_exact_hashed(fh, 4, hasher, total_bytes, file_path.name)
            if len(data_crc_bytes) < 4:
                raise ValueError(f"Truncated TFRecord payload in {file_path.name} at byte offset {offset}")

            expected_data_crc = struct.unpack("<I", data_crc_bytes)[0]
            actual_data_crc = masked_crc32c(payload)
            if actual_data_crc != expected_data_crc:
                raise ValueError(
                    f"Corrupt TFRecord data CRC32C in {file_path.name} at byte offset {offset}: "
                    f"expected 0x{expected_data_crc:08x}, got 0x{actual_data_crc:08x}"
                )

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

    return event_count, metrics, wall_start, wall_end, total_bytes[0], hasher.hexdigest()


def discover_tfevents_files(logdir: Path) -> list[tuple[str, Path]]:
    """Deterministically discover ``events.out.tfevents.*`` files under ``logdir``."""
    discovered: list[tuple[str, Path]] = []
    for root, dirs, files in os.walk(logdir, followlinks=False):
        root_path = Path(root)
        next_dirs: list[str] = []
        for d in sorted(dirs):
            full_dir = root_path / d
            if os.path.islink(full_dir):
                raise ValueError(f"Refusing to traverse symlinked directory in TensorBoard logdir: {full_dir}")
            if d == ".mlstack":
                continue
            next_dirs.append(d)
        dirs[:] = next_dirs
        for fname in sorted(files):
            full_path = root_path / fname
            if os.path.islink(full_path):
                raise ValueError(f"Refusing to read symlink inside TensorBoard logdir: {full_path}")
            if not fname.startswith("events.out.tfevents."):
                continue
            rel = full_path.relative_to(logdir).as_posix()
            discovered.append((rel, full_path))
    discovered.sort(key=lambda item: item[0])
    return discovered


def read_tensorboard_logdir(logdir: str | os.PathLike[str]) -> dict[str, Any]:
    abs_path = _assert_no_symlink_components(logdir, "TensorBoard logdir")
    try:
        st = os.lstat(abs_path)
    except FileNotFoundError as exc:
        raise ValueError(f"TensorBoard logdir does not exist: {logdir}") from exc
    if stat.S_ISLNK(st.st_mode):
        raise ValueError(f"TensorBoard logdir must not be a symlink: {logdir}")
    if not stat.S_ISDIR(st.st_mode):
        raise ValueError(f"TensorBoard logdir is not a directory: {logdir}")

    discovered = discover_tfevents_files(abs_path)
    if not discovered:
        raise ValueError(f"No TensorBoard event files (events.out.tfevents.*) found in {abs_path}")

    total_events = 0
    all_metrics: list[dict[str, Any]] = []
    wall_start: float | None = None
    wall_end: float | None = None
    tags: set[str] = set()
    min_step: int | None = None
    max_step: int | None = None
    file_digests: dict[str, str] = {}
    dir_hasher = hashlib.sha256()
    dir_hasher.update(b"mlstack-tensorboard-logdir-v1\x00")

    for rel, full_path in discovered:
        ev_count, file_metrics, f_start, f_end, file_size, file_sha = read_tfevents_file(full_path)
        file_digests[rel] = file_sha
        dir_hasher.update(f"{rel}\x00{file_size}\x00{file_sha}\n".encode("utf-8"))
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
        "logdir": str(abs_path),
        "files": [rel for rel, _ in discovered],
        "file_sha256": file_digests,
        "logdir_fingerprint": dir_hasher.hexdigest(),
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
