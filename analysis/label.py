"""标签层：只读已算好的音频 embedding，重新计算情绪/风格标签。

为什么要拆出来
--------------
音频侧推理（解码 + CLAP 前向）贵：单曲约 15–20 秒，全库一小时。文本侧便宜：
编码几十条描述符不到 1 秒。把两者分开，改提示词、改温度、改描述符表都不用重跑音频。

用法：
    .venv\\Scripts\\python.exe analysis\\label.py --out out
    .venv\\Scripts\\python.exe analysis\\label.py --out out --temperature 0.02 --top 5
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "_tools"))
sys.path.insert(0, str(ROOT))

import sandboxfix  # noqa: E402,F401  导入即生效

import numpy as np  # noqa: E402

from analysis.features_clap import EMOTION_COORDS, EMOTIONS, MODEL_SR, STYLES  # noqa: E402

# 模板集：同一标签用多个句式平均，零样本更稳（CLAP 官方推荐的 prompt ensemble）
EMOTION_TEMPLATES = (
    "This is a song that sounds {}.",
    "The music sounds {}.",
    "A {} piece of music.",
    "This song is {}.",
)
STYLE_TEMPLATES = (
    "This is a {} song.",
    "A {} track.",
    "The genre is {}.",
    "This music is {}.",
)


class TextEncoder:
    """只编码文本侧，复用与音频侧同一个 CLAP 权重。"""

    def __init__(self, model_id: str, cache_dir: str | None = None,
                 device: str | None = None) -> None:
        import torch

        from transformers import ClapModel, ClapProcessor

        from analysis.features_clap import _features, cache_has_model

        self._features = staticmethod(_features)
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        kwargs = {"cache_dir": cache_dir} if cache_dir else {}
        # 同 features_clap：本地已有快照就别联网校验 etag，
        # 否则 huggingface_hub 的 5 次退避重试会把一次加载拖成几分钟，CPU 全程空闲。
        if cache_has_model(cache_dir, model_id):
            kwargs["local_files_only"] = True
        self.model = ClapModel.from_pretrained(model_id, **kwargs).to(self.device).eval()
        self.processor = ClapProcessor.from_pretrained(model_id, **kwargs)

    def encode(self, prompts: list[str]) -> np.ndarray:
        import torch

        with torch.no_grad():
            inputs = self.processor(
                text=prompts, return_tensors="pt", padding=True, truncation=True
            ).to(self.device)
            emb = self._features(self.model.get_text_features(**inputs))
            emb = emb / emb.norm(dim=-1, keepdim=True)
        return emb.cpu().numpy()

    def label_matrix(self, labels: list[str], templates: tuple[str, ...]) -> np.ndarray:
        """每个标签用整组句式平均，得到 (n_labels, dim) 的单位向量。"""
        per_template = []
        for tmpl in templates:
            emb = self.encode([tmpl.format(lab) for lab in labels])
            per_template.append(emb)
        avg = np.mean(np.stack(per_template), axis=0)
        return avg / np.maximum(np.linalg.norm(avg, axis=-1, keepdims=True), 1e-8)


def softmax(x: np.ndarray, temperature: float) -> np.ndarray:
    logits = x / temperature
    logits = logits - logits.max()
    e = np.exp(logits)
    return e / e.sum()


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description="重算情绪/风格标签")
    p.add_argument("--out", default=str(ROOT / "out"))
    p.add_argument("--model", default=None, help="默认取 features_clap.DEFAULT_MODEL")
    p.add_argument("--model-cache", default=str(ROOT / "_models"))
    p.add_argument("--temperature", type=float, default=0.07)
    p.add_argument("--top", type=int, default=3, help="每首打印前 N 个标签")
    p.add_argument("--center", action="store_true",
                   help="对全库做逐标签中心化，抵消描述符自身的偏置（会改变排序）")
    p.add_argument("--device", default=None)
    args = p.parse_args(argv)

    out_dir = Path(args.out)
    data = np.load(out_dir / "embeddings.npz", allow_pickle=False)
    paths = [str(x) for x in data["paths"]]
    emb = data["embeddings"].astype(np.float32)

    from analysis.features_clap import DEFAULT_MODEL

    enc = TextEncoder(args.model or DEFAULT_MODEL, args.model_cache, args.device)
    emo_mat = enc.label_matrix(EMOTIONS, EMOTION_TEMPLATES)
    sty_mat = enc.label_matrix(STYLES, STYLE_TEMPLATES)

    emo_cos = emb @ emo_mat.T          # (n, 16)
    sty_cos = emb @ sty_mat.T          # (n, 16)

    # 零样本的固有偏置：某些描述符对任意音频都更"像"。逐标签减去全库均值，
    # 相当于问"这首歌比其他歌更接近哪个标签"，排序更公平。
    if args.center and len(paths) > 2:
        emo_cos = emo_cos - emo_cos.mean(axis=0, keepdims=True)
        sty_cos = sty_cos - sty_cos.mean(axis=0, keepdims=True)

    rows = []
    coords = np.array([EMOTION_COORDS[e] for e in EMOTIONS], dtype=np.float64)
    for i, path in enumerate(paths):
        emo_p = softmax(emo_cos[i], args.temperature)
        sty_p = softmax(sty_cos[i], args.temperature)
        center = float(emo_p @ coords[:, 0]), float(emo_p @ coords[:, 1])
        rows.append({
            "path": path,
            "mood": EMOTIONS[int(emo_p.argmax())],
            "style": STYLES[int(sty_p.argmax())],
            "valence": center[0],
            "arousal": center[1],
            "emotion_probs": dict(zip(EMOTIONS, emo_p.round(6).tolist(), strict=True)),
            "style_probs": dict(zip(STYLES, sty_p.round(6).tolist(), strict=True)),
            "emotion_cos": dict(zip(EMOTIONS, emo_cos[i].round(4).tolist(), strict=True)),
            "style_cos": dict(zip(STYLES, sty_cos[i].round(4).tolist(), strict=True)),
        })

    (out_dir / "labels.jsonl").write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in rows), encoding="utf-8"
    )

    # 诊断：top-1 分布是否塌缩
    from collections import Counter

    print(f"\n=== 情绪 top-1 分布（共 {len(rows)} 首）===")
    for lab, cnt in Counter(r["mood"] for r in rows).most_common():
        print(f"  {lab:12} {cnt:3d}")
    print("\n=== 风格 top-1 分布 ===")
    for lab, cnt in Counter(r["style"] for r in rows).most_common():
        print(f"  {lab:28} {cnt:3d}")

    # 余弦均值（判断区分度：最高与最低余弦差越大越好）
    print(f"\n情绪余弦：最高 {emo_cos.max(axis=1).mean():.3f} / 最低 {emo_cos.min(axis=1).mean():.3f} / 极差 {np.ptp(emo_cos, axis=1).mean():.3f}")
    print(f"风格余弦：最高 {sty_cos.max(axis=1).mean():.3f} / 最低 {sty_cos.min(axis=1).mean():.3f} / 极差 {np.ptp(sty_cos, axis=1).mean():.3f}")

    print(f"\n=== 前 {min(12, len(rows))} 首明细 ===")
    for r in rows[:12]:
        emo_top = sorted(r["emotion_probs"].items(), key=lambda kv: -kv[1])[: args.top]
        sty_top = sorted(r["style_probs"].items(), key=lambda kv: -kv[1])[: args.top]
        name = Path(r["path"]).stem[:34]
        print(f"  {name:36} " + " ".join(f"{k}={v:.2f}" for k, v in emo_top)
              + " | " + " ".join(f"{k}={v:.2f}" for k, v in sty_top))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
