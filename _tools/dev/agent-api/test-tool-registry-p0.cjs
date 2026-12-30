'use strict';

/**
 * P0 核心契约测试（吸收 temp/p0-lead/test-core.cjs 的 83 断言 + W-B 的 auth-scope 断言，并补充边界）：
 * - ToolRegistry：37 工具、scope 列表/调用裁决（control 34 / admin 37）、admin-only 集合、写工具 schema（含 P1 新工具）；
 * - 幂等：同 (scope, tool, clientRequestId) 同参数重放/并发只执行一次、冲突、只读不缓存、TTL、错误重放；
 * - observer / beforeCall 钩子与异常隔离；
 * - AgentAuditLogger：脱敏、摘要、readRecent、损坏行、轮转、默认/夹取 limit；
 * - AgentSettingsStore v2：默认、持久化、按 scope 轮换、v1 迁移、损坏/非法字段 .bak 回退；
 * - AgentAuth 双令牌 scope 判定与兼容。
 *
 * 依赖：先由 run-tests.cjs 编译主进程到 temp/agent-api-p0-wd/build（或设置 AGENT_API_BUILD_DIR）。
 * 运行：node _tools/dev/agent-api/test-tool-registry-p0.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {WORK_DIR, agentModule} = require(path.join(__dirname, '_paths.cjs'));

const {
    ToolRegistry,
    TOOL_DEFINITIONS,
    ToolError,
    IDEMPOTENCY_TTL_MS
} = agentModule('ToolRegistry');
const {
    AgentAuditLogger,
    sanitizeAuditValue,
    AGENT_AUDIT_FILE,
    AGENT_AUDIT_MAX_BYTES,
    AGENT_AUDIT_MAX_BACKUPS
} = agentModule('AgentAuditLogger');
const {AgentSettingsStore, AGENT_API_DEFAULT_PORT} = agentModule('AgentSettingsStore');
const {AgentAuth, LOOPBACK_HOST} = agentModule('AgentAuth');

const TMP_ROOT = path.join(WORK_DIR, 'tmp-core');
fs.rmSync(TMP_ROOT, {recursive: true, force: true});
fs.mkdirSync(TMP_ROOT, {recursive: true});
let dirSeq = 0;
function freshDir(label) {
    const dir = path.join(TMP_ROOT, `${label}-${++dirSeq}`);
    fs.mkdirSync(dir, {recursive: true});
    return dir;
}

let passed = 0;
let failed = 0;
const failures = [];

function ok(cond, msg) {
    if (cond) {
        passed++;
    } else {
        failed++;
        failures.push(msg || 'ok assertion failed');
        console.error(`  FAIL  ${msg || 'ok assertion failed'}`);
    }
}

function eq(actual, expected, msg) {
    try {
        assert.deepStrictEqual(actual, expected);
        passed++;
    } catch (error) {
        failed++;
        failures.push(`${msg || 'eq'}: ${error.message.split('\n').slice(0, 6).join(' | ')}`);
        console.error(`  FAIL  ${msg || 'eq'}: ${error.message.split('\n').slice(0, 6).join(' | ')}`);
    }
}

function throwsType(fn, type, msg) {
    try {
        fn();
        ok(false, msg || 'expected throw');
    } catch (error) {
        ok(error instanceof type, `${msg || 'throw'} (expected ${type.name}, got ${error && error.name})`);
    }
}

async function section(name, fn) {
    console.log(`\n[${name}]`);
    try {
        await fn();
    } catch (error) {
        failed++;
        failures.push(`SECTION ${name}: ${error && error.stack ? error.stack : error}`);
        console.error(`  SECTION FAIL  ${name}: ${error && error.stack ? error.stack : error}`);
    }
}

const ADMIN_ONLY = ['library_add_tracks', 'library_add_folder', 'analysis_run'];
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

function fakeReq(headers) {
    return {headers};
}

function bearer(token, port = 39821) {
    return {host: `${LOOPBACK_HOST}:${port}`, authorization: `Bearer ${token}`};
}

(async () => {
    // =====================================================================
    await section('ToolRegistry scope & list', async () => {
        eq(TOOL_DEFINITIONS.length, 37, 'tool count');
        const registry = new ToolRegistry();
        eq(registry.list().length, 37, 'list all 37');
        eq(registry.list('admin').length, 37, 'admin sees 37');
        const controlTools = registry.list('control');
        eq(controlTools.length, 34, 'control sees 34');
        for (const adminOnly of ADMIN_ONLY) {
            ok(!controlTools.some(t => t.name === adminOnly), 'control list excludes ' + adminOnly);
        }
        ok(controlTools.every(t => t.requiredScope === 'control'), 'control list scope');
        ok(TOOL_DEFINITIONS.some(t => t.name === 'playback_play_track' && t.requiredScope === 'control'), 'new queue tool control');
        ok(TOOL_DEFINITIONS.some(t => t.name === 'playback_get_operation' && t.requiredScope === 'control'), 'op tool control');
        ok(TOOL_DEFINITIONS.some(t => t.name === 'job_status' && t.requiredScope === 'control'), 'job_status control');
        ok(TOOL_DEFINITIONS.some(t => t.name === 'job_cancel' && t.requiredScope === 'control'), 'job_cancel control');
        ok(TOOL_DEFINITIONS.some(t => t.name === 'playback_cancel_pending' && t.requiredScope === 'control'), 'cancel pending tool control');
        ok(TOOL_DEFINITIONS.some(t => t.name === 'playback_wait_for_change' && t.requiredScope === 'control'), 'wait for change tool control');
        ok(TOOL_DEFINITIONS.some(t => t.name === 'library_similar_tracks' && t.requiredScope === 'control'), 'similar tool control');
        ok(registry.list().every(t => t.requiredScope === 'control' || t.requiredScope === 'admin'), 'internal list exposes requiredScope');
        eq(TOOL_DEFINITIONS.filter(t => t.requiredScope === 'admin').map(t => t.name).sort(), [...ADMIN_ONLY].sort(), 'admin-only definitions');
        eq(controlTools.map(t => t.name), TOOL_DEFINITIONS.filter(t => t.requiredScope === 'control').map(t => t.name), 'control list order');

        // 新增写工具 schema 参数与读工具边界
        const defMap = new Map(TOOL_DEFINITIONS.map(t => [t.name, t]));
        const stateSchema = defMap.get('playback_get_state').inputSchema.properties;
        eq(stateSchema.queueLimit.maximum, 500, 'queueLimit max 500');
        eq(stateSchema.upcomingLimit.maximum, 20, 'upcomingLimit max 20');
        eq(stateSchema.upcomingLimit.minimum, 0, 'upcomingLimit min 0');
        eq(Object.prototype.hasOwnProperty.call(stateSchema, 'clientRequestId'), false, 'read tool has no clientRequestId');
        const playSchema = defMap.get('playlist_play').inputSchema.properties;
        eq(playSchema.queueMode.enum, ['replace', 'append', 'insertNext'], 'queueMode enum');
        eq(playSchema.persistExplore.type, 'boolean', 'persistExplore type');
        eq(playSchema.clientRequestId.type, 'string', 'playlist_play clientRequestId');
        eq(defMap.get('playback_play_track').inputSchema.properties.queueMode.enum, ['insertNext', 'replace'], 'play_track queueMode enum');
        eq(defMap.get('library_add_tracks').inputSchema.properties.clientRequestId.maxLength, 128, 'clientRequestId maxLength');
        for (const name of ['library_add_tracks', 'library_add_folder', 'analysis_run']) {
            const props = defMap.get(name).inputSchema.properties;
            eq(props.wait.type, 'boolean', `${name} wait schema`);
            eq([props.waitMs.type, props.waitMs.minimum, props.waitMs.maximum], ['integer', 0, 600000], `${name} waitMs schema`);
        }
        eq(defMap.get('job_status').annotations.readOnlyHint, true, 'job_status read-only');
        eq(defMap.get('job_cancel').annotations.readOnlyHint, false, 'job_cancel write');
        eq(defMap.get('job_status').inputSchema.required, ['jobId'], 'job_status requires jobId');
        eq(defMap.get('job_cancel').inputSchema.required, ['jobId'], 'job_cancel requires jobId');
        // P1：playback_cancel_pending 为写工具（control，支持 clientRequestId）；playback_wait_for_change 为只读
        const cancelDef = defMap.get('playback_cancel_pending');
        eq(cancelDef.annotations.readOnlyHint, false, 'cancel_pending is a write tool');
        eq(cancelDef.annotations.idempotentHint, true, 'cancel_pending idempotentHint');
        eq(cancelDef.inputSchema.required, undefined, 'cancel_pending takes no required args');
        eq(cancelDef.inputSchema.properties.clientRequestId.type, 'string', 'cancel_pending exposes clientRequestId');
        eq(cancelDef.inputSchema.additionalProperties, false, 'cancel_pending rejects extra args');
        const waitDef = defMap.get('playback_wait_for_change');
        eq(waitDef.annotations.readOnlyHint, true, 'wait_for_change is read-only');
        eq(waitDef.inputSchema.required, ['sinceRevision'], 'wait requires sinceRevision');
        eq(waitDef.inputSchema.properties.sinceRevision.type, 'integer', 'sinceRevision integer');
        eq(waitDef.inputSchema.properties.sinceRevision.minimum, 0, 'sinceRevision min 0');
        eq(waitDef.inputSchema.properties.timeoutMs.type, 'integer', 'timeoutMs integer');
        eq(waitDef.inputSchema.properties.timeoutMs.minimum, 0, 'timeoutMs min 0');
        eq(waitDef.inputSchema.properties.timeoutMs.maximum, 25000, 'timeoutMs max 25000');
        eq(Object.prototype.hasOwnProperty.call(waitDef.inputSchema.properties, 'clientRequestId'), false,
            'wait_for_change read tool has no clientRequestId');
        const similarSchema = defMap.get('library_similar_tracks').inputSchema;
        eq(similarSchema.required, ['seed'], 'similar seed required');
        eq(similarSchema.properties.k.minimum, 1, 'similar k min 1');
        eq(similarSchema.properties.k.maximum, 50, 'similar k max 50');
        eq(similarSchema.properties.explain.type, 'boolean', 'similar explain boolean');
        eq(similarSchema.properties.pool.type, 'array', 'similar pool array');
        eq(defMap.get('library_similar_tracks').annotations.readOnlyHint, true, 'similar readOnly');
        // P1 B1/B2：全部新工具为 control；读工具无 clientRequestId，写工具必带
        for (const name of ['library_get_track', 'library_get_favorites', 'library_get_recent',
            'library_set_favorite', 'library_create_playlist', 'library_add_to_playlist',
            'library_remove_from_playlist', 'library_rename_playlist']) {
            eq(defMap.get(name).requiredScope, 'control', `${name} scope`);
        }
        eq(defMap.get('library_get_track').annotations.readOnlyHint, true, 'get_track read-only');
        eq(defMap.get('library_get_favorites').annotations.readOnlyHint, true, 'get_favorites read-only');
        eq(defMap.get('library_get_recent').annotations.readOnlyHint, true, 'get_recent read-only');
        eq(defMap.get('library_set_favorite').annotations.readOnlyHint, false, 'set_favorite write');
        eq(defMap.get('library_set_favorite').inputSchema.required, ['track', 'favorite'], 'set_favorite required');
        eq(defMap.get('library_get_favorites').inputSchema.properties.limit.maximum, 100, 'favorites limit max 100');
        eq(defMap.get('library_get_recent').inputSchema.properties.limit.maximum, 100, 'recent limit max 100');
        eq(defMap.get('library_create_playlist').inputSchema.required, ['name'], 'create_playlist required');
        eq(defMap.get('library_rename_playlist').inputSchema.required, ['playlist', 'newName'], 'rename_playlist required');
        for (const def of TOOL_DEFINITIONS) {
            const props = def.inputSchema.properties ?? {};
            if (def.annotations.readOnlyHint === true) {
                ok(!('clientRequestId' in props), `${def.name} read-only schema has no clientRequestId`);
            } else {
                ok('clientRequestId' in props, `${def.name} write schema has clientRequestId`);
            }
        }

        // 注册校验
        throwsType(() => registry.register('not_a_tool', () => ({})), Error, 'register unknown tool throws');
        const dup = new ToolRegistry();
        dup.register('playback_pause', () => ({}));
        throwsType(() => dup.register('playback_pause', () => ({})), Error, 'register duplicate tool throws');

        // scope 裁决：control 调 admin-only 被拒且不执行 handler
        let addCalls = 0;
        registry.register('library_add_tracks', (args) => {
            addCalls++;
            return {added: [{filePath: 'x'}], existing: [], failed: [], analysis: {started: true}};
        });
        let r = await registry.call('library_add_tracks', {paths: ['C:/a/b.flac']}, {scope: 'control'});
        eq(r.ok, false, 'control admin-only rejected');
        eq(r.error.code, 'FORBIDDEN', 'FORBIDDEN code');
        eq(r.error.details, {requiredScope: 'admin', scope: 'control'}, 'FORBIDDEN details');
        eq(addCalls, 0, 'handler not executed for control');
        r = await registry.call('library_add_tracks', {paths: ['C:/a/b.flac']}, {scope: 'admin'});
        eq(r.ok, true, 'admin admin-only allowed');
        eq(addCalls, 1, 'handler executed once for admin');

        // control 调普通工具允许；内部省略 scope 跳过校验
        let ctrlCalls = 0;
        registry.register('playback_play_track', (args) => {
            ctrlCalls++;
            return {played: args.track};
        });
        const ctrlResult = await registry.call('playback_play_track', {track: 'r1'}, {scope: 'control'});
        eq(ctrlResult.ok, true, 'control playback tool allowed');
        eq(ctrlCalls, 1, 'control playback handler executed');
        const unscoped = await registry.call('library_add_tracks', {paths: ['C:/a/b.flac']});
        eq(unscoped.ok, true, 'omitted scope skips scope check');
        eq(addCalls, 2, 'unscoped handler executed');
    });

    // =====================================================================
    await section('Idempotency', async () => {
        let pauseCalls = 0;
        const reg2 = new ToolRegistry();
        reg2.register('playback_pause', () => {
            pauseCalls++;
            return {isPlaying: false, queueLength: 3};
        });
        const a1 = await reg2.call('playback_pause', {clientRequestId: 'k1'}, {scope: 'control'});
        const a2 = await reg2.call('playback_pause', {clientRequestId: 'k1'}, {scope: 'control'});
        eq(a1.ok, true, 'pause first ok');
        eq(a2.ok, true, 'pause replay ok');
        eq(a1.data, a2.data, 'pause replay same data');
        eq(pauseCalls, 1, 'idempotent replay executes once');

        let seekCalls = 0;
        const seenSeekArgs = [];
        reg2.register('playback_seek', (args) => {
            seekCalls++;
            seenSeekArgs.push({...args});
            return {position: args.position};
        });
        const s1 = await reg2.call('playback_seek', {position: 5, clientRequestId: 'seek-1'}, {scope: 'control'});
        const s1b = await reg2.call('playback_seek', {position: 5, clientRequestId: 'seek-1'}, {scope: 'control'});
        eq(s1.ok, true, 'seek first ok');
        eq(s1b.ok, true, 'seek replay ok');
        eq(seekCalls, 1, 'seek replay executes once');
        eq(seenSeekArgs[0], {position: 5}, 'handler does not see clientRequestId');
        // 参数键顺序不影响同一性
        const s1c = await reg2.call('playback_seek', {clientRequestId: 'seek-1', position: 5}, {scope: 'control'});
        eq(s1c.ok, true, 'key-order-insensitive replay ok');
        eq(seekCalls, 1, 'key-order-insensitive replay executes once');
        const s2 = await reg2.call('playback_seek', {position: 6, clientRequestId: 'seek-1'}, {scope: 'control'});
        eq(s2.ok, false, 'conflict rejected');
        eq(s2.error.code, 'INVALID_ARGUMENT', 'conflict code');
        eq(s2.error.details.reason, 'IDEMPOTENCY_KEY_CONFLICT', 'conflict reason');
        eq(seekCalls, 1, 'conflict does not execute');
        const s3 = await reg2.call('playback_seek', {position: 6, clientRequestId: 'seek-2'}, {scope: 'control'});
        eq(s3.ok, true, 'new key executes');
        eq(seekCalls, 2, 'new key increments calls');
        const sBad = await reg2.call('playback_seek', {position: 6, clientRequestId: 123}, {scope: 'control'});
        eq(sBad.ok, false, 'non-string clientRequestId rejected');
        eq(sBad.error.code, 'INVALID_ARGUMENT', 'non-string clientRequestId code');
        for (const [bad, label] of [['', 'empty'], ['x'.repeat(129), 'too long'], [null, 'null'], [{}, 'object']]) {
            const r = await reg2.call('playback_seek', {position: 7, clientRequestId: bad}, {scope: 'control'});
            eq(r.ok, false, `invalid clientRequestId ${label} rejected`);
            eq(r.error.code, 'INVALID_ARGUMENT', `invalid clientRequestId ${label} code`);
        }
        eq(seekCalls, 2, 'invalid clientRequestId never executes handler');

        let nextCalls = 0;
        reg2.register('playback_next', () => new Promise(resolve => setTimeout(() => {
            nextCalls++;
            resolve({okMarker: true});
        }, 40)));
        const [n1, n2] = await Promise.all([
            reg2.call('playback_next', {clientRequestId: 'n-1'}, {scope: 'control'}),
            reg2.call('playback_next', {clientRequestId: 'n-1'}, {scope: 'control'})
        ]);
        eq(nextCalls, 1, 'concurrent duplicate executes once');
        eq(n1.ok, true, 'concurrent first ok');
        eq(n2.ok, true, 'concurrent second ok');
        eq(n1.data, n2.data, 'concurrent same data');

        let sysCalls = 0;
        reg2.register('system_info', () => {
            sysCalls++;
            return {name: 'harmonic'};
        });
        await reg2.call('system_info', {clientRequestId: 'same'}, {scope: 'control'});
        await reg2.call('system_info', {clientRequestId: 'same'}, {scope: 'control'});
        eq(sysCalls, 2, 'read-only not cached');
        await reg2.call('system_info', {clientRequestId: 'same'}, {scope: 'control'});
        eq(sysCalls, 3, 'read-only same key executes every time');

        // P1：playback_wait_for_change 是只读工具，带 clientRequestId 也只忽略、不缓存
        let waitCalls = 0;
        reg2.register('playback_wait_for_change', (args) => {
            waitCalls++;
            return {changed: true, revision: 2, state: {revision: 2}, echo: args};
        });
        const w1 = await reg2.call('playback_wait_for_change', {sinceRevision: 0, clientRequestId: 'wait-same'}, {scope: 'control'});
        const w2 = await reg2.call('playback_wait_for_change', {sinceRevision: 0, clientRequestId: 'wait-same'}, {scope: 'control'});
        eq(w1.ok, true, 'wait first ok');
        eq(w2.ok, true, 'wait second ok');
        eq(waitCalls, 2, 'wait_for_change never cached / never swallowed by idempotency');
        eq(w1.data.echo, {sinceRevision: 0}, 'wait handler does not see clientRequestId');

        // P1：playback_cancel_pending 是写工具，同键同参只执行一次并返回首次结果
        let cancelCalls = 0;
        reg2.register('playback_cancel_pending', () => {
            cancelCalls++;
            return {cancelledCount: cancelCalls, cancelled: [{method: 'playback.pause'}]};
        });
        const c1 = await reg2.call('playback_cancel_pending', {clientRequestId: 'cancel-1'}, {scope: 'control'});
        const c2 = await reg2.call('playback_cancel_pending', {clientRequestId: 'cancel-1'}, {scope: 'control'});
        eq(c1.ok, true, 'cancel first ok');
        eq(c2.ok, true, 'cancel replay ok');
        eq(cancelCalls, 1, 'cancel_pending idempotent replay executes once');
        eq(c1.data, c2.data, 'cancel_pending replay returns first result');
        const c3 = await reg2.call('playback_cancel_pending', {}, {scope: 'control'});
        eq(c3.ok, true, 'cancel without key executes again');
        eq(cancelCalls, 2, 'cancel without key increments');

        // 跨 scope 隔离 + admin 裁决
        let folderCalls = 0;
        reg2.register('library_add_folder', () => {
            folderCalls++;
            return {folderPath: 'x', addedCount: 0};
        });
        const ctrl = await reg2.call('library_add_folder', {path: 'C:/x', clientRequestId: 'shared'}, {scope: 'control'});
        eq(ctrl.ok, false, 'control admin-only idempotent call forbidden');
        eq(ctrl.error.code, 'FORBIDDEN', 'control admin-only idempotent FORBIDDEN');
        const adm = await reg2.call('library_add_folder', {path: 'C:/x', clientRequestId: 'shared'}, {scope: 'admin'});
        eq(adm.ok, true, 'admin same key different scope executes');
        eq(folderCalls, 1, 'admin handler executes once');

        // 业务失败也可重放（同键不重复执行）
        let failCalls = 0;
        const regErr = new ToolRegistry();
        regErr.register('playlist_play', () => {
            failCalls++;
            throw new ToolError('TRACK_NOT_FOUND', 'missing', {unresolved: ['x']});
        });
        const e1 = await regErr.call('playlist_play', {tracks: ['x'], clientRequestId: 'err-1'}, {scope: 'control'});
        const e2 = await regErr.call('playlist_play', {tracks: ['x'], clientRequestId: 'err-1'}, {scope: 'control'});
        eq(failCalls, 1, 'business error replay executes handler once');
        eq(e1, e2, 'business error replay identical');
        eq(e1.error.code, 'TRACK_NOT_FOUND', 'business error code preserved');
        eq(e1.error.details, {unresolved: ['x']}, 'business error details preserved');

        // TTL：过期后同键不同参数可重新使用
        eq(IDEMPOTENCY_TTL_MS, 24 * 60 * 60 * 1000, 'idempotency TTL 24h');
        let clock = 1_000_000;
        let ttlCalls = 0;
        const regTtl = new ToolRegistry({now: () => clock});
        regTtl.register('playback_seek', (args) => {
            ttlCalls++;
            return {position: args.position};
        });
        await regTtl.call('playback_seek', {position: 1, clientRequestId: 'ttl-1'}, {scope: 'control'});
        clock += IDEMPOTENCY_TTL_MS + 1;
        const ttlAfter = await regTtl.call('playback_seek', {position: 2, clientRequestId: 'ttl-1'}, {scope: 'control'});
        eq(ttlAfter.ok, true, 'expired idempotency key reusable');
        eq(ttlCalls, 2, 'expired key executes again');
    });

    // =====================================================================
    await section('Observer + beforeCall + audit logger', async () => {
        const tmp = freshDir('audit');
        const logger = new AgentAuditLogger(tmp, {maxBytes: 2000, maxBackups: 2});
        eq(logger.filePath, path.join(tmp, AGENT_AUDIT_FILE), 'audit file path');
        eq(AGENT_AUDIT_MAX_BYTES, 2 * 1024 * 1024, 'audit max bytes default constant');
        eq(AGENT_AUDIT_MAX_BACKUPS, 3, 'audit max backups default constant');
        const events = [];
        const beforeInfos = [];
        const reg3 = new ToolRegistry({
            beforeCall: (info) => {
                beforeInfos.push({tool: info.tool, scope: info.scope, args: {...info.args}});
                return {isPlaying: true, current: 'Old Song', currentIndex: 0, queueLength: 3, mode: 'sequence'};
            },
            observer: (e) => {
                events.push(e);
                logger.recordCall(e);
            }
        });
        reg3.register('playback_seek', (args) => ({
            isPlaying: false, current: {title: 'New Song', artist: 'A'}, currentIndex: 1, queueLength: 3,
            position: 5, duration: 100, volume: 0.7, mode: 'sequence', revision: 2, upcoming: [], upcomingCount: 0, upcomingMode: 'exact'
        }));
        await reg3.call('playback_seek', {position: 5, clientRequestId: 'audit-1'}, {scope: 'admin'});
        await reg3.call('playback_seek', {position: 5, clientRequestId: 'audit-1'}, {scope: 'admin'});
        eq(events.length, 2, 'observer events count');
        ok(events[0].before && events[0].before.current === 'Old Song', 'event before summary');
        eq(events[1].replayed, true, 'replay event marked');
        eq(events[0].replayed, undefined, 'first event not marked replayed');
        eq(beforeInfos.length, 1, 'beforeCall invoked once for replay pair');
        eq(beforeInfos[0].scope, 'admin', 'beforeCall scope');
        const entries = logger.readRecent(10);
        eq(entries.length, 2, 'audit entries count');
        eq(entries[0].tool, 'playback_seek', 'entry tool');
        eq(entries[0].scope, 'admin', 'entry scope');
        eq(entries[0].ok, true, 'entry ok');
        eq(entries[0].replayed, true, 'entry replayed');
        eq(entries[0].args.position, 5, 'entry args position');
        ok(!('clientRequestId' in entries[0].args), 'clientRequestId not audited in args');
        ok(entries[0].result && entries[0].result.isPlaying === false && entries[0].result.current === 'New Song - A', 'audit result summary');
        eq(entries[1].before.current, 'Old Song', 'older entry before summary');

        // 权限失败也写审计；路径只保留文件名
        await reg3.call('library_add_folder', {path: 'C:/users/secret/song.mp3', clientRequestId: 'x'}, {scope: 'control'});
        const failedEntry = logger.readRecent(1)[0];
        eq(failedEntry.ok, false, 'FORBIDDEN entry ok=false');
        eq(failedEntry.errorCode, 'FORBIDDEN', 'FORBIDDEN entry errorCode');
        eq(failedEntry.args.path, 'song.mp3', 'audit path basename');

        // 只读工具不触发 beforeCall、不计入 before
        let sysCalls = 0;
        reg3.register('system_info', () => {
            sysCalls++;
            return {name: 'harmonic'};
        });
        const beforeCountBefore = beforeInfos.length;
        await reg3.call('system_info', {}, {scope: 'control'});
        eq(sysCalls, 1, 'read-only handler executes');
        eq(beforeInfos.length, beforeCountBefore, 'read-only skips beforeCall');
        eq(events[events.length - 1].readOnly, true, 'read-only observer event flag');
        eq(events[events.length - 1].before, undefined, 'read-only event has no before');

        // beforeCall/observer 抛错不阻塞工具执行
        const regThrow = new ToolRegistry({
            beforeCall: () => { throw new Error('before boom'); },
            observer: () => { throw new Error('observer boom'); }
        });
        regThrow.register('playback_pause', () => ({isPlaying: false}));
        const stillOk = await regThrow.call('playback_pause', {}, {scope: 'control'});
        eq(stillOk.ok, true, 'hooks throwing does not block tool call');
        eq(stillOk.data, {isPlaying: false}, 'hooks throwing preserves result');

        // sanitizer
        const san = sanitizeAuditValue({
            apiToken: 'secret',
            nested: {
                authorization: 'Bearer x',
                path: 'C:\\Users\\me\\Music\\a b.mp3',
                arr: ['D:/x/y.flac', 1, 2, 3, 4, 5, 6],
                long: 'z'.repeat(300)
            }
        });
        ok(!('apiToken' in san), 'token key removed');
        ok(!('authorization' in san.nested), 'authorization key removed');
        eq(san.nested.path, 'a b.mp3', 'absolute path basename in sanitizer');
        ok(san.nested.long.endsWith('...') && san.nested.long.length <= 120, 'long truncated');
        ok(Array.isArray(san.nested.arr) && san.nested.arr.length === 6 && san.nested.arr[5].startsWith('...(+'), 'array truncated');
        eq(sanitizeAuditValue(null), null, 'sanitize null');
        eq(sanitizeAuditValue(undefined), null, 'sanitize undefined');
        eq(sanitizeAuditValue(true), true, 'sanitize boolean');
        eq(sanitizeAuditValue(3.5), 3.5, 'sanitize number');
        eq(sanitizeAuditValue({deep: {deeper: {deepest: {x: 1}}}}), {deep: {deeper: {deepest: '[Object]'}}}, 'sanitize depth limit');
        eq(sanitizeAuditValue([1, [2, [3, [4]]]]), [1, [2, [3, '[Array(1)]']]], 'sanitize array depth limit');

        // audit rotation
        const logger2 = new AgentAuditLogger(path.join(TMP_ROOT, 'audit-rot'), {maxBytes: 350, maxBackups: 2});
        for (let i = 0; i < 8; i++) {
            logger2.recordCall({
                tool: 'playback_pause', args: {n: i}, scope: 'control', readOnly: false, ok: true, durationMs: 1,
                data: {isPlaying: false, queueLength: 1}
            });
        }
        ok(fs.existsSync(logger2.filePath) && fs.existsSync(logger2.filePath + '.1'), 'audit rotation creates .1');
        ok(fs.existsSync(logger2.filePath + '.2'), 'audit rotation creates .2');
        ok(!fs.existsSync(logger2.filePath + '.3'), 'audit rotation respects maxBackups=2');
        ok(logger2.readRecent(20).length >= 1, 'rotate audit readable');
        const rotatedEntry = logger2.readRecent(1)[0];
        ok(typeof rotatedEntry.ts === 'string' && rotatedEntry.tool === 'playback_pause', 'rotated entry shape');
        ok(Number.isInteger(rotatedEntry.durationMs), 'durationMs integer');

        // readRecent：新的在前、默认/夹取 limit、跳过损坏行、缺失文件返回 []
        const logger3 = new AgentAuditLogger(freshDir('audit-recent'));
        eq(logger3.readRecent(), [], 'missing audit file returns []');
        for (let i = 0; i < 105; i++) {
            logger3.recordCall({
                tool: 'system_info', args: {i}, scope: 'control', readOnly: true, ok: true, durationMs: 1,
                data: {name: 'harmonic'}
            });
        }
        const recentDefault = logger3.readRecent();
        eq(recentDefault.length, 20, 'readRecent default 20');
        eq(recentDefault[0].args.i, 104, 'readRecent newest first');
        eq(recentDefault[0].scope, 'control', 'readRecent scope');
        eq(recentDefault[0].readOnly, true, 'readRecent readOnly');
        eq(logger3.readRecent(1000).length, 100, 'readRecent clamps max 100');
        eq(logger3.readRecent(0).length, 1, 'readRecent clamps min 1');
        eq(logger3.readRecent(-5).length, 1, 'readRecent negative clamps min 1');
        eq(logger3.readRecent(Number.NaN).length, 20, 'readRecent NaN defaults 20');
        fs.appendFileSync(logger3.filePath, '{broken line\n', 'utf8');
        const afterCorrupt = logger3.readRecent(2);
        eq(afterCorrupt.length, 2, 'readRecent skips corrupt line and still fills limit with valid entries');
        eq(afterCorrupt[0].args.i, 104, 'readRecent skips trailing corrupt line and returns last valid');
        eq(afterCorrupt[1].args.i, 103, 'readRecent second entry is previous valid');

        // recordCall 失败不写 result；错误码/结果摘要字段
        const logger4 = new AgentAuditLogger(freshDir('audit-error'));
        logger4.recordCall({
            tool: 'analysis_run', args: {}, scope: 'admin', readOnly: false, ok: false, durationMs: 5,
            errorCode: 'FORBIDDEN', error: {code: 'FORBIDDEN', message: 'no'}
        });
        const errEntry = logger4.readRecent(1)[0];
        eq(errEntry.ok, false, 'failed audit entry ok=false');
        eq(errEntry.errorCode, 'FORBIDDEN', 'failed audit entry errorCode');
        ok(!('result' in errEntry), 'failed audit entry has no result');
        ok(typeof errEntry.ts === 'string' && !Number.isNaN(Date.parse(errEntry.ts)), 'audit ts ISO');
        ok(!('message' in errEntry) && !JSON.stringify(errEntry).includes('"message"'), 'audit does not store error message field');
    });

    // =====================================================================
    await section('AgentSettingsStore v2', async () => {
        const dir = freshDir('settings');
        const store = new AgentSettingsStore(dir);
        const s0 = store.load();
        eq(s0.version, 2, 'settings version 2');
        eq(s0.enabled, true, 'settings default enabled');
        eq(s0.port, 39821, 'settings default port');
        eq(s0.port, AGENT_API_DEFAULT_PORT, 'settings default port constant');
        ok(TOKEN_RE.test(s0.tokens.control) && TOKEN_RE.test(s0.tokens.admin), 'tokens valid');
        ok(s0.tokens.control !== s0.tokens.admin, 'tokens distinct');
        ok(!('token' in s0), 'no legacy token field');
        const stored = store.load();
        eq(stored.tokens, s0.tokens, 'persisted');
        const upd = store.update({port: 39999, enabled: false});
        eq(upd.port, 39999, 'update port');
        eq(upd.enabled, false, 'update enabled');
        eq(upd.tokens, s0.tokens, 'update keeps tokens');
        const rotC = store.rotateToken('control');
        eq(rotC.tokens.control !== s0.tokens.control, true, 'rotate control changes control');
        eq(rotC.tokens.admin, s0.tokens.admin, 'rotate control keeps admin');
        const rotA = store.rotateToken('admin');
        eq(rotA.tokens.control, rotC.tokens.control, 'rotate admin keeps control');
        eq(rotA.tokens.admin !== rotC.tokens.admin, true, 'rotate admin changes admin');
        let badScope = false;
        try {
            store.rotateToken('root');
        } catch (e) {
            badScope = e instanceof TypeError;
        }
        ok(badScope, 'invalid scope rejected');
        for (const bad of ['', undefined, null, 1, {}, []]) {
            let threw = false;
            try {
                store.rotateToken(bad);
            } catch (e) {
                threw = e instanceof TypeError;
            }
            ok(threw, `rotateToken(${String(bad)}) TypeError`);
        }
        const onDisk = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
        eq(onDisk.version, 2, 'persisted version 2');
        eq(onDisk.tokens, rotA.tokens, 'persisted rotated tokens');
        eq(rotA.grace, undefined, 'default rotate has no grace record');
        eq(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), [], 'no leftover tmp files');

        // 轮换宽限（D3）：默认 0 即时失效；graceSeconds 保留旧令牌记录，v2 可选字段
        const graceDir = freshDir('settings-grace');
        const graceNow = Date.parse('2026-12-30T12:00:00.000Z');
        const graceStore = new AgentSettingsStore(graceDir, {now: () => new Date(graceNow)});
        const g0 = graceStore.load();
        const g1 = graceStore.rotateToken('admin', {graceSeconds: 90});
        eq(g1.tokens.admin !== g0.tokens.admin, true, 'grace rotate changes admin');
        eq(g1.grace.admin.token, g0.tokens.admin, 'grace keeps old admin token');
        eq(g1.grace.admin.rotatedAt, '2026-12-30T12:00:00.000Z', 'grace rotatedAt');
        eq(g1.grace.admin.expiresAt, '2026-12-30T12:01:30.000Z', 'grace expiresAt');
        eq(g1.grace.control, undefined, 'other scope has no grace');
        eq(JSON.parse(fs.readFileSync(graceStore.filePath, 'utf8')).grace.admin.token, g0.tokens.admin, 'grace persisted in config');
        const g2 = graceStore.rotateToken('admin');
        eq(g2.grace, undefined, 'graceSeconds 0 clears grace');
        for (const badGrace of [-1, 3601, 1.5, '60']) {
            let badThrew = false;
            try {
                graceStore.rotateToken('admin', {graceSeconds: badGrace});
            } catch (e) {
                badThrew = e instanceof RangeError || e instanceof TypeError;
            }
            ok(badThrew, `invalid graceSeconds ${String(badGrace)} rejected`);
        }

        // v1 migration
        const v1dir = freshDir('settings-v1');
        const oldToken = 'A'.repeat(43);
        fs.writeFileSync(path.join(v1dir, 'agent-api-settings.json'), JSON.stringify({
            version: 1, enabled: true, port: 39998, token: oldToken,
            createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z'
        }));
        const migrated = new AgentSettingsStore(v1dir).load();
        eq(migrated.version, 2, 'migrated version 2');
        eq(migrated.tokens.admin, oldToken, 'v1 token kept as admin');
        ok(migrated.tokens.control !== oldToken && migrated.tokens.control.length >= 32, 'v1 admin preserved, control new');
        ok(TOKEN_RE.test(migrated.tokens.control), 'migrated control token format');
        eq(migrated.port, 39998, 'migrated port kept');
        eq(migrated.createdAt, '2026-01-01T00:00:00.000Z', 'migrated createdAt kept');
        eq(migrated.enabled, true, 'migrated enabled kept');
        const persisted = JSON.parse(fs.readFileSync(path.join(v1dir, 'agent-api-settings.json'), 'utf8'));
        eq(persisted.version, 2, 'v1 migration persisted version 2');
        eq(persisted.tokens.admin, oldToken, 'v1 migration persisted admin token');
        eq(persisted.tokens.control, migrated.tokens.control, 'v1 migration persisted control token');
        ok(!fs.existsSync(path.join(v1dir, 'agent-api-settings.json.bak')), 'valid v1 migration no .bak');

        // corrupt file backup
        const badDir = freshDir('settings-bad');
        fs.writeFileSync(path.join(badDir, 'agent-api-settings.json'), '{not json');
        const recovered = new AgentSettingsStore(badDir).load();
        eq(recovered.version, 2, 'corrupt fallback version 2');
        ok(fs.existsSync(path.join(badDir, 'agent-api-settings.json.bak')), 'corrupt config backed up');
        eq(fs.readFileSync(path.join(badDir, 'agent-api-settings.json.bak'), 'utf8'), '{not json', 'corrupt backup content');
        eq(JSON.parse(fs.readFileSync(path.join(badDir, 'agent-api-settings.json'), 'utf8')), recovered, 'corrupt fallback persisted');

        // 非法 v2 字段回退
        const invDir = freshDir('settings-invalid');
        const invStore = new AgentSettingsStore(invDir);
        fs.writeFileSync(invStore.filePath, JSON.stringify({
            version: 2, enabled: 'yes', port: 80,
            tokens: {control: 'short', admin: 'short'},
            createdAt: 'x', updatedAt: 'x'
        }));
        const invRecovered = invStore.load();
        eq(invRecovered.version, 2, 'invalid v2 fallback version 2');
        eq(invRecovered.enabled, true, 'invalid v2 fallback enabled');
        eq(invRecovered.port, 39821, 'invalid v2 fallback port');
        ok(TOKEN_RE.test(invRecovered.tokens.control) && TOKEN_RE.test(invRecovered.tokens.admin), 'invalid v2 fallback tokens');
        ok(fs.existsSync(invStore.filePath + '.bak'), 'invalid v2 backed up');
    });

    // =====================================================================
    await section('AgentAuth dual-token scope', async () => {
        const CONTROL = 'c'.repeat(43);
        const ADMIN = 'a'.repeat(43);
        const PORT = 39821;

        // tokens object returns admin/control scopes respectively
        const auth = new AgentAuth({control: CONTROL, admin: ADMIN});
        const admin = auth.verify(fakeReq(bearer(ADMIN, PORT)), PORT);
        eq(admin.ok, true, 'admin auth ok');
        eq(admin.scope, 'admin', 'admin scope');
        const control = auth.verify(fakeReq(bearer(CONTROL, PORT)), PORT);
        eq(control.ok, true, 'control auth ok');
        eq(control.scope, 'control', 'control scope');
        const wrong = auth.verify(fakeReq(bearer('x'.repeat(43), PORT)), PORT);
        eq(wrong.ok, false, 'wrong token rejected');
        eq(wrong.status, 401, 'wrong token status');
        eq(wrong.scope, undefined, 'wrong token no scope');
        eq(wrong.headers['WWW-Authenticate'], 'Bearer', 'wrong token WWW-Authenticate');
        eq(wrong.message, 'Unauthorized', 'wrong token message');

        // legacy single-string constructor yields admin scope
        const legacy = new AgentAuth(ADMIN);
        const legacyResult = legacy.verify(fakeReq(bearer(ADMIN, PORT)), PORT);
        eq(legacyResult.ok, true, 'legacy auth ok');
        eq(legacyResult.scope, 'admin', 'legacy scope admin');
        eq(legacy.verify(fakeReq(bearer(CONTROL, PORT)), PORT).status, 401, 'legacy rejects other token');

        // identical tokens resolve to admin
        const same = 's'.repeat(43);
        const sameAuth = new AgentAuth({control: same, admin: same});
        eq(sameAuth.verify(fakeReq(bearer(same, PORT)), PORT).scope, 'admin', 'identical tokens -> admin');

        // setTokens updates both tokens; old tokens immediately invalid
        const rotAuth = new AgentAuth({control: CONTROL, admin: ADMIN});
        const newControl = 'n'.repeat(43);
        const newAdmin = 'm'.repeat(43);
        rotAuth.setTokens({control: newControl, admin: newAdmin});
        eq(rotAuth.verify(fakeReq(bearer(CONTROL, PORT)), PORT).status, 401, 'setTokens old control 401');
        eq(rotAuth.verify(fakeReq(bearer(ADMIN, PORT)), PORT).status, 401, 'setTokens old admin 401');
        eq(rotAuth.verify(fakeReq(bearer(newControl, PORT)), PORT).scope, 'control', 'setTokens new control scope');
        eq(rotAuth.verify(fakeReq(bearer(newAdmin, PORT)), PORT).scope, 'admin', 'setTokens new admin scope');

        // 轮换宽限（D3）：旧令牌在宽限期内按原 scope 认证并带 grace 信息；到期 401；setTokens 默认清空
        let graceNowMs = Date.parse('2026-12-30T12:00:00.000Z');
        const oldControl = 'o'.repeat(43);
        const oldAdmin = 'p'.repeat(43);
        const graceAuth = new AgentAuth({control: newControl, admin: newAdmin}, {
            grace: {
                control: {token: oldControl, rotatedAt: '2026-12-30T11:59:00.000Z', expiresAt: '2026-12-30T12:05:00.000Z'},
                admin: {token: oldAdmin, rotatedAt: '2026-12-30T11:59:00.000Z', expiresAt: '2026-12-30T12:05:00.000Z'}
            },
            now: () => new Date(graceNowMs)
        });
        const graceControl = graceAuth.verify(fakeReq(bearer(oldControl, PORT)), PORT);
        eq(graceControl.ok, true, 'grace old control ok');
        eq(graceControl.scope, 'control', 'grace old control scope');
        eq(graceControl.grace.remainingSeconds, 300, 'grace remaining 300s');
        eq(graceControl.grace.expiresAt, '2026-12-30T12:05:00.000Z', 'grace expiresAt');
        eq(graceAuth.verify(fakeReq(bearer(oldAdmin, PORT)), PORT).scope, 'admin', 'grace old admin scope');
        eq(graceAuth.verify(fakeReq(bearer(newControl, PORT)), PORT).grace, undefined, 'current token has no grace marker');
        graceNowMs = Date.parse('2026-12-30T12:05:00.000Z');
        eq(graceAuth.verify(fakeReq(bearer(oldControl, PORT)), PORT).status, 401, 'grace expired 401');
        eq(graceAuth.verify(fakeReq(bearer(oldAdmin, PORT)), PORT).status, 401, 'grace expired admin 401');
        graceAuth.setTokens({control: newControl, admin: newAdmin}, {
            admin: {token: oldAdmin, rotatedAt: '2026-12-30T12:05:00.000Z', expiresAt: '2026-12-30T12:06:00.000Z'}
        });
        eq(graceAuth.verify(fakeReq(bearer(oldAdmin, PORT)), PORT).grace.remainingSeconds, 60, 'setTokens grace applied');
        graceAuth.setTokens({control: newControl, admin: newAdmin});
        eq(graceAuth.verify(fakeReq(bearer(oldAdmin, PORT)), PORT).status, 401, 'setTokens without grace clears grace');

        // legacy setToken keeps single-token mode
        const legacyAuth = new AgentAuth({control: CONTROL, admin: ADMIN});
        const legacyToken = 'l'.repeat(43);
        legacyAuth.setToken(legacyToken);
        eq(legacyAuth.verify(fakeReq(bearer(CONTROL, PORT)), PORT).status, 401, 'setToken old control 401');
        eq(legacyAuth.verify(fakeReq(bearer(ADMIN, PORT)), PORT).status, 401, 'setToken old admin 401');
        const setTokenResult = legacyAuth.verify(fakeReq(bearer(legacyToken, PORT)), PORT);
        eq(setTokenResult.ok, true, 'setToken legacy ok');
        eq(setTokenResult.scope, 'admin', 'setToken legacy scope admin');

        // Origin -> 403, bad Host -> 403, missing/malformed Authorization -> 401
        const origin = new AgentAuth({control: CONTROL, admin: ADMIN});
        const withOrigin = origin.verify(fakeReq({...bearer(ADMIN, PORT), origin: 'http://127.0.0.1:14561'}), PORT);
        eq(withOrigin.status, 403, 'Origin 403');
        eq(withOrigin.code, 'FORBIDDEN', 'Origin FORBIDDEN');
        eq(withOrigin.scope, undefined, 'Origin no scope');
        for (const host of ['evil.example', `localhost:${PORT}`, `127.0.0.1:${PORT + 1}`, undefined]) {
            eq(origin.verify(fakeReq({...bearer(ADMIN, PORT), host}), PORT).status, 403, `bad host ${String(host)}`);
        }
        for (const headers of [
            {host: `127.0.0.1:${PORT}`},
            {...bearer(ADMIN, PORT), authorization: `Basic ${ADMIN}`},
            {...bearer(ADMIN, PORT), authorization: 'Bearer'},
            {...bearer(ADMIN, PORT), authorization: `Bearer ${ADMIN} extra`}
        ]) {
            const result = origin.verify(fakeReq(headers), PORT);
            eq(result.status, 401, 'malformed auth 401');
            eq(result.scope, undefined, 'malformed auth no scope');
        }
        eq(origin.verify(fakeReq(bearer(ADMIN, PORT)), 0).status, 403, 'not-ready port 403');
    });

    // =====================================================================
    if (failed === 0) {
        fs.rmSync(TMP_ROOT, {recursive: true, force: true});
    } else {
        console.error(`\n（调试临时目录保留：${TMP_ROOT}）`);
    }
    console.log(`\nSUMMARY: ${passed} assertions passed, ${failed} failed`);
    if (failures.length > 0) {
        console.log('FAILURES:');
        for (const failure of failures) console.log(`- ${failure}`);
    }
    process.exit(failed === 0 ? 0 : 1);
})();
