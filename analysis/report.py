"""分析结果报告：情绪平面散点 + 相似近邻列表。

判据（HANDOFF 定的生死线）：
    top-10 里 ≥6 首"愿意接着听" → 方案成立；4–5 首 → 调权重；≤3 首 → 本库不适用。
所以这个脚本的重点不是画图，而是把**可试听验证的近邻列表**打出来。

用法：
    .venv\\Scripts\\python.exe analysis\\report.py --seeds "Counting Stars" "Bad Apple"
    .venv\\Scripts\\python.exe analysis\\report.py --scatter
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "_tools"))
sys.path.insert(0, str(ROOT))

import sandboxfix  # noqa: E402,F401  导入即生效

import numpy as np  # noqa: E402

from analysis.similar import DEFAULT_WEIGHTS, Library  # noqa: E402


def load_labels(out_dir: Path) -> dict[str, dict]:
    """优先用 label.py 的产物（可能已中心化），否则回落到 run_analysis 的结果。"""
    import json

    path = out_dir / "labels.jsonl"
    if not path.is_file():
        return {}
    labels = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            row = json.loads(line)
            labels[row["path"]] = row
    return labels


def render_pca(lib: Library, out_png: Path) -> None:
    """embedding 的 PCA 二维投影：直接回答"曲库在声学空间里有没有成簇"。"""
    import matplotlib

    matplotlib.use("Agg")
    matplotlib.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
    matplotlib.rcParams["axes.unicode_minus"] = False
    import matplotlib.pyplot as plt
    from sklearn.decomposition import PCA

    pca = PCA(n_components=2, random_state=0)
    xy = pca.fit_transform(lib.embeddings)
    print(f"PCA 解释方差比：{pca.explained_variance_ratio_.round(3)} "
          f"(合计 {pca.explained_variance_ratio_.sum():.3f})")

    styles = [r["style"] for r in lib.records]
    uniq = sorted(set(styles))
    cmap = plt.get_cmap("tab20")

    fig, ax = plt.subplots(figsize=(9, 7), dpi=140)
    for i, st in enumerate(uniq):
        mask = [s == st for s in styles]
        ax.scatter(xy[mask, 0], xy[mask, 1], s=34, alpha=0.85, edgecolors="none",
                   color=cmap(i % 20), label=f"{st} ({sum(mask)})")
    ax.set_title("CLAP embedding · PCA 二维投影")
    ax.set_xlabel(f"PC1 ({pca.explained_variance_ratio_[0]:.1%})")
    ax.set_ylabel(f"PC2 ({pca.explained_variance_ratio_[1]:.1%})")
    ax.legend(fontsize=7, loc="best", ncol=2, framealpha=0.6)
    fig.tight_layout()
    fig.savefig(out_png)
    plt.close(fig)
    print(f"PCA 图 -> {out_png}")


def render_scatter(lib: Library, out_png: Path) -> None:
    """valence × arousal 散点，点颜色按风格。"""
    import matplotlib

    matplotlib.use("Agg")
    matplotlib.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
    matplotlib.rcParams["axes.unicode_minus"] = False
    import matplotlib.pyplot as plt

    valence = np.array([r["valence"] for r in lib.records])
    arousal = np.array([r["arousal"] for r in lib.records])
    styles = [r["style"] for r in lib.records]
    uniq = sorted(set(styles))
    cmap = plt.get_cmap("tab20")

    fig, ax = plt.subplots(figsize=(9, 7), dpi=140)
    for i, st in enumerate(uniq):
        mask = [s == st for s in styles]
        ax.scatter(
            valence[mask], arousal[mask], s=32, alpha=0.85,
            color=cmap(i % 20), label=f"{st} ({sum(mask)})", edgecolors="none",
        )
    ax.axhline(0, color="0.7", lw=0.8, zorder=0)
    ax.axvline(0, color="0.7", lw=0.8, zorder=0)
    ax.set_xlabel("valence  (悲伤 ← → 欢快)")
    ax.set_ylabel("arousal  (平静 ← → 激烈)")
    ax.set_title(f"情绪平面 · {lib.n} 首 · CLAP 零样本")
    ax.set_xlim(-1.05, 1.05)
    ax.set_ylim(-1.05, 1.05)
    ax.legend(fontsize=7, loc="upper left", ncol=2, framealpha=0.6)
    fig.tight_layout()
    fig.savefig(out_png)
    plt.close(fig)
    print(f"散点图 -> {out_png}")


def find_seeds(lib: Library, needles: list[str]) -> list[int]:
    idx = []
    for needle in needles:
        low = needle.lower()
        hits = [i for i, p in enumerate(lib.paths) if low in Path(p).name.lower()]
        if not hits:
            print(f"[!] 没有匹配 {needle!r}")
        idx.extend(hits[:1])
    return idx


def print_neighbors(lib: Library, seed_idx: int, k: int,
                    weights: dict[str, float] | None) -> None:
    rec = lib.records[seed_idx]
    name = Path(lib.paths[seed_idx]).stem
    print(f"\n{'=' * 78}")
    print(f"种子：{name}")
    print(f"      {rec.get('mood', '-')} · {rec.get('style', '-')} · "
          f"{rec['tempo']:.0f} BPM · {rec['key_name']} {rec['key_mode']} · "
          f"V={rec.get('valence', 0):+.2f} A={rec.get('arousal', 0):+.2f}")
    print(f"{'-' * 78}")
    for rank, (path, score) in enumerate(lib.top_k(seed_idx, k, weights), 1):
        other = lib.records[lib.paths.index(path)]
        print(f"{rank:2d}. {score:5.3f}  {Path(path).stem[:36]:38} "
              f"{other.get('mood', '-'):10} {other.get('style', '-'):22} "
              f"{other['tempo']:5.0f}bpm {other['key_name']:>2} {other['key_mode'][:3]}")


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description="分析结果报告")
    p.add_argument("--out", default=str(ROOT / "out"))
    p.add_argument("--seeds", nargs="*", default=[], help="种子曲目名片段")
    p.add_argument("-k", type=int, default=10)
    p.add_argument("--scatter", action="store_true", help="输出情绪平面散点图")
    p.add_argument("--pca", action="store_true", help="输出 embedding 的 PCA 投影")
    p.add_argument("--no-key", action="store_true", help="禁用调性权重")
    p.add_argument("--no-bpm", action="store_true", help="禁用 BPM 权重")
    args = p.parse_args(argv)

    lib = Library.load(args.out)
    print(f"已加载 {lib.n} 首，embedding 维度 {lib.embeddings.shape[1]}")

    # 用 label.py 的标签覆盖（可能已做中心化纠偏）
    labels = load_labels(Path(args.out))
    if labels:
        for rec in lib.records:
            row = labels.get(rec["path"])
            if row:
                rec["mood"] = row["mood"]
                rec["style"] = row["style"]
                rec["valence"] = row.get("valence", rec["valence"])
                rec["arousal"] = row.get("arousal", rec["arousal"])
                rec["emotion_probs"] = row.get("emotion_probs", {})
                rec["style_probs"] = row.get("style_probs", {})
        print(f"已套用 {len(labels)} 条 label.py 标签")

    weights = dict(DEFAULT_WEIGHTS)
    if args.no_key:
        weights["key"] = 0.0
    if args.no_bpm:
        weights["bpm"] = 0.0

    if args.scatter:
        render_scatter(lib, Path(args.out) / "mood_scatter.png")
    if args.pca:
        render_pca(lib, Path(args.out) / "embedding_pca.png")

    seeds = find_seeds(lib, args.seeds) if args.seeds else []
    if not seeds:
        # 没指定就挑 3 首最有代表性的：最高唤醒 / 最低唤醒 / 最接近原点
        arousal = np.array([r["arousal"] for r in lib.records])
        seeds = [int(arousal.argmax()), int(arousal.argmin()),
                 int(np.abs(arousal).argmin())]
        print("未指定种子，自动挑选：最高唤醒 / 最低唤醒 / 最中性")

    for idx in seeds:
        print_neighbors(lib, idx, args.k, weights)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
