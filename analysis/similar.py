"""相似度与检索：给定种子曲目，输出 top-K 相似曲目。

打分公式（权重可调，默认值只是起点，必须靠听感迭代）：
    sim = w_emb · cos(embedding)
        + w_style · cos(风格概率)
        + w_mood · cos(情绪概率)
        + w_bpm · exp(-|Δlog BPM| / τ)
        + w_key · 五度圈兼容度

1 万首规模用暴力余弦足够（768 维 × 1 万 ≈ 30 MB，<10 ms），不需要向量库。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

# 默认权重（2026-12-01 按听感定：语义为主，BPM 中等，调性只做微调）
DEFAULT_WEIGHTS = {
    "embedding": 1.00,
    "style": 0.10,
    "mood": 0.35,
    "bpm": 0.15,
    "key": 0.05,
}

# 五度圈上"相容"的音程关系（同调 / 属 / 下属 / 关系大小调）
_CIRCLE = 12.0
_KEY_COMPAT = {
    0: 1.0,   # 同调
    7: 0.8,   # 纯五度（属）
    5: 0.8,   # 纯四度（下属）
    3: 0.5,   # 小三度（关系调）
    9: 0.5,   # 大三度
    2: 0.3,   # 全音
    10: 0.3,
}


def l2_normalize(x: np.ndarray) -> np.ndarray:
    return x / np.maximum(np.linalg.norm(x, axis=-1, keepdims=True), 1e-8)


def bpm_similarity(a: np.ndarray, b: np.ndarray, tau: float = 0.06) -> np.ndarray:
    """BPM 接近度，对倍频（60/120/240）不敏感。"""
    ratio = np.log2(np.maximum(a, 1.0) / np.maximum(b, 1.0))
    ratio = np.abs(ratio - np.round(ratio))  # 折到 [0, 0.5]
    return np.exp(-ratio / tau)


def key_similarity(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """调性兼容度：五度圈音级距离查表。a 为种子（标量），b 为全库（向量）。"""
    return np.vectorize(lambda x: _KEY_COMPAT.get(int(abs(x) % 12), 0.0))((b - a) % 12)


@dataclass
class Library:
    """一次分析结果的只读视图。"""

    paths: list[str]
    embeddings: np.ndarray                  # (n, dim) 已归一化
    records: list[dict] = field(default_factory=list)

    @property
    def n(self) -> int:
        return len(self.paths)

    @classmethod
    def load(cls, out_dir: str | Path) -> "Library":
        out_dir = Path(out_dir)
        data = np.load(out_dir / "embeddings.npz", allow_pickle=False)
        paths = [str(p) for p in data["paths"]]
        embeddings = data["embeddings"].astype(np.float32)
        records = [
            json.loads(line)
            for line in (out_dir / "records.jsonl").read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        if len(records) != len(paths):
            raise ValueError(f"records 与 embeddings 数量不一致：{len(records)} vs {len(paths)}")
        return cls(paths=paths, embeddings=embeddings, records=records)

    def score_matrix(self, seed_index: int,
                     weights: dict[str, float] | None = None) -> np.ndarray:
        """种子曲目对全库的打分（含自身，调用方自行排除）。"""
        w = {**DEFAULT_WEIGHTS, **(weights or {})}
        seed = self.records[seed_index]

        sim = w["embedding"] * (self.embeddings @ self.embeddings[seed_index])

        style_vecs = np.array(
            [[r["style_scores"][k] for k in r["style_scores"]] for r in self.records],
            dtype=np.float32,
        )
        style_vecs = l2_normalize(style_vecs)
        sim += w["style"] * (style_vecs @ style_vecs[seed_index])

        mood_vecs = np.array(
            [[r["emotion_scores"][k] for k in r["emotion_scores"]] for r in self.records],
            dtype=np.float32,
        )
        mood_vecs = l2_normalize(mood_vecs)
        sim += w["mood"] * (mood_vecs @ mood_vecs[seed_index])

        bpms = np.array([r["tempo"] for r in self.records], dtype=np.float64)
        sim += w["bpm"] * bpm_similarity(bpms[seed_index], bpms)

        keys = np.array([r["key_index"] for r in self.records], dtype=np.int64)
        sim += w["key"] * key_similarity(keys[seed_index], keys)

        return sim

    def top_k(self, seed_index: int, k: int = 20,
              weights: dict[str, float] | None = None) -> list[tuple[str, float]]:
        """返回按相似度降序的 (path, score)，排除种子自身。"""
        sims = self.score_matrix(seed_index, weights)
        sims[seed_index] = -np.inf
        order = np.argsort(-sims)[:k]
        return [(self.paths[i], float(sims[i])) for i in order]
