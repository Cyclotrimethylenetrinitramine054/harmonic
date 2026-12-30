# Agent / MCP 接口可复现测试（W5 → P0 / W-D）

仓库内可复现的 Agent API 测试，无需启动 HARMONIC GUI、不读写真实 `userData` / 曲库。
只被 `.gitignore` 的 `_tools/dev/*` 白名单保留，不进安装包。

当前契约（docs/35 P0 第一批，2026-12-30）：**24 个工具**（原 19 + 5 个播放队列/操作查询工具）、
**双令牌 scope**（control 21 个工具 / admin 24 个工具）、设置记录 **v2**、`clientRequestId` 幂等、
`AgentAuditLogger` 审计（脱敏/轮转）、REST 24 条路由（含 5 条新路由）。
**P1 安全与接入**：令牌轮换宽限（`rotateToken(scope, {graceSeconds})`，默认 0 即时失效，0..3600；
宽限响应头 `X-Agent-Token-Grace-Remaining-Seconds` / `X-Agent-Token-Grace-Expires-At`，设置视图 `tokenGrace`）、
设置页「复制 DSH 配置」YAML（`AgentApiClientConfig.ts`，字段与本机 `@deepseek-ai/dsh-mcp-client` 一致，使用 actualPort）。

## 一键运行

```powershell
# 仓库根（E:\music-player）下执行；自动使用 _tools/node22 的 Node 22
& _tools\node22\node-v22.20.0-win-x64\node.exe _tools\dev\agent-api\run-tests.cjs
```

脚本会：

1. 用 `_upstream/MusicBox-dev/node_modules/typescript` 把主进程编译到 `temp/agent-api-p0-wd/build`（每次先清空该目录）；
2. 依次运行下表的测试（子进程退出码逐个检查，最后汇总）；
3. 任一必需步骤失败则整体 exit 1；不启动常驻进程，测试内临时端口/会话均在用例内关闭。

`run-tests.cjs` 本身也可以用其它 Node（≥ 20）启动，但会显式调用 Node 22 执行测试。
可选环境变量：`AGENT_API_SKIP_DSH=1`（跳过 DSH 客户端验收）、`DSH_ELECTRON_EXE`、`DSH_MCP_CLIENT_ENTRY`、`AGENT_API_WORK_DIR`、`AGENT_API_BUILD_DIR`（默认 `temp/agent-api-p0-wd`）。

## 测试清单

| 脚本 | 运行命令（需先编译） | 覆盖范围 | 最近结果 |
|---|---|---|---|
| `test-settings-store.cjs` | `node22 _tools/dev/agent-api/test-settings-store.cjs` | `AgentSettingsStore` / `AgentDiscovery` / `AgentAuth`：v2 默认两枚不同令牌（base64url 43 字符）、持久化、端口校验、`rotateToken(scope)` 仅轮换目标令牌、非法 scope 抛 TypeError、**轮换宽限**（`{graceSeconds}`/数字形式、持久化旧令牌与到期时间、到期自动清理、0 清除、非法值拒绝、v2 无 grace 兼容、非法 grace 回退）、v1→v2 迁移（旧 token 保留为 admin）、损坏/非法字段 `.bak` 回退、发现文件不含 token、双令牌 scope 判定、旧单令牌兼容 admin、`setTokens`/`setToken`、401/403、Host/Origin、**宽限期旧令牌认证/响应头/到期 401**。隔离目录 `temp/agent-api-p0-wd/tmp-settings/` | 16/16 |
| `test-tool-registry-p0.cjs` | `node22 _tools/dev/agent-api/test-tool-registry-p0.cjs` | **P0 核心契约（吸收 lead 83 断言 + W-B auth-scope + 边界）**：24 工具/`list(scope)` 21/24/admin-only、`requiredScope` 内部字段与 schema（`clientRequestId` 仅写工具）；幂等同键同参重放/并发只执行一次、同键异参 `IDEMPOTENCY_KEY_CONFLICT`、非法键、只读不缓存、跨 scope 隔离、错误重放、TTL 24h；observer/beforeCall 钩子（只读跳过/异常隔离/审计 before+after 摘要）；`AgentAuditLogger` 脱敏（令牌键/路径 basename/截断/数组/深度）、`readRecent` 默认 20/夹 1..100/新在前/跳过损坏行、2MiB×3 轮转（小阈值测试 `.1/.2`、`maxBackups`）；设置 v2 迁移/轮换/损坏回退/**宽限**；`AgentAuth` 双令牌+旧单令牌兼容/**宽限** | 267 断言 |
| `test-protocol.cjs` | `node22 _tools/dev/agent-api/test-protocol.cjs` | `AgentApiServer` / `McpHandler` / `RestRouter`（假 executor，24 个假工具）：端口冲突回退、close 断开在途连接；401/403/Origin/Host；**宽限旧令牌响应头（REST/MCP）与到期 401、`setTokens` 宽限生效/清除**；`initialize` 版本协商 + session；admin `tools/list` 24 / control 21、MCP 响应仅 `{name,description,inputSchema,annotations}`（无 `requiredScope`）、会话不绑定 scope（admin 会话 + control 令牌 → 21）；control 调 admin-only → HTTP 200 + `isError:true` + `FORBIDDEN details{requiredScope,scope}` 且 handler 不执行；admin 全可用；旧单令牌 = admin、`tokens` 优先；`setTokens` 实时轮换；REST 24 条路由（含 5 条新路由、查询类型转换、方法/必填/405/404）、control→admin-only 403、`clientRequestId` 幂等/冲突、1 MiB/415/400/413、TTL 滑动过期、通知 202、DELETE 204 | 17/17 |
| `test-controller.cjs` | `node22 _tools/dev/agent-api/test-controller.cjs` | `AgentApiController`（stub Electron + 真实控制器/ToolRegistry/AgentBridge/AgentAuditLogger）：4 个 IPC、24 工具注册、EADDRINUSE 回退、v2 视图（`controlToken/adminToken/auditFile/tokenGrace`，无旧 `token`）、发现文件（与 actualPort/mcpUrl/restBase 一致，可按发现文件端口访问）、HTTP 21/24 与 403、system_info/坏令牌 401、`playlist_play` 入参校验；`queueMode replace/append/insertNext`、`operationId`、`persistExplore`、`missingTrackIds`、TIMEOUT 错误合并 operationId；幂等重放不重复调用桥、冲突不转发；`playback_play_track/insert_next/jump_to/remove_from_queue/get_operation` 桥命令与参数；`playback_get_state` 透传；beforeCall `upcomingLimit:0` 摘要/`getStats` 总数/失败不阻塞；审计 before/result/FORBIDDEN/无令牌；`getAudit` 默认/夹取/新在前；`rotateToken(scope)` 即时失效并持久化、**宽限轮换（旧令牌带响应头可用、到期 401、view 状态、审计/发现不泄漏旧令牌、非法 grace 拒绝）**；updateSettings 非法端口/停用/启用/改端口；stop/unregister 清理 | 23/23 |
| `test-client-config.cjs` | `node22 _tools/dev/agent-api/test-client-config.cjs` | **E1/E2 客户端配置片段**：转译加载渲染端 `AgentApiClientConfig.ts`；MCP 配置 JSON 与 DSH YAML（`@deepseek-ai/dsh-mcp-client`、`serverName: harmonic`、`transport: streamable-http`、`url` 用 actualPort、`headers.Authorization`、`toolCallTimeoutMs: 60000`、`failOnStartupError: false`、防提交提示、control/admin 令牌隔离） | 3/3 |
| `test-library.cjs` | `node22 _tools/dev/agent-api/test-library.cjs` | `AgentLibraryService` 隔离测试：合成 fixture（`temp/agent-api-p0-wd/library-fixtures/`，每次重建）+ 真实 `SimilarityService`/标签覆盖、fake manager/controller：搜索/过滤/排序/分页、歌单、播放入参解析、add_tracks/add_folder/analysis、`getStats`、10k 曲库基准（<200ms 断言） | 261 断言 |
| `test-mcp-client.mjs` | `node22 _tools/dev/agent-api/test-mcp-client.mjs` | **真实标准 MCP 客户端**：renderer 自带 `@modelcontextprotocol/sdk` v1.32.2 的 `Client` + `StreamableHTTPClientTransport`（`requestInit.headers.Authorization`）；进程内临时 `AgentApiServer`（`127.0.0.1:0` + 随机双令牌 + 假工具）：admin `initialize`/session → `tools/list` 24（4 字段、无 requiredScope、写工具含 `clientRequestId`）→ `tools/call`（`system_info`、`playlist_play`、`playback_play_track` 等成功、业务错误、错参 isError）；control 独立连接 → `tools/list` 21 → admin-only 3 工具 `isError+FORBIDDEN` → 控制工具成功；错误令牌 401；两组 `terminateSession`/DELETE → 旧 session 404/-32001 | 9/9 |
| `test-dsh-client.mjs`（可选） | `ELECTRON_RUN_AS_NODE=1 "E:/DSH_D/DeepSeek Harness.exe" _tools/dev/agent-api/test-dsh-client.mjs` | **DSH 实际使用的客户端** `@modelcontextprotocol/client` v2.2.0（ASAR 内）：admin 与 control 各自 `versionNegotiation:{mode:"auto"}` 先发 `server/discover`（`MCP-Protocol-Version: 2026-07-28`）→ 本服务 400 → 自动回退 legacy（`initialize` 2025-11-25）；admin `tools/list` 24 + `tools/call`（成功/新工具/错参/业务错误）；control `tools/list` 21 + admin-only FORBIDDEN + 控制工具；**E1 生成的 DSH YAML 解析后按 url/headers 真实连接并调用控制工具**；两组 DELETE；记录请求序列断言每个请求都带正确 admin/control Bearer 头 | 6/6 |

最近一次 `run-tests.cjs` 汇总：**9 passed / 0 failed / 0 skipped**（编译 + 8 个测试步骤；断言/用例合计 602）。

## 依赖与限制

- **编译依赖**：`_upstream/MusicBox-dev/node_modules/typescript`（不是仓库根 `node_modules`；根目录没有 TypeScript 时以 app 内为准）。`run-tests.cjs` 会先删再建 `temp/agent-api-p0-wd/build`；若主进程源码正在编辑导致编译失败，稍后重试。
- **真实 MCP 客户端（1.32.2）**：需要 `_upstream/MusicBox-dev/src/renderer/node_modules/@modelcontextprotocol/sdk/dist/esm/client/{index,streamableHttp}.js`；缺失时 `test-mcp-client.mjs` exit 2，`run-tests.cjs` 记为失败（必需验收）。
- **DSH 客户端（2.2.0）**：不是纯 Node 可加载的模块，必须用 DSH 的 Electron 以 `ELECTRON_RUN_AS_NODE=1` 运行（脚本内会检查 `process.versions.electron`）。默认路径 `E:/DSH_D/DeepSeek Harness.exe` 与 `E:/DSH_D/resources/app.asar/dsh/node_modules/@modelcontextprotocol/client/dist/index.mjs`；环境不具备时 `run-tests.cjs` 自动 **SKIP**（不计失败），可用 `DSH_ELECTRON_EXE` / `DSH_MCP_CLIENT_ENTRY` 覆盖。注意 ASAR 路径在普通 Node 下不可读，是预期行为。
- **不覆盖**：不启动真实 Electron 窗口 / 渲染器 / 音频引擎，不验证真实播放、渲染端 `queueOperations` 的队列语义（`queueMode=append/insertNext`、`playback_play_track` 入队/跳转、`jumpTo`/`removeFromQueue` 的实际状态迁移、`upcoming` 预览计算）、设置页 DOM 交互或安装包内打包路径；协议与客户端验收使用假 executor，控制器测试用 stub Electron + 假渲染端回包，只验证主进程契约与桥命令/参数。渲染播放层由渲染端测试与手工验收覆盖。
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
