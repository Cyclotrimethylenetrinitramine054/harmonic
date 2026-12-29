'use strict';

/**
 * Agent 配置层测试：AgentSettingsStore / AgentDiscovery / AgentAuth（纯 Node，无 Electron）。
 * 每次运行在 <repo>/temp/agent-api-w5/tmp-settings/ 下的隔离目录读写，不触碰真实 userData。
 * 运行：node _tools/dev/agent-api/test-settings-store.cjs（需先编译主进程）
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {WORK_DIR, agentModule} = require(path.join(__dirname, '_paths.cjs'));

const {AgentSettingsStore, AGENT_API_DEFAULT_PORT} = agentModule('AgentSettingsStore');
const {AgentDiscovery, AGENT_API_INFO_FILE} = agentModule('AgentDiscovery');
const {AgentAuth, LOOPBACK_HOST} = agentModule('AgentAuth');

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`PASS  ${name}`);
    } catch (error) {
        failed++;
        console.error(`FAIL  ${name}\n      ${error && error.stack ? error.stack.split('\n')[0] : error}`);
    }
}

const tmpRoot = path.join(WORK_DIR, 'tmp-settings');
fs.rmSync(tmpRoot, {recursive: true, force: true});
fs.mkdirSync(tmpRoot, {recursive: true});
let dirSeq = 0;
function freshDir() {
    const dir = path.join(tmpRoot, `case-${++dirSeq}`);
    fs.mkdirSync(dir, {recursive: true});
    return dir;
}

function fakeReq(headers) {
    return {headers};
}

(async () => {
    await test('settings: first load generates defaults and persists atomically', () => {
        const dir = freshDir();
        const store = new AgentSettingsStore(dir);
        const record = store.load();
        assert.strictEqual(record.version, 1);
        assert.strictEqual(record.enabled, true);
        assert.strictEqual(record.port, AGENT_API_DEFAULT_PORT);
        assert.strictEqual(record.port, 39821);
        assert.match(record.token, /^[A-Za-z0-9_-]{43}$/);
        assert.ok(!Number.isNaN(Date.parse(record.createdAt)));
        assert.strictEqual(record.createdAt, record.updatedAt);
        assert.ok(fs.existsSync(store.filePath));
        const onDisk = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
        assert.deepStrictEqual(onDisk, record);
        // 二次 load 返回同一个 token
        const again = new AgentSettingsStore(dir).load();
        assert.strictEqual(again.token, record.token);
        assert.strictEqual(again.createdAt, record.createdAt);
        // 没有残留 tmp 文件
        const leftovers = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
        assert.deepStrictEqual(leftovers, []);
    });

    await test('settings: update persists enabled/port and validates range', () => {
        const dir = freshDir();
        const store = new AgentSettingsStore(dir);
        const initial = store.load();
        const updated = store.update({port: 40999});
        assert.strictEqual(updated.port, 40999);
        assert.strictEqual(updated.token, initial.token);
        assert.strictEqual(updated.createdAt, initial.createdAt);
        const disabled = store.update({enabled: false});
        assert.strictEqual(disabled.enabled, false);
        assert.strictEqual(disabled.port, 40999);
        const onDisk = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
        assert.strictEqual(onDisk.enabled, false);
        assert.strictEqual(onDisk.port, 40999);
        for (const bad of [80, 1023, 65536, 1.5, NaN, '40000']) {
            assert.throws(() => store.update({port: bad}), `port ${String(bad)} should be rejected`);
        }
        const unchanged = store.update({port: 40999});
        assert.strictEqual(unchanged.updatedAt, disabled.updatedAt);
        assert.throws(() => store.update({enabled: 'yes'}));
    });

    await test('settings: rotateToken changes token and persists', () => {
        const dir = freshDir();
        const store = new AgentSettingsStore(dir);
        const before = store.load();
        const after = store.rotateToken();
        assert.notStrictEqual(after.token, before.token);
        assert.match(after.token, /^[A-Za-z0-9_-]{43}$/);
        assert.strictEqual(after.createdAt, before.createdAt);
        const onDisk = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
        assert.strictEqual(onDisk.token, after.token);
    });

    await test('settings: corrupt JSON is backed up to .bak and falls back to defaults', () => {
        const dir = freshDir();
        const store = new AgentSettingsStore(dir);
        fs.writeFileSync(store.filePath, '{not-json', 'utf8');
        const recovered = store.load();
        assert.strictEqual(recovered.version, 1);
        assert.strictEqual(recovered.enabled, true);
        assert.strictEqual(recovered.port, 39821);
        assert.match(recovered.token, /^[A-Za-z0-9_-]{43}$/);
        assert.strictEqual(fs.readFileSync(`${store.filePath}.bak`, 'utf8'), '{not-json');
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(store.filePath, 'utf8')), recovered);
    });

    await test('settings: invalid fields are backed up to .bak and regenerated', () => {
        const dir = freshDir();
        const store = new AgentSettingsStore(dir);
        const badRecord = {
            version: 1,
            enabled: 'yes',
            port: 80,
            token: 'short',
            createdAt: 'x',
            updatedAt: 'x'
        };
        fs.writeFileSync(store.filePath, JSON.stringify(badRecord), 'utf8');
        const recovered = store.load();
        assert.strictEqual(recovered.enabled, true);
        assert.strictEqual(recovered.port, 39821);
        assert.notStrictEqual(recovered.token, 'short');
        assert.strictEqual(JSON.parse(fs.readFileSync(`${store.filePath}.bak`, 'utf8')).port, 80);
    });

    await test('discovery: atomic write / read / fields and no token', () => {
        const dir = freshDir();
        const discovery = new AgentDiscovery(dir);
        const startedAt = new Date('2026-12-29T12:00:00.000Z');
        const info = discovery.write(39821, startedAt);
        assert.strictEqual(info.version, 1);
        assert.strictEqual(info.pid, process.pid);
        assert.strictEqual(info.host, '127.0.0.1');
        assert.strictEqual(info.port, 39821);
        assert.strictEqual(info.mcpUrl, 'http://127.0.0.1:39821/mcp');
        assert.strictEqual(info.restBase, 'http://127.0.0.1:39821/api/v1');
        assert.strictEqual(info.startedAt, startedAt.toISOString());
        assert.strictEqual(info.token, undefined);
        const raw = fs.readFileSync(discovery.filePath, 'utf8');
        assert.ok(!/token/i.test(raw), 'discovery file must not contain token');
        const onDisk = JSON.parse(raw);
        assert.deepStrictEqual(onDisk, info);
        assert.strictEqual(onDisk.pid, process.pid);
        assert.ok(fs.existsSync(discovery.filePath));
        assert.strictEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')).length, 0);
        assert.deepStrictEqual(discovery.read(), info);
        assert.strictEqual(path.basename(discovery.filePath), AGENT_API_INFO_FILE);
    });

    await test('discovery: remove only when pid is the current process', () => {
        const dir = freshDir();
        const discovery = new AgentDiscovery(dir);
        discovery.write(39821);
        fs.writeFileSync(discovery.filePath, JSON.stringify({version: 1, pid: process.pid + 99999}), 'utf8');
        assert.strictEqual(discovery.removeIfOwned(), false);
        assert.ok(fs.existsSync(discovery.filePath));
        discovery.write(39821);
        assert.strictEqual(discovery.removeIfOwned(), true);
        assert.ok(!fs.existsSync(discovery.filePath));
        assert.strictEqual(discovery.removeIfOwned(), false);
        fs.writeFileSync(discovery.filePath, 'broken', 'utf8');
        assert.strictEqual(discovery.removeIfOwned(), false);
        assert.ok(fs.existsSync(discovery.filePath));
    });

    await test('auth: missing/wrong token -> 401 with WWW-Authenticate', () => {
        const token = 'a'.repeat(43);
        const auth = new AgentAuth(token);
        const expected = {host: `${LOOPBACK_HOST}:39821`};
        for (const headers of [expected, {...expected, authorization: 'Bearer nope'}, {...expected, authorization: `Basic ${token}`}]) {
            const result = auth.verify(fakeReq(headers), 39821);
            assert.strictEqual(result.ok, false);
            assert.strictEqual(result.status, 401);
            assert.strictEqual(result.code, 'UNAUTHORIZED');
            assert.strictEqual(result.headers['WWW-Authenticate'], 'Bearer');
        }
        const ok = auth.verify(fakeReq({...expected, authorization: `Bearer ${token}`}), 39821);
        assert.deepStrictEqual(ok, {ok: true});
    });

    await test('auth: origin header -> 403; wrong host -> 403', () => {
        const token = 'b'.repeat(43);
        const auth = new AgentAuth(token);
        const base = {host: `127.0.0.1:39821`, authorization: `Bearer ${token}`};
        const withOrigin = {...base, origin: 'http://127.0.0.1:39821'};
        const originResult = auth.verify(fakeReq(withOrigin), 39821);
        assert.strictEqual(originResult.status, 403);
        assert.strictEqual(originResult.code, 'FORBIDDEN');
        for (const host of ['evil.example:39821', '127.0.0.1:39822', 'localhost:39821', undefined]) {
            const result = auth.verify(fakeReq({...base, host}), 39821);
            assert.strictEqual(result.status, 403, `host ${String(host)} should be forbidden`);
        }
    });

    await test('auth: setToken invalidates old token immediately', () => {
        const oldToken = 'c'.repeat(43);
        const newToken = 'd'.repeat(43);
        const auth = new AgentAuth(oldToken);
        const headers = {host: '127.0.0.1:39821'};
        assert.strictEqual(auth.verify(fakeReq({...headers, authorization: `Bearer ${oldToken}`}), 39821).ok, true);
        auth.setToken(newToken);
        assert.strictEqual(auth.verify(fakeReq({...headers, authorization: `Bearer ${oldToken}`}), 39821).status, 401);
        assert.strictEqual(auth.verify(fakeReq({...headers, authorization: `Bearer ${newToken}`}), 39821).ok, true);
    });

    fs.rmSync(tmpRoot, {recursive: true, force: true});
    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
