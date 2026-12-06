"""对齐检查：把 Python 侧 top-K 打出来，和 _tools/verify_radio_js.cjs 的结果对照。

两边用的是同一套权重与公式（analysis/similar.py ↔ SimilarityService.ts），
如果此处列表与 JS 侧不一致，说明有一边改了没同步。
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "_tools"))
sys.path.insert(0, str(ROOT))

import sandboxfix  # noqa: E402,F401  导入即生效

from analysis.similar import Library  # noqa: E402
from analysis.radio import artist_of  # noqa: E402


def main() -> int:
    lib = Library.load(ROOT / "out")
    patterns = ("bad apple", "counting stars", "his theme")
    seeds = []
    for pattern in patterns:
        for index, path in enumerate(lib.paths):
            if pattern in Path(path).name.lower():
                seeds.append((pattern, index))
                break

    for pattern, index in seeds:
        rec = lib.records[index]
        print(f"\n种子: {Path(lib.paths[index]).name} — {artist_of(lib.paths[index])} "
              f"[{rec.get('mood')}/{rec.get('style')}] bpm={rec.get('tempo'):.1f}")
        for rank, (path, score) in enumerate(lib.top_k(index, k=5), start=1):
            child = lib.records[lib.paths.index(path)]
            print(f"  {rank}. {score:.4f}  {Path(path).stem} — {artist_of(path)} "
                  f"[{child.get('mood')}/{child.get('style')}] bpm={child.get('tempo'):.1f}")

    # 全库相似度与 JS 侧同口径的抽样对比，输出一份 JSON 便于机器比对
    import json

    sample = {}
    for pattern, index in seeds:
        top = lib.top_k(index, k=5)
        sample[pattern] = [{"path": p, "score": round(s, 6)} for p, s in top]
    out = ROOT / "_tools" / "etmp" / "python_top5.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(sample, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n已写出 {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
