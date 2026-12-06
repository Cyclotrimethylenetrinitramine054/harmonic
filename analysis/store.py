"""SQLite 持久层：分析结果落库、增量判断与统计。

设计要点
--------
- 单表 `tracks`，以绝对路径为主键，保存文件指纹（mtime + size）、模型版本、
  状态（ok / failed）、低层特征 JSON、CLAP 情绪/风格 JSON 与 embedding BLOB。
- embedding 用 `numpy.float32.tobytes()` 存 BLOB（512 维约 2 KB/首），
  读回用 `np.frombuffer(..., dtype=np.float32)`，不引入任何新依赖。
- 增量判断只看 mtime + size + model_id：换模型要重算，文件改动也要重算。
- 失败项默认不自动重试（否则每次运行都会卡在同一批坏文件上），
  由 `run_analysis.py --retry-failed` 显式触发。
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any

import numpy as np

# 失败原因入库前的截断长度：ffmpeg 的 stderr 动辄几百字符，没必要全存
MAX_ERROR_CHARS = 300

# 属于 CLAP 列、不进 low_json 的键
_CLAP_KEYS = frozenset(
    {"path", "mood", "style", "valence", "arousal", "emotion_scores", "style_scores", "embedding"}
)

_SCHEMA = """
CREATE TABLE IF NOT EXISTS tracks (
    path          TEXT PRIMARY KEY,
    mtime         REAL,
    size          INTEGER,
    analyzed_at   TEXT,
    model_id      TEXT,
    status        TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
    error         TEXT,
    low_json      TEXT,
    mood          TEXT,
    style         TEXT,
    valence       REAL,
    arousal       REAL,
    emotion_json  TEXT,
    style_json    TEXT,
    embedding     BLOB
);
CREATE INDEX IF NOT EXISTS idx_tracks_status ON tracks (status);
CREATE INDEX IF NOT EXISTS idx_tracks_model  ON tracks (model_id);
"""


def connect(db_path: str | Path) -> sqlite3.Connection:
    """打开（必要时创建）数据库并建表，幂等。

    Args:
        db_path: 数据库文件路径，父目录不存在会自动创建。

    Returns:
        行工厂为 `sqlite3.Row` 的连接对象。
    """
    p = Path(db_path)
    if not p.parent.exists():
        p.parent.mkdir(parents=True, exist_ok=True)

    conn = sqlite3.connect(str(p))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.executescript(_SCHEMA)
    conn.commit()
    return conn


def file_state(path: str | Path) -> tuple[float, int]:
    """返回文件的 (mtime, size)，文件不存在时抛 OSError。"""
    st = Path(path).stat()
    return float(st.st_mtime), int(st.st_size)


def _get_row(conn: sqlite3.Connection, path: str | Path) -> sqlite3.Row | None:
    """按路径取一行，没有则返回 None。"""
    return conn.execute("SELECT * FROM tracks WHERE path = ?", (str(path),)).fetchone()


def needs_analysis(
    conn: sqlite3.Connection,
    path: str | Path,
    model_id: str,
    force: bool = False,
) -> bool:
    """判断某个文件是否需要（重新）分析。

    规则：
        - force=True 一律需要；
        - 库里没有 → 需要；
        - 上次失败 → 不需要（等 --retry-failed 显式重试）；
        - mtime / size / model_id 任一变化 → 需要；
        - 其余情况 → 跳过。

    Args:
        conn: 数据库连接。
        path: 音频文件路径。
        model_id: 本次使用的模型版本标识。
        force: 是否强制重算。

    Returns:
        True 表示需要分析。
    """
    if force:
        return True

    row = _get_row(conn, path)
    if row is None:
        return True
    if row["status"] != "ok":
        return False

    try:
        mtime, size = file_state(path)
    except OSError:
        return False

    return not (
        abs(mtime - float(row["mtime"] or 0.0)) < 1e-6
        and size == int(row["size"] or -1)
        and (row["model_id"] or "") == model_id
    )


def failed_paths(conn: sqlite3.Connection) -> set[str]:
    """返回所有 status='failed' 的路径集合（供 --retry-failed 使用）。"""
    return {
        str(r["path"])
        for r in conn.execute("SELECT path FROM tracks WHERE status = 'failed'")
    }


def upsert_ok(
    conn: sqlite3.Connection,
    path: str | Path,
    mtime: float,
    size: int,
    model_id: str,
    record: dict[str, Any],
    embedding: np.ndarray | None = None,
) -> None:
    """写入/覆盖一条成功记录。

    Args:
        conn: 数据库连接。
        path: 音频文件路径。
        mtime: 分析时的文件 mtime。
        size: 分析时的文件大小（字节）。
        model_id: 模型版本标识。
        record: 扁平记录（低层特征 + mood/style/valence/arousal/emotion_scores/style_scores）。
            低层特征会被序列化成 low_json，CLAP 字段拆到独立列。
        embedding: L2 归一化后的 embedding；None 表示本次未跑 CLAP（会清空旧值）。
    """
    low = {k: v for k, v in record.items() if k not in _CLAP_KEYS}
    emotion = record.get("emotion_scores")
    style_scores = record.get("style_scores")
    blob = None if embedding is None else np.asarray(embedding, dtype=np.float32).tobytes()

    conn.execute(
        """
        INSERT INTO tracks (
            path, mtime, size, analyzed_at, model_id, status, error,
            low_json, mood, style, valence, arousal, emotion_json, style_json, embedding
        ) VALUES (?, ?, ?, datetime('now'), ?, 'ok', NULL, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
            mtime = excluded.mtime,
            size = excluded.size,
            analyzed_at = excluded.analyzed_at,
            model_id = excluded.model_id,
            status = 'ok',
            error = NULL,
            low_json = excluded.low_json,
            mood = excluded.mood,
            style = excluded.style,
            valence = excluded.valence,
            arousal = excluded.arousal,
            emotion_json = excluded.emotion_json,
            style_json = excluded.style_json,
            embedding = excluded.embedding
        """,
        (
            str(path),
            float(mtime),
            int(size),
            model_id,
            json.dumps(low, ensure_ascii=False),
            record.get("mood"),
            record.get("style"),
            _opt_float(record.get("valence")),
            _opt_float(record.get("arousal")),
            None if emotion is None else json.dumps(emotion, ensure_ascii=False),
            None if style_scores is None else json.dumps(style_scores, ensure_ascii=False),
            blob,
        ),
    )
    conn.commit()


def upsert_failed(
    conn: sqlite3.Connection,
    path: str | Path,
    mtime: float,
    size: int,
    model_id: str,
    error: str,
) -> None:
    """写入/覆盖一条失败记录（错误摘要截断到 MAX_ERROR_CHARS 字符）。

    失败行会清空特征列，避免下游读到半套数据。
    """
    conn.execute(
        """
        INSERT INTO tracks (
            path, mtime, size, analyzed_at, model_id, status, error,
            low_json, mood, style, valence, arousal, emotion_json, style_json, embedding
        ) VALUES (?, ?, ?, datetime('now'), ?, 'failed', ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)
        ON CONFLICT(path) DO UPDATE SET
            mtime = excluded.mtime,
            size = excluded.size,
            analyzed_at = excluded.analyzed_at,
            model_id = excluded.model_id,
            status = 'failed',
            error = excluded.error,
            low_json = NULL,
            mood = NULL,
            style = NULL,
            valence = NULL,
            arousal = NULL,
            emotion_json = NULL,
            style_json = NULL,
            embedding = NULL
        """,
        (str(path), float(mtime), int(size), model_id, _truncate(error)),
    )
    conn.commit()


def all_rows(conn: sqlite3.Connection, status: str | None = None) -> list[dict[str, Any]]:
    """取出全部记录（按 path 排序），JSON/BLOB 已反序列化。

    Args:
        conn: 数据库连接。
        status: 可选过滤 'ok' / 'failed'。

    Returns:
        字典列表，键包含表列 + `low`（dict）、`emotion_scores`、`style_scores`（dict）、
        `embedding`（np.float32 一维数组或 None）。
    """
    if status is None:
        cur = conn.execute("SELECT * FROM tracks ORDER BY path")
    else:
        cur = conn.execute("SELECT * FROM tracks WHERE status = ? ORDER BY path", (status,))

    out: list[dict[str, Any]] = []
    for row in cur:
        d = dict(row)
        d["low"] = json.loads(d.pop("low_json") or "{}")
        d["emotion_scores"] = json.loads(d.pop("emotion_json") or "{}")
        d["style_scores"] = json.loads(d.pop("style_json") or "{}")
        blob = d.pop("embedding")
        d["embedding"] = (
            np.frombuffer(blob, dtype=np.float32).copy() if blob else None
        )
        out.append(d)
    return out


def row_to_record(row: dict[str, Any]) -> dict[str, Any]:
    """把 `all_rows` 的一行还原成下游使用的扁平记录（records.jsonl 的形状）。"""
    rec: dict[str, Any] = {"path": row["path"], **row.get("low", {})}
    for key in ("mood", "style", "valence", "arousal"):
        if row.get(key) is not None:
            rec[key] = row[key]
    if row.get("emotion_scores"):
        rec["emotion_scores"] = row["emotion_scores"]
    if row.get("style_scores"):
        rec["style_scores"] = row["style_scores"]
    return rec


def summary(conn: sqlite3.Connection) -> dict[str, Any]:
    """统计：总数、状态分布、扩展名分布（含各状态）、模型版本分布。

    Returns:
        形如
        {"total": 165,
         "by_status": {"ok": 160, "failed": 5},
         "by_format": {".mp3": {"total": 100, "ok": 98, "failed": 2}, ...},
         "by_model": {"laion/clap-htsat-unfused": 165}}
    """
    rows = conn.execute("SELECT path, status, model_id FROM tracks").fetchall()

    by_status: dict[str, int] = {}
    by_model: dict[str, int] = {}
    by_format: dict[str, dict[str, int]] = {}

    for row in rows:
        status = row["status"] or "?"
        model = row["model_id"] or "(未记录)"
        ext = Path(row["path"]).suffix.lower() or "(无扩展名)"

        by_status[status] = by_status.get(status, 0) + 1
        by_model[model] = by_model.get(model, 0) + 1

        bucket = by_format.setdefault(ext, {"total": 0, "ok": 0, "failed": 0})
        bucket["total"] += 1
        if status in bucket:
            bucket[status] += 1

    return {
        "total": len(rows),
        "by_status": by_status,
        "by_format": by_format,
        "by_model": by_model,
    }


def _truncate(text: str) -> str:
    """把错误信息压成单行并截断到 MAX_ERROR_CHARS。"""
    flat = " ".join(str(text).split())
    return flat[:MAX_ERROR_CHARS]


def _opt_float(value: Any) -> float | None:
    """可空浮点：None 原样返回，其余转 float。"""
    return None if value is None else float(value)
