"""重采样：统一用 scipy 的多相滤波实现，不依赖 soxr。

为什么不用 `librosa.resample`
----------------------------
librosa 1.x 的默认 `res_type="soxr_hq"` 会把 soxr（LGPL-2.1）链接进随包的
`soxr_ext.pyd`，这会给分发带来「必须提供可重新链接手段」的义务。多相滤波
（`scipy.signal.resample_poly`）对分析用途（BPM / 调性 / chroma / 频谱统计）
足够，且 scipy 是 BSD-3，没有额外义务。

数值上两者都是带限插值，差异在 1e-4 量级；有 `analysis/smoke_test.py` 可随时复核。
"""

from __future__ import annotations

from math import gcd

import numpy as np
from scipy.signal import resample_poly


def resample(samples: np.ndarray, orig_sr: int, target_sr: int) -> np.ndarray:
    """把一维波形从 orig_sr 重采样到 target_sr。

    Args:
        samples: 一维 float 波形。
        orig_sr: 原始采样率（Hz）。
        target_sr: 目标采样率（Hz）。

    Returns:
        重采样后的 float32 波形；采样率相同时原样返回。

    Raises:
        ValueError: 采样率非正。
    """
    if orig_sr <= 0 or target_sr <= 0:
        raise ValueError(f"采样率必须为正：orig_sr={orig_sr}, target_sr={target_sr}")
    if orig_sr == target_sr:
        return samples

    common = gcd(int(orig_sr), int(target_sr))
    up = int(target_sr) // common
    down = int(orig_sr) // common
    out = resample_poly(np.asarray(samples, dtype=np.float32), up, down)
    return out.astype(np.float32, copy=False)
