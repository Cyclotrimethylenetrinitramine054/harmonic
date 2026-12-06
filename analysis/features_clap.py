"""CLAP 语义特征：音频 embedding + 零样本情绪/风格标签。

为什么用 CLAP 而不是训练好的分类头
--------------------------------
本机拿不到 Essentia 的模型库（`essentia.upf.edu` DNS 不解析，Windows 也没有
essentia wheel），而 Essentia 分类头权重是 CC BY-NC-SA（不可分发）。
LAION CLAP 权重是 Apache-2.0，同一条模型同时给出音频 embedding 和零样本文本标签，
是唯一"许可干净 + 本机可得"的路线。

零样本的代价
------------
标签是"相对最像"，不是校准概率。所以这里做两件事弥补：
1. 赢家通吃之外保留完整分数向量（下游可做加权、可解释）；
2. 用 Russell 环状模型的坐标，把 16 个情绪分数聚合成连续 (valence, arousal)，
   连续量比离散 top-1 更适合做"连续播放"的距离度量。
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np

# 情绪描述符 → Russell 环状模型坐标 (valence 愉悦度, arousal 唤醒度)，范围 -1..1
EMOTION_COORDS: dict[str, tuple[float, float]] = {
    "happy": (0.90, 0.60),
    "sad": (-0.80, -0.50),
    "relaxed": (0.40, -0.50),
    "aggressive": (-0.50, 0.90),
    "party": (0.80, 0.80),
    "danceable": (0.60, 0.70),
    "melancholic": (-0.60, -0.40),
    "romantic": (0.60, 0.10),
    "epic": (0.30, 0.80),
    "dark": (-0.60, 0.50),
    "dreamy": (0.20, -0.30),
    "energetic": (0.50, 0.90),
    "calm": (0.30, -0.70),
    "tense": (-0.40, 0.70),
    "nostalgic": (0.00, -0.20),
    "hopeful": (0.70, 0.20),
}

# 风格描述符（16 类，覆盖本曲库可能出现的类型；中文歌按英文流派命名）
STYLES: list[str] = [
    "pop",
    "rock",
    "hip hop",
    "electronic",
    "jazz",
    "classical",
    "folk",
    "metal",
    "r&b",
    "country",
    "reggae",
    "blues",
    "punk",
    "ambient",
    "soundtrack",
    "traditional Chinese music",
]

EMOTIONS: list[str] = list(EMOTION_COORDS)

DEFAULT_MODEL = "laion/clap-htsat-unfused"

# 每首歌切一个 10s 窗口单独推理，再平均池化
def cache_has_model(cache_dir: str | Path | None, model_id: str = DEFAULT_MODEL) -> bool:
    """判断 cache_dir 里是否已有该模型的完整快照（HuggingFace cache 布局）。

    为什么需要它：`from_pretrained` 在 local_files_only=False 时，即使权重全在本地，
    huggingface_hub 仍会对每个权重文件发一次 HEAD 去校验 etag。网络不通（或被墙）时
    每次 HEAD 要等到超时，再退避重试 5 次（1+2+4+8+8 秒/文件）：model.safetensors、
    model.safetensors.index.json 各来一轮就是好几分钟。这段时间 CPU/GPU 全空闲，
    日志里只剩「连接主机失败」，用户看到的就是「分析很慢」。

    Args:
        cache_dir: 模型缓存目录（通常是随包的 `_models`）。
        model_id: 模型 id，如 `laion/clap-htsat-unfused`。

    Returns:
        有快照返回 True，此时应强制 `local_files_only=True`。
    """
    if not cache_dir:
        return False
    snapshots = Path(cache_dir) / ("models--" + model_id.replace("/", "--")) / "snapshots"
    try:
        return snapshots.is_dir() and any(snapshots.iterdir())
    except OSError:
        return False
MODEL_SR = 48_000
WINDOW_S = 10.0   # 单个分析窗口长度
HOP_S = 5.0       # 窗口步进（50% 重叠）


@dataclass(frozen=True)
class ClapFeatures:
    """一首歌的 CLAP 产物。"""

    embedding: np.ndarray          # (dim,), 已 L2 归一化
    emotion_scores: dict[str, float]
    style_scores: dict[str, float]
    mood: str                      # 表情绪 top-1
    style: str                     # 风格 top-1
    valence: float                 # -1..1
    arousal: float                 # -1..1

    def as_dict(self) -> dict:
        return {
            "embedding": self.embedding,
            "emotion_scores": self.emotion_scores,
            "style_scores": self.style_scores,
            "mood": self.mood,
            "style": self.style,
            "valence": self.valence,
            "arousal": self.arousal,
        }


def _features(output: object) -> "np.ndarray":
    """兼容 transformers 各版本：可能直接给张量，也可能给 BaseModelOutput。"""
    import torch

    if isinstance(output, torch.Tensor):
        return output
    pooled = getattr(output, "pooler_output", None)
    if pooled is None:
        raise TypeError(f"无法从 {type(output).__name__} 取出特征")
    return pooled


def l2_normalize(x: np.ndarray) -> np.ndarray:
    norm = np.linalg.norm(x, axis=-1, keepdims=True)
    return x / np.maximum(norm, 1e-8)


def window_bounds(n_samples: int, sr: int) -> list[tuple[int, int]]:
    """按 10 秒窗 / 5 秒步进切窗口，短曲至少一个窗口。"""
    win = int(WINDOW_S * sr)
    hop = int(HOP_S * sr)
    if n_samples <= win:
        return [(0, n_samples)]
    bounds = []
    start = 0
    while start + win <= n_samples:
        bounds.append((start, start + win))
        start += hop
    if bounds[-1][1] < n_samples:  # 尾部残段并入最后窗口起点
        bounds.append((n_samples - win, n_samples))
    return bounds


class ClapExtractor:
    """封装模型加载与推理。模型只加载一次，重复调用复用。"""

    def __init__(
        self,
        model_id: str = DEFAULT_MODEL,
        cache_dir: str | Path | None = None,
        device: str | None = None,
        batch_size: int = 8,
    ) -> None:
        import torch

        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        self.batch_size = batch_size

        from transformers import ClapModel, ClapProcessor

        kwargs = {"cache_dir": str(cache_dir)} if cache_dir else {}
        # 本地已有模型就直接用，不发任何 HEAD 请求（见 cache_has_model 的注释）
        if cache_has_model(cache_dir, model_id):
            kwargs["local_files_only"] = True
        self.model = ClapModel.from_pretrained(model_id, **kwargs).to(self.device).eval()
        self.processor = ClapProcessor.from_pretrained(model_id, **kwargs)

        # 文本侧只算一次
        self._emotion_text = self._embed_text(
            [f"This is a song that sounds {e}." for e in EMOTIONS]
        )
        self._style_text = self._embed_text([f"This is a {s} song." for s in STYLES])

    def _embed_text(self, prompts: list[str]) -> np.ndarray:
        import torch

        with torch.no_grad():
            inputs = self.processor(
                text=prompts, return_tensors="pt", padding=True, truncation=True
            ).to(self.device)
            emb = _features(self.model.get_text_features(**inputs))
            emb = emb / emb.norm(dim=-1, keepdim=True)
        return emb.cpu().numpy()

    def embed_audio(self, samples: np.ndarray, sr: int) -> np.ndarray:
        """把整首歌切成窗口、逐窗推理、平均池化，得到单个 embedding。"""
        import torch

        if sr != MODEL_SR:
            from analysis.resample import resample

            samples = resample(samples, sr, MODEL_SR)
            sr = MODEL_SR

        bounds = window_bounds(samples.size, sr)
        chunks = [samples[a:b] for a, b in bounds]

        embs: list[np.ndarray] = []
        with torch.no_grad():
            for i in range(0, len(chunks), self.batch_size):
                batch = chunks[i : i + self.batch_size]
                inputs = self.processor(
                    audio=batch, sampling_rate=sr, return_tensors="pt"
                ).to(self.device)
                emb = _features(self.model.get_audio_features(**inputs))
                emb = emb / emb.norm(dim=-1, keepdim=True)
                embs.append(emb.cpu().numpy())
        return l2_normalize(np.mean(np.concatenate(embs, axis=0), axis=0))

    @staticmethod
    def _score(audio_emb: np.ndarray, text_emb: np.ndarray, labels: list[str],
               temperature: float = 0.07) -> dict[str, float]:
        """余弦相似度 → softmax 分数。"""
        sims = text_emb @ audio_emb                       # (n_labels,)
        logits = sims / temperature
        logits -= logits.max()
        probs = np.exp(logits)
        probs /= probs.sum()
        return {lab: float(p) for lab, p in zip(labels, probs, strict=True)}

    def extract(self, samples: np.ndarray, sr: int) -> ClapFeatures:
        """计算一首歌的全部 CLAP 特征。"""
        emb = self.embed_audio(samples, sr)

        emotion_scores = self._score(emb, self._emotion_text, EMOTIONS)
        style_scores = self._score(emb, self._style_text, STYLES)

        # 用环状模型坐标对情绪分布做加权重心 → 连续 (valence, arousal)
        coords = np.array([EMOTION_COORDS[e] for e in EMOTIONS], dtype=np.float64)
        weights = np.array([emotion_scores[e] for e in EMOTIONS], dtype=np.float64)
        weights /= weights.sum()
        center = weights @ coords

        return ClapFeatures(
            embedding=emb.astype(np.float32),
            emotion_scores=emotion_scores,
            style_scores=style_scores,
            mood=max(emotion_scores, key=emotion_scores.__getitem__),
            style=max(style_scores, key=style_scores.__getitem__),
            valence=float(center[0]),
            arousal=float(center[1]),
        )
