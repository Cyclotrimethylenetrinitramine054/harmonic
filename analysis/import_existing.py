"""把已有的 `out/` 产物导入 SQLite，避免升级到增量模式后重算全库。

背景
----
`run_analysis.py` 改成"以数据库为准"之后，空库里什么都没有，第一次跑会把 165 首
全部重算（约 22 分钟）。实际上 `out/embeddings.npz` + `out/records.jsonl` 里
已经有可用结果，只需要补上文件指纹（mtime/size）和模型版本，就能被增量逻辑认作"已分析"。

用法：
    .venv\\Scripts\\python.exe analysis\\import_existing.py
    .venv\\Scripts\\python.exe analysis\\import_existing.py --overwrite
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "_tools"))
sys.path.insert(0, str(ROOT))

import sandboxfix  # noqa: E402,F401  导入即生效

import numpy as np  # noqa: E402

from analysis import store  # noqa: E402


def parse_args(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="导入已有分析产物到 SQLite")
    p.add_argument("--out", default=str(ROOT / "out"))
    p.add_argument("--db", default=None, help="默认 <out>/features.db")
    p.add_argument("--model", default=None, help="默认 features_clap.DEFAULT_MODEL")
    p.add_argument("--overwrite", action="store_true", help="覆盖数据库里已有的记录")
    return p.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    out_dir = Path(args.out)
    db_path = Path(args.db) if args.db else out_dir / "features.db"

    npz_path = out_dir / "embeddings.npz"
    rec_path = out_dir / "records.jsonl"
    if not npz_path.is_file():
        print(f"找不到 {npz_path}，无法导入")
        return 1

    from analysis.features_clap import DEFAULT_MODEL

    model_id = args.model or DEFAULT_MODEL

    emb_data = np.load(npz_path, allow_pickle=False)
    paths = [str(x) for x in emb_data["paths"]]
    embeddings = emb_data["embeddings"].astype(np.float32)

    records: dict[str, dict] = {}
    if rec_path.is_file():
        for line in rec_path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                rec = json.loads(line)
                records[rec["path"]] = rec

    conn = store.connect(db_path)
    existing = {r["path"] for r in store.all_rows(conn)}
    print(f"数据库 {db_path}（已有 {len(existing)} 条）")

    imported = skipped = missing = 0
    for i, path in enumerate(paths):
        if path in existing and not args.overwrite:
            skipped += 1
            continue
        if not Path(path).is_file():
            missing += 1
            continue
        try:
            mtime, size = store.file_state(path)
        except OSError:
            missing += 1
            continue

        rec = records.get(path)
        if rec is None:
            # 没有详细记录时，退化成只有 embedding 的行，低层特征留空
            rec = {"path": path}
        store.upsert_ok(conn, path, mtime, size, model_id, rec, embeddings[i])
        imported += 1
        if imported % 40 == 0:
            print(f"  已导入 {imported}/{len(paths)}")

    stats = store.summary(conn)
    conn.close()

    print(
        f"\n导入完成：新增 {imported}，已存在跳过 {skipped}，文件缺失 {missing}\n"
        f"库内共 {stats['total']} 条，状态分布 {stats['by_status']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
