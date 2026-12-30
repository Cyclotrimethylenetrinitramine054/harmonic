# Agent / MCP 接口可复现测试（W5 → P0 / W-D）

仓库内可复现的 Agent API 测试，无需启动 HARMONIC GUI、不读写真实 `userData` / 曲库。
只被 `.gitignore` 的 `_tools/dev/*` 白名单保留，不进安装包。

<<<<<<< HEAD
当前契约（docs/35 P0 + P1 已合入部分，2026-12-30）：**28 个工具**（原 19 + 5 个播放队列/操作查询工具 + 2 个长任务工具 `job_status`/`job_cancel`
+ 2 个播放可靠性工具 `playback_cancel_pending`/`playback_wait_for_change`）、**双令牌 scope**（control 25 个工具 / admin 28 个工具）、
设置记录 **v2**、`clientRequestId` 幂等、`AgentAuditLogger` 审计（脱敏/轮转）、REST 28 条路由（含 5 条 P0、2 条作业、2 条 wait/cancel-pending），
`library_add_tracks`/`library_add_folder`/`analysis_run` 内存 job（`wait`/`waitMs`）。
=======
当前契约（docs/35 P0 第一批，2026-12-30）：**24 个工具**（原 19 + 5 个播放队列/操作查询工具）、
**双令牌 scope**（control 21 个工具 / admin 24 个工具）、设置记录 **v2**、`clientRequestId` 幂等、
`AgentAuditLogger` 审计（脱敏/轮转）、REST 24 条路由（含 5 条新路由）。
**P1 安全与接入**：令牌轮换宽限（`rotateToken(scope, {graceSeconds})`，默认 0 即时失效，0..3600；
宽限响应头 `X-Agent-Token-Grace-Remaining-Seconds` / `X-Agent-Token-Grace-Expires-At`，设置视图 `tokenGrace`）、
设置页「复制 DSH 配置」YAML（`AgentApiClientConfig.ts`，字段与本机 `@deepseek-ai/dsh-mcp-client` 一致，使用 actualPort）。
>>>>>>> agent/p1-security

## 一键运行

```powershell
# 仓库根（E:\music-player）下执行；自动使用 _tools/node22 的 Node 22
& _tools\node22\node-v22.20.0-win-x64\node.exe _tools\dev\agent-api\run-tests.cjs
```

脚本会：

1. 用 `_upstream/MusicBox-dev/node_modules/typescript` 把主进程编译到 `temp/agent-api-p0-wd/build`（每次先清空该目录）；
2. 依次运行下表的测试（子进程退出码逐个检查，最后汇总）；其中 `test-radio-reorder-control` / `test-renderer-playback`
   通过 `_renderer-loader.cjs`（app 自带 TypeScript 即时转译 + 依赖 stub）在纯 Node 中直接加载渲染端真实模块，无需 Electron。
3. 任一必需步骤失败则整体 exit 1；不启动常驻进程，测试内临时端口/会话均在用例内关闭。

`run-tests.cjs` 本身也可以用其它 Node（≥ 20）启动，但会显式调用 Node 22 执行测试。
可选环境变量：`AGENT_API_SKIP_DSH=1`（跳过 DSH 客户端验收）、`DSH_ELECTRON_EXE`、`DSH_MCP_CLIENT_ENTRY`、`AGENT_API_WORK_DIR`、`AGENT_API_BUILD_DIR`（默认 `temp/agent-api-p0-wd`）。

## 测试清单

| 脚本 | 运行命令（需先编译） | 覆盖范围 | 最近结果 |
|---|---|---|---|
<<<<<<< HEAD
| `test-settings-store.cjs` | `node22 _tools/dev/agent-api/test-settings-store.cjs` | `AgentSettingsStore` / `AgentDiscovery` / `AgentAuth`：v2 默认两枚不同令牌（base64url 43 字符）、持久化、端口校验、`rotateToken(scope)` 仅轮换目标令牌、非法 scope 抛 TypeError、v1→v2 迁移（旧 token 保留为 admin）、损坏/非法字段 `.bak` 回退、发现文件不含 token、双令牌 scope 判定、旧单令牌兼容 admin、`setTokens`/`setToken`、401/403、Host/Origin。隔离目录 `temp/agent-api-p0-wd/tmp-settings/` | 12/12 |
| `test-tool-registry-p0.cjs` | `node22 _tools/dev/agent-api/test-tool-registry-p0.cjs` | **核心契约（P0 + P1 新工具）**：28 工具/`list(scope)` 25/28/admin-only、`requiredScope` 与 schema（写工具 `clientRequestId`；三入口 `wait`/`waitMs`；`playback_wait_for_change` 只读、`playback_cancel_pending` 写）；幂等同键同参重放/并发只执行一次、同键异参 `IDEMPOTENCY_KEY_CONFLICT`、只读不缓存（含 wait_for_change 带 clientRequestId 重复仍执行两次）、跨 scope 隔离、TTL 24h；observer/beforeCall 钩子；`AgentAuditLogger` 脱敏与轮转；设置 v2 迁移/轮换/损坏回退；`AgentAuth` 双令牌+旧单令牌兼容 | 断言随 28 工具调整 |
| `test-protocol.cjs` | `node22 _tools/dev/agent-api/test-protocol.cjs` | `AgentApiServer` / `McpHandler` / `RestRouter`（假 executor，28 个假工具）：端口冲突回退、close 断开在途连接；401/403/Origin/Host；`initialize` 版本协商 + session；admin `tools/list` 28 / control 25、MCP 响应仅标准字段；会话不绑定 scope；control 调 admin-only → `isError+FORBIDDEN` 且 handler 不执行；旧单令牌 = admin、`setTokens` 实时轮换；REST 28 条路由（5 条 P0 + 2 条 `jobs/status`/`jobs/cancel` + `PUT` 无 → 405；`POST /player/cancel-pending`、`GET /player/wait` 参数校验）、`CANCELLED` → 409、`clientRequestId` 幂等/冲突、1 MiB/415/400/413、TTL 滑动过期、通知 202、DELETE 204 | 16/16 |
| `test-controller.cjs` | `node22 _tools/dev/agent-api/test-controller.cjs` | `AgentApiController`（stub Electron + 真实控制器/ToolRegistry/AgentBridge/AgentAuditLogger）：IPC、28 工具注册（control 25）、EADDRINUSE 回退、v2 视图、发现文件、HTTP 25/28 与 403、system_info/坏令牌 401、job 路由、`playlist_play` 入参校验/队列模式/operationId/TIMEOUT、幂等重放、`playback_*` 桥命令、`playback_wait_for_change` 桥命令与超时=wait+5000、`playback_cancel_pending` 桥命令、beforeCall 摘要、审计、`getAudit`、`rotateToken`、updateSettings、stop/unregister | 25/25 |
| `test-radio-reorder-control.cjs` | `node22 _tools/dev/agent-api/test-radio-reorder-control.cjs` | `RadioReorderControl` 纯逻辑：start 递增 revision/epoch、完成后记录 lastOutcome；新代次令旧 epoch 失效且旧结果不覆盖；`invalidate()` 立即失效并唤醒等待者为 `cancelled`；等待超时不取消重排；AbortSignal 预中止/等待中中止；等待期间新代次继续等最新任务；`timeoutMs=0` 不悬挂 | 7/7 |
| `test-renderer-playback.cjs` | `node22 _tools/dev/agent-api/test-renderer-playback.cjs` | 真实 `AgentCommandService`/`AgentWriteQueue`/`PlaybackRevisionTracker`/`RadioReorderControl`/`playbackStateMapper` + 假播放器/假桥集成：**A5** transport 淘汰未执行旧 transport、独立队列编辑/append 保留、正在执行不硬废弃；cancel_pending 取消两类待执行命令并返回数量+摘要、不中止正在执行、补 cancelled operation；playlist_play(radio) 等待中被 pause / 新 replace / 新 radio 取代 → `CANCELLED`/`cancelled`、旧任务不覆盖队列；**A6** wait 立即命中/超时/忽略 position tick/暂停·播放·自动切歌·队列·模式唤醒/多等待者/连续调用不丢事件/参数校验/stop 拒绝等待并清理订阅 | 11/11 |
| `test-library.cjs` | `node22 _tools/dev/agent-api/test-library.cjs` | `AgentLibraryService` 隔离测试：合成 fixture（`temp/agent-api-p0-wd/library-fixtures/`，每次重建）+ 真实 `SimilarityService`/标签覆盖、fake manager/controller：搜索/过滤/排序/分页、歌单、播放入参解析、add_tracks/add_folder/analysis、`getStats`、10k 曲库基准 | 261 断言 |
| `test-jobs.cjs` | `node22 _tools/dev/agent-api/test-jobs.cjs` | **P1 C1 长任务作业化**：`AgentJobService` 生命周期（queued/running/canceling/completed/failed/canceled）、取消（queued 直接取消/运行中协作停止/终态 no-op/幂等）、TTL 过期、上限淘汰与 BUSY；工具/schema/scope/REST 路由；三入口工具默认同步兼容 + `jobId`、`wait:false` 快速返回、`waitMs` 超时返回运行中快照、进度计数、取消语义、失败状态、`clientRequestId` 幂等；`analysis_run` 默认立即返回/`wait:false`/`waitMs`/未启动/error 阶段/取消/轮询停止；真实 `LibraryController.scanDirectoryWithProgress` 阶段进度、增量入库保存、协作取消与旧 IPC `scanDirectory` 兼容 | 163 断言 |
| `test-mcp-client.mjs` | `node22 _tools/dev/agent-api/test-mcp-client.mjs` | **真实标准 MCP 客户端**：renderer 自带 `@modelcontextprotocol/sdk` v1.32.2 的 `Client` + `StreamableHTTPClientTransport`；进程内临时 `AgentApiServer`：admin `tools/list` 28 → `tools/call`；control 独立连接 → `tools/list` 25 → admin-only 3 工具 `isError+FORBIDDEN` → 控制工具成功（含 `job_status`、`playback_wait_for_change`、`playback_cancel_pending`）；错误令牌 401；两组 `terminateSession`/DELETE | 10/10 |
| `test-dsh-client.mjs`（可选） | `ELECTRON_RUN_AS_NODE=1 "E:/DSH_D/DeepSeek Harness.exe" _tools/dev/agent-api/test-dsh-client.mjs` | **DSH 实际使用的客户端** `@modelcontextprotocol/client` v2.2.0：先 `server/discover` 探测 → 400 → 自动回退 legacy；admin `tools/list` 28 + `tools/call`；control `tools/list` 25 + admin-only FORBIDDEN + 控制工具（含新工具）；两组 DELETE；断言每个请求带正确 Bearer 头 | 5/5 |

最近一次 `run-tests.cjs` 汇总（合并 C1 + A5/A6 后，见下方合并日志）：**10 passed / 0 failed / 1 skipped**（编译 + 9 个测试步骤；跳过可选 DSH 验收）。后续合并 B1–B4、D3/E1/E2 时由 lead 统一更新工具数与断言。
=======
| `test-settings-store.cjs` | `node22 _tools/dev/agent-api/test-settings-store.cjs` | `AgentSettingsStore` / `AgentDiscovery` / `AgentAuth`：v2 默认两枚不同令牌（base64url 43 字符）、持久化、端口校验、`rotateToken(scope)` 仅轮换目标令牌、非法 scope 抛 TypeError、**轮换宽限**（`{graceSeconds}`/数字形式、持久化旧令牌与到期时间、到期自动清理、0 清除、非法值拒绝、v2 无 grace 兼容、非法 grace 回退）、v1→v2 迁移（旧 token 保留为 admin）、损坏/非法字段 `.bak` 回退、发现文件不含 token、双令牌 scope 判定、旧单令牌兼容 admin、`setTokens`/`setToken`、401/403、Host/Origin、**宽限期旧令牌认证/响应头/到期 401**。隔离目录 `temp/agent-api-p0-wd/tmp-settings/` | 16/16 |
| `test-tool-registry-p0.cjs` | `node22 _tools/dev/agent-api/test-tool-registry-p0.cjs` | **P0 核心契约（吸收 lead 83 断言 + W-B auth-scope + 边界）**：24 工具/`list(scope)` 21/24/admin-only、`requiredScope` 内部字段与 schema（`clientRequestId` 仅写工具）；幂等同键同参重放/并发只执行一次、同键异参 `IDEMPOTENCY_KEY_CONFLICT`、非法键、只读不缓存、跨 scope 隔离、错误重放、TTL 24h；observer/beforeCall 钩子（只读跳过/异常隔离/审计 before+after 摘要）；`AgentAuditLogger` 脱敏（令牌键/路径 basename/截断/数组/深度）、`readRecent` 默认 20/夹 1..100/新在前/跳过损坏行、2MiB×3 轮转（小阈值测试 `.1/.2`、`maxBackups`）；设置 v2 迁移/轮换/损坏回退/**宽限**；`AgentAuth` 双令牌+旧单令牌兼容/**宽限** | 267 断言 |
| `test-protocol.cjs` | `node22 _tools/dev/agent-api/test-protocol.cjs` | `AgentApiServer` / `McpHandler` / `RestRouter`（假 executor，24 个假工具）：端口冲突回退、close 断开在途连接；401/403/Origin/Host；**宽限旧令牌响应头（REST/MCP）与到期 401、`setTokens` 宽限生效/清除**；`initialize` 版本协商 + session；admin `tools/list` 24 / control 21、MCP 响应仅 `{name,description,inputSchema,annotations}`（无 `requiredScope`）、会话不绑定 scope（admin 会话 + control 令牌 → 21）；control 调 admin-only → HTTP 200 + `isError:true` + `FORBIDDEN details{requiredScope,scope}` 且 handler 不执行；admin 全可用；旧单令牌 = admin、`tokens` 优先；`setTokens` 实时轮换；REST 24 条路由（含 5 条新路由、查询类型转换、方法/必填/405/404）、control→admin-only 403、`clientRequestId` 幂等/冲突、1 MiB/415/400/413、TTL 滑动过期、通知 202、DELETE 204 | 17/17 |
| `test-controller.cjs` | `node22 _tools/dev/agent-api/test-controller.cjs` | `AgentApiController`（stub Electron + 真实控制器/ToolRegistry/AgentBridge/AgentAuditLogger）：4 个 IPC、24 工具注册、EADDRINUSE 回退、v2 视图（`controlToken/adminToken/auditFile/tokenGrace`，无旧 `token`）、发现文件（与 actualPort/mcpUrl/restBase 一致，可按发现文件端口访问）、HTTP 21/24 与 403、system_info/坏令牌 401、`playlist_play` 入参校验；`queueMode replace/append/insertNext`、`operationId`、`persistExplore`、`missingTrackIds`、TIMEOUT 错误合并 operationId；幂等重放不重复调用桥、冲突不转发；`playback_play_track/insert_next/jump_to/remove_from_queue/get_operation` 桥命令与参数；`playback_get_state` 透传；beforeCall `upcomingLimit:0` 摘要/`getStats` 总数/失败不阻塞；审计 before/result/FORBIDDEN/无令牌；`getAudit` 默认/夹取/新在前；`rotateToken(scope)` 即时失效并持久化、**宽限轮换（旧令牌带响应头可用、到期 401、view 状态、审计/发现不泄漏旧令牌、非法 grace 拒绝）**；updateSettings 非法端口/停用/启用/改端口；stop/unregister 清理 | 23/23 |
| `test-client-config.cjs` | `node22 _tools/dev/agent-api/test-client-config.cjs` | **E1/E2 客户端配置片段**：转译加载渲染端 `AgentApiClientConfig.ts`；MCP 配置 JSON 与 DSH YAML（`@deepseek-ai/dsh-mcp-client`、`serverName: harmonic`、`transport: streamable-http`、`url` 用 actualPort、`headers.Authorization`、`toolCallTimeoutMs: 60000`、`failOnStartupError: false`、防提交提示、control/admin 令牌隔离） | 3/3 |
| `test-library.cjs` | `node22 _tools/dev/agent-api/test-library.cjs` | `AgentLibraryService` 隔离测试：合成 fixture（`temp/agent-api-p0-wd/library-fixtures/`，每次重建）+ 真实 `SimilarityService`/标签覆盖、fake manager/controller：搜索/过滤/排序/分页、歌单、播放入参解析、add_tracks/add_folder/analysis、`getStats`、10k 曲库基准（<200ms 断言） | 261 断言 |
| `test-mcp-client.mjs` | `node22 _tools/dev/agent-api/test-mcp-client.mjs` | **真实标准 MCP 客户端**：renderer 自带 `@modelcontextprotocol/sdk` v1.32.2 的 `Client` + `StreamableHTTPClientTransport`（`requestInit.headers.Authorization`）；进程内临时 `AgentApiServer`（`127.0.0.1:0` + 随机双令牌 + 假工具）：admin `initialize`/session → `tools/list` 24（4 字段、无 requiredScope、写工具含 `clientRequestId`）→ `tools/call`（`system_info`、`playlist_play`、`playback_play_track` 等成功、业务错误、错参 isError）；control 独立连接 → `tools/list` 21 → admin-only 3 工具 `isError+FORBIDDEN` → 控制工具成功；错误令牌 401；两组 `terminateSession`/DELETE → 旧 session 404/-32001 | 9/9 |
| `test-dsh-client.mjs`（可选） | `ELECTRON_RUN_AS_NODE=1 "E:/DSH_D/DeepSeek Harness.exe" _tools/dev/agent-api/test-dsh-client.mjs` | **DSH 实际使用的客户端** `@modelcontextprotocol/client` v2.2.0（ASAR 内）：admin 与 control 各自 `versionNegotiation:{mode:"auto"}` 先发 `server/discover`（`MCP-Protocol-Version: 2026-07-28`）→ 本服务 400 → 自动回退 legacy（`initialize` 2025-11-25）；admin `tools/list` 24 + `tools/call`（成功/新工具/错参/业务错误）；control `tools/list` 21 + admin-only FORBIDDEN + 控制工具；**E1 生成的 DSH YAML 解析后按 url/headers 真实连接并调用控制工具**；两组 DELETE；记录请求序列断言每个请求都带正确 admin/control Bearer 头 | 6/6 |

最近一次 `run-tests.cjs` 汇总：**9 passed / 0 failed / 0 skipped**（编译 + 8 个测试步骤；断言/用例合计 602）。
>>>>>>> agent/p1-security

## 依赖与限制

- **编译依赖**：`_upstream/MusicBox-dev/node_modules/typescript`（不是仓库根 `node_modules`；根目录没有 TypeScript 时以 app 内为准）。`run-tests.cjs` 会先删再建 `temp/agent-api-p0-wd/build`；若主进程源码正在编辑导致编译失败，稍后重试。渲染端测试用同一份 TypeScript 通过 `_renderer-loader.cjs` 即时转译 `.ts`。
- **真实 MCP 客户端（1.32.2）**：需要 `_upstream/MusicBox-dev/src/renderer/node_modules/@modelcontextprotocol/sdk/dist/esm/client/{index,streamableHttp}.js`；缺失时 `test-mcp-client.mjs` exit 2，`run-tests.cjs` 记为失败（必需验收）。
- **DSH 客户端（2.2.0）**：不是纯 Node 可加载的模块，必须用 DSH 的 Electron 以 `ELECTRON_RUN_AS_NODE=1` 运行（脚本内会检查 `process.versions.electron`）。默认路径 `E:/DSH_D/DeepSeek Harness.exe` 与 `E:/DSH_D/resources/app.asar/dsh/node_modules/@modelcontextprotocol/client/dist/index.mjs`；环境不具备时 `run-tests.cjs` 自动 **SKIP**（不计失败），可用 `DSH_ELECTRON_EXE` / `DSH_MCP_CLIENT_ENTRY` 覆盖。注意 ASAR 路径在普通 Node 下不可读，是预期行为。
- **不覆盖**：不启动真实 Electron 窗口 / 渲染器 / 音频引擎，不验证真实音频播放、真实 `MusicBoxAPI` 与引擎/持久化/UI 的联调、设置页 DOM 交互或安装包内打包路径；协议与客户端验收使用假 executor，控制器测试用 stub Electron + 假渲染端回包，只验证主进程契约与桥命令/参数。A5/A6 的渲染端调度/等待/电台代次由 `test-renderer-playback.cjs` 与 `test-radio-reorder-control.cjs` 用假播放器/真实纯逻辑覆盖；`MusicBoxAPI` 内 `invalidateRadioReorders` / `performRadioReorder` 的代次接线由类型检查 + 构建 + 上述纯逻辑/集成测试间接覆盖，真实应用冒烟仍需人工或 E2E。
- **隔离与清理**：所有 fixture、构建产物、临时端口与日志都在 `temp/agent-api-p0-wd/`；测试不写 `%APPDATA%` / `MusicBoxData`。`test-settings-store` 与 `test-tool-registry-p0` 结束会删除自己的临时目录；`test-library` 每次重建 `library-fixtures/`；`test-controller` 保留 `tmp-controller/`（含审计日志）供排查；真实客户端测试在 `finally` 中 `terminateSession` + `client.close()` + `server.close()`，并断言 `server.isRunning === false`、日志不含任一令牌。
- **性能基准**：`test-library` 的 10k 曲库断言 `< 200ms` 受机器瞬时负载影响；实测约 3–5 ms/查询。
- **网络环境**：两个 MCP 客户端测试在脚本内临时清除 `HTTP(S)_PROXY/ALL_PROXY` 环境变量，避免本机代理拦截 `127.0.0.1`；`finally` 中恢复。
- **与真实客户端版本的差异**：`@modelcontextprotocol/sdk@1.32.2` 直接走 legacy；DSH 的 `@modelcontextprotocol/client@2.2.0` 先探测 2026-07-28 再回退。两者均已实测通过（admin 28 / control 25）。
- **已知实现边界（测试锁定，不改源码）**：`playback_insert_next` 的 track/tracks 二选一由 controller 校验（schema 不表达 XOR）；`playback_get_state` 的默认值语义（`upcomingLimit` 默认 3、`queueLimit` 默认 50/上限 500）落在 schema 与渲染端，测试覆盖 schema 范围与主进程透传；`AgentApiController.rotateToken` 同时接受 `'control'|'admin'` 与 `{scope}` 两种 IPC 形态；旧单令牌 `AgentAuth`/`AgentApiServer({token})` 仍按 admin 工作。

## 相关文件

- 实现：`_upstream/MusicBox-dev/src/main/agent/`、`src/renderer/src/features/automation/`
- 设计：`docs/33-Agent接口实现方案.md`、`docs/35-Agent接口后续改进清单.md`
- 使用说明：`docs/34-Agent接口使用说明.md`（P0 文档更新由 lead 统一处理，测试仅按 docs/35 与源码新契约核对）
- 历史 W5 临时报告仍保留在 `temp/agent-api-w5/`（旧 19 工具契约版本，不作为当前测试默认目录）
