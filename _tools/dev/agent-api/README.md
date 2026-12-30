# Agent / MCP 接口可复现测试（W5 → P0 / W-D）

仓库内可复现的 Agent API 测试，无需启动 HARMONIC GUI、不读写真实 `userData` / 曲库。
只被 `.gitignore` 的 `_tools/dev/*` 白名单保留，不进安装包。

当前契约（docs/35 P0 + P1 曲库写与记忆，2026-12-30）：**32 个工具**（P0 的 24 个 + 歌单写/收藏/最近/单曲详情 8 个）、
**双令牌 scope**（control 29 个工具 / admin 32 个工具）、设置记录 **v2**、`clientRequestId` 幂等、
`AgentAuditLogger` 审计（脱敏/轮转）、REST 32 条路由（含 P0 5 条 + P1 8 条新路由）。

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
| `test-settings-store.cjs` | `node22 _tools/dev/agent-api/test-settings-store.cjs` | `AgentSettingsStore` / `AgentDiscovery` / `AgentAuth`：v2 默认两枚不同令牌（base64url 43 字符）、持久化、端口校验、`rotateToken(scope)` 仅轮换目标令牌、非法 scope 抛 TypeError、v1→v2 迁移（旧 token 保留为 admin）、损坏/非法字段 `.bak` 回退、发现文件不含 token、双令牌 scope 判定、旧单令牌兼容 admin、`setTokens`/`setToken`、401/403、Host/Origin。隔离目录 `temp/agent-api-p0-wd/tmp-settings/` | 12/12 |
| `test-tool-registry-p0.cjs` | `node22 _tools/dev/agent-api/test-tool-registry-p0.cjs` | **P0+P1 核心契约**：32 工具/`list(scope)` 29/32/admin-only、`requiredScope` 内部字段与 schema（`clientRequestId` 仅写工具；P1 新工具全部 control）、幂等/TTL/审计/设置 v2/双令牌鉴权 | 270 断言 |
| `test-protocol.cjs` | `node22 _tools/dev/agent-api/test-protocol.cjs` | `AgentApiServer` / `McpHandler` / `RestRouter`（假 executor，32 个假工具）：32 工具与 32 条 REST 路由（含 P0 5 条 + P1 8 条新路由）、admin 32 / control 29 可见性、权限拒绝、幂等、鉴权/边界/会话 TTL | 16/16 |
| `test-controller.cjs` | `node22 _tools/dev/agent-api/test-controller.cjs` | `AgentApiController`（stub Electron + 真实控制器/ToolRegistry/AgentBridge/AgentAuditLogger）：4 个 IPC、32 工具注册、`EADDRINUSE` 回退、v2 视图、live HTTP 29/32、播放/队列/歌单/收藏/最近/单曲详情桥命令（stub executor 回包含封面/歌词与截断）、幂等、beforeCall、审计、令牌轮换、updateSettings、stop/unregister | 25/25 |
| `test-library.cjs` | `node22 _tools/dev/agent-api/test-library.cjs` | `AgentLibraryService` 隔离测试：搜索/过滤/排序/分页、歌单读 + P1 歌单写（create/add/remove/rename、重名/重复/无效引用、保存与 `library:updated` 广播、FIFO）、P1 单曲详情（元数据/标签来源 manual/analyzed/none/TRACK_NOT_FOUND）、P1 收藏/最近聚合、P1 封面/歌词载荷归一化与 4000 字符截断、add_tracks/add_folder/analysis、`getStats`、10k 基准 | 390 断言 |
| `test-mcp-client.mjs` | `node22 _tools/dev/agent-api/test-mcp-client.mjs` | **真实标准 MCP 客户端** `@modelcontextprotocol/sdk` v1.32.2：admin `tools/list` 32、control `tools/list` 29、admin-only FORBIDDEN、P1 控制类工具调用、错误令牌 401、DELETE session | 9/9 |
| `test-dsh-client.mjs`（可选） | `ELECTRON_RUN_AS_NODE=1 "E:/DSH_D/DeepSeek Harness.exe" _tools/dev/agent-api/test-dsh-client.mjs` | **DSH 实际使用的客户端** `@modelcontextprotocol/client` v2.2.0（ASAR 内）：`server/discover` 探测 → legacy 回退；admin `tools/list` 32 / control 29、admin-only FORBIDDEN、P1 控制类工具；两组 DELETE | 5/5 |

最近一次 `run-tests.cjs` 汇总（P1 后，`AGENT_API_SKIP_DSH=1`）：**7 passed / 0 failed / 1 skipped**（编译 + 6 个必需测试步骤；DSH 客户端可选跳过）。原始输出保存在 `temp/agent-api-p0-wd/run-tests-output.txt`。

## 依赖与限制

- **编译依赖**：`_upstream/MusicBox-dev/node_modules/typescript`（不是仓库根 `node_modules`；根目录没有 TypeScript 时以 app 内为准）。`run-tests.cjs` 会先删再建 `temp/agent-api-p0-wd/build`；若主进程源码正在编辑导致编译失败，稍后重试。
- **真实 MCP 客户端（1.32.2）**：需要 `_upstream/MusicBox-dev/src/renderer/node_modules/@modelcontextprotocol/sdk/dist/esm/client/{index,streamableHttp}.js`；缺失时 `test-mcp-client.mjs` exit 2，`run-tests.cjs` 记为失败（必需验收）。
- **DSH 客户端（2.2.0）**：不是纯 Node 可加载的模块，必须用 DSH 的 Electron 以 `ELECTRON_RUN_AS_NODE=1` 运行（脚本内会检查 `process.versions.electron`）。默认路径 `E:/DSH_D/DeepSeek Harness.exe` 与 `E:/DSH_D/resources/app.asar/dsh/node_modules/@modelcontextprotocol/client/dist/index.mjs`；环境不具备时 `run-tests.cjs` 自动 **SKIP**（不计失败），可用 `DSH_ELECTRON_EXE` / `DSH_MCP_CLIENT_ENTRY` 覆盖。注意 ASAR 路径在普通 Node 下不可读，是预期行为。
- **不覆盖**：不启动真实 Electron 窗口 / 渲染器 / 音频引擎，不验证真实播放、渲染端 `queueOperations` 的队列语义（`queueMode=append/insertNext`、`playback_play_track` 入队/跳转、`jumpTo`/`removeFromQueue` 的实际状态迁移、`upcoming` 预览计算）、设置页 DOM 交互或安装包内打包路径；协议与客户端验收使用假 executor，控制器测试用 stub Electron + 假渲染端回包，只验证主进程契约与桥命令/参数。渲染播放层由渲染端测试与手工验收覆盖。
- **隔离与清理**：所有 fixture、构建产物、临时端口与日志都在 `temp/agent-api-p0-wd/`；测试不写 `%APPDATA%` / `MusicBoxData`。`test-settings-store` 与 `test-tool-registry-p0` 结束会删除自己的临时目录；`test-library` 每次重建 `library-fixtures/`；`test-controller` 保留 `tmp-controller/`（含审计日志）供排查；真实客户端测试在 `finally` 中 `terminateSession` + `client.close()` + `server.close()`，并断言 `server.isRunning === false`、日志不含任一令牌。
- **性能基准**：`test-library` 的 10k 曲库断言 `< 200ms` 受机器瞬时负载影响；实测约 3–5 ms/查询。
- **网络环境**：两个 MCP 客户端测试在脚本内临时清除 `HTTP(S)_PROXY/ALL_PROXY` 环境变量，避免本机代理拦截 `127.0.0.1`；`finally` 中恢复。
- **与真实客户端版本的差异**：`@modelcontextprotocol/sdk@1.32.2` 直接走 legacy；DSH 的 `@modelcontextprotocol/client@2.2.0` 先探测 2026-07-28 再回退。两者均已实测通过（admin 32 / control 29）。
- **已知实现边界（测试锁定，不改源码）**：`playback_insert_next` 的 track/tracks 二选一由 controller 校验（schema 不表达 XOR）；`playback_get_state` 的默认值语义（`upcomingLimit` 默认 3、`queueLimit` 默认 50/上限 500）落在 schema 与渲染端，测试覆盖 schema 范围与主进程透传；`AgentApiController.rotateToken` 同时接受 `'control'|'admin'` 与 `{scope}` 两种 IPC 形态；旧单令牌 `AgentAuth`/`AgentApiServer({token})` 仍按 admin 工作。

## 相关文件

- 实现：`_upstream/MusicBox-dev/src/main/agent/`、`src/renderer/src/features/automation/`
- 设计：`docs/33-Agent接口实现方案.md`、`docs/35-Agent接口后续改进清单.md`
- 使用说明：`docs/34-Agent接口使用说明.md`（P0 文档更新由 lead 统一处理，测试仅按 docs/35 与源码新契约核对）
- 历史 W5 临时报告仍保留在 `temp/agent-api-w5/`（旧 19 工具契约版本，不作为当前测试默认目录）
