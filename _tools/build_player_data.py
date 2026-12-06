"""把分析产物导出成播放器可直接加载的数据文件。

为什么导成 `.js` 而不是 `.json`
------------------------------
播放器是以 `file://` 直接打开的静态页，`fetch()` 在 file:// 下会被 CORS 拦截，
但 `<script src>` 不受限制。所以数据以 `window.LIBRARY = {...}` 的形式写进
`player/library.data.js`。

embedding 用 float16 + base64 压缩：165 首 × 512 维 ≈ 170 KB，浏览器端解成
Float32Array 后自己算余弦，不依赖服务端。

用法：
    .venv\\Scripts\\python.exe _tools\\build_player_data.py
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "_tools"))
sys.path.insert(0, str(ROOT))

import sandboxfix  # noqa: E402,F401  导入即生效

import numpy as np  # noqa: E402

from analysis.features_clap import EMOTIONS, STYLES  # noqa: E402
from analysis.radio import artist_of, base_title  # noqa: E402


def load_labels(out_dir: Path) -> dict[str, dict]:
    path = out_dir / "labels.jsonl"
    if not path.is_file():
        return {}
    rows = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            row = json.loads(line)
            rows[row["path"]] = row
    return rows


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description="导出播放器数据")
    p.add_argument("--out", default=str(ROOT / "out"))
    p.add_argument("--target", default=str(ROOT / "player" / "library.data.js"))
    p.add_argument("--model", default="laion/clap-htsat-unfused")
    args = p.parse_args(argv)

    out_dir = Path(args.out)
    data = np.load(out_dir / "embeddings.npz", allow_pickle=False)
    paths = [str(x) for x in data["paths"]]
    embeddings = data["embeddings"].astype(np.float32)

    records = {}
    for line in (out_dir / "records.jsonl").read_text(encoding="utf-8").splitlines():
        if line.strip():
            rec = json.loads(line)
            records[rec["path"]] = rec

    labels = load_labels(out_dir)

    tracks = []
    for i, path in enumerate(paths):
        rec = records.get(path, {})
        lab = labels.get(path, {})
        seg = Path(path)
        tracks.append({
            "p": seg.as_uri(),
            "n": seg.stem,
            "t": base_title(path) or seg.stem,
            "a": artist_of(path),
            "mood": lab.get("mood", rec.get("mood", "")),
            "style": lab.get("style", rec.get("style", "")),
            "bpm": round(float(rec.get("tempo", 0.0)), 1),
            "key": f"{rec.get('key_name', '?')} {rec.get('key_mode', '')}".strip(),
            "v": round(float(lab.get("valence", rec.get("valence", 0.0))), 4),
            "ar": round(float(lab.get("arousal", rec.get("arousal", 0.0))), 4),
            "emo": [round(float(v), 6) for v in
                    (lab.get("emotion_probs") or rec.get("emotion_scores") or {}).values()]
                   or [0.0] * len(EMOTIONS),
            "sty": [round(float(v), 6) for v in
                    (lab.get("style_probs") or rec.get("style_scores") or {}).values()]
                   or [0.0] * len(STYLES),
        })

    half = embeddings.astype(np.float16)
    payload = {
        "generatedAt": datetime.now().strftime("%Y-%m-%d %H:%M"),
        "model": args.model,
        "dim": int(embeddings.shape[1]),
        "count": len(tracks),
        "emotions": EMOTIONS,
        "styles": STYLES,
        "embeddings": base64.b64encode(half.tobytes()).decode("ascii"),
        "tracks": tracks,
    }

    target = Path(args.target)
    target.parent.mkdir(parents=True, exist_ok=True)
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    target.write_text(f"window.LIBRARY = {body};\n", encoding="utf-8")
    size_kb = target.stat().st_size / 1024
    print(f"已导出 {len(tracks)} 首 -> {target}（{size_kb:.0f} KB）")
    missing = [t["n"] for t in tracks if not t["mood"] or not t["style"]]
    if missing:
        print(f"[!] {len(missing)} 首缺少标签，示例：{missing[:3]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
