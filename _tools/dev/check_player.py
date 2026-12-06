"""静态检查播放器页面：DOM id 与 app.js 引用是否对得上、资源是否齐全。"""

import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[1]
PLAYER = ROOT / "player"


def main() -> int:
    html = (PLAYER / "index.html").read_text(encoding="utf-8")
    js = (PLAYER / "app.js").read_text(encoding="utf-8")

    html_ids = set(re.findall(r'id="([^"]+)"', html))
    js_ids = set(re.findall(r'\$\("([^"]+)"\)', js))

    missing = sorted(js_ids - html_ids)
    unused = sorted(html_ids - js_ids)

    print(f"HTML id: {len(html_ids)}   JS 引用: {len(js_ids)}")
    print(f"JS 引用但 HTML 没有: {missing or '无'}")
    print(f"HTML 有但 JS 未用: {unused or '无'}")

    assets = re.findall(r'(?:src|href)="([^"]+)"', html)
    bad = [a for a in assets if not (PLAYER / a).is_file()]
    print(f"引用资源: {len(assets)}  缺失: {bad or '无'}")

    # 括号配平（粗查语法结构）
    for name, text in (("index.html", html), ("app.js", js), ("styles.css", (PLAYER / "styles.css").read_text(encoding="utf-8"))):
        depth = 0
        ok = True
        for ch in text:
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth < 0:
                    ok = False
                    break
        print(f"{name}: 花括号配平 {'OK' if ok and depth == 0 else 'FAIL'} (depth={depth})")

    return 0 if not missing and not bad else 1


if __name__ == "__main__":
    raise SystemExit(main())
