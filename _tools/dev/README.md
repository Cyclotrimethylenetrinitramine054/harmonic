# _tools/dev — 开发期一次性探针（不随安装包分发）

这里的脚本是开发过程中临时写的检查工具，用途是排查具体问题，不属于产品运行时，
也不会被 `electron-builder.yml` 的 `_tools` 白名单收进安装包（白名单只匹配
`_tools/*.py` 这一层，不含子目录）。

保留它们是为了让排查过程可追溯；真正需要长期维护的入口在 `_tools/` 根部。

| 脚本 | 当时用来查什么 |
|---|---|
| `chains_md.py` | 把相似电台的候选链导出成 markdown，人工核听 |
| `check_page.py` / `check_player.py` | 静态页 DOM 结构、播放器资源的快速自检 |
| `dumpinfo.py` | 导出缓存/元数据，定位字段缺失 |
| `verify_player_js.mjs` | 用 node 直接跑 `player/app.js` 的调度逻辑 |
| `smoke_player_dom.mjs` | 用最小 DOM 桩冒烟测试静态播放器 |
| `verify_radio_js.cjs` | 校验 `SimilarityService` 的链路去重与陌生文件兜底 |
| `verify_radio_parity.py` | 校验 Python 与 JS 两侧相似度算法结果一致 |

运行这些脚本通常需要先按 `_tools/README.md` 配好虚拟环境，并把仓库根放进
`PYTHONPATH`（沙箱补丁）。
