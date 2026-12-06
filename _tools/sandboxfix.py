"""Windows 沙箱下 Python 子进程的兼容补丁。

背景
----
本机的 shell 运行在受限令牌 + 工作区 ACL 的沙箱里。Python 的
``tempfile.mkdtemp`` 内部调用 ``os.mkdir(path, 0o700)``；CPython 在 Windows 上
会把这个 mode 落成只允许 owner 访问的 DACL，而当前受限令牌并不是该 ACL 的
owner，于是"自己刚建的目录自己写不进去"：

    PermissionError: [Errno 13] Permission denied: '...\\tmp\\tmpabc\\a.bin'

pip、ensurepip 以及任何用到临时目录的库都会在这一步崩掉。

处理
----
把 ``os.mkdir`` 包一层，忽略传入的 mode（Windows 本来也不支持 POSIX 权限位），
让新建目录继承父目录的 ACL。仅影响本进程及其子进程。

用法
----
在脚本或启动器第一行导入并调用：

    import sandboxfix  # noqa: F401   (导入即生效)
    sandboxfix.apply()

或作为启动器执行任意模块：

    python _tools/sandboxfix.py -m pip install --python .venv/Scripts/python.exe pip
"""

from __future__ import annotations

import os
import runpy
import sys

_APPLIED = False


def apply() -> None:
    """把 os.mkdir 换成忽略权限位的版本（幂等）。"""
    global _APPLIED
    if _APPLIED:
        return
    original_mkdir = os.mkdir

    def _mkdir(path, mode=0o777, *, dir_fd=None):
        # 强制 0o777：Windows 上让子目录继承父目录 ACL，避免自锁。
        return original_mkdir(path, 0o777, dir_fd=dir_fd)

    os.mkdir = _mkdir
    _APPLIED = True


apply()


def _main(argv: list[str]) -> int:
    """以 ``-m module`` 形式运行任意模块（给 pip 用）。"""
    if not argv:
        print(__doc__)
        return 2
    if argv[0] == "-m":
        if len(argv) < 2:
            print("usage: sandboxfix.py -m <module> [args...]", file=sys.stderr)
            return 2
        module = argv[1]
        sys.argv = [module, *argv[2:]]
        runpy.run_module(module, run_name="__main__", alter_sys=True)
        return 0
    print(f"unsupported args: {argv!r}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(_main(sys.argv[1:]))
