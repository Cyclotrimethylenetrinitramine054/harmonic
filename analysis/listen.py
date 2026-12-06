"""生成人工试听验收页（单文件 HTML，可直接双击打开）。

每首种子曲目下列出 top-K 相似曲目，每条都能就地播放、勾选"愿意接着听"，
最后把打分导出成 JSON/CSV。这是"top-10 里 ≥6 首愿意接着听"这条判据的载体。

用法：
    .venv\\Scripts\\python.exe analysis\\listen.py
    .venv\\Scripts\\python.exe analysis\\listen.py --seeds "Counting Stars" "Bad Apple" -k 10
"""

from __future__ import annotations

import argparse
import html
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "_tools"))
sys.path.insert(0, str(ROOT))

import sandboxfix  # noqa: E402,F401  导入即生效

import numpy as np  # noqa: E402

from analysis.similar import DEFAULT_WEIGHTS, Library  # noqa: E402

# 试听用的权重：语义为主，BPM 中等（用户 2026-12-01 反馈"BPM 提高一点点"）
LISTEN_WEIGHTS = {
    "embedding": 1.00,
    "style": 0.10,
    "mood": 0.35,
    "bpm": 0.15,
    "key": 0.05,
}

DEFAULT_SEEDS = [
    "Counting Stars",     # 主流流行摇滚，中高唤醒
    "Bad Apple",          # Vocaloid / 动漫摇滚
    "His Theme",          # 安静的钢琴/氛围，低唤醒
    "Escaping Gravity",   # 电子
    "新月的摇篮曲",         # 管弦 / 氛围（HOYO）
    "Quantum Spawn",      # 测试库里同名多版本
]

PAGE_TEMPLATE = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>相似电台 · 人工试听验收</title>
<style>
  :root {{ color-scheme: light dark; }}
  body {{ font: 14px/1.6 "Microsoft YaHei", system-ui, sans-serif; margin: 0; padding: 24px 32px 80px;
         background: #faf9f7; color: #1b1b1b; }}
  h1 {{ font-size: 20px; margin: 0 0 4px; }}
  .meta {{ color: #666; font-size: 12px; margin-bottom: 20px; }}
  .seed {{ background: #fff; border: 1px solid #e3e0da; border-radius: 10px;
           padding: 16px 18px; margin-bottom: 18px; }}
  .seed h2 {{ font-size: 15px; margin: 0 0 2px; }}
  .tag {{ display: inline-block; font-size: 11px; padding: 1px 7px; border-radius: 10px;
          background: #eee; color: #444; margin-right: 6px; }}
  .row {{ display: grid; grid-template-columns: 26px 1fr 300px 74px; gap: 10px;
          align-items: center; padding: 7px 0; border-top: 1px dashed #eee; }}
  .row.seedrow {{ border-top: none; background: #f6f4ef; border-radius: 8px; padding: 8px 10px; }}
  .name {{ overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }}
  .name small {{ color: #888; }}
  .score {{ color: #999; font-variant-numeric: tabular-nums; font-size: 12px; }}
  audio {{ width: 100%; height: 30px; }}
  label.yes {{ display: flex; gap: 4px; align-items: center; font-size: 12px; color: #555; }}
  .summary {{ position: fixed; left: 0; right: 0; bottom: 0; background: #fff;
              border-top: 1px solid #ddd; padding: 10px 32px; display: flex;
              gap: 16px; align-items: center; font-size: 13px; }}
  button {{ font: inherit; padding: 6px 14px; border-radius: 8px; border: 1px solid #ccc;
            background: #f7f7f7; cursor: pointer; }}
  button:hover {{ background: #eee; }}
  textarea {{ width: 100%; height: 90px; font: 12px/1.4 monospace; margin-top: 10px;
              display: none; }}
</style>
</head>
<body>
<h1>相似电台 · 人工试听验收</h1>
<div class="meta">
  判据：每首种子下面 <b>top-10 里"愿意接着听"的 ≥6 首</b> → 方案成立；4–5 首 → 需调权重；≤3 首 → 本库不适用。
  打分自动存在浏览器本地，关掉再开不会丢。
</div>
{blocks}

<div class="summary">
  <span id="stat">已打分 0 / {total}</span>
  <button onclick="exportJson()">导出 JSON</button>
  <button onclick="copyJson()">复制到剪贴板</button>
  <button onclick="resetAll()">清空</button>
</div>
<textarea id="out"></textarea>

<script>
const KEY = "clap-listen-bpm{bpmw}";
const TOTAL = {total};
let state = JSON.parse(localStorage.getItem(KEY) || "{{}}");

function save() {{
  localStorage.setItem(KEY, JSON.stringify(state));
  const n = Object.keys(state).length;
  document.getElementById("stat").textContent = `已打分 ${{n}} / ${{TOTAL}}`;
}}
function toggle(id, val) {{
  state[id] = val;
  save();
}}
function collect() {{
  return Object.entries(state).map(([id, yes]) => {{ const [seed, cand] = id.split("||"); return {{seed, candidate: cand, willing: yes}}; }});
}}
function exportJson() {{
  const ta = document.getElementById("out");
  ta.style.display = "block";
  ta.value = JSON.stringify(collect(), null, 2);
  ta.select();
}}
function copyJson() {{
  navigator.clipboard.writeText(JSON.stringify(collect(), null, 2));
  alert("已复制");
}}
function resetAll() {{
  if (!confirm("清空所有打分？")) return;
  state = {{}}; localStorage.removeItem(KEY); location.reload();
}}
document.querySelectorAll("input[type=checkbox]").forEach(cb => {{
  cb.checked = !!state[cb.dataset.id];
  cb.addEventListener("change", () => toggle(cb.dataset.id, cb.checked));
}});
save();
</script>
</body>
</html>
"""


def esc(text: str) -> str:
    return html.escape(str(text), quote=True)


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description="生成人工试听验收页")
    p.add_argument("--out", default=str(ROOT / "out"))
    p.add_argument("--seeds", nargs="*", default=None, help="种子曲目名片段；默认内置 6 首")
    p.add_argument("-k", type=int, default=10)
    p.add_argument("--w-bpm", type=float, default=None, help="覆盖 BPM 权重")
    p.add_argument("--w-mood", type=float, default=None, help="覆盖情绪权重")
    p.add_argument("--w-style", type=float, default=None, help="覆盖风格权重")
    p.add_argument("--w-key", type=float, default=None, help="覆盖调性权重")
    p.add_argument("--tag", default="", help="写进页面标题的版本标记")
    args = p.parse_args(argv)

    weights = dict(LISTEN_WEIGHTS)
    for field in ("bpm", "mood", "style", "key"):
        value = getattr(args, f"w_{field}")
        if value is not None:
            weights[field] = value

    out_dir = Path(args.out)
    lib = Library.load(out_dir)

    labels = {}
    label_file = out_dir / "labels.jsonl"
    if label_file.is_file():
        for line in label_file.read_text(encoding="utf-8").splitlines():
            if line.strip():
                row = json.loads(line)
                labels[row["path"]] = row

    def mood_of(rec: dict) -> str:
        row = labels.get(rec["path"])
        return f"{row['mood']} · {row['style']}" if row else f"{rec['mood']} · {rec['style']}"

    needles = args.seeds or DEFAULT_SEEDS
    blocks: list[str] = []
    total = 0
    used: set[int] = set()

    for needle in needles:
        low = needle.lower()
        hits = [i for i, path in enumerate(lib.paths) if low in Path(path).name.lower()]
        if not hits:
            print(f"[!] 跳过 {needle!r}：没匹配到")
            continue
        idx = hits[0]
        used.add(idx)
        rec = lib.records[idx]
        seed_uri = Path(lib.paths[idx]).as_uri()

        rows = [
            f'<div class="row seedrow">'
            f'<div class="score">▸</div>'
            f'<div class="name"><b>{esc(Path(lib.paths[idx]).stem)}</b>'
            f'<br><small>{esc(mood_of(rec))} · {rec["tempo"]:.0f} BPM · '
            f'{esc(rec["key_name"])} {esc(rec["key_mode"])}</small></div>'
            f'<audio controls preload="none" src="{esc(seed_uri)}"></audio>'
            f'<div class="score">种子</div></div>'
        ]

        for rank, (path, score) in enumerate(lib.top_k(idx, args.k, weights), 1):
            cand = lib.records[lib.paths.index(path)]
            cid = f"{Path(lib.paths[idx]).stem}||{Path(path).stem}#{rank}"
            total += 1
            rows.append(
                f'<div class="row">'
                f'<div class="score">{rank}</div>'
                f'<div class="name">{esc(Path(path).stem)}'
                f'<br><small>{esc(mood_of(cand))} · {cand["tempo"]:.0f} BPM · '
                f'{esc(cand["key_name"])} {esc(cand["key_mode"])}</small></div>'
                f'<audio controls preload="none" src="{esc(Path(path).as_uri())}"></audio>'
                f'<label class="yes"><input type="checkbox" data-id="{esc(cid)}"> 愿意</label>'
                f'</div>'
            )

        blocks.append(
            f'<div class="seed"><h2>{esc(needle)}</h2>'
            f'<div class="tag">种子 {esc(Path(lib.paths[idx]).name[:48])}</div>'
            f'<div class="tag">{len(rows) - 1} 首候选</div><div class="tag">bpm {weights["bpm"]:.2f}</div>'
            + "".join(rows) + "</div>"
        )

    bpm_weight = float(weights["bpm"])
    page = PAGE_TEMPLATE.format(
        blocks="\n".join(blocks),
        total=total,
        bpmw=f"{bpm_weight:.2f}",
    )
    target = out_dir / "listen.html"
    target.write_text(page, encoding="utf-8")
    print(f"试听页 -> {target}（{len(blocks)} 个种子，{total} 条候选）")
    print(f"用浏览器打开：{target.as_uri()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
