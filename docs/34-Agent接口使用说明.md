# Agent / MCP 接口使用说明

> 状态：**P0 改进**（A1–A4、D1、D2）与**第二批 P1**（A5、A6、B1–B4、C1、D3、E1、E2）均已实现（2026-12-30）。
> 功能：在 HARMONIC 内嵌本地 MCP（Streamable HTTP）+ REST API，供 agent / harness / 脚本调用。
> 默认随应用启动；只监听 `127.0.0.1`，所有请求需 Bearer 令牌（**控制令牌 / 管理令牌**两级权限）。

---

## 1. 打开与配置

1. 打开 HARMONIC → 设置 → **高级** → **Agent / MCP 接口**。
2. 默认已开启（显示「运行中 · 实际端口 X · 仅监听 127.0.0.1」），可在这里：
   - 关闭 / 开启服务（关闭后不监听端口，所有请求失败）
   - 修改端口（默认 `39821`，1024–65535）
   - 查看状态（运行中 + 实际端口 / 已停用 / 启动失败原因）
   - **控制令牌**与**管理令牌**分别查看、复制、轮换（各自独立）。轮换时可选择**宽限期**（立即失效（默认）/ 1 分钟 / 5 分钟 / 15 分钟 / 1 小时）：默认即时失效；选择宽限期后旧令牌在到期前仍可用，响应带 `X-Agent-Token-Grace-Remaining-Seconds` / `X-Agent-Token-Grace-Expires-At` 头提示剩余时间，到期后严格 401；设置页显示「宽限状态」行（新旧交替中/何时失效）
   - 复制 MCP 地址（`http://127.0.0.1:<实际端口>/mcp`）、REST 地址（`http://127.0.0.1:<实际端口>/api/v1`）、MCP 配置 JSON（**使用控制令牌**，不会把管理令牌写进常规 Agent 配置），以及**复制 DSH 配置**（YAML 片段，控制令牌 / 管理令牌两个按钮，含 `toolCallTimeoutMs: 60000` 与“含令牌勿提交公开配置/仓库”提示）
   - 查看**最近操作**（最近 10 条工具调用，新在前；可点「刷新」；显示审计文件路径）
3. 端口被占用时会自动回退到系统分配端口；状态行显示「运行中 · 配置端口 X 已被占用，已改用 Y · 仅监听 127.0.0.1」。**以设置页显示 / `agent-api-info.json` 的实际端口为准**（复制的地址、MCP JSON 与 DSH YAML 都按实际端口）。

### 令牌与权限（D1）

| 令牌 | 权限 | 可调用工具 |
|---|---|---|
| **控制令牌**（control） | 曲库/曲单/分析**查询** + **全部播放与队列控制** + 歌单/收藏写入 + 作业查询/取消 + 相似推荐/单曲详情 | 34 个（全部工具去掉 3 个管理工具） |
| **管理令牌**（admin） | 全部权限（额外允许添加曲目/目录、触发分析） | 37 个 |

- 管理专属工具只有 3 个：`library_add_tracks`、`library_add_folder`、`analysis_run`。
- MCP `tools/list` 按令牌过滤：控制令牌只看到 34 个工具，管理令牌看到 37 个（响应中的工具对象只含标准字段 `name/description/inputSchema/annotations`）。
- 用控制令牌直接调用管理专属工具：REST 返回 `403` + `FORBIDDEN`；MCP `tools/call` 返回 `isError:true` + `{"ok":false,"error":{"code":"FORBIDDEN",...}}`（HTTP 200），不会执行。
- 两枚令牌都可用 `Authorization: Bearer <令牌>`；所有请求（含 `/mcp`）都要带。
- 默认生成两枚不同的 32 字节随机 base64url 令牌（各 43 字符）。
  - **旧版迁移**：若存在 version 1 配置（单个 `token`），启动时自动迁移为 version 2：**旧令牌保留为管理令牌**（已有客户端继续可用全部旧能力），另外生成一枚新的控制令牌。迁移后请到设置页复制新的控制令牌给日常 Agent 使用。
- 每次请求校验 Host 必须为 `127.0.0.1:<实际端口>`；带 `Origin` 头的请求一律拒绝（不提供 CORS，不面向浏览器页面）。
- 发现文件 `<userData>/agent-api-info.json` 记录 pid、端口、mcpUrl、restBase，**不含任何令牌**。

### 文件位置

| 文件 | 内容 |
|---|---|
| `<userData>/agent-api-settings.json` | v2：`{version:2, enabled, port, tokens:{control, admin}, createdAt, updatedAt, grace?:{control?:{token,rotatedAt,expiresAt}, admin?:{...}}}`（v1 单 `token` 自动迁移；`grace` 仅宽限轮换后存在，到期在下次 `load()` 自动清理，文件权限 0600） |
| `<userData>/agent-api-info.json` | `{version:1, pid, host:"127.0.0.1", port, mcpUrl, restBase, startedAt}`（服务运行中才有；**不含任何令牌**；停止/停用即删；原子写 tmp+rename） |
| `<userData>/agent-audit.jsonl` | 操作审计（JSONL，每行一条；超过 2 MiB 轮转为 `.1`..`.3`，保留最近 3 个历史文件） |

- 开发版 userData：`%APPDATA%\harmonic\`（应用包名；旧版遗留位置 `%APPDATA%\musicbox\` 仅在便携版首次运行时一次性导入）
- 便携 / 打包版：`<HARMONIC.exe 目录>\MusicBoxData\userData\`

---

## 2. MCP 客户端接入

- 传输：**Streamable HTTP**（`POST /mcp`，JSON 响应；不使用 SSE 流）。
- 端点：`http://127.0.0.1:<实际端口>/mcp`
- 鉴权头：`Authorization: Bearer <令牌>`（日常 Agent 用**控制令牌**；需要让 Agent 管理曲库/触发分析时用**管理令牌**）
- 会话：`initialize` 响应头返回 `Mcp-Session-Id`（43 字符），后续请求需带回；会话 60 分钟滑动过期，`DELETE /mcp` 结束会话（204）；通知/客户端响应返回 202 空 body。会话不绑定权限，每次请求按当次携带的令牌判定 scope。
- 协议版本：支持 `2025-06-18` / `2025-11-25`；`initialize` 请求其它版本时协商为 `2025-11-25`；请求头 `MCP-Protocol-Version` 携带不支持的版本会返回 400。
- DSH 兼容性：当前 DSH 内置的 `@modelcontextprotocol/client` 2.2.0 会先以 `2026-07-28` 探测 `server/discover`，被本服务以 400 拒绝后自动回退 legacy，无需关闭版本协商（`_tools/dev/agent-api/test-dsh-client.mjs` 已实测 admin 37 / control 34）。
- `tools/call` 成功/业务失败格式与 v1 相同：`content[0].text` 为 `{ok:true,data}` 或 `{ok:false,error}`，失败时 `isError:true`。

通用配置片段（许多 MCP 客户端通用；日常 Agent 填控制令牌，管理用途才填管理令牌）：

```json
{
  "mcpServers": {
    "harmonic": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:39821/mcp",
      "headers": {
        "Authorization": "Bearer <从设置页复制的控制令牌>"
      }
    }
  }
}
```

DSH（`@deepseek-ai/dsh-mcp-client`）配置条目示例（放在你的 profile / bundle 配置里，按 DSH 实际配置方式使用）：

```yaml
- id: mcp-harmonic
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: harmonic
    transport: streamable-http
    url: http://127.0.0.1:39821/mcp
    headers:
      Authorization: 'Bearer <控制令牌>'
    toolCallTimeoutMs: 60000
    failOnStartupError: false
```

> 若要让 Agent 添加曲目/扫描目录/触发分析，需要把配置改成**管理令牌**（权限更大，建议仅在你明确需要管理曲库时使用）。
> 设置页的「复制 DSH 配置（控制令牌）/（管理令牌）」按钮会按**实际端口**生成与上面字段一致的 YAML（`toolCallTimeoutMs: 60000` 高于 `playback_wait_for_change` 的 25s 上限；更长任务用 `wait:false` + `job_status` 轮询或自行调大超时）。

接入成功后，工具名会在 MCP 工具列表里出现（DSH 中为 `mcp__harmonic__<工具名>`）。控制令牌 34 个、管理令牌 37 个，见 §4。

> 应用未启动、服务被关闭、端口错误或令牌错误时连接会失败；先确认设置页状态为「运行中」。
> 修改端口或轮换令牌后需要同步修改客户端配置里的 URL / Bearer 值。

---

## 3. REST 调用

基础地址：`http://127.0.0.1:<实际端口>/api/v1`。响应信封统一为：

- 成功：`{"ok": true, "data": ...}`
- 失败：`{"ok": false, "error": {"code": "...", "message": "...", "details"?: ...}}`

请求限制：请求体上限 1 MiB（超过返回 413）；带 body 的请求必须是 `Content-Type: application/json`（否则 415）；JSON 解析失败或 body 不是对象返回 400。这些响应在 REST 下的 `error.code` 均为 `INVALID_ARGUMENT`。

PowerShell 示例（令牌从设置页复制到环境变量；日常用控制令牌，写曲库用管理令牌）：

```powershell
$env:HARMONIC_TOKEN = '<控制令牌>'
$env:HARMONIC_ADMIN = '<管理令牌>'
$base = 'http://127.0.0.1:39821/api/v1'
$h = @{ Authorization = "Bearer $env:HARMONIC_TOKEN" }
$ha = @{ Authorization = "Bearer $env:HARMONIC_ADMIN" }

# 系统信息
Invoke-RestMethod -Uri "$base/system" -Headers $h

# 按风格 + BPM 查曲目
Invoke-RestMethod -Uri "$base/library/tracks?style=pop&bpmMin=90&bpmMax=130&limit=20" -Headers $h

# 查看歌单
Invoke-RestMethod -Uri "$base/library/playlists" -Headers $h

# 按歌单名播放（replace 默认；缺省 mode = sequence 顺序循环）
Invoke-RestMethod -Method Post -Uri "$base/player/playlist" -Headers $h -ContentType 'application/json' `
  -Body '{"playlist":"我的歌单"}'

# 直接传曲目列表 + 电台模式（explore 仅本次生效，不改设置页探索度）
Invoke-RestMethod -Method Post -Uri "$base/player/playlist" -Headers $h -ContentType 'application/json' `
  -Body '{"tracks":["D:\\Music\\a.flac","D:\\Music\\b.mp3"],"mode":"radio","explore":0.4}'

# 追加到队列末尾 / 插到当前曲之后（不打断播放、不开始播放）
Invoke-RestMethod -Method Post -Uri "$base/player/playlist" -Headers $h -ContentType 'application/json' `
  -Body '{"tracks":["D:\\Music\\c.flac"],"queueMode":"append"}'

# 下一首播放 / 直接播某首 / 跳到队列第 3 首 / 从队列移除第 2 项
Invoke-RestMethod -Method Post -Uri "$base/player/queue/insert-next" -Headers $h -ContentType 'application/json' -Body '{"track":"<fileId 或路径>"}'
Invoke-RestMethod -Method Post -Uri "$base/player/play-track" -Headers $h -ContentType 'application/json' -Body '{"track":"<fileId 或路径>"}'
Invoke-RestMethod -Method Post -Uri "$base/player/queue/jump" -Headers $h -ContentType 'application/json' -Body '{"target":2}'
Invoke-RestMethod -Method Post -Uri "$base/player/queue/remove" -Headers $h -ContentType 'application/json' -Body '{"target":1}'

# 幂等键：同一个 clientRequestId 的重试返回首次结果，不重复执行
Invoke-RestMethod -Method Post -Uri "$base/player/playlist" -Headers $h -ContentType 'application/json' `
  -Body '{"tracks":["D:\\Music\\a.flac"],"clientRequestId":"my-request-001"}'

# 暂停 / 播放 / 切歌 / 当前状态（含 upcoming 预览）
Invoke-RestMethod -Method Post -Uri "$base/player/pause" -Headers $h
Invoke-RestMethod -Method Post -Uri "$base/player/play" -Headers $h
Invoke-RestMethod -Method Post -Uri "$base/player/next" -Headers $h
Invoke-RestMethod -Uri "$base/player/state?includeQueue=true&queueLimit=20&upcomingLimit=5" -Headers $h

# 查询播放操作结果（playlist_play 返回的 operationId / TIMEOUT details 里也有）
Invoke-RestMethod -Uri "$base/player/operation?operationId=<operationId>" -Headers $h

# 等待播放状态变化（长轮询；timeoutMs 0..25000 默认 10000）/ 取消待执行写命令
Invoke-RestMethod -Uri "$base/player/wait?sinceRevision=12&timeoutMs=10000" -Headers $h
Invoke-RestMethod -Method Post -Uri "$base/player/cancel-pending" -Headers $h

# 相似推荐（与电台同一打分；explain=true 返回分量）/ 单曲详情（fileId、contentId、filePath 任一）
Invoke-RestMethod -Uri "$base/library/similar?seed=<fileId>&k=10&explain=true" -Headers $h
Invoke-RestMethod -Uri "$base/library/tracks/detail?fileId=<fileId>" -Headers $h

# 歌单写 / 收藏与最近播放
Invoke-RestMethod -Method Post -Uri "$base/library/playlists/create" -Headers $h -ContentType 'application/json' -Body '{"name":"通勤"}'
Invoke-RestMethod -Method Post -Uri "$base/library/playlists/add-tracks" -Headers $h -ContentType 'application/json' -Body '{"playlist":"通勤","tracks":["<fileId 或路径>"]}'
Invoke-RestMethod -Uri "$base/library/favorites?limit=20" -Headers $h
Invoke-RestMethod -Method Post -Uri "$base/library/favorites/set" -Headers $h -ContentType 'application/json' -Body '{"track":"<fileId/contentId/路径>","favorite":true}'
Invoke-RestMethod -Uri "$base/library/recent?limit=20" -Headers $h

# 长任务作业（wait:false 立即返回 jobId；也可用 waitMs 限时等待）/ 查询与取消
Invoke-RestMethod -Method Post -Uri "$base/library/folders" -Headers $ha -ContentType 'application/json' -Body '{"path":"D:\\Music\\new","wait":false}'
Invoke-RestMethod -Uri "$base/jobs/status?jobId=<jobId>" -Headers $h
Invoke-RestMethod -Method Post -Uri "$base/jobs/cancel" -Headers $h -ContentType 'application/json' -Body '{"jobId":"<jobId>"}'

# 管理操作（需管理令牌；控制令牌调用返回 403 FORBIDDEN）
Invoke-RestMethod -Method Post -Uri "$base/library/tracks" -Headers $ha -ContentType 'application/json' `
  -Body '{"paths":["D:\\Music\\new.mp3"],"analyze":false}'
```

> PowerShell 5.1 发送含中文的 JSON body 时请自行确保 UTF-8 编码（例如先转成 UTF-8 字节），或改用 `curl.exe`；PowerShell 7 默认 UTF-8。

curl 示例（Git Bash / WSL / cmd 下用 curl.exe）：

```bash
curl -H "Authorization: Bearer $HARMONIC_TOKEN" \
  "http://127.0.0.1:39821/api/v1/library/tracks?style=pop&bpmMin=90&bpmMax=130&limit=20"

curl -X POST -H "Authorization: Bearer $HARMONIC_TOKEN" -H "Content-Type: application/json" \
  -d '{"tracks":["D:\\Music\\a.flac","D:\\Music\\b.mp3"],"mode":"shuffle"}' \
  http://127.0.0.1:39821/api/v1/player/playlist

curl -X POST -H "Authorization: Bearer $HARMONIC_TOKEN" -H "Content-Type: application/json" \
  -d '{"track":"D:\\Music\\x.flac"}' \
  http://127.0.0.1:39821/api/v1/player/queue/insert-next
```

---

## 4. 工具（MCP）与 REST 路由对照

共 **37** 个工具（控制令牌可用 34 个；加粗的 3 个为管理专属）：

| MCP 工具 | REST | 说明 |
|---|---|---|
| `system_info` | `GET /system` | 版本、运行状态、端口、mcpUrl/restBase、曲库与电台摘要 |
| `library_get_folders` | `GET /library/folders` | 曲库根目录（功能 1） |
| `library_search_tracks` | `GET /library/tracks` | 标签/文本查找（功能 2） |
| `library_list_playlists` | `GET /library/playlists` | 列出歌单 |
| `library_get_playlist` | `GET /library/playlists/lookup?id=…` 或 `?name=…` | 歌单详情与曲目 |
| `library_similar_tracks` | `GET /library/similar?seed=…&k=…&explain=…` | 只读相似推荐（与 radio 同一打分；B4） |
| `library_get_track` | `GET /library/tracks/detail?fileId=…` / `?contentId=…` / `?filePath=…` | 单曲详情：元数据 + 标签来源 + 封面/歌词信息（B2） |
| `library_create_playlist` | `POST /library/playlists/create` | 新建歌单（B1） |
| `library_add_to_playlist` | `POST /library/playlists/add-tracks` | 向歌单添加曲目（B1） |
| `library_remove_from_playlist` | `POST /library/playlists/remove-tracks` | 从歌单移除曲目（B1） |
| `library_rename_playlist` | `POST /library/playlists/rename` | 重命名歌单（B1） |
| `library_get_favorites` | `GET /library/favorites?limit=…` | 收藏列表（渲染端 `favoriteTrackPaths`；B1） |
| `library_set_favorite` | `POST /library/favorites/set` | 设置/取消收藏（写；B1） |
| `library_get_recent` | `GET /library/recent?limit=…` | 最近播放（渲染端 `musicbox-play-history`；B1） |
| **`library_add_tracks`** | `POST /library/tracks` | 添加曲目文件（功能 5；管理） |
| **`library_add_folder`** | `POST /library/folders` | 扫描目录入库/登记（功能 5；管理） |
| `analysis_status` | `GET /analysis/status` | 分析状态摘要 |
| **`analysis_run`** | `POST /analysis/run` | 触发增量分析（管理） |
| `job_status` | `GET /jobs/status?jobId=…` | 查询内存作业状态/阶段/计数/结果（C1，只读） |
| `job_cancel` | `POST /jobs/cancel` | 请求取消作业（C1，写+幂等） |
| `playlist_play` | `POST /player/playlist` | 播放歌单/曲目列表（支持 replace/append/insertNext；功能 3、4） |
| `playback_get_state` | `GET /player/state` | 播放状态 + revision + upcoming 预览 + 可选队列 |
| `playback_play` | `POST /player/play` | 开始/继续播放（功能 6） |
| `playback_pause` | `POST /player/pause` | 暂停（功能 6） |
| `playback_toggle` | `POST /player/toggle` | 播放/暂停切换 |
| `playback_next` | `POST /player/next` | 下一首（功能 6） |
| `playback_previous` | `POST /player/previous` | 上一首（功能 6） |
| `playback_play_track` | `POST /player/play-track` | 播放指定曲目（默认不丢队列） |
| `playback_insert_next` | `POST /player/queue/insert-next` | 把曲目插到当前曲之后（下一首播放） |
| `playback_jump_to` | `POST /player/queue/jump` | 跳到队列中的某首并播放 |
| `playback_remove_from_queue` | `POST /player/queue/remove` | 从队列移除一首 |
| `playback_get_operation` | `GET /player/operation?operationId=…` | 查询 playlist_play 操作状态/结果（`status` 可为 `cancelled`） |
| `playback_cancel_pending` | `POST /player/cancel-pending` | 取消尚未执行的待处理写命令（A5，写+幂等） |
| `playback_wait_for_change` | `GET /player/wait?sinceRevision=…&timeoutMs=…` | 长轮询等待播放状态变化（A6，只读） |
| `playback_seek` | `POST /player/seek` `{position}` | 跳转秒数 |
| `playback_set_volume` | `POST /player/volume` `{volume}` | 音量 0..1 |
| `playback_set_mode` | `POST /player/mode` `{mode}` | 切模式（非 radio 不改队列；切到 radio 按当前队列重排） |

### 4.1 `playlist_play`（核心）

```json
{
  "playlist": "歌单名或歌单 id（也可传 {\"id\":\"...\"} 或 {\"name\":\"...\"}）",
  "tracks": ["fileId 或文件路径", "..."],
  "queueMode": "replace | append | insertNext",
  "mode": "sequence | shuffle | repeat-one | radio",
  "start": 0,
  "explore": 0.35,
  "persistExplore": false,
  "clientRequestId": "可选幂等键"
}
```

- `playlist` 与 `tracks` **二选一**（恰好提供一个）。
- **`queueMode`**（默认 `replace`）：
  - `replace`：替换当前队列并开始播放（v1 行为）。`mode`/`start`/`explore`/`persistExplore` 仅在此模式可用。
  - `append`：把曲目追加到队列末尾；**不打断当前播放**、不改变当前曲/索引/播放状态/模式；空队列时队列变为传入列表、`currentIndex=-1`、不播放。**不得同时传 `mode`/`start`/`explore`/`persistExplore`**（会报 `INVALID_ARGUMENT`）。
  - `insertNext`：把曲目插到当前曲之后（`currentIndex+1`；当前索引 -1 且队列非空时插到 0；空队列同 append）；不打断当前播放、不开始播放、不改模式。同样不得同时传 `mode`/`start`/`explore`/`persistExplore`。
- `mode` 仅在 `replace` 下生效，省略 = `sequence`（**顺序循环**：按顺序播放，末尾回到第一首）。
  - `shuffle`：随机；`repeat-one`：单曲循环；`radio`：相似电台（用传入歌单作为候选池重排）。
- `start` 仅在 `replace` 下生效，省略 = 0（第一首）；可传下标或曲目引用（`fileId` / `contentId` / 文件路径，须在解析后的队列里）。越界/找不到 → `INVALID_ARGUMENT` / `TRACK_NOT_FOUND`。
- `explore`（0..1）仅 `mode:"radio"` 生效；**默认是请求级**（只作用于本次初始电台重排，不改写设置页探索度/localStorage）；**`persistExplore:true`** 才会同时把该值写入应用电台探索度设置（与设置页滑杆同一项，后续续播沿用）。非 radio 模式传入被忽略。
- `tracks` 的每个元素先按 `fileId` 匹配、再按路径匹配（`/`→`\`、忽略大小写）；任何一个找不到会整次拒绝，不改变当前播放。
- **返回值**：
  - `replace` 非电台：`{state, queueMode:"replace", operationId}`；`replace` 电台：`{state, queueMode:"replace", operationId, radio, warnings?}`。
  - `append` / `insertNext`：`{state, queueMode, operationId}`。
  - 歌单输入有失效曲目时附 `missingTrackIds`。`radio = {applied, explore, poolCount, chainCount, reason?}`（`reason` 仅在未生效时出现）。
- **电台模式**：
  - 只对已分析曲目做相似度重排；未分析曲目没有标签，按原顺序补在队尾。
  - 队列只有 1 首（低于电台重排所需 2 首）或没有可用的分析数据时：仍以 radio 模式播放原顺序，`radio.applied=false`、`radio.reason` 给出原因，并在 `warnings` 数组里给出提示，不报错；歌单解析后没有任何可播放曲目时报 `QUEUE_EMPTY`。
  - 重排需等待（上限约 10 秒）；超时返回 `TIMEOUT`（此时播放已开始、模式已是 radio），**错误 `details` 带 `operationId` 与当前 `state`**；心跳重排在后台继续，可用 `playback_get_operation` 查看最终结果，不要立即重试同一次播放。

### 4.2 队列与操作工具（A1/A4）

- 曲目引用（`track`/`tracks`/`target` 字符串）：先 `fileId` 精确，再按路径归一化（`/`→`\`、忽略大小写）匹配；**主进程侧曲库解析同时接受 `contentId`**（`sha256:<64 hex>`，大小写/首尾空白容忍，见 §4.3）。`playback_jump_to`/`playback_remove_from_queue` 的字符串目标在当前队列中查找（`contentId` 先由主进程解析为曲库当前曲目的 filePath 再交给渲染端匹配），找不到报 `TRACK_NOT_FOUND`；下标必须是合法整数（越界 `INVALID_ARGUMENT`）。
- **`playback_play_track {track, queueMode?: "insertNext" | "replace"}`**：默认 `insertNext`：
  - 若该曲已在当前队列：跳到它的位置并开始播放，**队列不变**（其余队列保留）。
  - 若不在队列：插到当前曲之后（`currentIndex<0` 时插到 0），跳到它并播放；原有其余队列顺序保留。
  - `replace`：队列替换为只剩这一首并播放；播放模式保持不变。
  - 返回扩展后的 `PlaybackState`。电台模式下加载新当前曲仍会按既有逻辑在约 200ms 后异步按相似度重排（见 §6）。
- **`playback_insert_next {track? | tracks?}`**（二选一，恰好一个；`tracks` 1..200 项）：插到当前曲之后（空队列/无当前曲的处理同 §4.1 insertNext）；不开始播放、不改变当前曲/播放状态/模式。返回 `PlaybackState`。
- **`playback_jump_to {target}`**（0-based 队列下标或曲目引用）：跳到该曲并开始播放；队列顺序不变（电台模式下仍会触发既有异步重排）。返回 `PlaybackState`。
- **`playback_remove_from_queue {target}`**（0-based 下标或曲目引用）：
  - 删非当前项：只调整队列与索引（删除位置在当前之前则当前索引 -1），当前曲与播放状态不变（会清空播放历史，避免旧下标失效）。
  - 删当前项：若它是正在播放的曲目，停止并播/载入接替曲（队列还有曲时取原位置的新曲，即旧下一首；若是最后一首取新的最后一首）；原来在播放则继续播放，原来暂停则载入后保持暂停。若队列清空：停止播放、`current=null`、`currentIndex=-1`、`isPlaying=false`、队列空。
  - 返回 `PlaybackState`。删除会清空播放历史（append/insertNext 不清）。
- **`playback_get_operation {operationId}`**：返回 `playlist_play` 操作记录（见下）。不存在/过期/重启丢失 → `NOT_FOUND`（details `{operationId}`）。
  - 记录结构：`{operationId, method:"playlist_play", queueMode, status:"pending"|"completed"|"failed"|"cancelled", startedAt, finishedAt?, state?, radio?, warnings?, error?}`。
  - 记录在**渲染进程内存**中：最多 100 条；非 pending 记录约 2 小时后过期；应用/渲染进程重启即丢失。电台 `TIMEOUT` 时记录保持 `pending`，后台重排结束后更新为 `completed`/`failed`；被取消/取代时更新为 `cancelled`（`error.code="CANCELLED"`，`details.reason` 为 `superseded`/`cancelled`/`stopped`，取代时带 `supersededBy`）。
- **写命令取消与最新意图优先（A5）**：
  - 渲染端写命令分两类：**transport**（可相互淘汰）`play`/`pause`/`toggle`/`next`/`previous`/`setMode`/`playTrack`/`jumpTo`/`playlist_play(replace 或缺省)`；**independent**（保留、不淘汰别人也不被淘汰）`insertNext`/`removeFromQueue`/`seek`/`setVolume`/`playlist_play(append|insertNext)`。
  - 新的 transport 命令入队时：淘汰队列中尚未执行的旧 transport（返回 `CANCELLED`，`details.reason="superseded"`、`details.supersededBy`）；正在执行的命令不强行半途废弃（仅电台重排等待可被中止）。independent 命令按 FIFO 保留。
  - **`playback_cancel_pending {}`**（写，支持 `clientRequestId` 幂等）：不排队，立即取消当前**全部尚未执行的待处理写命令**（含 independent 任务），**不中止正在执行的命令**；返回 `{cancelledCount, cancelled:[摘要]}`（摘要含 `method/queueMode/mode/trackCount/startIndex/operationId/track/target/position/volume` 等），无待取消项返回 `{cancelledCount:0, cancelled:[]}`。
  - **电台代次**：每次电台重排开启新代次；被作废的旧重排/电台续接在 `await` 边界与写队列前检查代次，完成后也不会覆盖队列/`lastOutcome`。新的 transport 意图、`playlist_play`、队列编辑（insertNext/removeFromQueue/append）会作废旧电台重排与续接；`seek`/`setVolume` 不会。`playlist_play(radio)` 等待中被 pause 或新 `playlist_play` 取代时返回 `CANCELLED`；已完成的队列切换/播放不回滚，旧重排稍后算完也不会覆盖。
  - `CANCELLED` 错误映射 HTTP 409（MCP 为 `isError:true` + 信封 `error.code="CANCELLED"`）。
- **`playback_wait_for_change {sinceRevision, timeoutMs?}`**（只读；A6）：长轮询，等待单调递增的 `revision > sinceRevision` 或超时；`timeoutMs` 整数 `0..25000`，默认 `10000`，`0` 立即查当前 revision。返回 `{changed:true|false, revision, state}`：有变化立即返回 `changed:true`，超时返回 `changed:false`；`state` 与 `playback_get_state` 同款轻量摘要（不含 `queue`）。切歌/暂停/播放/自动切歌/队列/模式/音量/时长变化递增 revision 并唤醒所有等待者；**忽略 position tick**。等待在渲染端进行（一次桥往返），主进程桥超时 = `timeoutMs + 5000ms`；`stop`/桥不可用/超时时返回结构化错误（`RENDERER_UNAVAILABLE` `details.phase="wait-for-change"` 或 `TIMEOUT`），不悬挂。连续调用以 `sinceRevision` 比较不丢事件（变化在两次调用之间也能立即命中）。只读工具，`clientRequestId` 被忽略且不缓存。

### 4.3 稳定内容 ID 与统一引用解析（B3）

- `contentId` 是**内容哈希**：`sha256:<64 位小写十六进制>`（整个文件的原始字节 SHA-256），与 `fileId`（`md5(path+size+mtime)`）并存，**不改变 `fileId` 语义**。
- 出现位置：`library_search_tracks` 每项与 `library_get_playlist.tracks` / 各 `TrackSummary` 增加 `contentId: string | null`（已计算时非空）；`PlaybackTrack` 在有值时附带 `contentId`；`library_similar_tracks` 的 `seed`/`results` 也带 `contentId`；`library_get_track` 支持按 `contentId` 查询。歌单内部 `trackIds` 仍为 `fileId`（未迁移）。
- 计算时机：搜索/普通读取**绝不**触发哈希；启动、扫描、添加、元数据更新后在后台低并发（2）补齐并增量落盘；按 `contentId` 引用解析时惰性补算单曲；`library_similar_tracks` 对已分析 seed 会尝试补齐。`network://` 与不可读文件不产生 `contentId`；首次全库补齐可能持续较久并占用磁盘读带宽。
- **统一引用解析**：所有曲目引用（`tracks`、`playlist_play.start`、`playback_play_track`、`playback_insert_next`、`playback_jump_to`、`playback_remove_from_queue`、歌单 add/remove、`library_set_favorite`、`library_get_track`）同时接受 `fileId` / `contentId` / `filePath`；`contentId` 大小写不敏感、忽略首尾空白。旧 `fileId`/路径行为不变。
- 重扫/移动/重命名后同一文件（内容不变）的 `contentId` 不变并可重新关联；文件内容改变（含写元数据）会产生新 `contentId`，旧 `contentId` 不再指向该文件。同内容多副本时解析到“存在且最近加入”的条目。旧缓存无 `contentId` 仍按 `fileId`/`filePath` 正常使用。

### 4.4 `library_similar_tracks`（B4，只读）

参数：

| 参数 | 说明 |
|---|---|
| `seed` | 必填，曲目引用（fileId / contentId / filePath） |
| `k` | 返回条数 1..50，默认 10 |
| `pool` | 可选曲目引用数组（候选池；重复去重；缺省为全库；始终排除 seed）。任一引用无法解析 → `TRACK_NOT_FOUND`（`details:{field:"pool", unresolved}`） |
| `explain` | boolean，默认 false；为 true 时每条结果附 `breakdown` |

返回：`{seed:{fileId, contentId, filePath, fileName, title, artist, album, duration, analyzed}, results:[{fileId, contentId, filePath, fileName, title, artist, album, duration, score, tags, breakdown?}], reason?, hint?}`。

- 复用 `SimilarityService.similar/scoreAll`，**与 `mode:"radio"` 完全同源打分**（权重：emb 1.0 / style 0.1 / mood 0.35 / bpm 0.15 / key 0.05）；`tags` 为叠加 `labelOverrides` 后的 8 字段（未分析为 null）。
- `breakdown` 为加权贡献 `{emb, style, mood, bpm, key, total}`，`total === score`（float32）。
- 结果只保留当前曲库内曲目；不超过 `k`。未分析 seed → `results:[]` + `reason:"SEED_NOT_ANALYZED"` + `hint`；电台数据不可用 → `results:[]` + `reason:"RADIO_DATA_UNAVAILABLE"` + `hint`（均不抛错）。
- REST：`GET /api/v1/library/similar?seed=…&k=…&explain=…`（`pool` 用重复查询参数传数组）。

### 4.5 歌单写、收藏/最近播放与单曲详情（B1 / B2）

**歌单写（control，写工具均支持 `clientRequestId` 幂等）**：

| 工具 | 参数 | 返回 |
|---|---|---|
| `library_create_playlist` | `{name, description?}` | `{playlist}` |
| `library_add_to_playlist` | `{playlist, track}` 或 `{playlist, tracks:[…]}`（恰好一个） | `{playlist, added, skipped, changed}` |
| `library_remove_from_playlist` | `{playlist, track}` 或 `{playlist, tracks:[…]}`（恰好一个） | `{playlist, removed, skipped, changed}` |
| `library_rename_playlist` | `{playlist, newName}` | `{playlist, changed}` |

- 歌单引用 `playlist`：字符串（先按 id，再精确名，再唯一大小写不敏感名）或 `{id?|name?}`（恰好一个）；找不到 `PLAYLIST_NOT_FOUND`，歧义 `PLAYLIST_AMBIGUOUS`。
- `playlist` 摘要：`{id, name, description, trackCount, createdAt, updatedAt}`。
- 重名（trim 后精确、大小写敏感）→ `PLAYLIST_NAME_CONFLICT`（HTTP 409，`details` 含 name 与已有歌单 id）。新增/移除先整批解析全部引用（fileId/contentId/归一化路径）；任一未解析整次 `TRACK_NOT_FOUND {unresolved}`，不产生部分修改。重复添加 → 进 `skipped`（`reason:"already_in_playlist"`）；移除不在歌单的曲目 → 进 `skipped`（`reason:"not_in_playlist"`）；两者仍成功。rename 同名（含首尾空白）→ `changed:false` 无写盘。`changed:false` 的写操作不写盘、不广播。
- 写操作在服务内串行（FIFO）→ 保存缓存 → 经既有通道广播 `library:updated`（载荷为全部曲目），侧边栏歌单列表与可见的歌单详情页自动刷新。**删除歌单未提供**。

**收藏与最近播放（control；数据源保持在渲染端 localStorage，经桥读写）**：

- 数据源：收藏 = 渲染端 `localStorage['favoriteTrackPaths']`（filePath 数组；Player 红心按钮同源）；最近播放 = `musicbox-play-history`（`RecentTrack[]`，含 `playTime`）。曲库 `Track.favorite` 字段不是收藏来源。
- `library_get_favorites {limit?}` / `library_get_recent {limit?}`：`limit` 默认 20、最大 100；返回 `{total, limit, items}`。在库条目带曲库元数据 + `contentId` + `inLibrary:true`；不在曲库的条目仍返回基础信息（`fileId:null`、`contentId:null`、`inLibrary:false`，favorites 由路径推导 fileName/title，recent 保留历史基础字段与 `playTime`）。recent 的 `playTime` 非数字归 `null`。收藏按归一化 filePath 去重。
- `library_set_favorite {track, favorite}`（写，支持 `clientRequestId`）：`track` 先经统一解析器解析（无效 → `TRACK_NOT_FOUND`），以规范 filePath 写渲染端收藏并同步 Player 红心按钮（当前播放该曲时立即刷新）；返回 `{favorite, count, track}`（`track` 为 `TrackSummary`）。幂等去重。以上三个依赖渲染进程就绪：`RENDERER_UNAVAILABLE`/`RENDERER_NOT_READY`/`TIMEOUT` 按既有错误传播。

**`library_get_track`（只读）**：参数 `{fileId?, contentId?, filePath?}` 至少一个；查找顺序 `fileId → contentId → filePath`（同一引用也按该统一解析器顺序），无效引用 `TRACK_NOT_FOUND`。

```
{
  track: {fileId, filePath, fileName, title, artist, album, albumArtist, genre, year, track, disc,
          duration, bitrate, sampleRate, format, fileSize, lastModified, addedAt, hasCover},
  analyzed: boolean,
  tags: {style, mood, tempo, keyIndex, keyName, keyMode, valence, arousal} | null,
  tagSource: "manual" | "analyzed" | "none",
  tagSources: {style, mood, tempo, keyIndex, keyName, keyMode, valence, arousal},
  cover: {source, type, filePath, url, format, mimeType, size} | null,
  lyrics: {source, format: "lrc" | "ttml" | "plain", content, totalLength, truncated} | null
}
```

- 元数据字段来自主进程缓存（缺失按空串/0/null 输出）。有效标签：`SimilarityService.info()`（已叠加覆盖）打底，`LabelOverrideService` 的手动覆盖字段逐项优先并记录 `tagSources[field]="manual"`，其余为 `analyzed`/`none`；`tagSource` 取全字段中手动优先、否则分析、否则 `none`。只有手动覆盖、未分析的曲目同样返回 `tags`（manual 字段有值，其余 null），`analyzed:false`、`tagSource:"manual"`。
- 封面/歌词经桥 `library.getTrackAssets` 复用渲染端 `CoverLookupService.getCover()` 与 `LyricsLookupService.getLyrics()`（与播放器相同来源优先级：手动→内嵌/本地→网络）；渲染端分别 8s / 10s 超时，失败或超时返回 `null`，主进程桥超时 20s（`RENDERER_*`/`TIMEOUT` 仍向上传播）。**封面只回传元信息**（不含二进制；`url` 仅保留 `http(s)://`/`file://`，丢弃 `blob:`/`data:`/超长 URL，内嵌封面可能 `url:null`）。**歌词**正文最多返回 **4000 字符**，附 `totalLength`（原文长度）与 `truncated` 标志。无封面/无歌词返回 `null` 不报错。

### 4.6 长任务作业（C1）

- `library_add_tracks` / `library_add_folder` / `analysis_run`（管理）新增可选参数 `wait`（boolean，默认 `true`）与 `waitMs`（integer，`0..600000`；`wait:false` 时忽略）。
- **默认兼容**：不传 `wait`/`waitMs` 时行为与旧版一致——`add_tracks`/`add_folder` 同步等完成，返回旧字段 **+ `jobId`**；`analysis_run` 只等启动尝试完成即返回 `{started, status, jobId}`，分析继续在后台，用 `job_status` 查终态。`wait:true + waitMs` 在期限内完成同样返回旧字段 + `jobId`；到期未完成返回**运行中 job 快照**（不抛 `TIMEOUT`）；若等待期间被取消返回 `canceled` 快照。`analysis_run` 只有显式传 `waitMs` 才会等分析结束；`wait:false` 返回 `queued` 快照。
- `wait:false` 快照：`{jobId, tool, status:"queued", phase:"queued", progress:{processed:0,total:0,added:0,existing:0,failed:0}, startedAt, cancelRequested:false}`；大目录调用在约 1s 内返回 `jobId`。
- job 快照字段：`{jobId, tool, status, phase, progress, startedAt, finishedAt?, cancelRequested, cancelNote?, result?, error?}`；`status ∈ queued|running|canceling|completed|failed|canceled`；终态 `phase` 等于 `status`。`progress`：add 类用 `processed/total/added/existing/failed`；analysis 用 `total(=discovered)/discovered/pending/skipped`（`processed` 恒 0，现有分析状态无逐首完成计数）。`error = {code, message, details?}`；旧调用错误 `details` 追加 `jobId`。
- 阶段 `phase`：add_folder `preparing → discovering → scanning → registering → starting_analysis`；add_tracks `preparing → adding → starting_analysis`；analysis `starting → analyzing/exporting/preparing`。
- 分析 job 失败：`started:false` → job `failed`、`error.code:"ANALYSIS_NOT_STARTED"`（`details.reason` = `already_running|environment_not_ready|not_started`）、保留 `result:{started:false,status}`；分析阶段 error → `failed`、`ANALYSIS_FAILED`（message 脱敏）。
- **`job_status {jobId}`**（只读，control）：返回快照；不存在/过期 → `NOT_FOUND`（details `{jobId}`）。**`job_cancel {jobId}`**（写 + `clientRequestId` 幂等，control）：`queued` 立即 `canceled`；running 的 add 任务 → `canceling` + `cancelRequested:true` + `cancelNote:"已请求取消：当前批次结束后停止"`，在当前批次/文件边界停止后进入 `canceled`；已处理批次/文件保留并写盘。取消的 add_folder 不登记目录、不触发分析；取消的 add_tracks 不触发分析（`result` 含 `canceled:true` 且无 `analysis`）。running 的 analysis 任务 → `canceling` + `cancelNote:"已请求取消：分析流水线不支持中断，当前批次结束后停止"`，分析仍跑完后 job 转 `canceled`（若阶段 error 则 `failed`）。已 `canceled` 再取消幂等返回；`completed`/`failed` → no-op 返回原快照；`canceling` 重复取消保持 `canceling`。不存在/过期 → `NOT_FOUND`。
- **保留策略**：作业表仅主进程**内存**，应用重启丢失；默认最多 100 条（超限淘汰最旧终态，全为运行中 → `BUSY` 409）；终态保留 1 小时，运行中不因 TTL 清理。
- 底层：`LibraryController.scanDirectoryWithProgress` 在批次边界协作取消并每批增量入库（节流 2s + 结束/取消冲刷保存）；旧 `scanDirectory`（boolean 返回）与 `library:scanProgress`/`library:updated` 事件不变。

### 4.7 `library_search_tracks`

参数全部可选：

| 参数 | 说明 |
|---|---|
| `text` | 标题/艺术家/专辑/文件名的子串（不区分大小写） |
| `style` | 16 种风格之一（不区分大小写）：pop, rock, hip hop, electronic, jazz, classical, folk, metal, r&b, country, reggae, blues, punk, ambient, soundtrack, traditional Chinese music |
| `mood` | 16 种情绪之一：happy, sad, relaxed, aggressive, party, danceable, melancholic, romantic, epic, dark, dreamy, energetic, calm, tense, nostalgic, hopeful |
| `bpmMin` / `bpmMax` | BPM 范围（含边界，0–400） |
| `keyName` | C, C#, D, D#, E, F, F#, G, G#, A, A#, B |
| `keyMode` | major / minor |
| `valenceMin/Max`、`arousalMin/Max` | -1..1 |
| `analyzed` | true=已分析；false=未分析；省略=全部（一旦带标签类条件则默认只查已分析） |
| `sort` | title（默认）/ artist / bpm / valence / arousal / duration / addedAt |
| `order` | asc（默认）/ desc |
| `limit` | 1..200，默认 50 |
| `offset` | 默认 0 |

返回 `{total, offset, limit, items}`；每项含 `fileId, filePath, fileName, title, artist, album, duration, genre, year, analyzed, tags`。
`tags` 为 `{style, mood, tempo, keyIndex, keyName, keyMode, valence, arousal}` 或 `null`（未分析）；
**标签已叠加你手动改过的标签覆盖**。`analyzed:false` 只能与 `text` 组合，不能再带标签条件。

### 4.8 其它说明

- **系统信息**：`system_info` 返回 `{name, version, running, port, mcpUrl, restBase, stats?, statsError?}`；`stats` 为 `{totalTracks, analyzedTracks, radio}`，其中 `radio` 含 `ready`、`count` 及可选的 `model` / `generatedAt` / `error`。分析状态单独用 `analysis_status` 查询（`{running, phase, environment:{state}, progress?:{discovered,pending,skipped}, lastFinishedAt?, error?}`）。
- **添加曲目**（管理令牌；可选 `wait`/`waitMs` 与作业语义见 §4.6）：
  - `library_add_tracks {paths: string[], analyze?: boolean, wait?: boolean, waitMs?: number, clientRequestId?}`：只接受本机绝对路径、存在的音频文件
    （mp3 / wav / flac / ogg / m4a / aac / wma / ape，一次 1..500 个）；默认返回 `{added, existing, failed, outsideRegisteredFolders, analysis, jobId}`：
    `added` 为 `TrackSummary[]`，已在库里的路径进 `existing`（路径字符串数组），解析失败进 `failed`（`{path, error}[]`）。
  - `library_add_folder {path, register?: boolean, analyze?: boolean, wait?: boolean, waitMs?: number, clientRequestId?}`：递归扫描目录并入库；`register` 默认 `true`
    （登记为音乐库根目录，便于分析）；默认返回 `{folderPath, registered, addedCount, totalCountAfter, analysis, warnings?, jobId}`。
  - `wait:false`（或 `waitMs` 到期未完成）不返回上述字段，而是返回 §4.6 的 job 快照，用 `job_status` 轮询、`job_cancel` 取消。
  - `analyze` 默认 `true`：有新增且分析环境已就绪、当前未在分析时，自动启动一轮**增量分析**（不会自动安装环境）。
    结果里的 `analysis.started/reason` 说明是否触发（可能原因：`disabled`、`no_new_tracks`、`already_running`、
    `environment_not_ready`、`outside_registered_folders`）。
  - 分析流水线只扫描已登记的音乐库根目录；`library_add_tracks` 添加的目录外文件仍会出现在曲库，
    但在把所在目录登记为根目录之前不会被分析（按标签检索时显示为未分析）。`.wma/.ape` 可入库但当前分析层不支持。
- **曲库目录**：`library_get_folders` 返回 `{folders, missing, scannedDirectories, totalTracks, analyzedTracks}`：`folders` 每项 `{path, exists, trackCount}`、`missing` 每项 `{path, reason}`、`scannedDirectories` 为历史扫描目录。
- **歌单**：`library_list_playlists` 返回 `{playlists}`（每项 `{id, name, description, trackCount, createdAt, updatedAt}`）；`library_get_playlist` 接受 `{id}` 或 `{name}`（恰好一个），返回 `{playlist, tracks, missingTrackIds}`（`playlist` 为 `{id, name, description, createdAt, updatedAt}`，`tracks` 为 `TrackSummary[]`，含 `contentId`）。名字先精确、再忽略大小写；多个匹配报
  `PLAYLIST_AMBIGUOUS`；`trackIds` 中已失效的 id 放在 `missingTrackIds`。
- **播放状态（A2）**：`playback_get_state {includeQueue?, queueLimit?, upcomingLimit?} → PlaybackState`：
```
{
  isPlaying, current: TrackSummary|null, currentIndex, queueLength, position, duration, volume, mode,
  revision,                         // 本渲染进程会话内单调递增；仅在有意义的状态变化时 +1（position tick 不递增）
  upcoming: TrackSummary[],         // 接下来会播放的曲目预览（默认最多 3 条）
  upcomingCount,                    // = upcoming.length
  upcomingMode: "exact" | "unpredictable",
  queue?: TrackSummary[]            // 仅 includeQueue=true；最多 queueLimit 项（默认 50，范围 1..500；不再默认全量）
}
```
  - `includeQueue` 默认 false；`queueLimit` 默认 50，最大 500；`upcomingLimit` 默认 3，范围 0..20。
  - `upcoming`：`sequence` 按队列循环取（单曲队列重复当前曲）；`repeat-one` 当前有曲时只给 `[current]`；`radio` 取队列中当前曲之后的曲目（不环绕，续接未知）；`shuffle` 永远 `[]` 且 `upcomingMode:"unpredictable"`；空队列/无当前曲为 `[]`、`exact`。
  - `current`/队列条目 `TrackSummary` 为 `{fileId?, contentId?, filePath, fileName, title, artist, album, duration}`（`contentId` 仅已计算时出现于 `current`/队列/`PlaybackTrack`；搜索与歌单条目中为 `contentId: string|null` 固定字段）。
- **切换模式**：`playback_set_mode` 返回 `{state}`；切到 `radio` 时另附 `radio`（字段同 §4.1，已在电台模式时为 `applied:false, reason:"already-radio"`）并使用当前的全局探索度设置（不改 explore）。
- **分析**：`analysis_status` 见上；`analysis_run` 默认返回 `{started, status, jobId}`（`status` 为分析状态摘要；`wait`/`waitMs` 见 §4.6）。
- **写操作幂等（A4）**：所有非只读工具都接受可选 `clientRequestId`（1..128 字符），包括 playlist_play、playback_play/pause/toggle/next/previous/seek/set_volume/set_mode、playback_play_track/insert_next/jump_to/remove_from_queue、playback_cancel_pending、library_add_tracks/add_folder、analysis_run、job_cancel、library_set_favorite、library_create_playlist/library_add_to_playlist/library_remove_from_playlist/library_rename_playlist：
  - 同一 `(scope, tool, clientRequestId)` 且参数相同：在 **24 小时内**（主进程内存，应用重启清空）重复调用不会再次执行，直接返回首次结果（并发重复请求共享同一次执行）；审计条目带 `replayed:true`。
  - 同键但参数不同 → `INVALID_ARGUMENT`，`details.reason = "IDEMPOTENCY_KEY_CONFLICT"`。
  - 若需在失败/超时后重新尝试，请换一个新的 `clientRequestId`；电台 `TIMEOUT` 请优先用 `playback_get_operation` 查询原操作结果。
  - 只读工具（含 `job_status`、`playback_wait_for_change`、`library_get_track`/`favorites`/`recent`、`library_similar_tracks`）的 `clientRequestId` 会被忽略（不缓存、不参与幂等）。
  - 写工具的审计条目不进入新工具 `job_status`/`playback_wait_for_change`/`library_get_track`/`library_get_favorites`/`library_get_recent`/`library_similar_tracks`（只读）。
- **审计（D2）**：每次已知工具调用（含失败/权限拒绝/幂等重放）都会写入 `<userData>/agent-audit.jsonl` 一行，并在设置页「最近操作」显示最近 10 条（可刷新）。字段：`ts, tool, scope, readOnly, ok, errorCode?, durationMs, replayed?, args, before?, result?`。
  - `args`/`before`/`result` 是脱敏摘要：令牌/密钥类键会被移除，绝对路径只保留文件名，长文本截断；播放类写操作记录执行前后的状态摘要（当前曲/模式/队列长度等），添加类记录计数。成功时 `result` 为摘要，失败时用 `errorCode`。
  - 文件超过 2 MiB 轮转（保留 `.1`..`.3`）。
- **添加操作有副作用**：会改变曲库/播放队列；接口标注为非只读。

---

## 5. 错误码

| code | 含义 | 典型 HTTP |
|---|---|---|
| `INVALID_ARGUMENT` | 参数类型/取值不合法；请求体 JSON 解析失败/不是对象（400）、`Content-Type` 不是 `application/json`（415）、超过 1 MiB（413）；`clientRequestId` 同键异参时 `details.reason=IDEMPOTENCY_KEY_CONFLICT` | 400 / 413 / 415 |
| `TRACK_NOT_FOUND` | 曲目引用（fileId/contentId/路径）无法解析（`details.unresolved` 或 `{target}`；`library_get_track` 附给出的 `fileId/contentId/filePath`；`library_similar_tracks` 的 pool 无效时 `details:{field:"pool",unresolved}`）或 `start` 曲目不在解析后的队列 | 404 |
| `PLAYLIST_NOT_FOUND` | 找不到歌单 | 404 |
| `PLAYLIST_AMBIGUOUS` | 歌单名大小写不敏感匹配到多个（`details.candidates`） | 409 |
| `QUEUE_EMPTY` | 队列/传入列表为空，无法播放（或 `play` 时队列为空） | 409 |
| `CANCELLED` | 写命令在开始执行前被取消/被更新的播放意图取代；电台等待被中止。`details.reason` = `cancelled`（cancel_pending）\| `superseded`（带 `supersededBy`）\| `stopped`（渲染端停止，operation `status` 记 `failed`） | 409 |
| `PLAYLIST_NAME_CONFLICT` | 新建/重命名歌单与已有歌单重名（trim 后精确、大小写敏感；`details` 含 name 与已有歌单 id） | 409 |
| `BUSY` | 作业表已满且全部为运行中，无法创建新作业 | 409 |
| `FORBIDDEN` | 权限不足（控制令牌调用管理专属工具；`details:{requiredScope:"admin",scope:"control"}`）或 Origin/Host 校验失败 | 403（MCP `tools/call` 权限不足为 HTTP 200 + `isError:true` + 该 code；/mcp 鉴权失败为 JSON-RPC -32000） |
| `RENDERER_NOT_READY` | 播放界面尚未初始化完成（稍后重试） | 503 |
| `RENDERER_UNAVAILABLE` | 主窗口不可用/已销毁/正在重载 | 503 |
| `PLAYBACK_FAILED` | 播放器拒绝执行（引擎错误/锁占用/自动播放被拒等）；`details.step` 标识失败步骤 | 500 |
| `TIMEOUT` | 等待渲染进程/电台重排超时；电台超时 `details` 含 `operationId`、`phase`、`state`、`explore` | 504 |
| `METHOD_NOT_ALLOWED` | REST 路由存在但 HTTP 方法不对（响应带 `Allow` 头） | 405 |
| `NOT_FOUND` | 未知工具/路由，或 `playback_get_operation` 的 operationId 不存在/过期，或 `job_status`/`job_cancel` 的 jobId 不存在/过期（`details:{jobId}`） | 404 |
| `UNAUTHORIZED` | 缺少或错误的令牌（REST 响应 `error.code`；`/mcp` 为 JSON-RPC error -32000） | 401 |
| `INTERNAL` | 内部错误（细节只写主进程日志） | 500 |

> `/mcp` 的鉴权失败返回 HTTP 401/403 + JSON-RPC error（`error.code = -32000`），不使用上表的字符串错误码；`tools/call` 的业务失败由结果里的 `isError: true` 与 JSON 文本信封表达（见 §2、§4）。

---

## 6. 限制与注意

- **应用与播放界面必须就绪**：应用未运行、渲染器重载中或主窗口不可用时，播放类工具返回 503/504 错误；曲库查询类工具在主进程可独立工作。
- **仅本机**：只绑定 `127.0.0.1`，无法从局域网/外网访问；不要做端口转发暴露。
- **令牌保护的是本机误用/网页跨站调用**，不防同一用户下的其它本机进程读取 `agent-api-settings.json`。**管理令牌权限更高**，只交给明确需要管理曲库的客户端/配置；日常 Agent 用控制令牌。
- **队列操作与电台模式**：`jump`/`playTrack` 等在 radio 模式下加载新当前曲仍会触发既有 200ms 异步重排（队列随后按相似度重排）；`append`/`insertNext` 只是改队列，不触发重排。要精确控制队列顺序建议先在非 radio 模式操作。
- `remove_from_queue` 会清空播放历史（所有队列变更中只有 append/insertNext 保留历史）；删除当前曲的接替规则见 §4.2。
- `shuffle` 是每次 next 随机挑（不是预生成乱序表，`upcoming` 不可预测）；`repeat-one` 下手动 `next` 仍停在当前曲目、`upcoming` 只给 `[current]`——这些都是现有播放器语义。
- 电台模式对**已分析**曲目重排；未分析曲目无标签并补在队尾。网络曲目（`network://`）不参与分析/电台。
- 超大的歌单（数千~万首）做电台重排时沿用现有全量 `buildChain`，可能较慢甚至超过接口等待上限（此时用 `playback_get_operation` 查结果）。
- **操作记录/幂等表是内存态**：`playback_get_operation` 记录保存在渲染进程内存（约 2 小时过期、最多 100 条、重启丢失）；`clientRequestId` 幂等表保存在主进程内存（24 小时、重启丢失）。
- **作业表是内存态**：`job_status`/`job_cancel` 的作业保存在主进程内存，应用重启即丢失；最多 100 条、终态保留 1 小时。取消是协作式的：add 类在当前批次/文件边界停止，已入库/已写盘的批次不回滚；`analysis_run` 的取消不会中断当前分析流水线，等其自然结束后 job 才转 `canceled`。分析 job 的 `progress.processed` 恒 0（现有分析状态无逐首完成计数）。
- **`contentId` 后台补齐**：启动/扫描/添加/元数据更新后在后台以并发 2 读取缺失的本地音频并计算 SHA-256，超大曲库首次补齐可能持续较久并占用磁盘读带宽（不阻塞搜索）；元数据编辑/外部改动字节后旧 `contentId` 失效并按新内容重算。歌单 `trackIds` 仍基于 `fileId`。
- **渲染端依赖**：`library_get_favorites`/`library_get_recent`/`library_set_favorite`（localStorage 收藏与播放历史、Player 红心刷新）和 `library_get_track` 的封面/歌词（CoverLookupService/LyricsLookupService）需渲染进程就绪；后者可能因网络封面/歌词源较慢，渲染端查找上限 8s/10s、主进程桥等待上限 20s，超时或无结果返回 `null`。封面只给元信息，内嵌封面可能 `url:null`。
- **写命令取消/最新意图**：新的 transport 命令会淘汰尚未执行的旧 transport 并作废旧电台重排/续接；正在执行的非电台命令不中断，会先完成再执行新命令（`playback_cancel_pending` 也不中止正在执行的命令）。被取消的 `playlist_play` 可用 `playback_get_operation` 查到 `cancelled` 记录。
- **等待变化**：`playback_wait_for_change` 的 `timeoutMs` 上限 25000ms（主进程桥超时 = timeoutMs + 5000ms，上限 30s）；隐藏窗口的 `setTimeout` 可能受 Chromium 节流影响，此时以桥超时返回结构化错误兜底。
- **令牌宽限期**：宽限默认关闭（`graceSeconds=0`，旧令牌立即失效）；宽限期内旧令牌按原 scope 可用且响应带提示头，到期严格 401。旧令牌仅保存在权限 0600 的 `agent-api-settings.json` 的 `grace` 字段，不出现在日志、审计、发现文件或设置视图；到期记录在下次 `load()` 时清理。设置页的“剩余约 X 分钟”是渲染时刻的计算值，不逐秒刷新。
- **复制的配置含真实令牌**：MCP JSON 与 DSH YAML 复制片段都包含所选令牌（默认控制令牌），请勿提交到公开配置/仓库；复制片段使用**实际端口**（非配置端口）。
- API 的 `analyze` 与设置页渲染端的「添加新歌后自动分析」开关相互独立；API 默认 `analyze=true`，传 `false` 可关闭。
- 已知单实例限制：同一数据目录只允许一个 HARMONIC 实例（再次启动会聚焦已有窗口），避免端口与发现文件冲突。
- 版本 / 打包变更不属于接口行为；若设置页没有「Agent / MCP 接口」区块，说明当前安装包版本尚未包含本功能。

---

## 7. 快速验收清单

- [ ] 设置页可见「控制令牌」「管理令牌」两行（各 43 字符、互不相同、可分别复制/轮换）与「最近操作」列表；状态「运行中」并显示实际端口；「轮换宽限期」下拉与「宽限状态」行；「复制 DSH 配置（控制令牌）/（管理令牌）」按钮。
- [ ] 控制令牌 `GET /api/v1/system` 200；不带令牌 401；控制令牌 `POST /api/v1/library/tracks` → 403 `FORBIDDEN`；管理令牌同一请求可用。
- [ ] MCP：管理令牌 `tools/list` 37 个、控制令牌 34 个（无 `requiredScope` 字段）；控制令牌调用 `library_add_tracks` 得到 `isError:true` + `FORBIDDEN`。
- [ ] `library_get_folders`、`library_search_tracks` 返回正确；按 style/mood/bpm 过滤后未分析曲目被排除。
- [ ] `playlist_play` 传曲目列表不传 mode → 第一首开始，顺序循环；`upcoming` 默认给出 3 首预览；`queueLimit` 默认最多 50（上限 500）。
- [ ] `playlist_play` `queueMode:"append"` / `"insertNext"`：队列改变但不打断当前播放、不改当前曲；传 `mode`/`start`/`explore` 会报 `INVALID_ARGUMENT`。
- [ ] `playback_play_track`（已在队列/不在队列）、`playback_insert_next`、`playback_jump_to`、`playback_remove_from_queue`（非当前/当前/最后一首）后再查 `get_state`，队列、currentIndex、current 与实际播放一致。
- [ ] `playback_pause` / `playback_play` / `playback_next` / `playback_previous` 生效并返回最新状态（含 revision/upcoming）。
- [ ] `playlist_play` 传已有歌单名 + `mode:"radio"`：队列按相似度变化、链首为起始曲；返回 `radio.applied=true`；`explore` 默认不改设置页探索度，`persistExplore:true` 才持久化。
- [ ] 同一 `clientRequestId` 重复 `playlist_play` 不重启播放并返回相同 `operationId`；同键不同参数 → `INVALID_ARGUMENT`（`IDEMPOTENCY_KEY_CONFLICT`）。
- [ ] 调用 `playback_get_operation {operationId}` 返回 completed 记录与状态；未知 id → 404 `NOT_FOUND`。
- [ ] `library_add_tracks`/`library_add_folder` 按返回的 `added/existing/failed/analysis` 核对（测试用临时文件）；审计文件按预期出现/轮转。
- [ ] 设置页「最近操作」在任意调用后（点刷新或重进设置页）显示该调用与结果摘要；轮换管理令牌后旧管理令牌 401，控制令牌不受影响。
- [ ] `playback_cancel_pending` 取消未执行命令并返回 `{cancelledCount, cancelled}`；新 transport 意图淘汰旧 transport（`CANCELLED`/`superseded`）；`playlist_play(radio)` 后紧跟 `playback_pause` 最终暂停且旧重排不覆盖；`playback_get_operation` 能看到 `cancelled` 记录。
- [ ] `playback_wait_for_change`：无人操作到 `timeoutMs` 返回 `changed:false`；切歌/暂停/播完自动切歌后立即 `changed:true` + 新 `revision/state`；`sinceRevision` 连续调用不丢事件；未带 `sinceRevision` 或越界 `timeoutMs` → `INVALID_ARGUMENT`。
- [ ] `library_similar_tracks` 与同 seed 的 radio 链首/分数一致；`explain:true` 返回 `breakdown`（`total===score`）；未分析 seed 返回空 + `SEED_NOT_ANALYZED`；`k` 越界 → 400；pool 无效引用 → `TRACK_NOT_FOUND`；`pool` 可用重复查询参数。
- [ ] `library_get_track` 返回完整元数据、`tagSource`/`tagSources`（manual/analyzed/none）、`cover`/`lyrics`（歌词 >4000 字符截断且 `truncated:true`）；无封面/歌词为 `null`；`fileId`/`contentId`/`filePath` 均可查；无效 → `TRACK_NOT_FOUND`。
- [ ] 歌单写：`library_create_playlist` → `library_add_to_playlist` → `library_rename_playlist` → `library_remove_from_playlist` 返回摘要且 UI 歌单页同步刷新；重名 → 409 `PLAYLIST_NAME_CONFLICT`；重复添加/移除不存在项进 `skipped`；未解析引用整批 `TRACK_NOT_FOUND` 不产生部分修改。`library_get_favorites`/`library_get_recent` 返回 `{total, limit, items}`；`library_set_favorite` 同步 Player 红心并返回 `{favorite, count, track}`。
- [ ] `library_add_folder`/`library_add_tracks`/`analysis_run` 不传 `wait` 保持旧行为并返回 `jobId`；`wait:false` 约 1s 内返回 `queued` 快照；`job_status` 可见阶段/计数/结果；`job_cancel` 返回 `canceling`/`cancelNote` 或 `canceled`；已完成/不存在行为符合 §4.6。
- [ ] 轮换令牌选 5 分钟宽限：旧令牌在宽限期内仍可用且响应带 `X-Agent-Token-Grace-*` 头；到期后 401；设置页显示新旧交替；默认（立即失效）轮换旧令牌立即 401。
- [ ] 设置页复制的 DSH YAML 与 MCP JSON 使用实际端口；端口被占用回退后状态行提示“配置端口已被占用，已改用 X”，`agent-api-info.json` 的 `port/mcpUrl/restBase` 与实际监听一致且不含令牌；按复制的 DSH YAML 连接可调用控制工具。
- [ ] `library_search_tracks` 每项与歌单曲目含 `contentId`（未计算为 `null`）；文件移动/重扫后旧 `contentId` 仍能解析；文件内容改变后旧 `contentId` 不再解析到该文件；按 `contentId` 播放/队列操作与 `library_set_favorite` 可用。
- [ ] MCP 客户端（DSH 或通用客户端）`initialize → tools/list → tools/call` 成功（control 34 / admin 37）。
