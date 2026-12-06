"""曲库发现：扫描目录、过滤不支持的格式。"""

from __future__ import annotations

from pathlib import Path

from analysis.decode import UNSUPPORTED_SUFFIXES

# 曲库根目录一律由主进程按用户设置经 --roots 传入。
#
# 这里**不再**写死任何本机路径：历史上写死过 C:\Users\<用户名>\Music 与 D:\Downloads\Music，
# 结果换一台电脑后 discover 永远返回空，界面上就变成「明明有歌却报曲库为空」。
# 留空默认值是为了让「忘了传参」立刻表现为空曲库（退出码 2），而不是偷偷去扫开发机。
DEFAULT_ROOTS: tuple[Path, ...] = ()

SUPPORTED_SUFFIXES = {
    ".mp3", ".m4a", ".aac", ".flac", ".wav", ".aiff", ".aif", ".ogg", ".opus",
}


def discover(roots: list[Path] | tuple[Path, ...] = DEFAULT_ROOTS) -> list[Path]:
    """递归扫描曲库，返回受支持的音频文件（按解析后的路径去重、排序，结果稳定）。

    单个根目录不可访问（网络盘断开 / 权限不足 / 目录被删）只跳过该根目录并打一行警告，
    不中断整轮分析 —— 否则一个断开的网络盘会让整个功能直接崩掉。

    Args:
        roots: 曲库根目录列表。

    Returns:
        去重并排序后的音频文件路径列表。
    """
    found: dict[str, Path] = {}
    for root in roots:
        root = Path(root)
        try:
            if not root.is_dir():
                print(f"警告：曲库目录不存在或不可访问，已跳过：{root}")
                continue
            for path in root.rglob("*"):
                try:
                    if not path.is_file():
                        continue
                except OSError:
                    continue
                suffix = path.suffix.lower()
                if suffix in SUPPORTED_SUFFIXES and suffix not in UNSUPPORTED_SUFFIXES:
                    found[str(path.resolve()).lower()] = path
        except OSError as exc:
            print(f"警告：扫描 {root} 失败：{exc}")
            continue
    return sorted(found.values())

