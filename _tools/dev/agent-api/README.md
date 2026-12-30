# Agent / MCP 接口可复现测试（W5 → P0 / W-D）

仓库内可复现的 Agent API 测试，无需启动 HARMONIC GUI、不读写真实 `userData` / 曲库。
只被 `.gitignore` 的 `_tools/dev/*` 白名单保留，不进安装包。

当前契约（docs/35 P0 + P1 播放可靠性）：**26 个工具**（原 19 + 5 个 P0 播放队列/操作查询工具 +
2 个 P1 工具 `playback_cancel_pending` / `playback_wait_for_change`）、**双令牌 scope**（control 23 个工具 / admin 26 个工具）、
设置记录 **v2**、`clientRequestId` 幂等、`AgentAuditLogger` 审计（脱敏/轮转）、REST 26 条路由（含 5 条 P0 + 2 条 P1 新路由）。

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
| `test-settings-store.cjs` | `node22 _tools/dev/agent-api/test-settings-store.cjs` | `AgentSettingsStore` / `AgentDiscovery` / `AgentAuth`：v2 默认两枚不同令牌（base64url 43 字符）、持久化、端口校验、`rotateToken(scope)` 仅轮换目标令牌、非法 scope 抛 TypeError、v1→v2 迁移（旧 token 保留为 admin）、损坏/非法字段 `.bak` 回退、发现文件不含 token、双令牌 scope 判定、旧单令牌兼容 admin、`setTokens`/`setToken`、401/403、Host/Origin。隔离目录 `temp/agent-api-p0-wd/tmp-settings/` | 12/12 |
| `test-tool-registry-p0.cjs` | `node22 _tools/dev/agent-api/test-tool-registry-p0.cjs` | **核心契约（P0 + P1 新工具）**：26 工具/`list(scope)` 23/26/admin-only、`requiredScope` 内部字段与 schema（`clientRequestId` 仅写工具；`playback_wait_for_change` 只读且 schema 校验 `sinceRevision/timeoutMs`、`playback_cancel_pending` 为写工具）；幂等同键同参重放/并发只执行一次、同键异参 `IDEMPOTENCY_KEY_CONFLICT`、非法键、只读不缓存（含 wait_for_change 带 clientRequestId 重复仍执行两次）、cancel_pending 同键重放只执行一次、跨 scope 隔离、错误重放、TTL 24h；observer/beforeCall 钩子（只读跳过/异常隔离/审计 before+after 摘要）；`AgentAuditLogger` 脱敏（令牌键/路径 basename/截断/数组/深度）、`readRecent` 默认 20/夹 1..100/新在前/跳过损坏行、2MiB×3 轮转（小阈值测试 `.1/.2`、`maxBackups`）；设置 v2 迁移/轮换/损坏回退；`AgentAuth` 双令牌+旧单令牌兼容 | 272 断言 |
| `test-protocol.cjs` | `node22 _tools/dev/agent-api/test-protocol.cjs` | `AgentApiServer` / `McpHandler` / `RestRouter`（假 executor，26 个假工具）：端口冲突回退、close 断开在途连接；401/403/Origin/Host；`initialize` 版本协商 + session；admin `tools/list` 26 / control 23、MCP 响应仅 `{name,description,inputSchema,annotations}`（无 `requiredScope`）、会话不绑定 scope（admin 会话 + control 令牌 → 23）；control 调 admin-only → HTTP 200 + `isError:true` + `FORBIDDEN details{requiredScope,scope}` 且 handler 不执行；admin 全可用；旧单令牌 = admin、`tokens` 优先；`setTokens` 实时轮换；REST 26 条路由（含 `GET /player/wait`、`POST /player/cancel-pending`、查询类型转换、非法 wait 参数 400、方法/必填/405/404）、`CANCELLED` → 409、control→admin-only 403、`clientRequestId` 幂等/冲突（wait 只读不缓存、cancel_pending 写缓存）、1 MiB/415/400/413、TTL 滑动过期、通知 202、DELETE 204 | 16/16 |
| `test-controller.cjs` | `node22 _tools/dev/agent-api/test-controller.cjs` | `AgentApiController`（stub Electron + 真实控制器/ToolRegistry/AgentBridge/AgentAuditLogger）：4 个 IPC、26 工具注册（control 23）、EADDRINUSE 回退、v2 视图（`controlToken/adminToken/auditFile`，无旧 `token`）、发现文件、HTTP 23/26 与 403、system_info/坏令牌 401、`playlist_play` 入参校验；`queueMode replace/append/insertNext`、`operationId`、`persistExplore`、`missingTrackIds`、TIMEOUT 错误合并 operationId；幂等重放不重复调用桥、冲突不转发；`playback_play_track/insert_next/jump_to/remove_from_queue/get_operation` 桥命令与参数；`playback_get_state` 透传；**`playback_wait_for_change` 桥命令/默认与边界 timeoutMs/桥超时 = timeoutMs+5000/非法参数不发桥**；**`playback_cancel_pending` 桥命令与 clientRequestId 重放**；beforeCall `upcomingLimit:0` 摘要/`getStats` 总数/失败不阻塞；审计 before/result/FORBIDDEN/无令牌；`getAudit` 默认/夹取/新在前；`rotateToken(scope)` 即时失效并持久化；updateSettings 非法端口/停用/启用/改端口；stop/unregister 清理 | 25/25 |
| `test-radio-reorder-control.cjs` | `node22 _tools/dev/agent-api/test-radio-reorder-control.cjs` | `RadioReorderControl` 纯逻辑：start 递增 revision/epoch、完成后记录 lastOutcome；新代次使旧 epoch 失效且旧结果不覆盖 lastOutcome；`invalidate()` 立即失效并唤醒等待者为 `cancelled`；等待超时不取消重排；AbortSignal 预中止/等待中中止；等待期间新代次继续等最新任务；`timeoutMs=0` 不悬挂 | 7/7 |
| `test-renderer-playback.cjs` | `node22 _tools/dev/agent-api/test-renderer-playback.cjs` | 真实 `AgentCommandService`/`AgentWriteQueue`/`PlaybackRevisionTracker`/`RadioReorderControl`/`playbackStateMapper` + 假播放器/假桥集成：**A5** transport 淘汰未执行旧 transport、独立队列编辑/append 保留、正在执行不硬废弃；cancel_pending 立即取消两类待执行命令并返回数量+摘要、不中止正在执行、补 cancelled operation、空队列返回 0；playlist_play(radio) 等待中被 pause / 新 replace(非 radio) / 新 radio 取代 → 旧命令 `CANCELLED`、operation `cancelled`、`invalidateRadioReorders` 被调用、旧任务稍后完成不覆盖队列、默认行为不变；**A6** wait 立即命中/超时/忽略 position tick/暂停·播放·自动切歌·队列·模式唤醒/多等待者/连续调用不丢事件/参数校验 INVALID_ARGUMENT/stop 拒绝等待并清理订阅 | 11/11 |
| `test-library.cjs` | `node22 _tools/dev/agent-api/test-library.cjs` | `AgentLibraryService` 隔离测试：合成 fixture（`temp/agent-api-p0-wd/library-fixtures/`，每次重建）+ 真实 `SimilarityService`/标签覆盖、fake manager/controller：搜索/过滤/排序/分页、歌单、播放入参解析、add_tracks/add_folder/analysis、`getStats`、10k 曲库基准（<200ms 断言） | 261 断言 |
| `test-mcp-client.mjs` | `node22 _tools/dev/agent-api/test-mcp-client.mjs` | **真实标准 MCP 客户端**：renderer 自带 `@modelcontextprotocol/sdk` v1.32.2 的 `Client` + `StreamableHTTPClientTransport`（`requestInit.headers.Authorization`）；进程内临时 `AgentApiServer`（`127.0.0.1:0` + 随机双令牌 + 假工具）：admin `initialize`/session → `tools/list` 26（4 字段、无 requiredScope、写工具含 `clientRequestId`）→ `tools/call`（`system_info`、`playlist_play`、`playback_play_track`、`playback_wait_for_change`、`playback_cancel_pending` 等成功、业务错误、错参 isError）；control 独立连接 → `tools/list` 23 → admin-only 3 工具 `isError+FORBIDDEN` → 控制工具成功；错误令牌 401；两组 `terminateSession`/DELETE → 旧 session 404/-32001 | 10/10 |
| `test-dsh-client.mjs`（可选） | `ELECTRON_RUN_AS_NODE=1 "E:/DSH_D/DeepSeek Harness.exe" _tools/dev/agent-api/test-dsh-client.mjs` | **DSH 实际使用的客户端** `@modelcontextprotocol/client` v2.2.0（ASAR 内）：admin 与 control 各自 `versionNegotiation:{mode:"auto"}` 先发 `server/discover`（`MCP-Protocol-Version: 2026-07-28`）→ 本服务 400 → 自动回退 legacy（`initialize` 2025-11-25）；admin `tools/list` 26 + `tools/call`（成功/新工具/错参/业务错误，含 P1 新工具）；control `tools/list` 23 + admin-only FORBIDDEN + 控制工具（含 P1 新工具）；两组 DELETE；记录请求序列断言每个请求都带正确 admin/control Bearer 头 | 5/5 |

最近一次 `run-tests.cjs` 汇总：**10 passed / 0 failed / 0 skipped**（编译 + 9 个测试步骤，含真实 DSH 客户端；断言/用例合计 619）。
使用 `AGENT_API_SKIP_DSH=1` 跳过可选 DSH 验收时为 **9 passed / 0 failed / 1 skipped**（614 项）。

## 依赖与限制

- **编译依赖**：`_upstream/MusicBox-dev/node_modules/typescript`（不是仓库根 `node_modules`；根目录没有 TypeScript 时以 app 内为准）。`run-tests.cjs` 会先删再建 `temp/agent-api-p0-wd/build`；若主进程源码正在编辑导致编译失败，稍后重试。渲染端测试用同一份 TypeScript 通过 `_renderer-loader.cjs` 即时转译 `.ts`。
- **真实 MCP 客户端（1.32.2）**：需要 `_upstream/MusicBox-dev/src/renderer/node_modules/@modelcontextprotocol/sdk/dist/esm/client/{index,streamableHttp}.js`；缺失时 `test-mcp-client.mjs` exit 2，`run-tests.cjs` 记为失败（必需验收）。
- **DSH 客户端（2.2.0）**：不是纯 Node 可加载的模块，必须用 DSH 的 Electron 以 `ELECTRON_RUN_AS_NODE=1` 运行（脚本内会检查 `process.versions.electron`）。默认路径 `E:/DSH_D/DeepSeek Harness.exe` 与 `E:/DSH_D/resources/app.asar/dsh/node_modules/@modelcontextprotocol/client/dist/index.mjs`；环境不具备时 `run-tests.cjs` 自动 **SKIP**（不计失败），可用 `DSH_ELECTRON_EXE` / `DSH_MCP_CLIENT_ENTRY` 覆盖。注意 ASAR 路径在普通 Node 下不可读，是预期行为。
- **不覆盖**：不启动真实 Electron 窗口 / 渲染器 / 音频引擎，不验证真实音频播放、真实 `MusicBoxAPI` 与引擎/持久化/UI 的联调、设置页 DOM 交互或安装包内打包路径；协议与客户端验收使用假 executor，控制器测试用 stub Electron + 假渲染端回包，只验证主进程契约与桥命令/参数。A5/A6 的渲染端调度/等待/电台代次由 `test-renderer-playback.cjs` 与 `test-radio-reorder-control.cjs` 用假播放器/真实纯逻辑覆盖；`MusicBoxAPI` 内 `invalidateRadioReorders` / `performRadioReorder` 的代次接线由类型检查 + 构建 + 上述纯逻辑/集成测试间接覆盖，真实应用冒烟仍需人工或 E2E。
- **隔离与清理**：所有 fixture、构建产物、临时端口与日志都在 `temp/agent-api-p0-wd/`；测试不写 `%APPDATA%` / `MusicBoxData`。`test-settings-store` 与 `test-tool-registry-p0` 结束会删除自己的临时目录；`test-library` 每次重建 `library-fixtures/`；`test-controller` 保留 `tmp-controller/`（含审计日志）供排查；真实客户端测试在 `finally` 中 `terminateSession` + `client.close()` + `server.close()`，并断言 `server.isRunning === false`、日志不含任一令牌。
- **性能基准**：`test-library` 的 10k 曲库断言 `< 200ms` 受机器瞬时负载影响；实测约 3–5 ms/查询。
- **网络环境**：两个 MCP 客户端测试在脚本内临时清除 `HTTP(S)_PROXY/ALL_PROXY` 环境变量，避免本机代理拦截 `127.0.0.1`；`finally` 中恢复。
- **与真实客户端版本的差异**：`@modelcontextprotocol/sdk@1.32.2` 直接走 legacy；DSH 的 `@modelcontextprotocol/client@2.2.0` 先探测 2026-07-28 再回退。两者均已实测通过（admin 24 / control 21）。
- **已知实现边界（测试锁定，不改源码）**：`playback_insert_next` 的 track/tracks 二选一由 controller 校验（schema 不表达 XOR）；`playback_get_state` 的默认值语义（`upcomingLimit` 默认 3、`queueLimit` 默认 50/上限 500）落在 schema 与渲染端，测试覆盖 schema 范围与主进程透传；`AgentApiController.rotateToken` 同时接受 `'control'|'admin'` 与 `{scope}` 两种 IPC 形态；旧单令牌 `AgentAuth`/`AgentApiServer({token})` 仍按 admin 工作。

## 相关文件

- 实现：`_upstream/MusicBox-dev/src/main/agent/`、`src/renderer/src/features/automation/`
- 设计：`docs/33-Agent接口实现方案.md`、`docs/35-Agent接口后续改进清单.md`
- 使用说明：`docs/34-Agent接口使用说明.md`（P0 文档更新由 lead 统一处理，测试仅按 docs/35 与源码新契约核对）
- 历史 W5 临时报告仍保留在 `temp/agent-api-w5/`（旧 19 工具契约版本，不作为当前测试默认目录）
