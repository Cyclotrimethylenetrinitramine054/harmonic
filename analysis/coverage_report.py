"""覆盖统计：读 SQLite，按格式 / 状态 / 模型版本汇报，并列出失败清单。

用法：
    .venv\\Scripts\\python.exe analysis\\coverage.py --db out\\features.db
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "_tools"))
sys.path.insert(0, str(ROOT))

import sandboxfix  # noqa: E402,F401  导入即生效

from analysis import store  # noqa: E402

ERROR_PREVIEW = 80


def parse_args(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="分析覆盖统计")
    p.add_argument("--db", default=str(ROOT / "out" / "features.db"))
    p.add_argument("--errors", type=int, default=0, help="最多列出 N 条失败（0=全部）")
    return p.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    db_path = Path(args.db)
    if not db_path.is_file():
        print(f"数据库不存在：{db_path}")
        return 1

    conn = store.connect(db_path)
    stats = store.summary(conn)

    print(f"数据库 {db_path}")
    print(f"总记录 {stats['total']}")

    print("\n按状态")
    for status, count in sorted(stats["by_status"].items(), key=lambda kv: -kv[1]):
        print(f"  {status:<8}{count:>5}")

    print("\n按格式")
    print(f"  {'扩展名':<10}{'总数':>6}{'ok':>6}{'failed':>8}")
    for ext, bucket in sorted(
        stats["by_format"].items(), key=lambda kv: -kv[1]["total"]
    ):
        print(
            f"  {ext:<10}{bucket['total']:>6}{bucket['ok']:>6}{bucket['failed']:>8}"
        )

    print("\n按模型版本")
    for model, count in sorted(stats["by_model"].items(), key=lambda kv: -kv[1]):
        print(f"  {model:<34}{count:>5}")

    failed = store.all_rows(conn, status="failed")
    conn.close()

    print(f"\n失败清单（{len(failed)} 条）")
    shown = failed if args.errors <= 0 else failed[: args.errors]
    for row in shown:
        error = " ".join((row["error"] or "").split())
        print(f"  {row['path']}")
        print(f"      {error[:ERROR_PREVIEW]}")
    if len(shown) < len(failed):
        print(f"  ... 另有 {len(failed) - len(shown)} 条未显示（--errors 0 看全部）")

    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
