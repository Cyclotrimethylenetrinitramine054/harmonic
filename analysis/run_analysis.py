"""全库分析入口：解码 → 低层特征 → CLAP 语义 → 落库 → 导出产物。

增量策略
--------
每首分析前先问 `store.needs_analysis`：文件 mtime/size 与模型版本都没变就直接跳过，
不再重复解码与推理。结果以 SQLite 为唯一事实来源，CSV/NPZ/JSONL 每次都由库里重建，
所以"跳过"的曲目依然完整出现在产物里（下游 label/similar/radio/report 无感）。

产物（默认写到 out/）：
    features.db      SQLite 持久层（tracks 表，含 embedding BLOB）
    features.csv     每首一行的标量特征 + 情绪/风格 top-1 + valence/arousal
    embeddings.npz   paths(str) + embeddings(float32 n×dim)
    records.jsonl    完整记录（含 16 情绪 / 16 风格的全部分数），供复查与调参
    failures.jsonl   失败清单

用法：
    .venv\\Scripts\\python.exe analysis\\run_analysis.py --limit 20
    .venv\\Scripts\\python.exe analysis\\run_analysis.py                  # 全库增量
    .venv\\Scripts\\python.exe analysis\\run_analysis.py --force           # 全量重算
    .venv\\Scripts\\python.exe analysis\\run_analysis.py --retry-failed    # 只重试失败项
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
import time
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

sys.path.insert(0, str(ROOT / "_tools"))
sys.path.insert(0, str(ROOT))

import sandboxfix  # noqa: E402,F401  导入即生效

import numpy as np  # noqa: E402

from analysis import decode, features_low, store, tracks  # noqa: E402

# features.csv 的列顺序（与旧版保持一致）
SCALAR_KEYS = [
    "path", "duration", "tempo", "key_name", "key_mode", "key_confidence",
    "loudness_db", "dynamic_db", "centroid_hz", "rolloff_hz", "onset_rate",
    "flatness", "mood", "style", "valence", "arousal",
]


def parse_args(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="曲库音频分析（SQLite 增量）")
    # 默认空：曲库根目录必须由主进程按用户设置传入。
    # 留默认值 = 谁忘了传参就静默去扫一个不存在的开发机路径，正是「有歌却报空」的来源。
    p.add_argument("--roots", nargs="+", default=[], help="曲库根目录（由主进程传入）")
    p.add_argument("--limit", type=int, default=0, help="只处理前 N 首（0=全部）")
    p.add_argument("--out", default=str(ROOT / "out"))
    p.add_argument("--db", default=None, help="SQLite 路径，默认 <out>/features.db")
    p.add_argument("--force", action="store_true", help="忽略指纹，全量重算")
    p.add_argument("--retry-failed", action="store_true", help="只重试库里 status=failed 的曲目")
    p.add_argument("--no-clap", action="store_true", help="跳过 CLAP，只跑低层特征")
    p.add_argument("--model", default=None, help="默认取 features_clap.DEFAULT_MODEL")
    p.add_argument("--model-cache", default=str(ROOT / "_models"))
    p.add_argument("--device", default=None, help="cpu / cuda，默认自动")
    return p.parse_args(argv)


def build_plan(
    conn, files: list[Path], model_id: str, args: argparse.Namespace
) -> list[Path]:
    """按 --retry-failed / --force / 指纹，算出本轮真正要分析的曲目。"""
    if args.retry_failed:
        failed = store.failed_paths(conn)
        return [p for p in files if str(p) in failed]
    return [p for p in files if store.needs_analysis(conn, p, model_id, args.force)]


def _existing_embedding_count(out_dir: Path) -> int:
    """现有 embeddings.npz 的行数；文件不存在或损坏返回 -1。"""
    path = out_dir / "embeddings.npz"
    if not path.is_file():
        return -1
    try:
        with np.load(path, allow_pickle=False) as data:
            return int(data["embeddings"].shape[0])
    except Exception:
        return -1


def write_artifacts(out_dir: Path, conn, force: bool = False) -> dict[str, int] | None:
    """从数据库重建 CSV / NPZ / JSONL。

    records.jsonl 与 embeddings.npz 保持一一对应（下游 similar.Library 会校验行数），
    所以两者都只取"有 embedding 的 ok 行"；features.csv 则包含所有 ok 行。

    Args:
        out_dir: 产物目录。
        conn: 数据库连接。
        force: True 时不做"产物缩水"保护。

    Returns:
        各产物行数字典；因保护而跳过写入时返回 None。
    """
    rows = store.all_rows(conn)
    ok_rows = [r for r in rows if r["status"] == "ok"]
    emb_rows = [r for r in ok_rows if r["embedding"] is not None]
    failed_rows = [r for r in rows if r["status"] == "failed"]

    existing = _existing_embedding_count(out_dir)
    if not force and existing > len(emb_rows):
        print(
            f"警告：现有 embeddings.npz 有 {existing} 行，而数据库只有 {len(emb_rows)} 行带 embedding；"
            f"疑似局部运行（--limit/新库），已跳过 CSV/NPZ/JSONL 覆盖。"
            f"全量重算请加 --force。"
        )
        return None

    out_dir.mkdir(parents=True, exist_ok=True)

    with (out_dir / "features.csv").open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=SCALAR_KEYS, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(store.row_to_record(r) for r in ok_rows)

    with (out_dir / "records.jsonl").open("w", encoding="utf-8") as f:
        for row in emb_rows:
            f.write(json.dumps(store.row_to_record(row), ensure_ascii=False) + "\n")

    with (out_dir / "failures.jsonl").open("w", encoding="utf-8") as f:
        for row in failed_rows:
            f.write(
                json.dumps({"path": row["path"], "error": row["error"] or ""}, ensure_ascii=False)
                + "\n"
            )

    if emb_rows:
        np.savez_compressed(
            out_dir / "embeddings.npz",
            paths=np.array([r["path"] for r in emb_rows]),
            embeddings=np.vstack([r["embedding"] for r in emb_rows]).astype(np.float32),
        )
    elif existing <= 0:
        # 全新目录且没有 CLAP 结果：不写空 npz，避免下游 np.load 到 0×0
        pass

    dim = emb_rows[0]["embedding"].size if emb_rows else 0
    return {
        "features.csv": len(ok_rows),
        "embeddings.npz": len(emb_rows),
        "dim": dim,
        "records.jsonl": len(emb_rows),
        "failures.jsonl": len(failed_rows),
    }


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    t_start = time.perf_counter()

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    db_path = Path(args.db) if args.db else out_dir / "features.db"

    if not args.roots:
        # 主进程没传目录 = 用户还没配置曲库（或设置文件读不出来）。
        # 单独一句话，避免和「配置了但目录里没歌」混为一谈。
        print("曲库为空：主进程没有传入 --roots（尚未添加音乐文件夹）")
        return 2

    # 逐根目录的存在性警告由 tracks.discover 负责打印（那里才能拿到逐根的错误），
    # 这里只负责「一个根目录都没拿到」的明确提示。
    files = tracks.discover([Path(r) for r in args.roots])
    if args.limit:
        files = files[: args.limit]
    if not files:
        # 退出码约定：0 成功 / 2 曲库为空 / 3 有文件但全部失败 / 1 其他异常。
        # 2 单独给出来，主进程就能提示「先添加并扫描音乐文件夹」，
        # 而不是把空曲库当成「分析失败，退出码 1」吓用户。
        print(
            "曲库为空：已配置的 "
            f"{len(args.roots)} 个目录里没有找到可分析的音频文件"
            f"（{', '.join(args.roots)}）"
        )
        return 2

    model_id = "low-only" if args.no_clap else (args.model or _default_model())
    conn = store.connect(db_path)
    print(f"数据库 {db_path}")

    pending = build_plan(conn, files, model_id, args)
    skipped = len(files) - len(pending)
    mode = "只重试失败项" if args.retry_failed else ("强制重算" if args.force else "增量")
    # 这一行是主进程唯一的数据来源：AnalysisRunner 会解析出「发现/待分析/跳过」三个数字，
    # 显示在「分析曲库」按钮和结束提示里。约定：
    #   - 固定 `[stats]` 前缀，字段顺序固定，便于人眼与日志检索；
    #   - 括号用全角（中文排版），主进程的解析正则同时兼容全角/半角；
    #   - flush=True：模型加载前就把这行送到父进程（PYTHONUNBUFFERED=1 之外的兜底），
    #     用户点下按钮后 1 秒内就能看到「待分析 M 首」，而不是干等模型。
    print(
        f"[stats] 发现 {len(files)} 首（{mode}），"
        f"待分析 {len(pending)} 首，跳过 {skipped} 首",
        flush=True,
    )

    extractor = None
    if pending and not args.no_clap:
        from analysis.features_clap import ClapExtractor

        print(f"加载 CLAP 模型 {model_id} ...")
        t0 = time.perf_counter()
        extractor = ClapExtractor(
            model_id=model_id, cache_dir=args.model_cache, device=args.device
        )
        print(f"模型就绪 {time.perf_counter() - t0:.1f}s，设备 {extractor.device}")

    new_ok = 0
    failed = 0
    t_loop = time.perf_counter()

    for i, path in enumerate(pending, 1):
        t0 = time.perf_counter()
        try:
            mtime, size = store.file_state(path)
            audio = decode.decode(path)
            low = features_low.extract(audio.samples, audio.sr)
            rec: dict = {"path": str(path), **low.as_dict()}
            emb = None
            if extractor is not None:
                clap = extractor.extract(audio.samples, audio.sr)
                emb = clap.embedding
                rec.update(
                    mood=clap.mood,
                    style=clap.style,
                    valence=clap.valence,
                    arousal=clap.arousal,
                    emotion_scores=clap.emotion_scores,
                    style_scores=clap.style_scores,
                )
            store.upsert_ok(conn, path, mtime, size, model_id, rec, emb)
            new_ok += 1
            dt = time.perf_counter() - t0
            eta = (len(pending) - i) * (time.perf_counter() - t_loop) / i
            print(
                f"[{i}/{len(pending)}] {dt:5.1f}s  {path.name[:60]}  "
                f"{rec.get('mood', '-')}/{rec.get('style', '-')}  ETA {eta / 60:.0f}min"
            )
        except Exception as exc:
            error = f"{type(exc).__name__}: {exc}"
            failed += 1
            try:
                mtime, size = store.file_state(path)
            except OSError:
                mtime, size = 0.0, 0
            store.upsert_failed(conn, path, mtime, size, model_id, error)
            flat = " ".join(error.split())[: store.MAX_ERROR_CHARS]
            print(f"[{i}/{len(pending)}] 失败 {path.name}: {flat}")
            traceback.print_exc(limit=1)

    counts = write_artifacts(out_dir, conn, force=args.force)

    if counts is not None:
        print(
            f"产物 {out_dir}：features.csv {counts['features.csv']} 行 / "
            f"embeddings.npz {counts['embeddings.npz']}×{counts['dim']} / "
            f"records.jsonl {counts['records.jsonl']} 条 / "
            f"failures.jsonl {counts['failures.jsonl']} 条"
        )

    total = time.perf_counter() - t_start
    print(f"完成：新增 {new_ok}，跳过 {skipped}，失败 {failed}，总耗时 {total:.1f}s")

    stats = store.summary(conn)
    conn.close()
    if stats["by_status"].get("ok", 0):
        return 0
    # 有文件、但库里一条 ok 都没有（解码全失败 / 模型加载失败等）
    print("库里没有任何成功分析的曲目，请查看 failures.jsonl 里的失败原因")
    return 3


def _default_model() -> str:
    """延迟导入，避免 --no-clap 时也拉起 transformers。"""
    from analysis.features_clap import DEFAULT_MODEL

    return DEFAULT_MODEL


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
