"""检查生成的 HTML 页面里，音频链接是否都指向真实文件。

用法：
    python _tools/check_page.py out/listen.html out/chains.html
"""

import pathlib
import re
import sys
import urllib.parse


def check(page: pathlib.Path) -> bool:
    text = page.read_text(encoding="utf-8")
    srcs = re.findall(r'src="([^"]+)"', text)
    missing = []
    for src in srcs:
        parsed = urllib.parse.urlparse(src)
        path = urllib.parse.unquote(parsed.path.lstrip("/"))
        if not pathlib.Path(path).is_file():
            missing.append(src)
    print(f"{page.name}: audio {len(srcs)} 个，缺失 {len(missing)} 个")
    for item in missing[:5]:
        print("  MISSING", item)
    return not missing


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__)
        return 2
    ok = True
    for name in argv:
        ok = check(pathlib.Path(name)) and ok
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
