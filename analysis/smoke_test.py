"""冒烟测试：验证解码 + 低层特征 + CLAP 可用性。

只跑单曲，秒级返回，用来确认环境没问题再铺全库。

用法：
    python analysis/smoke_test.py [音频路径]
"""

from __future__ import annotations

import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
# 本机沙箱：Python 的 0o700 mkdir 会自锁，必须先把 patch 加上
sys.path.insert(0, str(ROOT / "_tools"))
sys.path.insert(0, str(ROOT / "_pysite"))
import sandboxfix  # noqa: E402,F401  导入即生效

from analysis import decode, features_low, tracks  # noqa: E402

# 缺省样例目录跟系统音乐库走，绝不写死某台机器的路径：
# 写死过一次开发机路径，换机器后冒烟测试直接找不到文件。
DEFAULT_MUSIC_DIR = Path.home() / "Music"


def main(argv: list[str]) -> int:
    if argv:
        target = Path(argv[0])
    else:
        musics = [p for p in tracks.discover([DEFAULT_MUSIC_DIR])]
        if not musics:
            print(f"找不到样例音频（已尝试 {DEFAULT_MUSIC_DIR}）")
            print("用法：python analysis/smoke_test.py <音频文件>")
            return 1
        target = musics[0]

    print(f"[1/3] 解码 {target.name}")
    t0 = time.perf_counter()
    audio = decode.decode(target)
    t1 = time.perf_counter()
    print(f"      {audio.duration:.1f}s @ {audio.sr} Hz, 峰值 {abs(audio.samples).max():.3f}, {t1 - t0:.2f}s")

    print("[2/3] 低层特征")
    ll = features_low.extract(audio.samples, audio.sr)
    t2 = time.perf_counter()
    for k, v in ll.as_dict().items():
        print(f"      {k:16} {v}")
    print(f"      耗时 {t2 - t1:.2f}s")

    print("[3/3] 依赖可用性")
    import torch
    from importlib.metadata import version
    print(f"      torch {torch.__version__} cuda={torch.cuda.is_available()}")
    print(f"      transformers {version('transformers')}")
    try:
        from transformers import ClapModel, ClapProcessor  # noqa: F401
        print("      ClapModel / ClapProcessor 可导入")
    except Exception as exc:  # pragma: no cover - 仅诊断
        print(f"      [!] CLAP 类导入失败: {exc}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
