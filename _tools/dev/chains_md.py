"""把 chains.json 渲染成可直接阅读的 Markdown 摘要。"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main(argv: list[str]) -> int:
    src = Path(argv[0]) if argv else ROOT / "out" / "chains.json"
    data = json.loads(src.read_text(encoding="utf-8"))
    lines = ["# 相似电台 · 播放序列摘要", ""]
    for group in data:
        lines.append(f"## 探索度 {group['explore']:.2f}")
        lines.append("")
        for chain in group["chains"]:
            m = chain["metrics"]
            lines.append(f"### 种子：{chain['seed']}")
            lines.append(
                f"连续余弦 {m['mean_consecutive_cos']:.3f} · "
                f"BPM跳跃 {m['mean_bpm_jump_octave']:.3f} 八度 · "
                f"漂移 {m['mean_cos_to_seed']:.3f}→{m['final_cos_to_seed']:.3f}"
            )
            lines.append("")
            for n, t in enumerate(chain["tracks"], 1):
                name = Path(t["path"]).stem
                lines.append(
                    f"{n:2d}. **{name}** — {t['mood']} / {t['style']} / "
                    f"{t['tempo']:.0f} BPM / {t['key']}"
                )
            lines.append("")
    target = src.with_name("chains_summary.md")
    target.write_text("\n".join(lines), encoding="utf-8")
    print(f"摘要 -> {target}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
