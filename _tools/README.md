# _tools — 分析环境与工程脚本

本目录只放**脚本与许可证文本**；模型缓存、Node 运行时、ffmpeg 二进制等大件一律不入库
（规则见仓库根 `.gitignore`）。其中 `_tools/etmp/` 是本机调试草稿区（一次性探针、构建日志、
VM 验收副本，约 10 GB），**不随仓库分发**。

## 1. 本机沙箱补丁（必须）

DSH 的 shell 运行在受限令牌 + 工作区 ACL 沙箱里，Python 的 `tempfile.mkdtemp`
（内部 `os.mkdir(path, 0o700)`）会写出一个"自己都写不进去"的目录，导致 pip / ensurepip 全部失败。
修法：把 `_tools` 放进 `PYTHONPATH`，`sitecustomize.py` 会给每个 Python 进程自动打补丁。

```powershell
$env:PYTHONPATH = 'E:\music-player\_tools'   # 路径换成你的仓库根
```

## 2. 一次性安装

```powershell
# 1) 建 venv（必须带 PYTHONPATH，否则 ensurepip 会自锁失败）
E:\Python313\python.exe -m venv .venv
.venv\Scripts\python.exe -m ensurepip --upgrade --default-pip

# 2) 装依赖
.venv\Scripts\python.exe -m pip install -r _tools\requirements-p1.txt
```

## 3. 模型下载

HuggingFace 官方 CDN 在国内常不通，需走镜像：

```powershell
$env:HF_ENDPOINT = 'https://hf-mirror.com'
$env:HF_HUB_DISABLE_XET = '1'
.venv\Scripts\python.exe -c "from huggingface_hub import snapshot_download; print(snapshot_download('laion/clap-htsat-unfused', cache_dir=r'E:\music-player\_models'))"
```

之后运行分析时设 `HF_HUB_OFFLINE=1`，确保全程离线。

## 4. 目录约定

| 路径 | 内容 |
|---|---|
| `ffmpeg/ffmpeg.exe` | BtbN FFmpeg-Builds 的 win64 **LGPLv3** 静态构建（约 133 MB），来源与校验值见 `ffmpeg/README-SOURCE.txt`；超出 GitHub 单文件上限，需用 `_tools/fetch-ffmpeg-lgpl.bat` 自行获取 |
| `sandboxfix.py` | `os.mkdir` 权限位补丁 |
| `sitecustomize.py` | 通过 `PYTHONPATH` 自动生效的补丁入口 |
| `requirements-p1.txt` | Python 依赖 |
| `build_player_data.py` | 把 `out/` 导出成 `player/library.data.js` |
| `export_radio_data.py` | 导出 `data/radio/{radio.json,vectors.f32}` |
| `gen-third-party-notices.cjs` | 扫描 node_modules 生成 `THIRD-PARTY-NOTICES.txt`（随包分发的许可清单） |
| `refresh-notices.ps1` | 上面生成器的 PowerShell 包装，打包前跑一次 |
| `fetch-ffmpeg-lgpl.bat/.cjs` | 下载并校验随包用的 LGPLv3 ffmpeg |
| `verify_*.{py,cjs,mjs}` | 分析流水线 / 播放器 / 电台调度的验证脚本 |
| `dev/` | 开发期一次性探针（**不随安装包分发**，见 `dev/README.md`） |
| `.venv/` | Python 3.13 虚拟环境（约 1.2 GB，不入库） |
| `_models/` | HuggingFace 模型缓存（CLAP ≈ 590 MB，不入库） |
| `out/` | 分析产物（features.db / embeddings.npz / labels.jsonl / 图，不入库） |
