# Agent / MCP 接口可复现测试（W5）

把 Agent API 的临时自测沉淀到仓库内，无需启动 HARMONIC GUI、不读写真实 `userData` / 曲库。
只被 `.gitignore` 的 `_tools/dev/*` 白名单保留，不进安装包。

## 一键运行

```powershell
# 仓库根（E:\music-player）下执行；自动使用 _tools/node22 的 Node 22
& _tools\node22\node-v22.20.0-win-x64\node.exe _tools\dev\agent-api\run-tests.cjs
```

脚本会：

1. 用 `_upstream/MusicBox-dev/node_modules/typescript` 把主进程编译到 `temp/agent-api-w5/build`（每次先清空该目录）；
2. 依次运行下表的测试（子进程退出码逐个检查，最后汇总）；
3. 任一必需步骤失败则整体 exit 1；不启动常驻进程，测试内临时端口/会话均在用例内关闭。

`run-tests.cjs` 本身也可以用其它 Node（≥ 20）启动，但会显式调用 Node 22 执行测试。
可选环境变量：`AGENT_API_SKIP_DSH=1`（跳过 DSH 客户端验收）、`DSH_ELECTRON_EXE`、`DSH_MCP_CLIENT_ENTRY`、`AGENT_API_WORK_DIR`、`AGENT_API_BUILD_DIR`。

## 测试清单

| 脚本 | 运行命令（需先编译） | 覆盖范围 | 最近结果 |
|---|---|---|---|
| `test-settings-store.cjs` | `node22 _tools/dev/agent-api/test-settings-store.cjs` | `AgentSettingsStore` / `AgentDiscovery` / `AgentAuth`：默认配置、端口校验、令牌轮换、损坏配置备份、发现文件原子写且不含令牌、401/403、Host/Origin、`setToken` 即时失效。隔离目录 `temp/agent-api-w5/tmp-settings/` | 10/10 |
| `test-protocol.cjs` | `node22 _tools/dev/agent-api/test-protocol.cjs` | `AgentApiServer` / `McpHandler` / `RestRouter`（假 executor）：端口冲突回退、close 断开在途连接、401/403/Origin/Host、`initialize` 版本协商 + session、`tools/list` 19 个工具、`tools/call` 成功/业务错误/错参/内部错误不泄漏、未知方法/会话、通知 202、DELETE 204、TTL 滑动过期、全部 19 条 REST 路由与类型转换、错误码→HTTP 状态、1 MiB/415/400/413/405/404 | 11/11 |
| `test-controller.cjs` | `node22 _tools/dev/agent-api/test-controller.cjs` | `AgentApiController`（stub Electron，真实控制器/工具注册/AgentBridge）：IPC、启动时 EADDRINUSE 回退、发现文件、system_info、19 工具注册、`playlist_play` 入参校验、令牌轮换即时生效、端口修改重绑、停用/启用/停止/注销清理 | 10/10 |
| `test-library.cjs` | `node22 _tools/dev/agent-api/test-library.cjs` | `AgentLibraryService` 隔离测试：合成 fixture（`temp/agent-api-w5/library-fixtures/`，每次重建）+ 真实 `SimilarityService` / 标签覆盖、fake manager/controller：搜索/过滤/排序/分页、歌单、播放入参解析、add_tracks/add_folder/analysis、`getStats`、10k 曲库基准（<200ms 断言） | 261/261 断言 |
| `test-mcp-client.mjs` | `node22 _tools/dev/agent-api/test-mcp-client.mjs` | **真实标准 MCP 客户端**：renderer 自带 `@modelcontextprotocol/sdk` v1.32.2 的 `Client` + `StreamableHTTPClientTransport`（`requestInit.headers.Authorization`）；进程内临时 `AgentApiServer`（`127.0.0.1:0` + 随机令牌 + 假工具）：`initialize`/session → `tools/list`（19 个，与 `ToolRegistry` 一致）→ `tools/call`（`system_info`、`playlist_play` 成功、业务错误 `TRACK_NOT_FOUND`、错参 `INVALID_ARGUMENT`、未知工具 `NOT_FOUND`）→ 错误令牌 401 被拒 → `terminateSession`/DELETE → 旧 session 404 | 8/8 |
| `test-dsh-client.mjs`（可选） | `ELECTRON_RUN_AS_NODE=1 "E:/DSH_D/DeepSeek Harness.exe" _tools/dev/agent-api/test-dsh-client.mjs` | **DSH 实际使用的客户端** `@modelcontextprotocol/client` v2.2.0（ASAR 内）：`versionNegotiation:{mode:"auto"}` 先发 `server/discover`（`MCP-Protocol-Version: 2026-07-28`）→ 本服务 400 → 自动回退 legacy（`initialize` 2025-11-25）→ `tools/list` 19 → `tools/call` 成功/错参 → `terminateSession`；并记录请求序列断言每个请求都带正确 Bearer 头 | 4/4 |

最近一次 `run-tests.cjs` 汇总：**7 passed / 0 failed / 0 skipped**（编译 + 6 个测试步骤；断言/用例合计 304）。原始输出保存在 `temp/agent-api-w5/run-tests-output.txt`。

## 依赖与限制

- **编译依赖**：`_upstream/MusicBox-dev/node_modules/typescript`（不是仓库根 `node_modules`；根目录没有 TypeScript 时以 app 内为准）。`run-tests.cjs` 会先删再建 `temp/agent-api-w5/build`；若主进程源码正在编辑导致编译失败，稍后重试。
- **真实 MCP 客户端（1.32.2）**：需要 `_upstream/MusicBox-dev/src/renderer/node_modules/@modelcontextprotocol/sdk/dist/esm/client/{index,streamableHttp}.js`；缺失时 `test-mcp-client.mjs` exit 2，`run-tests.cjs` 记为失败（必需验收）。
- **DSH 客户端（2.2.0）**：不是纯 Node 可加载的模块，必须用 DSH 的 Electron 以 `ELECTRON_RUN_AS_NODE=1` 运行（脚本内会检查 `process.versions.electron`）。默认路径 `E:/DSH_D/DeepSeek Harness.exe` 与 `E:/DSH_D/resources/app.asar/dsh/node_modules/@modelcontextprotocol/client/dist/index.mjs`；环境不具备时 `run-tests.cjs` 自动 **SKIP**（不计失败），可用 `DSH_ELECTRON_EXE` / `DSH_MCP_CLIENT_ENTRY` 覆盖。注意 ASAR 路径在普通 Node 下不可读，是预期行为。
- **不覆盖**：不启动真实 Electron 窗口 / 渲染器 / 音频引擎，不验证真实播放、相似电台重排落盘、设置页 DOM 交互或安装包内打包路径；协议与 MCP 客户端验收使用假 executor，控制器测试用 stub Electron。真实播放/渲染端逻辑由 W3 的 `playbackStateMapper` 纯函数与 `AgentCommandService` 相关测试（临时目录）及手工验收覆盖。
- **隔离与清理**：所有 fixture、构建产物、临时端口与日志都在 `temp/agent-api-w5/`；测试不写 `%APPDATA%` / `MusicBoxData`。`test-settings-store` 结束会删除自己的 `tmp-settings/`；`test-library` 每次重建 `library-fixtures/`（成功/失败都留在 temp 供排查）；`test-mcp-client` / `test-dsh-client` 在 `finally` 中 `terminateSession` + `client.close()` + `server.close()`，并断言 `server.isRunning === false`。
- **性能基准**：`test-library` 的 10k 曲库断言 `< 200ms` 受机器瞬时负载影响；实测约 4–8 ms/查询。
- **网络环境**：两个 MCP 客户端测试在脚本内临时清除 `HTTP(S)_PROXY/ALL_PROXY` 环境变量，避免本机代理拦截 `127.0.0.1`；`finally` 中恢复。
- **与真实客户端版本的差异**：`@modelcontextprotocol/sdk@1.32.2` 直接走 legacy；DSH 的 `@modelcontextprotocol/client@2.2.0` 先探测 2026-07-28 再回退。两者均已实测通过。`docs/34` 已补充该说明。

## 相关文件

- 实现：`_upstream/MusicBox-dev/src/main/agent/`、`src/renderer/src/features/automation/`
- 设计：`docs/33-Agent接口实现方案.md`
- 使用说明：`docs/34-Agent接口使用说明.md`（W5 已按实现核对更新）
