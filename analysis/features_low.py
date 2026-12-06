"""低层客观特征：BPM、调性、响度、动态、频谱质心、onset 密度。

全部来自 librosa，纯 CPU，单曲 1–3 秒量级。
这些标量的作用有两个：一是给调度器做 BPM/调性平滑，二是让曲目卡片能显示
"128 BPM · A minor" 这类可读信息。
"""

from __future__ import annotations

from dataclasses import asdict, dataclass

import librosa
import numpy as np

from analysis.resample import resample

# Krumhansl-Schmuckler 调性模板（大调 / 小调）
_MAJOR_PROFILE = np.array(
    [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
)
_MINOR_PROFILE = np.array(
    [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]
)
_PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]

# librosa 内部统一用这个采样率，与 48 kHz 解码结果分开
ANALYSIS_SR = 22_050


@dataclass(frozen=True)
class LowLevel:
    """一首歌的低层特征。"""

    duration: float          # 秒
    tempo: float             # BPM
    key_index: int           # 0=C .. 11=B
    key_name: str            # 如 "A"
    key_mode: str            # "major" / "minor"
    key_confidence: float    # 0–1，相关系数归一
    loudness_db: float       # 整曲 RMS，dBFS
    dynamic_db: float        # 95 分位与 10 分位帧 RMS 之差
    centroid_hz: float       # 频谱质心均值
    rolloff_hz: float        # 85% 滚降均值
    onset_rate: float        # 每秒 onset 数
    flatness: float          # 频谱平坦度均值（噪/调性程度）

    def as_dict(self) -> dict:
        return asdict(self)


def to_analysis_rate(samples: np.ndarray, sr: int) -> tuple[np.ndarray, int]:
    """把任意采样率重采样到 22.05 kHz（librosa 的分析标准）。

    用 scipy 多相滤波而不是 `librosa.resample`：后者默认走 soxr（LGPL-2.1），
    会给分发带来额外的再链接义务；实测两者在下游特征上一致（BPM / chroma 相同）。
    """
    if sr == ANALYSIS_SR:
        return samples, sr
    return resample(samples, sr, ANALYSIS_SR), ANALYSIS_SR


def estimate_key(y: np.ndarray, sr: int) -> tuple[int, str, float]:
    """用 chroma + Krumhansl 模板相关估调性。

    Returns:
        (pitch class 0–11, "major"/"minor", 置信度 0–1)
    """
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr)
    profile = chroma.mean(axis=1)
    if profile.sum() <= 0:
        return 0, "major", 0.0

    best_score = -np.inf
    best_pc = 0
    best_mode = "major"
    for pc in range(12):
        rolled = np.roll(profile, pc)  # 把当前音级对齐到模板的 C
        for mode, tmpl in (("major", _MAJOR_PROFILE), ("minor", _MINOR_PROFILE)):
            score = float(np.corrcoef(rolled, tmpl)[0, 1])
            if score > best_score:
                best_score, best_pc, best_mode = score, pc, mode

    # 相关系数映射到 0–1
    confidence = float(np.clip((best_score + 1.0) / 2.0, 0.0, 1.0))
    return best_pc, best_mode, confidence


def extract(samples: np.ndarray, sr: int) -> LowLevel:
    """计算一首歌的全部低层特征。

    Args:
        samples: 单声道 float32 波形。
        sr: 采样率（任意，内部会重采样）。

    Returns:
        LowLevel。
    """
    y, sr = to_analysis_rate(samples, sr)
    if y.size < sr:  # 不足 1 秒
        raise ValueError(f"音频过短：{y.size / sr:.2f}s")

    duration = float(librosa.get_duration(y=y, sr=sr))

    # 节奏：先给 onset 包络估计，再统一 tempo（避免 librosa 返回 0）
    onset_env = librosa.onset.onset_strength(y=y, sr=sr)
    tempo_val = librosa.feature.tempo(onset_envelope=onset_env, sr=sr)
    tempo = float(np.atleast_1d(tempo_val)[0])

    onsets = librosa.onset.onset_detect(onset_envelope=onset_env, sr=sr, units="time")
    onset_rate = float(len(onsets) / duration)

    key_pc, key_mode, key_conf = estimate_key(y, sr)

    # 响度与动态（用帧 RMS）
    rms = librosa.feature.rms(y=y, frame_length=2048, hop_length=512)[0]
    rms_db = 20.0 * np.log10(np.maximum(rms, 1e-8))
    loudness_db = float(np.mean(rms_db))
    dynamic_db = float(np.percentile(rms_db, 95) - np.percentile(rms_db, 10))

    centroid = librosa.feature.spectral_centroid(y=y, sr=sr)[0]
    rolloff = librosa.feature.spectral_rolloff(y=y, sr=sr, roll_percent=0.85)[0]
    flatness = librosa.feature.spectral_flatness(y=y)[0]

    return LowLevel(
        duration=duration,
        tempo=tempo,
        key_index=key_pc,
        key_name=_PITCHES[key_pc],
        key_mode=key_mode,
        key_confidence=key_conf,
        loudness_db=loudness_db,
        dynamic_db=dynamic_db,
        centroid_hz=float(np.mean(centroid)),
        rolloff_hz=float(np.mean(rolloff)),
        onset_rate=onset_rate,
        flatness=float(np.mean(flatness)),
    )
