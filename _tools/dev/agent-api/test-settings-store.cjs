'use strict';

/**
 * Agent 配置层测试（P0 v2 双令牌）：AgentSettingsStore / AgentDiscovery / AgentAuth（纯 Node，无 Electron）。
 * 每次运行在 <repo>/temp/agent-api-p0-wd/tmp-settings/ 下的隔离目录读写，不触碰真实 userData。
 * 运行：node _tools/dev/agent-api/test-settings-store.cjs（需先编译主进程）
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {WORK_DIR, agentModule} = require(path.join(__dirname, '_paths.cjs'));

const {AgentSettingsStore, AGENT_API_DEFAULT_PORT} = agentModule('AgentSettingsStore');
const {AgentDiscovery, AGENT_API_INFO_FILE} = agentModule('AgentDiscovery');
const {AgentAuth, LOOPBACK_HOST} = agentModule('AgentAuth');

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const CONTROL = 'c'.repeat(43);
const ADMIN = 'a'.repeat(43);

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

function bearer(token) {
    return {
        host: `${LOOPBACK_HOST}:39821`,
        authorization: `Bearer ${token}`
    };
}

(async () => {
    await test('settings: first load generates v2 defaults with two distinct tokens and persists atomically', () => {
        const dir = freshDir();
        const store = new AgentSettingsStore(dir);
        const record = store.load();
        assert.strictEqual(record.version, 2);
        assert.strictEqual(record.enabled, true);
        assert.strictEqual(record.port, AGENT_API_DEFAULT_PORT);
        assert.strictEqual(record.port, 39821);
        assert.ok(record.tokens && typeof record.tokens === 'object');
        assert.match(record.tokens.control, TOKEN_RE);
        assert.match(record.tokens.admin, TOKEN_RE);
        assert.notStrictEqual(record.tokens.control, record.tokens.admin);
        assert.strictEqual(typeof record.token, 'undefined', 'v2 record must not expose legacy token field');
        assert.ok(!Number.isNaN(Date.parse(record.createdAt)));
        assert.strictEqual(record.createdAt, record.updatedAt);
        assert.ok(fs.existsSync(store.filePath));
        const onDisk = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
        assert.deepStrictEqual(onDisk, record);
        // 二次 load 返回同一对令牌
        const again = new AgentSettingsStore(dir).load();
        assert.deepStrictEqual(again.tokens, record.tokens);
        assert.strictEqual(again.createdAt, record.createdAt);
        // 没有残留 tmp 文件
        const leftovers = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
        assert.deepStrictEqual(leftovers, []);
    });

    await test('settings: update persists enabled/port, keeps both tokens, validates range', () => {
        const dir = freshDir();
        const store = new AgentSettingsStore(dir);
        const initial = store.load();
        const updated = store.update({port: 40999});
        assert.strictEqual(updated.port, 40999);
        assert.deepStrictEqual(updated.tokens, initial.tokens);
        assert.strictEqual(updated.createdAt, initial.createdAt);
        const disabled = store.update({enabled: false});
        assert.strictEqual(disabled.enabled, false);
        assert.strictEqual(disabled.port, 40999);
        assert.deepStrictEqual(disabled.tokens, initial.tokens);
        const onDisk = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
        assert.strictEqual(onDisk.version, 2);
        assert.strictEqual(onDisk.enabled, false);
        assert.strictEqual(onDisk.port, 40999);
        for (const bad of [80, 1023, 65536, 1.5, NaN, '40000']) {
            assert.throws(() => store.update({port: bad}), `port ${String(bad)} should be rejected`);
        }
        const unchanged = store.update({port: 40999});
        assert.strictEqual(unchanged.updatedAt, disabled.updatedAt);
        assert.throws(() => store.update({enabled: 'yes'}));
    });

    await test('settings: rotateToken(scope) rotates only the requested token and persists', () => {
        const dir = freshDir();
        const store = new AgentSettingsStore(dir);
        const before = store.load();
        const afterControl = store.rotateToken('control');
        assert.notStrictEqual(afterControl.tokens.control, before.tokens.control);
        assert.strictEqual(afterControl.tokens.admin, before.tokens.admin);
        assert.match(afterControl.tokens.control, TOKEN_RE);
        assert.strictEqual(afterControl.createdAt, before.createdAt);
        let onDisk = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
        assert.deepStrictEqual(onDisk.tokens, afterControl.tokens);

        const afterAdmin = store.rotateToken('admin');
        assert.notStrictEqual(afterAdmin.tokens.admin, before.tokens.admin);
        assert.strictEqual(afterAdmin.tokens.control, afterControl.tokens.control);
        assert.match(afterAdmin.tokens.admin, TOKEN_RE);
        assert.notStrictEqual(afterAdmin.tokens.control, afterAdmin.tokens.admin);
        onDisk = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
        assert.deepStrictEqual(onDisk, afterAdmin);

        for (const bad of ['root', '', undefined, null, 1, {}, []]) {
            let error = null;
            try {
                store.rotateToken(bad);
            } catch (captured) {
                error = captured;
            }
            assert.ok(error instanceof TypeError, `rotateToken(${String(bad)}) should throw TypeError`);
        }
        assert.deepStrictEqual(new AgentSettingsStore(dir).load().tokens, afterAdmin.tokens);
    });

    await test('settings: v1 record migrates to v2 (old token kept as admin, new distinct control generated)', () => {
        const dir = freshDir();
        const oldToken = 'A'.repeat(43);
        const v1 = {
            version: 1,
            enabled: false,
            port: 39998,
            token: oldToken,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-02T00:00:00.000Z'
        };
        fs.writeFileSync(path.join(dir, 'agent-api-settings.json'), JSON.stringify(v1), 'utf8');
        const store = new AgentSettingsStore(dir);
        const migrated = store.load();
        assert.strictEqual(migrated.version, 2);
        assert.strictEqual(migrated.enabled, false);
        assert.strictEqual(migrated.port, 39998);
        assert.strictEqual(migrated.tokens.admin, oldToken);
        assert.match(migrated.tokens.control, TOKEN_RE);
        assert.notStrictEqual(migrated.tokens.control, oldToken);
        assert.strictEqual(migrated.createdAt, v1.createdAt);
        assert.strictEqual(typeof migrated.token, 'undefined');
        const persisted = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
        assert.strictEqual(persisted.version, 2);
        assert.deepStrictEqual(persisted.tokens, migrated.tokens);
        assert.strictEqual(persisted.token, undefined);
        // 再次加载保持迁移结果，不再生成新令牌
        const again = new AgentSettingsStore(dir).load();
        assert.deepStrictEqual(again.tokens, migrated.tokens);
        assert.ok(!fs.existsSync(`${store.filePath}.bak`), 'valid v1 migration must not create .bak');
    });

    await test('settings: corrupt JSON is backed up to .bak and falls back to v2 defaults', () => {
        const dir = freshDir();
        const store = new AgentSettingsStore(dir);
        fs.writeFileSync(store.filePath, '{not-json', 'utf8');
        const recovered = store.load();
        assert.strictEqual(recovered.version, 2);
        assert.strictEqual(recovered.enabled, true);
        assert.strictEqual(recovered.port, 39821);
        assert.match(recovered.tokens.control, TOKEN_RE);
        assert.match(recovered.tokens.admin, TOKEN_RE);
        assert.notStrictEqual(recovered.tokens.control, recovered.tokens.admin);
        assert.strictEqual(fs.readFileSync(`${store.filePath}.bak`, 'utf8'), '{not-json');
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(store.filePath, 'utf8')), recovered);
    });

    await test('settings: invalid v1/v2 fields are backed up to .bak and regenerated', () => {
        const dir = freshDir();
        const store = new AgentSettingsStore(dir);
        const badV1 = {
            version: 1,
            enabled: 'yes',
            port: 80,
            token: 'short',
            createdAt: 'x',
            updatedAt: 'x'
        };
        fs.writeFileSync(store.filePath, JSON.stringify(badV1), 'utf8');
        const recovered = store.load();
        assert.strictEqual(recovered.version, 2);
        assert.strictEqual(recovered.enabled, true);
        assert.strictEqual(recovered.port, 39821);
        assert.notStrictEqual(recovered.tokens.admin, 'short');
        assert.strictEqual(JSON.parse(fs.readFileSync(`${store.filePath}.bak`, 'utf8')).port, 80);

        // v2 字段非法：两枚令牌相同 / 令牌过短 / enabled 非布尔 → 备份并回退默认
        for (const badTokens of [
            {control: 'same'.repeat(11), admin: 'same'.repeat(11)},
            {control: 'short', admin: 'b'.repeat(43)},
            {control: 'c'.repeat(43), admin: ''}
        ]) {
            const badDir = freshDir();
            const badStore = new AgentSettingsStore(badDir);
            const badV2 = {
                version: 2,
                enabled: 'yes',
                port: 39821,
                tokens: badTokens,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z'
            };
            fs.writeFileSync(badStore.filePath, JSON.stringify(badV2), 'utf8');
            const fallback = badStore.load();
            assert.strictEqual(fallback.version, 2);
            assert.strictEqual(fallback.enabled, true);
            assert.notDeepStrictEqual(fallback.tokens, badTokens);
            assert.ok(fs.existsSync(`${badStore.filePath}.bak`));
        }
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

    await test('auth: missing/wrong/malformed token -> 401 with WWW-Authenticate, no scope leaked', () => {
        const auth = new AgentAuth({control: CONTROL, admin: ADMIN});
        const expected = {host: `${LOOPBACK_HOST}:39821`};
        for (const headers of [
            expected,
            {...expected, authorization: 'Bearer nope'},
            {...expected, authorization: `Basic ${ADMIN}`},
            {...expected, authorization: 'Bearer'},
            {...expected, authorization: `Bearer ${ADMIN} extra`}
        ]) {
            const result = auth.verify(fakeReq(headers), 39821);
            assert.strictEqual(result.ok, false);
            assert.strictEqual(result.status, 401);
            assert.strictEqual(result.code, 'UNAUTHORIZED');
            assert.strictEqual(result.scope, undefined);
            assert.strictEqual(result.headers['WWW-Authenticate'], 'Bearer');
        }
        const wrong = auth.verify(fakeReq(bearer('x'.repeat(43))), 39821);
        assert.strictEqual(wrong.status, 401);
        assert.strictEqual(wrong.scope, undefined);
        assert.strictEqual(wrong.message, 'Unauthorized');
    });

    await test('auth: dual tokens resolve scopes; legacy single token = admin; identical tokens -> admin', () => {
        const auth = new AgentAuth({control: CONTROL, admin: ADMIN});
        assert.deepStrictEqual(auth.verify(fakeReq(bearer(ADMIN)), 39821), {ok: true, scope: 'admin'});
        assert.deepStrictEqual(auth.verify(fakeReq(bearer(CONTROL)), 39821), {ok: true, scope: 'control'});
        assert.strictEqual(auth.verify(fakeReq(bearer(ADMIN + 'x')), 39821).status, 401);
        assert.strictEqual(auth.verify(fakeReq(bearer('')), 39821).status, 401);

        const legacy = new AgentAuth(ADMIN);
        assert.deepStrictEqual(legacy.verify(fakeReq(bearer(ADMIN)), 39821), {ok: true, scope: 'admin'});
        assert.strictEqual(legacy.verify(fakeReq(bearer(CONTROL)), 39821).status, 401);

        const same = 's'.repeat(43);
        const bothSame = new AgentAuth({control: same, admin: same});
        assert.strictEqual(bothSame.verify(fakeReq(bearer(same)), 39821).scope, 'admin');
    });

    await test('auth: origin header -> 403; wrong host -> 403', () => {
        const auth = new AgentAuth({control: CONTROL, admin: ADMIN});
        const base = {host: '127.0.0.1:39821', authorization: `Bearer ${ADMIN}`};
        const withOrigin = {...base, origin: 'http://127.0.0.1:39821'};
        const originResult = auth.verify(fakeReq(withOrigin), 39821);
        assert.strictEqual(originResult.status, 403);
        assert.strictEqual(originResult.code, 'FORBIDDEN');
        assert.strictEqual(originResult.scope, undefined);
        for (const host of ['evil.example:39821', '127.0.0.1:39822', 'localhost:39821', undefined]) {
            const result = auth.verify(fakeReq({...base, host}), 39821);
            assert.strictEqual(result.status, 403, `host ${String(host)} should be forbidden`);
        }
        // 服务未就绪（端口 0）按 FORBIDDEN 处理
        assert.strictEqual(auth.verify(fakeReq(base), 0).status, 403);
    });

    await test('auth: setTokens updates both and invalidates old tokens; legacy setToken keeps single-token admin', () => {
        const auth = new AgentAuth({control: CONTROL, admin: ADMIN});
        const newControl = 'n'.repeat(43);
        const newAdmin = 'm'.repeat(43);
        auth.setTokens({control: newControl, admin: newAdmin});
        assert.strictEqual(auth.verify(fakeReq(bearer(CONTROL)), 39821).status, 401);
        assert.strictEqual(auth.verify(fakeReq(bearer(ADMIN)), 39821).status, 401);
        assert.strictEqual(auth.verify(fakeReq(bearer(newControl)), 39821).scope, 'control');
        assert.strictEqual(auth.verify(fakeReq(bearer(newAdmin)), 39821).scope, 'admin');

        const legacyToken = 'l'.repeat(43);
        auth.setToken(legacyToken);
        assert.strictEqual(auth.verify(fakeReq(bearer(newControl)), 39821).status, 401);
        assert.strictEqual(auth.verify(fakeReq(bearer(newAdmin)), 39821).status, 401);
        assert.deepStrictEqual(auth.verify(fakeReq(bearer(legacyToken)), 39821), {ok: true, scope: 'admin'});
    });

    fs.rmSync(tmpRoot, {recursive: true, force: true});
    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
