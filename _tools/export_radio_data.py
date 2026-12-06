"""把分析结果导出成播放器主进程可直接读取的「相似电台」数据。

为什么要单独一份、而不是让 Electron 读 SQLite
------------------------------------------------
播放器运行时不应该依赖 Python，也不该为了读 512 维向量去引入 better-sqlite3 这种
需要重新编译的原生依赖。所以这里导成两个文件：

    data/radio/radio.json   元数据（可读、可 diff）
    data/radio/vectors.f32  纯 float32 矩阵（已 L2 归一化，点积即余弦）

`vectors.f32` 里依次拼接三块：emb(n×dim)、mood(n×8)、style(n×16)，
JSON 的 `offsets` 记录每块在 float 数组里的起始下标。

用法：
    .venv\\Scripts\\python.exe _tools\\export_radio_data.py
    .venv\\Scripts\\python.exe _tools\\export_radio_data.py --app-dir "E:\\music-player\\_upstream\\MusicBox-dev"
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "_tools"))
sys.path.insert(0, str(ROOT))

DEFAULT_APP_DIR = ROOT / "_upstream" / "MusicBox-dev"
DEFAULT_MODEL = "laion/clap-htsat-unfused"


def l2_normalize(mat: np.ndarray) -> np.ndarray:
    """逐行 L2 归一化；全零行保持为零（余弦记为 0，不产生 NaN）。"""
    norms = np.linalg.norm(mat, axis=1, keepdims=True)
    return np.divide(mat, np.maximum(norms, 1e-8), dtype=np.float32)


def load_rows(db_path: Path) -> list[dict]:
    con = sqlite3.connect(db_path)
    con.row_factory = sqlite3.Row
    rows = con.execute(
        "SELECT path, status, low_json, mood, style, valence, arousal, "
        "emotion_json, style_json, embedding FROM tracks WHERE status = 'ok' ORDER BY path"
    ).fetchall()
    con.close()
    return [dict(r) for r in rows]


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="导出相似电台数据")
    parser.add_argument("--db", default=str(ROOT / "out" / "features.db"))
    parser.add_argument("--app-dir", default=str(DEFAULT_APP_DIR))
    parser.add_argument("--model", default=DEFAULT_MODEL)
    args = parser.parse_args(argv)

    db_path = Path(args.db)
    if not db_path.is_file():
        print(f"[X] 找不到特征库：{db_path}")
        return 1

    rows = load_rows(db_path)
    if not rows:
        print("[X] 特征库里没有 status='ok' 的曲目")
        return 1

    # 曲库会变：用户可能移除了某些文件夹或删了文件。
    # 快照里若保留这些「已不存在」的曲目，播放器电台就会给出 165 首而曲库只有 125 首。
    missing = [row for row in rows if not Path(row["path"]).is_file()]
    if missing:
        rows = [row for row in rows if Path(row["path"]).is_file()]
        print(f"[!] 跳过 {len(missing)} 个已不在磁盘上的文件（示例：{Path(missing[0]['path']).name}）")
    if not rows:
        print("[X] 所有曲目都不在磁盘上了，未导出")
        return 1

    from analysis.features_clap import EMOTIONS, STYLES  # 延迟导入，避免 torch 依赖拉满
    from analysis.radio import artist_of, base_title

    tracks: list[dict] = []
    embeddings: list[list[float]] = []
    moods: list[list[float]] = []
    styles: list[list[float]] = []

    for row in rows:
        low = json.loads(row["low_json"] or "{}")
        emotion = json.loads(row["emotion_json"] or "{}")
        style = json.loads(row["style_json"] or "{}")
        path = row["path"]
        tracks.append({
            "path": path,
            "file": Path(path).name,
            "title": base_title(path) or Path(path).stem,
            "artist": artist_of(path),
            "duration": round(float(low.get("duration") or 0.0), 3),
            "tempo": round(float(low.get("tempo") or 0.0), 3),
            "keyIndex": int(low.get("key_index") or 0),
            "keyName": str(low.get("key_name") or ""),
            "keyMode": str(low.get("key_mode") or ""),
            "mood": str(row["mood"] or ""),
            "style": str(row["style"] or ""),
            "valence": round(float(row["valence"] or 0.0), 5),
            "arousal": round(float(row["arousal"] or 0.0), 5),
        })
        embeddings.append(np.frombuffer(row["embedding"], dtype=np.float32).tolist())
        moods.append([float(emotion.get(k, 0.0)) for k in EMOTIONS])
        styles.append([float(style.get(k, 0.0)) for k in STYLES])

    emb = l2_normalize(np.asarray(embeddings, dtype=np.float32))
    mood = l2_normalize(np.asarray(moods, dtype=np.float32))
    sty = l2_normalize(np.asarray(styles, dtype=np.float32))

    n, dim = emb.shape
    offsets = {
        "emb": 0,
        "mood": n * dim,
        "style": n * dim + n * mood.shape[1],
    }
    flat = np.concatenate([emb.ravel(), mood.ravel(), sty.ravel()]).astype(np.float32)

    out_dir = Path(args.app_dir) / "data" / "radio"
    out_dir.mkdir(parents=True, exist_ok=True)

    payload = {
        "version": 1,
        "generatedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "model": args.model,
        "count": n,
        "dim": int(dim),
        "moodDim": int(mood.shape[1]),
        "styleDim": int(sty.shape[1]),
        "emotions": list(EMOTIONS),
        "styles": list(STYLES),
        "offsets": offsets,
        "vectorFile": "vectors.f32",
        "tracks": tracks,
    }

    json_path = out_dir / "radio.json"
    vec_path = out_dir / "vectors.f32"
    json_path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    vec_path.write_bytes(flat.tobytes())

    print(f"已导出 {n} 首（{dim} 维）")
    print(f"  {json_path}  {json_path.stat().st_size / 1024:.0f} KB")
    print(f"  {vec_path}  {vec_path.stat().st_size / 1024:.0f} KB")
    missing = [t["title"] for t in tracks if not t["mood"] or not t["style"]]
    if missing:
        print(f"[!] {len(missing)} 首缺少情绪/风格标签，示例：{missing[:3]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
