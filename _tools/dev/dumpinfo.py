"""解析 Windows minidump，取出异常码、异常地址和命中的模块名。

不需要 WinDbg：minidump 的格式是公开的，只要读 header、stream 目录、
ModuleList 和 Exception stream 就够了。

用法：
    python _tools/dumpinfo.py <dump 文件>
"""

from __future__ import annotations

import struct
import sys
from pathlib import Path

# minidump stream types
MODULE_LIST_STREAM = 4
EXCEPTION_STREAM = 6
SYSTEM_INFO_STREAM = 7


def _read_string(data: bytes, offset: int) -> str:
    """MINIDUMP_STRING：4 字节字符数 + UTF-16LE 内容（含结尾 0）。"""
    (length,) = struct.unpack_from("<I", data, offset)
    raw = data[offset + 4 : offset + 4 + length]
    return raw.decode("utf-16-le", errors="replace").rstrip("\x00")


def parse(path: Path) -> None:
    data = path.read_bytes()
    if data[:4] != b"MDMP":
        print("不是 minidump 文件")
        return

    # MINIDUMP_HEADER:
    #   0  Signature 'MDMP'
    #   4  Version
    #   8  NumberOfStreams
    #   12 StreamDirectoryRva
    #   16 CheckSum
    #   20 TimeDateStamp
    version, n_streams, dir_rva, checksum = struct.unpack_from("<IIII", data, 4)
    print(f"文件      : {path.name}")
    print(f"版本      : 0x{version:08x}   流数量: {n_streams}")

    streams: dict[int, tuple[int, int]] = {}
    for i in range(n_streams):
        stype, size, rva = struct.unpack_from("<III", data, dir_rva + i * 12)
        streams[stype] = (size, rva)

    # 系统信息
    if SYSTEM_INFO_STREAM in streams:
        _, rva = streams[SYSTEM_INFO_STREAM]
        # MINIDUMP_SYSTEM_INFO: ProcessorArchitecture(2) Level(2) Revision(2) NumberOfProcessors(1) ProductType(1) Major(4) Minor(4) Build(4) Platform(4) ...
        arch, level, rev, nproc, ptype = struct.unpack_from("<HHHBB", data, rva)
        major, minor, build, platform = struct.unpack_from("<IIII", data, rva + 8)
        arch_name = {0: "x86", 9: "x64", 12: "arm64"}.get(arch, str(arch))
        print(f"架构      : {arch_name}   处理器数: {nproc}")
        print(f"Windows   : {major}.{minor}.{build}  platform={platform}")

    # 模块列表
    modules: list[tuple[int, int, str]] = []
    if MODULE_LIST_STREAM in streams:
        _, rva = streams[MODULE_LIST_STREAM]
        (count,) = struct.unpack_from("<I", data, rva)
        for i in range(count):
            base = rva + 4 + i * 108  # sizeof(MINIDUMP_MODULE) = 108
            (mod_base,) = struct.unpack_from("<Q", data, base)
            mod_size, _checksum, _ts = struct.unpack_from("<III", data, base + 8)
            # BaseOfImage(8) SizeOfImage(4) CheckSum(4) TimeDateStamp(4) ModuleNameRva(4)
            name_rva, = struct.unpack_from("<I", data, base + 20)
            modules.append((mod_base, mod_size, _read_string(data, name_rva)))
        print(f"模块数量  : {len(modules)}")

    # 异常
    if EXCEPTION_STREAM not in streams:
        print("没有异常流")
        return
    _, rva = streams[EXCEPTION_STREAM]
    thread_id, _align = struct.unpack_from("<II", data, rva)
    # MINIDUMP_EXCEPTION_STREAM: ThreadId(4) __alignment(4) ExceptionRecord(...)
    # MINIDUMP_EXCEPTION: ExceptionCode(4) ExceptionFlags(4) ExceptionRecord(8) ExceptionAddress(8) NumberParameters(4) __unusedAlignment(4) ExceptionInformation[15](120)
    code, flags = struct.unpack_from("<II", data, rva + 8)
    (addr,) = struct.unpack_from("<Q", data, rva + 8 + 16)
    n_params, = struct.unpack_from("<I", data, rva + 8 + 24)

    print(f"\n线程 ID   : {thread_id}")
    print(f"异常码    : 0x{code:08X}")
    print(f"异常地址  : 0x{addr:016X}")
    print(f"参数个数  : {n_params}")
    params = struct.unpack_from("<15Q", data, rva + 8 + 24 + 8)
    for i in range(min(n_params, 15)):
        print(f"  参数{i}   : 0x{params[i]:016X}")

    human = {
        0xC0000005: "访问冲突 (ACCESS_VIOLATION)",
        0x80000003: "断点 (BREAKPOINT)",
        0xC0000409: "栈溢出/快速失败 (STACK_BUFFER_OVERRUN / fail-fast)",
        0xC000001D: "非法指令 (ILLEGAL_INSTRUCTION)",
        0xC0000135: "缺少 DLL (DLL_NOT_FOUND)",
        0xC0000142: "DLL 初始化失败 (DLL_INIT_FAILED)",
        0xE06D7363: "C++ 异常",
    }
    print(f"含义      : {human.get(code, '未知')}")

    hit = [m for m in modules if m[0] <= addr < m[0] + m[1]]
    if hit:
        base, size, name = hit[0]
        print(f"命中模块  : {name}")
        print(f"            base=0x{base:X} size=0x{size:X} offset=+0x{addr - base:X}")
    else:
        print("命中模块  : 未落在任何已加载模块内")


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__)
        return 2
    parse(Path(argv[0]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
