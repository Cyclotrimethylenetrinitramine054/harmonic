# HARMONIC

> Holistic Acoustic Repository Management, Orchestration, and Neural Indexing Core
> 本地离线、基于**音频内容分析**的相似电台音乐播放器（Windows 桌面）。

HARMONIC 的核心不是"又一个播放器"，而是**内容驱动的连续播放**：不依赖云端、不依赖已有标签，
直接分析音频本身得到风格 / 情绪 / BPM / 调性，再按相似度挑选下一首，让随机播放听起来像一条
连续的情绪线（完全本地、可解析陌生文件）。

播放器外壳基于 [MusicBox](https://github.com/asxez/MusicBox)（MIT）扩展而来。

---

## 免责声明

本项目**不提供、不内置、不分发任何音乐下载源或音源插件**。代码中的插件宿主只是通用加载机制，
使用者自行接入的内容与服务，其合法性与本项目无关，由使用者自行承担。

本项目**不包含任何 DRM 破解功能**，明确不支持 QQ 加密格式（`.mflac`）与 DASH 分片（`.m4s`）。

音乐版权归各自权利人所有。请仅用于你拥有合法权利的内容。

本项目仅供个人学习与非商业使用，不提供任何明示或默示的专利许可。

### 封面与元数据来源

封面搜索**只内置 iTunes 官方公开接口**；其余来源一律由用户在设置页自行配置
（一行一个 URL 模板，`{q}` 为关键词、`{n}` 为数量，应用会从返回的 JSON 中收集图片地址）。

本项目**不内置、不推荐、也不代理任何第三方平台的抓取接口**。用户自行配置的接口，
其服务条款、访问权限与内容合法性由配置者自行负责。

---

## 它是什么

| 层 | 位置 | 职责 |
|---|---|---|
| 桌面应用 | `_upstream/MusicBox-dev/` | Electron + TypeScript 主进程，Vue/Vite 渲染层，Rust N-API 音频引擎（WASAPI 独占） |
| 分析层 | `analysis/` | 解码 → 低层特征 → CLAP embedding → 标签 → 相似度 / 电台调度（Python） |
| 浏览器原型 | `player/` | 纯静态页，直接加载导出好的 embedding 验证调度算法，不含 Python |
| 工程脚本 | `_tools/` | 环境安装、模型下载、数据导出、验证脚本 |
| 上游参考 | `_upstream/MusicBox/` | MusicBox 原始 `native/` 与文档快照，用于对比改动 |

> ⚠️ **仓库根不能上移也不能改名**：`electron-builder.yml` 的 `extraResources` 用 `../../analysis`、
> `../../_tools` 回溯到本仓库根，把 `MusicBox-dev/` 单独搬走会直接打包失败。

---

## 快速开始

### 0. 前置

| 依赖 | 说明 |
|---|---|
| Windows 10/11 x64 | 单平台，WASAPI 独占只对 Windows 有意义 |
| Node.js ≥ 22 | 主进程 + 渲染层 + 原生模块构建 |
| Rust（MSVC 工具链） | 构建 `NativeAudio.node`；需 `x86_64-pc-windows-msvc` |
| Python 3.13 | 分析层；建议独立 venv |
| ffmpeg（LGPL 构建） | 分析层解码用；**不随仓库分发**，见下 |

### 1. 分析层（Python）

```powershell
# 建虚拟环境（_tools 里的 sitecustomize 会给 Python 打沙箱补丁）
$env:PYTHONPATH = "E:\music-player\_tools"
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements-analysis.txt

# 取 ffmpeg（约 133 MB，超出 GitHub 单文件上限，需自行下载）
_tools\fetch-ffmpeg-lgpl.bat

# 下载 CLAP 模型（约 590 MB，走镜像）
$env:HF_ENDPOINT = "https://hf-mirror.com"
.venv\Scripts\python.exe -c "from huggingface_hub import snapshot_download; print(snapshot_download('laion/clap-htsat-unfused', cache_dir=r'E:\music-player\_models'))"

# 跑分析（增量写入 out/）
$env:HF_HUB_OFFLINE = "1"
.venv\Scripts\python.exe analysis\run_analysis.py --roots "<你的音乐目录>"

# 导出播放器 / 电台数据
.venv\Scripts\python.exe _tools\build_player_data.py
.venv\Scripts\python.exe _tools\export_radio_data.py --out out --target _upstream\MusicBox-dev\data\radio
```

### 2. 桌面应用

```powershell
cd _upstream\MusicBox-dev
npm install
npm run install:renderer
npm run install:rs
npm run dev
```

打包：`npm run build:win`（输出到 `_upstream/MusicBox-dev/dist-package/`）。

### 3. 浏览器端原型（可选）

跑完 `build_player_data.py` 后直接用浏览器打开 `player/index.html`，拖动"探索度"滑块即可感受
调度结果——这一步不依赖 Python 运行时。

---

## 数据流

```
本地曲库 ──decode──▶ 音频 ──▶ 低层特征(BPM/调性/响度)
                              └▶ CLAP embedding ──▶ 情绪/风格概率
                                        │
                     out/features.db + embeddings.npz + labels.jsonl
                                        │
                 ┌──────────────────────┴──────────────────────┐
       export_radio_data.py                              build_player_data.py
                 │                                             │
   data/radio/{radio.json,vectors.f32}            player/library.data.js
                 │                                             │
   SimilarityService（主进程）──▶ 电台模式        app.js（静态原型）
```

相似度 = embedding 余弦 + 情绪余弦 + BPM 接近度 + 调性兼容，加权后取 top-K，
再用 softmax 加权随机（`温度` 控制探索度）。1 万首规模下 numpy 暴力余弦 < 10 ms，不需要向量库。

---

## 不随仓库分发的文件

这些要么体积巨大、要么含**真实曲目信息**，均在 `.gitignore` 中显式排除：

| 路径 | 原因 | 复现方式 |
|---|---|---|
| `.venv/`、`_models/`、`_rust/`、`_tools/etmp/`、`release/`、`out/` | 体积（合计约 40 GB） | 见上文安装步骤 |
| `_tools/ffmpeg/ffmpeg.exe` | 133 MB，超 GitHub 单文件上限 | `_tools/fetch-ffmpeg-lgpl.bat` |
| `player/library.data.js` | 含本机曲目名与 embedding | `_tools/build_player_data.py` |
| `_upstream/MusicBox-dev/data/radio/*` | 含本机曲目路径与手工标注 | `_tools/export_radio_data.py` |

因此**克隆后直接运行会提示"电台数据尚未生成"**，这是预期行为，不是缺陷。

---

## 已知限制

- **单平台**：WASAPI 独占与系统媒体控制（SMTC）只在 Windows 上有意义，mac/Linux 未验证。
- **模型许可**：CLAP 权重需自行下载，商用前请核对模型卡条款；随包分发时会触发的
  GPL/LGPL 义务见安装目录内的 `THIRD-PARTY-NOTICES.txt`。
- **下载源**：第三方音源插件方案未实装。
- **无自动化测试**：当前靠验证脚本（`_tools/dev/`）与人工冒烟，见 `_upstream/MusicBox-dev/AGENTS.md`。
- `_upstream/MusicBox-dev/.github/workflows/` 里的 CI 配置在这个仓库**不会生效**（GitHub 只读仓库根的 `.github/`），保留仅为上游同步方便。

---

## Authorship

本项目由 **Cyclotrimethylenetrinitramine054** 提出需求并做出全部产品与技术决策；
代码实现、调试、文档起草与验证的绝大部分由 **DeepSeek V4.1 Flash 1017** 在
[opencode](https://opencode.ai) 与 DeepSeek Harness (DSH) agent 环境下完成，
人类作者逐项审阅、验收并对全部提交内容负责。

因此：

- 提交记录使用 `Assisted-by:` 标注 AI 协作、`Signed-off-by:` 由人类作者签署（DCO）。
- AI 生成部分在部分司法辖区的版权状态可能不被承认；下游使用前请自行评估，
  尤其是把它当作商业底座时。

---

## 合规与第三方许可

- 本仓库整体以 **MIT** 发布（见 [LICENSE](LICENSE)），同时保留上游 MusicBox 的版权声明。
- 二进制分发时需自行补齐：ffmpeg（LGPLv3）、soxr（LGPL-2.1 静态链接）、各 npm / crate / wheel 的
  许可全文。完整清单随安装包分发（`THIRD-PARTY-NOTICES.txt`）。
- 项目**不附带任何音频内容**；曲库由使用者自行提供。

## License

[MIT](LICENSE) © 2025-present Cyclotrimethylenetrinitramine054
Upstream: [MusicBox](https://github.com/asxez/MusicBox) © 2025-present asxez (MIT)
