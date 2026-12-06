# data/radio — 相似电台的只读快照（不随仓库分发）

这个目录在构建产物里原本放着三份**由本机曲库生成**的文件：

| 文件 | 内容 | 生成方式 |
|---|---|---|
| `radio.json` | 曲目元数据 + 分析标签（BPM / 调性 / mood / style / valence / arousal） | `_tools/export_radio_data.py` |
| `vectors.f32` | 归一化后的 float32 矩阵：CLAP embedding + mood + style 三段拼接 | 同上 |
| `label-overrides.json` | 用户手工改过的标签覆盖（永不回写音频文件） | 应用运行时写入 |

它们含有真实曲目名与本地绝对路径，所以**本仓库不提交**（见仓库根 `.gitignore`）。
首次克隆后该目录为空，`RadioDataBootstrap` 会判定「随包快照缺失」并提示先跑分析流水线。

## 自行生成

```powershell
# 1) 分析曲库（增量，写入 out/）
.venv\Scripts\python.exe analysis\run_analysis.py --roots "<你的音乐目录>"

# 2) 导出快照
.venv\Scripts\python.exe _tools\export_radio_data.py --out out --target data\radio
```

`label-overrides.json` 不需要手工创建，首次在应用里改标签时会自动生成。
