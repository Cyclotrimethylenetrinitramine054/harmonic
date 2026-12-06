"""音频解码：用项目自带的 ffmpeg 把任意格式统一成单声道 float32 PCM。

为什么不直接用 soundfile / librosa.load
--------------------------------------
- libsndfile 不支持 AAC/M4A，而本曲库 176 首里有 60 首是 M4A（34%）。
- 随包 ffmpeg 是 BtbN FFmpeg-Builds 的 win64 LGPL 静态构建（N-129501），AAC/ALAC/FLAC/MP3/OGG/Opus 全覆盖。

为什么落盘中转而不是走管道
--------------------------
本机 shell 沙箱不允许程序通过命名管道捕获另一个程序的输出，
subprocess 的 PIPE 会失败。因此让 ffmpeg 写裸 f32le 文件，再 np.fromfile 读回。

采样率
------
CLAP 需要 48 kHz；librosa 侧统一在 22.05 kHz 上算。这里一律解成 48 kHz 单声道，
下游自己重采样，避免同一文件解码两次。
"""

from __future__ import annotations

import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

import numpy as np

# 项目自持的 ffmpeg（_tools/ffmpeg/ffmpeg.exe），不依赖 PATH 或外部安装。
PROJECT_FFMPEG = Path(__file__).resolve().parents[1] / "_tools" / "ffmpeg" / "ffmpeg.exe"

TARGET_SR = 48_000

# 明确不支持的扩展名（QQ 加密、DASH 分片）
UNSUPPORTED_SUFFIXES = {".mflac", ".m4s"}


class DecodeError(RuntimeError):
    """音频解码失败。"""


@dataclass(frozen=True)
class Audio:
    """一段已解码的单声道波形。"""

    samples: np.ndarray  # shape (n,), float32, 范围约 [-1, 1]
    sr: int

    @property
    def duration(self) -> float:
        return self.samples.size / self.sr


def find_ffmpeg() -> Path:
    """定位 ffmpeg：项目内优先，其次系统 PATH。"""
    if PROJECT_FFMPEG.is_file():
        return PROJECT_FFMPEG
    found = shutil.which("ffmpeg")
    if found:
        return Path(found)
    raise FileNotFoundError(
        f"找不到 ffmpeg：既没有 {PROJECT_FFMPEG}，PATH 里也没有。"
    )


def is_supported(path: str | Path) -> bool:
    """扩展名是否在支持范围内。"""
    return Path(path).suffix.lower() not in UNSUPPORTED_SUFFIXES


def decode(path: str | Path, sr: int = TARGET_SR) -> Audio:
    """把音频文件解码为单声道 float32 波形。

    Args:
        path: 音频文件路径。
        sr: 目标采样率，默认 48 kHz（CLAP 需要）。

    Returns:
        Audio 对象。

    Raises:
        DecodeError: ffmpeg 返回非零，或输出为空。
        FileNotFoundError: 文件或 ffmpeg 不存在。
    """
    src = Path(path)
    if not src.is_file():
        raise FileNotFoundError(src)

    ffmpeg = find_ffmpeg()
    with tempfile.TemporaryDirectory(prefix="dec_") as tmp:
        raw = Path(tmp) / "pcm.f32"
        cmd = [
            str(ffmpeg),
            "-v", "error",
            "-nostdin",
            "-i", str(src),
            "-map", "a:0",          # 只取第一条音轨
            "-ac", "1",
            "-ar", str(sr),
            "-f", "f32le",
            "-y", str(raw),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise DecodeError(f"ffmpeg 失败({proc.returncode}): {src}\n{proc.stderr.strip()[:800]}")
        if not raw.is_file() or raw.stat().st_size == 0:
            raise DecodeError(f"ffmpeg 无输出: {src}")
        samples = np.fromfile(raw, dtype=np.float32)

    if samples.size == 0:
        raise DecodeError(f"解码结果为空: {src}")
    return Audio(samples=np.clip(samples, -1.0, 1.0), sr=sr)
