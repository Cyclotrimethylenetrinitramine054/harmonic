"""PYTHONPATH 上的自动补丁入口。

Python 启动时会自动导入 ``sitecustomize``（若在 sys.path 上）。把 _tools 放进
PYTHONPATH 后，本文件会在**每个** Python 进程里生效，包括 pip 及其子进程，
不需要在每个脚本里手工 import。

只做一件事：修掉 Windows 上 ``os.mkdir(path, 0o700)`` 自锁的问题。
详见 sandboxfix.py 的说明。
"""

from __future__ import annotations

try:
    import sandboxfix  # noqa: F401  导入即 apply()
except Exception:  # pragma: no cover - 补丁失败不应拖垮解释器
    pass
