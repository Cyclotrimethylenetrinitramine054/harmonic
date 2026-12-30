'use strict';

/**
 * E1/E2 客户端配置片段测试（纯 Node，无 Electron）：
 * - 转译并加载渲染端纯函数 AgentApiClientConfig.ts（设置页复制按钮实际使用的实现）；
 * - 校验通用 MCP 配置 JSON 与 DSH YAML 片段字段（与本机 cordis.patch.yml / @deepseek-ai/dsh-mcp-client 一致）；
 * - 校验片段使用传入的实际端口（端口回退后为 actualPort），不含另一枚令牌，含防提交提示。
 * 运行：node _tools/dev/agent-api/test-client-config.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {APP_ROOT} = require(path.join(__dirname, '_paths.cjs'));

const ts = require(path.join(APP_ROOT, 'node_modules', 'typescript'));
const yaml = require(path.join(APP_ROOT, 'node_modules', 'js-yaml'));

const SOURCE_PATH = path.join(
    APP_ROOT, 'src', 'renderer', 'src', 'features', 'settings', 'service', 'AgentApiClientConfig.ts'
);
const source = fs.readFileSync(SOURCE_PATH, 'utf8');
const compiled = ts.transpileModule(source, {
    compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true
    },
    fileName: SOURCE_PATH
}).outputText;
const moduleShim = {exports: {}};
new Function('exports', 'require', 'module', '__filename', '__dirname', compiled)(
    moduleShim.exports,
    require,
    moduleShim,
    SOURCE_PATH,
    path.dirname(SOURCE_PATH)
);
const {
    buildMcpConfigJson,
    buildDshConfigYaml,
    DSH_TOOL_CALL_TIMEOUT_MS,
    DSH_MCP_CLIENT_PLUGIN
} = moduleShim.exports;

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`PASS  ${name}`);
    } catch (error) {
        failed++;
        console.error(`FAIL  ${name}\n      ${error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n      ') : error}`);
    }
}

const CONTROL = 'c'.repeat(43);
const ADMIN = 'a'.repeat(43);
// 模拟端口回退：配置端口 39821 被占用，实际监听 45678
const ACTUAL_MCP_URL = 'http://127.0.0.1:45678/mcp';
const INPUT = {mcpUrl: ACTUAL_MCP_URL, controlToken: CONTROL, adminToken: ADMIN};

(async () => {
    await test('json: 通用 MCP 配置使用实际端口 + 控制令牌（沿用既有格式）', () => {
        const parsed = JSON.parse(buildMcpConfigJson(INPUT));
        assert.deepStrictEqual(parsed, {
            mcpServers: {
                harmonic: {
                    url: ACTUAL_MCP_URL,
                    headers: {Authorization: `Bearer ${CONTROL}`}
                }
            }
        });
        assert.ok(!JSON.stringify(parsed).includes(ADMIN), 'JSON config must not include admin token');
        assert.ok(!JSON.stringify(parsed).includes('39821'), 'JSON config must use actual port');
        assert.throws(() => buildMcpConfigJson({...INPUT, mcpUrl: ''}));
        assert.throws(() => buildMcpConfigJson({...INPUT, controlToken: ''}));
    });

    await test('dsh yaml: 字段与 @deepseek-ai/dsh-mcp-client 配置一致，默认控制令牌 + 实际端口', () => {
        assert.strictEqual(DSH_MCP_CLIENT_PLUGIN, '@deepseek-ai/dsh-mcp-client');
        const text = buildDshConfigYaml(INPUT);
        assert.ok(text.includes('请勿提交'), 'YAML should warn not to commit the token');
        assert.ok(!text.includes(ADMIN), 'control YAML must not include admin token');
        assert.ok(text.includes(':45678/mcp'), 'YAML must use actual port');
        assert.ok(!text.includes(':39821'), 'YAML must not use configured/blocked port');

        const doc = yaml.load(text);
        assert.ok(Array.isArray(doc), 'YAML should be a list entry');
        assert.strictEqual(doc.length, 1);
        const entry = doc[0];
        assert.strictEqual(entry.id, 'mcp-harmonic');
        assert.strictEqual(entry.name, '@deepseek-ai/dsh-mcp-client');
        assert.deepStrictEqual(entry.config, {
            serverName: 'harmonic',
            transport: 'streamable-http',
            url: ACTUAL_MCP_URL,
            headers: {Authorization: `Bearer ${CONTROL}`},
            toolCallTimeoutMs: DSH_TOOL_CALL_TIMEOUT_MS,
            failOnStartupError: false
        });
        assert.ok(entry.config.toolCallTimeoutMs > 25000, 'toolCallTimeoutMs must exceed A6 wait upper bound 25s');
        assert.strictEqual(entry.config.toolCallTimeoutMs, 60000);
    });

    await test('dsh yaml: 管理令牌版本使用管理令牌并明确标注权限更高', () => {
        const text = buildDshConfigYaml(INPUT, 'admin');
        assert.ok(text.includes('管理令牌'), 'admin YAML should label admin token');
        assert.ok(!text.includes(CONTROL), 'admin YAML must not include control token');
        const doc = yaml.load(text);
        assert.strictEqual(doc[0].config.headers.Authorization, `Bearer ${ADMIN}`);
        assert.strictEqual(doc[0].config.url, ACTUAL_MCP_URL);
        assert.throws(() => buildDshConfigYaml({...INPUT, adminToken: ''}, 'admin'));
        assert.throws(() => buildDshConfigYaml({...INPUT, mcpUrl: ''}));
    });

    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
