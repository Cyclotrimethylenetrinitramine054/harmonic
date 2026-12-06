"""相似电台调度器：从种子出发连续选曲。

算法（对应 docs/04 §6，按实测调整）
--------------------------------
1. 对当前曲目算全库相似度（`similar.Library.score_matrix`）
2. 排除最近历史窗口内的曲目；同一艺术家在近几首内出现则降权
3. 取 top-K，K 随探索度增大（保守时只在小邻域里挑，探索时放到全库）
4. 对相似度做 softmax 加权随机，温度随探索度增大
5. 返回选中曲目，推进到下一首

探索度 t ∈ [0,1]：
    t=0   几乎总选最像的（连续、可预测）
    t=1   在很大的候选池里随机（跳跃、可能跨风格）

产出：一条可播放的序列（JSON / M3U8 / 单文件 HTML）。
"""

from __future__ import annotations

import argparse
import html
import json
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "_tools"))
sys.path.insert(0, str(ROOT))

import sandboxfix  # noqa: E402,F401  导入即生效

import numpy as np  # noqa: E402

from analysis.similar import DEFAULT_WEIGHTS, Library  # noqa: E402

HISTORY_WINDOW = 20      # 不允许重播的"最近"长度
ARTIST_WINDOW = 5        # 同艺术家在该窗口内降权
ARTIST_PENALTY = 0.15
TITLE_PENALTY = 0.60     # 同一首歌的不同版本（Live/Remix）重罚
ENERGY_GUARD = 0.25      # 情绪唤醒度差带来的额外扣分（防止安静歌后直接接重型）


def base_title(path: str) -> str:
    """归一化曲名，用来识别"同一首歌的不同版本"。

    `ワールドイズマイン (Live)_世界第一的公主殿下-…` → `ワールドイズマイン`
    """
    import re

    stem = Path(path).stem
    stem = stem.split("_")[0]                      # 去掉中文译名段
    stem = re.sub(r"\s*[（(\[].*?[)）\]]", "", stem)  # 去掉括号补充
    stem = stem.split("-")[0]
    return stem.strip().lower()


def artist_of(path: str) -> str:
    """从文件名猜艺术家。

    本库文件名是「歌名-艺术家」形式（如 `Bad Apple!!-nomico.m4a`）。
    没有可靠分隔符时返回空串，调用方据此跳过艺人降权。
    """
    stem = Path(path).stem
    for sep in ("-", " - "):
        if sep in stem:
            tail = stem.split(sep)[-1].strip()
            if tail and not tail.isdigit() and len(tail) < 40:
                return tail
    return ""


def explore_params(t: float, n: int) -> tuple[int, float]:
    """探索度 → (top-K, softmax 温度)。"""
    t = float(np.clip(t, 0.0, 1.0))
    k = int(round(4 + 36 * t))
    k = max(2, min(k, n - 1))
    temperature = 0.08 + 0.30 * t
    return k, temperature


@dataclass
class ChainStep:
    index: int
    path: str
    score: float          # 相对上一首的相似度
    explore: float


class Radio:
    """有状态的电台：只依赖 Library 与随机种子，可复现。"""

    def __init__(self, lib: Library, weights: dict[str, float] | None = None,
                 seed: int | None = None, anchor: float = 0.0) -> None:
        self.lib = lib
        self.weights = {**DEFAULT_WEIGHTS, **(weights or {})}
        self.rng = np.random.default_rng(seed)
        self.artists = [artist_of(p) for p in lib.paths]
        self.titles = [base_title(p) for p in lib.paths]
        # anchor=0 表示不往回拉：允许一路慢慢漂走，漂移速度只由每步的邻域大小控制
        self.anchor = float(np.clip(anchor, 0.0, 1.0))
        self.arousal = np.array([float(r.get("arousal", 0.0)) for r in lib.records])

    def next_index(self, current: int, history: list[int], explore: float,
                   origin: int | None = None) -> tuple[int, float]:
        """选下一首，返回 (索引, 该曲相对当前曲的相似度)。"""
        n = self.lib.n
        sims = self.lib.score_matrix(current, self.weights)

        # 防漂移：把一部分权重压回种子曲目，避免走远了几首就完全跑偏
        if origin is not None and self.anchor > 0:
            origin_sims = self.lib.score_matrix(origin, self.weights)
            sims = (1.0 - self.anchor) * sims + self.anchor * origin_sims

        # 排除自身与最近历史
        banned = set(history[-HISTORY_WINDOW:]) | {current}
        order = np.argsort(-sims)
        candidates = [int(i) for i in order if int(i) not in banned]
        if not candidates:
            candidates = [int(i) for i in order if i != current]

        k, temperature = explore_params(explore, n)
        pool = candidates[:k]

        # 同艺术家降权、同曲目不同版本重罚（不禁止，只压分）
        # 先把候选池的相似度归一到 [0,1]，否则惩罚量与相似度的量纲不可比
        raw = sims[pool].astype(np.float64)
        span = raw.max() - raw.min()
        scores = (raw - raw.min()) / span if span > 1e-9 else np.ones_like(raw)
        recent_artists = {self.artists[i] for i in history[-ARTIST_WINDOW:] if self.artists[i]}
        used_titles = {self.titles[i] for i in history}
        arousal = self.arousal
        cur_arousal = arousal[current]
        for pos, idx in enumerate(pool):
            if self.artists[idx] and self.artists[idx] in recent_artists:
                scores[pos] -= ARTIST_PENALTY
            if self.titles[idx] in used_titles:
                scores[pos] -= TITLE_PENALTY
            # 情绪能量突变惩罚：让"安静 → 激烈"不会一步到位
            if ENERGY_GUARD > 0:
                scores[pos] -= ENERGY_GUARD * abs(float(arousal[idx]) - cur_arousal)

        logits = (scores - scores.max()) / temperature
        probs = np.exp(logits)
        probs /= probs.sum()
        chosen = int(self.rng.choice(pool, p=probs))
        return chosen, float(sims[chosen])

    def chain(self, seed_index: int, length: int, explore: float,
              schedule: list[float] | None = None) -> list[ChainStep]:
        """生成一条序列。`schedule` 可给每步不同的探索度，否则用固定值。"""
        steps = [ChainStep(index=seed_index, path=self.lib.paths[seed_index],
                           score=1.0, explore=explore)]
        history = [seed_index]
        for i in range(1, length):
            t = schedule[i] if schedule and i < len(schedule) else explore
            idx, score = self.next_index(steps[-1].index, history, t, origin=seed_index)
            steps.append(ChainStep(index=idx, path=self.lib.paths[idx], score=score, explore=t))
            history.append(idx)
        return steps


def chain_metrics(lib: Library, steps: list[ChainStep]) -> dict:
    """序列的客观指标：连续相似度、BPM 跳跃、同风格比例。"""
    idx = [s.index for s in steps]
    embs = lib.embeddings[idx]
    consec = np.sum(embs[1:] * embs[:-1], axis=1) if len(idx) > 1 else np.array([1.0])

    bpm = np.array([lib.records[i]["tempo"] for i in idx])
    bpm_jump = np.abs(np.log2(np.maximum(bpm[1:], 1.0) / np.maximum(bpm[:-1], 1.0)))

    labels = [lib.records[i]["style"] for i in idx]
    same_style = np.mean([a == b for a, b in zip(labels[1:], labels[:-1], strict=False)]) \
        if len(labels) > 1 else 1.0

    # 漂移速度：与种子的距离如何随播放推进而变大
    seed_emb = lib.embeddings[idx[0]]
    to_seed = embs @ seed_emb

    return {
        "length": len(idx),
        "mean_consecutive_cos": float(consec.mean()),
        "min_consecutive_cos": float(consec.min()),
        "mean_bpm_jump_octave": float(bpm_jump.mean()) if bpm_jump.size else 0.0,
        "max_bpm_jump_octave": float(bpm_jump.max()) if bpm_jump.size else 0.0,
        "same_style_ratio": float(same_style),
        "mean_cos_to_seed": float(to_seed.mean()),
        "final_cos_to_seed": float(to_seed[-1]),
        "unique_tracks": len(set(idx)),
    }


PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>相似电台 · 播放序列</title>
<style>
  body {{ font: 14px/1.6 "Microsoft YaHei", system-ui, sans-serif; margin: 0; padding: 24px 32px 60px;
         background: #faf9f7; color: #1b1b1b; }}
  h1 {{ font-size: 19px; margin: 0 0 4px; }}
  .meta {{ color: #666; font-size: 12px; margin-bottom: 16px; }}
  .row {{ display: grid; grid-template-columns: 36px 1fr 300px 120px; gap: 10px;
          align-items: center; padding: 6px 0; border-top: 1px dashed #eee; }}
  .row.now {{ background: #fff6e5; }}
  .name small {{ color: #888; }}
  .num {{ color: #999; font-variant-numeric: tabular-nums; }}
  audio {{ width: 100%; height: 30px; }}
  .seedcard {{ background: #fff; border: 1px solid #e3e0da; border-radius: 10px;
               padding: 14px 18px; margin-bottom: 18px; }}
</style></head><body>
<h1>相似电台 · 播放序列</h1>
<div class="meta">{meta}</div>
{blocks}
</body></html>
"""


def render_html(lib: Library, groups: list[tuple[float, list[tuple[str, list[ChainStep], dict]]]],
                out_path: Path, anchor: float = 0.0) -> None:
    """把多个探索度的序列渲染成一页，方便对比。"""
    blocks = []
    for explore, results in groups:
        blocks.append(
            f'<h2 style="font-size:15px;margin:22px 0 6px">探索度 {explore:.2f}</h2>'
        )
        for seed_name, steps, metrics in results:
            rows = []
            for n, step in enumerate(steps, 1):
                rec = lib.records[step.index]
                uri = Path(step.path).as_uri()
                rows.append(
                    f'<div class="row"><div class="num">{n}</div>'
                    f'<div class="name">{html.escape(Path(step.path).stem[:52])}'
                    f'<br><small>{rec["mood"]} · {rec["style"]} · {rec["tempo"]:.0f} BPM · '
                    f'{rec["key_name"]} {rec["key_mode"]}</small></div>'
                    f'<audio controls preload="none" src="{html.escape(uri)}"></audio>'
                    f'<div class="num">{step.score:.3f}</div></div>'
                )
            blocks.append(
                f'<div class="seedcard"><b>{html.escape(seed_name)}</b>'
                f'<div class="meta">连续余弦均值 {metrics["mean_consecutive_cos"]:.3f} · 漂移 {metrics["mean_cos_to_seed"]:.3f}→{metrics["final_cos_to_seed"]:.3f} · '
                f'BPM 跳跃均值 {metrics["mean_bpm_jump_octave"]:.3f} 个八度 · '
                f'同风格比例 {metrics["same_style_ratio"]:.0%}</div>'
                + "".join(rows) + "</div>"
            )
    meta = ("权重 " + " / ".join(f"{k} {v:.2f}" for k, v in DEFAULT_WEIGHTS.items())
            + f" · 锚定 {anchor:.2f}"
            + " · 同版本重罚 / 同艺人降权 / 情绪能量突变惩罚")
    out_path.write_text(PAGE.format(meta=meta, blocks="\n".join(blocks)), encoding="utf-8")


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description="相似电台调度原型")
    p.add_argument("--out", default=str(ROOT / "out"))
    p.add_argument("--seeds", nargs="*", default=["Bad Apple", "Counting Stars", "His Theme"],
                   help="种子曲目名片段")
    p.add_argument("--length", type=int, default=15)
    p.add_argument("--explore", type=float, default=0.35)
    p.add_argument("--explore-list", nargs="*", type=float, default=None,
                   help="一次跑多个探索度做对比")
    p.add_argument("--rng", type=int, default=0)
    p.add_argument("--anchor", type=float, default=0.0,
                   help="拉回种子的强度；0=允许一路慢漂")
    args = p.parse_args(argv)

    out_dir = Path(args.out)
    lib = Library.load(out_dir)
    print(f"已加载 {lib.n} 首")

    # 套用 label.py 的结果（情绪/风格标签可能已做中心化纠偏，arousal 也来自那里）
    label_file = out_dir / "labels.jsonl"
    if label_file.is_file():
        by_path = {}
        for line in label_file.read_text(encoding="utf-8").splitlines():
            if line.strip():
                row = json.loads(line)
                by_path[row["path"]] = row
        for rec in lib.records:
            row = by_path.get(rec["path"])
            if row:
                rec["mood"] = row["mood"]
                rec["style"] = row["style"]
                rec["valence"] = row.get("valence", rec["valence"])
                rec["arousal"] = row.get("arousal", rec["arousal"])
        print(f"已套用 {len(by_path)} 条标签")

    seed_names = []
    for needle in args.seeds:
        low = needle.lower()
        hit = next((i for i, path in enumerate(lib.paths) if low in Path(path).name.lower()), None)
        if hit is None:
            print(f"[!] 跳过 {needle!r}：没匹配到")
            continue
        seed_names.append((Path(lib.paths[hit]).stem, hit))

    explores = args.explore_list or [args.explore]
    all_results = []
    for explore in explores:
        radio = Radio(lib, seed=args.rng, anchor=args.anchor)
        results = []
        print(f"\n=== 探索度 {explore:.2f} ===")
        for name, seed_idx in seed_names:
            steps = radio.chain(seed_idx, args.length, explore)
            metrics = chain_metrics(lib, steps)
            results.append((name, steps, metrics))
            print(f"  种子 {name[:36]:38} 连续余弦 {metrics['mean_consecutive_cos']:.3f} "
                  f"BPM跳跃 {metrics['mean_bpm_jump_octave']:.3f} "
                  f"漂移(与种子余弦) {metrics['mean_cos_to_seed']:.3f}→"
                  f"{metrics['final_cos_to_seed']:.3f} "
                  f"去重 {metrics['unique_tracks']}/{metrics['length']}")
            for n, step in enumerate(steps[:5], 1):
                print(f"      {n}. {Path(step.path).stem[:44]:46} {step.score:5.3f}")
        all_results.append((explore, results))

    # 落盘：JSON + M3U8 + HTML
    payload = [
        {
            "explore": explore,
            "chains": [
                {
                    "seed": name,
                    "metrics": metrics,
                    "tracks": [
                        {"index": s.index, "path": s.path, "score": s.score,
                         "mood": lib.records[s.index]["mood"],
                         "style": lib.records[s.index]["style"],
                         "tempo": lib.records[s.index]["tempo"],
                         "key": f"{lib.records[s.index]['key_name']} {lib.records[s.index]['key_mode']}"}
                        for s in steps
                    ],
                }
                for name, steps, metrics in results
            ],
        }
        for explore, results in all_results
    ]
    (out_dir / "chains.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2),
                                         encoding="utf-8")

    for explore, results in all_results:
        for name, steps, _ in results:
            safe = "".join(c if c.isalnum() else "_" for c in name)[:36]
            m3u = "#EXTM3U\n" + "\n".join(Path(s.path).as_posix() for s in steps) + "\n"
            (out_dir / f"chain_e{explore:.2f}_{safe}.m3u8").write_text(m3u, encoding="utf-8")

    render_html(lib, all_results, out_dir / "chains.html", args.anchor)
    print(f"\n序列 -> {out_dir / 'chains.json'}")
    print(f"播放页 -> {out_dir / 'chains.html'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
