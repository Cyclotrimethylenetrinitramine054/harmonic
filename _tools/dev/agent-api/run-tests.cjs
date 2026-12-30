'use strict';

/**
 * 一键运行 Agent API 全部可复现测试：
 *   1. 用 Node 22 + app 内 TypeScript 编译主进程到 temp/agent-api-p0-wd/build
 *   2. 顺序执行 test-settings-store / test-tool-registry-p0 / test-protocol / test-controller /
 *      test-radio-reorder-control / test-renderer-playback / test-library / test-jobs /
 *      test-mcp-client /（可选）test-dsh-client
 *   3. 汇总各步骤 exit code；任何必需步骤失败则整体 exit 1
 *
 * 运行：node _tools/dev/agent-api/run-tests.cjs
 * 可选环境变量：
 *   AGENT_API_SKIP_DSH=1          跳过 DSH @modelcontextprotocol/client 2.2.0 验收
 *   DSH_ELECTRON_EXE=<路径>       指定 DSH 的 Electron 可执行文件（默认 E:/DSH_D/DeepSeek Harness.exe）
 *   DSH_MCP_CLIENT_ENTRY=<路径>   指定 @modelcontextprotocol/client 的 dist/index.mjs
 *   AGENT_API_WORK_DIR=<目录>     覆盖默认 temp/agent-api-p0-wd
 */

const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');
const {
    REPO_ROOT,
    APP_ROOT,
    WORK_DIR,
    BUILD_DIR,
    NODE22,
    TSC_JS,
    RENDERER_SDK_DIR
} = require(path.join(__dirname, '_paths.cjs'));

const nodeExe = fs.existsSync(NODE22) ? NODE22 : process.execPath;
if (nodeExe !== NODE22) {
    console.warn(`⚠️  未找到仓库自带 Node 22（${NODE22}），改用当前解释器：${process.execPath}（${process.version}）`);
}

const results = [];

function banner(title) {
    console.log(`\n======================================================================`);
    console.log(title);
    console.log(`======================================================================`);
}

function runStep(label, command, args, options = {}) {
    banner(`${label}\n$ ${command} ${args.join(' ')}`);
    const startedAt = Date.now();
    const child = spawnSync(command, args, {
        cwd: options.cwd ?? REPO_ROOT,
        env: {...process.env, ...(options.env ?? {})},
        stdio: 'inherit',
        windowsHide: true
    });
    const elapsedMs = Date.now() - startedAt;
    let status = 'FAIL';
    if (child.error) {
        status = 'FAIL';
        console.error(`启动失败：${child.error.message}`);
    } else if (child.status === 0) {
        status = 'PASS';
    } else if (options.allowSkipCode !== undefined && child.status === options.allowSkipCode) {
        status = 'SKIP';
    }
    const exitCode = child.error ? -1 : child.status;
    results.push({label, status, exitCode, elapsedMs});
    console.log(`--> ${label}: ${status} (exit ${exitCode}, ${(elapsedMs / 1000).toFixed(1)}s)`);
    if (options.allowSkipCode !== undefined && status === 'SKIP') {
        console.log('    （前置环境不满足，已跳过；不影响整体结果）');
    }
    return status;
}

(async () => {
    fs.mkdirSync(WORK_DIR, {recursive: true});

    // ------------------------------------------------------------ 编译
    if (!fs.existsSync(TSC_JS)) {
        console.error(`未找到 TypeScript 编译器：${TSC_JS}`);
        process.exit(2);
    }
    fs.rmSync(BUILD_DIR, {recursive: true, force: true});
    const compiled = runStep('编译主进程 → temp/agent-api-p0-wd/build', nodeExe, [
        TSC_JS,
        '-p', path.join(APP_ROOT, 'src', 'main', 'tsconfig.json'),
        '--outDir', BUILD_DIR
    ], {cwd: APP_ROOT});
    if (compiled !== 'PASS') {
        console.error('\n编译失败，后续测试未执行。若主进程源码正在编辑中，请稍后重试。');
        printSummary();
        process.exit(1);
    }

    // ------------------------------------------------------------ 测试
    const requireAgent = path.join(BUILD_DIR, 'agent');
    if (!fs.existsSync(requireAgent)) {
        console.error(`编译产物缺少 ${requireAgent}`);
        process.exit(1);
    }

    runStep('test-settings-store（配置/令牌/发现文件，隔离目录）',
        nodeExe, [path.join(__dirname, 'test-settings-store.cjs')]);

    runStep('test-tool-registry-p0（37 工具/scope/幂等/observer+审计/配置v2/双令牌鉴权）',
        nodeExe, [path.join(__dirname, 'test-tool-registry-p0.cjs')]);

    runStep('test-protocol（MCP/REST/鉴权/边界，假 executor）',
        nodeExe, [path.join(__dirname, 'test-protocol.cjs')]);

    runStep('test-controller（AgentApiController 生命周期/IPC/端口回退，stub electron）',
        nodeExe, [path.join(__dirname, 'test-controller.cjs')]);

    runStep('test-radio-reorder-control（A5 电台重排代次/失效/等待中止 纯逻辑单测）',
        nodeExe, [path.join(__dirname, 'test-radio-reorder-control.cjs')]);

    runStep('test-renderer-playback（A5/A6 渲染端命令队列/取消/电台中止/wait_for_change 集成测试）',
        nodeExe, [path.join(__dirname, 'test-renderer-playback.cjs')]);
    runStep('test-client-config（E1 DSH YAML / MCP JSON 配置片段 + 实际端口）',
        nodeExe, [path.join(__dirname, 'test-client-config.cjs')]);

    runStep('test-library（AgentLibraryService 隔离 fixture + 10k 基准）',
        nodeExe, [path.join(__dirname, 'test-library.cjs')]);

    runStep('test-jobs（C1 长任务作业化：job 生命周期/取消/wait/waitMs/TTL/上限/analysis 包装/真实扫描封装）',
        nodeExe, [path.join(__dirname, 'test-jobs.cjs')]);
    runStep('test-library-identity（B3/B4：contentId 持久化/重扫/移动/并发/10k + similar 10k）',
        nodeExe, [path.join(__dirname, 'test-library-identity.cjs')]);

    const sdkEntry = path.join(RENDERER_SDK_DIR, 'dist', 'esm', 'client', 'index.js');
    if (!fs.existsSync(sdkEntry)) {
        results.push({label: 'test-mcp-client（真实 @modelcontextprotocol/sdk 1.32.2）', status: 'FAIL', exitCode: 2, elapsedMs: 0});
        console.error(`\n缺少 renderer 的 @modelcontextprotocol/sdk：${sdkEntry}`);
    } else {
        runStep('test-mcp-client（真实 @modelcontextprotocol/sdk 1.32.2：admin 37/control 34→callTool→DELETE）',
            nodeExe, [path.join(__dirname, 'test-mcp-client.mjs')]);
    }

    // ------------------------------------------------------------ 可选：DSH 客户端
    const dshExe = process.env.DSH_ELECTRON_EXE || 'E:/DSH_D/DeepSeek Harness.exe';
    const dshEntry = process.env.DSH_MCP_CLIENT_ENTRY
        || 'E:/DSH_D/resources/app.asar/dsh/node_modules/@modelcontextprotocol/client/dist/index.mjs';
    if (process.env.AGENT_API_SKIP_DSH === '1') {
        console.log('\n[SKIP] test-dsh-client：AGENT_API_SKIP_DSH=1');
        results.push({label: 'test-dsh-client（DSH @modelcontextprotocol/client 2.2.0，可选）', status: 'SKIP', exitCode: 0, elapsedMs: 0});
    } else if (!fs.existsSync(dshExe)) {
        console.log(`\n[SKIP] test-dsh-client：未找到 DSH Electron（${dshExe}）；可用 DSH_ELECTRON_EXE 指定或 AGENT_API_SKIP_DSH=1 跳过`);
        results.push({label: 'test-dsh-client（DSH @modelcontextprotocol/client 2.2.0，可选）', status: 'SKIP', exitCode: 0, elapsedMs: 0});
    } else {
        runStep('test-dsh-client（DSH @modelcontextprotocol/client 2.2.0：2026-07-28 探测→legacy 回退，admin 37/control 34）',
            dshExe, [path.join(__dirname, 'test-dsh-client.mjs')], {
                env: {ELECTRON_RUN_AS_NODE: '1', DSH_MCP_CLIENT_ENTRY: dshEntry},
                allowSkipCode: 2
            });
    }

    // ------------------------------------------------------------ 汇总
    printSummary();
    const failed = results.some(item => item.status === 'FAIL');
    process.exit(failed ? 1 : 0);
})();

function printSummary() {
    banner('SUMMARY');
    for (const item of results) {
        console.log(`${item.status.padEnd(4)}  exit=${String(item.exitCode).padStart(3)}  ${(item.elapsedMs / 1000).toFixed(1).padStart(6)}s  ${item.label}`);
    }
    const passed = results.filter(item => item.status === 'PASS').length;
    const skipped = results.filter(item => item.status === 'SKIP').length;
    const failed = results.filter(item => item.status === 'FAIL').length;
    console.log(`\nTOTAL: ${passed} passed, ${failed} failed, ${skipped} skipped`);
    if (failed > 0) {
        console.log(`RESULT: FAIL（${failed} 项失败）`);
    } else {
        console.log('RESULT: PASS');
    }
}
