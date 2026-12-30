/**
 * P1 曲库标识与相似推荐（B3/B4）隔离测试：
 * - 真实 LibraryCacheManager：contentId 生成、持久化/重载、mtime 改动/移动重扫后的内容重关联、
 *   旧缓存 fallback、并发去重、失败/网络盘容错、增量后台补齐、10k 索引性能；
 * - AgentLibraryService resolver：fileId / contentId / filePath 统一引用解析与惰性补齐；
 * - SimilarityService：pool 候选池、explain 分量、与 radio 同分；
 * - library_similar_tracks：库内过滤（排除不在曲库的电台曲目）、pool、10k 延迟。
 *
 * 所有 fixture 都在 temp/agent-api-p0-wd 下的独立临时目录，不读写真实曲库/用户数据。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const Module = require('module');
const {performance} = require('perf_hooks');

const {WORK_DIR, BUILD_DIR} = require(path.join(__dirname, '_paths.cjs'));

const ROOT = path.join(WORK_DIR, 'library-identity-fixtures');
const USER_DATA = path.join(ROOT, 'userData');
fs.rmSync(ROOT, {recursive: true, force: true});
fs.mkdirSync(USER_DATA, {recursive: true});

// LibraryCacheManager 依赖 electron.app.getPath；用 stub 隔离到临时目录
const fakeElectron = {app: {getPath: () => USER_DATA}};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    return originalLoad.apply(this, arguments);
};
const {LibraryCacheManager} = require(path.join(BUILD_DIR, 'services', 'library', 'LibraryCacheManager.js'));
const {computeFileContentId, isContentId, normalizeContentId} = require(path.join(BUILD_DIR, 'services', 'library', 'contentId.js'));
const {SimilarityService} = require(path.join(BUILD_DIR, 'services', 'radio', 'SimilarityService.js'));
const {AgentLibraryService} = require(path.join(BUILD_DIR, 'agent', 'AgentLibraryService.js'));
const {ToolRegistry} = require(path.join(BUILD_DIR, 'agent', 'ToolRegistry.js'));
Module._load = originalLoad;

// ── 断言统计 ──────────────────────────────────────────────
let passed = 0;
let failed = 0;
const failures = [];

function eq(name, actual, expected) {
    try {
        assert.deepStrictEqual(actual, expected);
        passed++;
        process.stdout.write('.');
    } catch (error) {
        failed++;
        failures.push({name, detail: error.message});
        console.log(`\n✗ ${name}\n${error.message.split('\n').slice(0, 10).join('\n')}`);
    }
}

function ok(name, condition, detail) {
    if (condition) {
        passed++;
        process.stdout.write('.');
    } else {
        failed++;
        failures.push({name, detail});
        console.log(`\n✗ ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
    }
}

async function group(name, fn) {
    process.stdout.write(`\n[${name}] `);
    try {
        await fn();
    } catch (error) {
        failed++;
        failures.push({name: `GROUP ${name}`, detail: error.stack || String(error)});
        console.log(`\n✗ GROUP ${name}: ${error.stack || error}`);
    }
}

// ── fixture 辅助 ──────────────────────────────────────────
function ensureDir(dir) {
    fs.mkdirSync(dir, {recursive: true});
}

function writeFile(filePath, content) {
    ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, content);
}

function statOf(filePath) {
    const stats = fs.statSync(filePath);
    return {size: stats.size, mtime: stats.mtime};
}

function sha256Of(content) {
    return `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`;
}

function makeManager(name, initialCache) {
    const cacheFilePath = path.join(ROOT, 'caches', `${name}.json`);
    ensureDir(path.dirname(cacheFilePath));
    if (initialCache) {
        fs.writeFileSync(cacheFilePath, JSON.stringify(initialCache), 'utf8');
    }
    return new LibraryCacheManager(null, {cacheFilePath});
}

function readCache(cacheFilePath) {
    return JSON.parse(fs.readFileSync(cacheFilePath, 'utf8'));
}

function addSimpleTrack(manager, filePath, title, extra = {}) {
    return manager.addTrack(
        {title, artist: 'Identity Artist', album: 'Identity Album', duration: 100, genre: 'Test', ...extra},
        filePath,
        fs.existsSync(filePath) ? statOf(filePath) : {size: 0, mtime: new Date()}
    );
}

// ── AgentLibraryService 轻量替身 ───────────────────────────
class StubLibraryController {
    async getTrackMetadata() { return null; }
    async addTrackToLibrary() { return {success: false, error: 'unused'}; }
    async scanDirectory() { return true; }
}

class StubSettingsController {
    async addMusicFolder() { return {success: true}; }
}

class StubAnalysisController {
    async status() {
        return {running: false, stage: 'idle', environment: {state: 'not-ready'}};
    }
    async run() {
        return {started: false, status: await this.status()};
    }
}

function makeNullSimilarity() {
    return {
        async load() {},
        info() { return null; },
        get status() { return {ready: false, count: 0, model: '', generatedAt: '', dim: 0}; }
    };
}

function makeAgentService(manager, similarity = makeNullSimilarity(), userDataDir = USER_DATA) {
    const service = new AgentLibraryService({
        libraryCacheManager: manager,
        similarity,
        libraryController: new StubLibraryController(),
        settingsController: new StubSettingsController(),
        analysisController: new StubAnalysisController(),
        userDataDir
    });
    const registry = new ToolRegistry();
    service.registerTools(registry);
    return {service, registry};
}

async function resolveOrThrow(service, refs) {
    return service.resolvePlaylistForPlay({tracks: refs});
}

async function resolveError(service, refs) {
    try {
        await service.resolvePlaylistForPlay({tracks: refs});
        return {code: 'OK'};
    } catch (error) {
        return {code: error.code, details: error.details};
    }
}

async function main() {
    // =====================================================================
    await group('contentId 纯函数、格式与 sha256 一致性', async () => {
        const fileA = path.join(ROOT, 'pure', 'alpha.bin');
        writeFile(fileA, 'alpha-content-1');
        const expectedA = sha256Of('alpha-content-1');
        eq('computeFileContentId 等于 raw sha256', await computeFileContentId(fileA), expectedA);
        ok('格式为 sha256:<64 hex>', /^sha256:[0-9a-f]{64}$/.test(expectedA));
        ok('isContentId 接受标准格式', isContentId(expectedA));
        ok('isContentId 拒绝非法格式', !isContentId('md5:abc') && !isContentId('sha256:abc') && !isContentId(123) && !isContentId(''));
        eq('normalizeContentId 小写并 trim', normalizeContentId(`  ${expectedA.toUpperCase()}  `), expectedA);
        eq('normalizeContentId 非法 → null', normalizeContentId('sha256:zz'), null);
        let rejected = false;
        try {
            await computeFileContentId(path.join(ROOT, 'pure', 'missing.bin'));
        } catch {
            rejected = true;
        }
        ok('不可读文件 computeFileContentId reject', rejected);
    });

    // =====================================================================
    await group('ensureContentId / fileId 语义 / 持久化与重载', async () => {
        const fileA = path.join(ROOT, 'persist', 'alpha.mp3');
        writeFile(fileA, 'persist-alpha-content');
        const expectedA = sha256Of('persist-alpha-content');
        const manager = makeManager('persist');
        const stats = statOf(fileA);
        const track = addSimpleTrack(manager, fileA, 'Persist Alpha');
        // fileId 仍为 md5(filePath + size + mtime)
        const manualFileId = crypto.createHash('md5')
            .update(`${fileA}_${stats.size}_${stats.mtime.getTime()}`).digest('hex');
        eq('fileId 语义保留（md5(path_size_mtime)）', track.fileId, manualFileId);
        eq('addTrack 不预计算 contentId', track.contentId, undefined);

        const contentId = await manager.ensureContentId(track);
        eq('ensureContentId 返回内容哈希', contentId, expectedA);
        eq('track.contentId 已写入且格式规范', track.contentId, expectedA);
        eq('计算 contentId 不改变 fileId', track.fileId, manualFileId);
        eq('getTrackByContentId 命中（大小写不敏感）', manager.getTrackByContentId(expectedA.toUpperCase()), track);
        eq('getTrackByContentId 非法格式 → undefined', manager.getTrackByContentId('not-a-content-id'), undefined);
        eq('getTrackByFileId / getTrackByPath 仍可用',
            [manager.getTrackByFileId(manualFileId), manager.getTrackByPath(fileA)], [track, track]);

        await manager.saveCache();
        const saved = readCache(manager.cacheFilePath);
        eq('cache JSON 持久化 contentId', saved.tracks[0].contentId, expectedA);

        const reloaded = makeManager('persist');
        await reloaded.loadCache();
        const reloadedTrack = reloaded.getAllTracks()[0];
        eq('重载后 contentId / fileId / 路径保留',
            [reloadedTrack.contentId, reloadedTrack.fileId, reloadedTrack.filePath],
            [expectedA, manualFileId, fileA]);
        eq('重载后按 contentId 可解析', reloaded.getTrackByContentId(expectedA).fileId, manualFileId);

        // 元数据编辑（文件字节改变）→ contentId 失效，后续补齐按新字节重算
        const beforeUpdateFileId = reloadedTrack.fileId;
        reloaded.updateTrackInCache(fileA, {title: 'Retitled'});
        eq('updateTrackInCache 后旧 contentId 被清除', reloadedTrack.contentId, undefined);
        eq('元数据更新不改变 fileId', reloadedTrack.fileId, beforeUpdateFileId);
        eq('旧 contentId 在重算前不再命中', reloaded.getTrackByContentId(expectedA), undefined);
        const backfilled = await reloaded.backfillContentIds();
        eq('backfill 重算 1 首', [backfilled.computed, backfilled.failed, backfilled.remaining], [1, 0, 0]);
        eq('重算后 contentId 仍等于文件字节哈希', reloadedTrack.contentId, expectedA);
        eq('标题更新保留', reloadedTrack.title, 'Retitled');
    });

    // =====================================================================
    await group('去重并发 / 失败容错 / 网络盘 / limit 与剩余计数', async () => {
        const dir = path.join(ROOT, 'tolerance');
        const good1 = path.join(dir, 'good1.mp3');
        const good2 = path.join(dir, 'good2.mp3');
        const good3 = path.join(dir, 'good3.mp3');
        writeFile(good1, 'good-1');
        writeFile(good2, 'good-2');
        writeFile(good3, 'good-3');
        const dirTrackPath = path.join(dir, 'a-directory.mp3');
        ensureDir(dirTrackPath);
        const missingPath = path.join(dir, 'missing.mp3');
        const manager = makeManager('tolerance');
        const t1 = addSimpleTrack(manager, good1, 'Good 1');
        const t2 = addSimpleTrack(manager, good2, 'Good 2');
        const t3 = addSimpleTrack(manager, good3, 'Good 3');
        const tMissing = addSimpleTrack(manager, missingPath, 'Missing');
        const tDir = addSimpleTrack(manager, dirTrackPath, 'Directory');
        const tNetwork = addSimpleTrack(manager, 'network://drive/x.mp3', 'Network');

        eq('网络盘 ensureContentId 返回 null', await manager.ensureContentId(tNetwork), null);
        ok('网络盘条目保留且无 contentId', manager.getAllTracks().includes(tNetwork) && tNetwork.contentId === undefined);
        eq('不存在文件 ensureContentId 返回 null', await manager.ensureContentId(tMissing), null);
        eq('目录路径 ensureContentId 返回 null', await manager.ensureContentId(tDir), null);
        ok('失败条目不删除、不写脏字段',
            manager.getAllTracks().includes(tMissing) && manager.getAllTracks().includes(tDir)
            && tMissing.contentId === undefined && tDir.contentId === undefined);

        const originalCreateReadStream = fs.createReadStream;
        let opens = 0;
        fs.createReadStream = function (...args) {
            opens++;
            return originalCreateReadStream.apply(fs, args);
        };
        let results;
        try {
            results = await Promise.all([
                manager.ensureContentId(t1),
                manager.ensureContentId(t1.fileId),
                manager.ensureContentId(t1)
            ]);
        } finally {
            fs.createReadStream = originalCreateReadStream;
        }
        eq('并发 ensureContentId 结果一致且等于哈希',
            results, [sha256Of('good-1'), sha256Of('good-1'), sha256Of('good-1')]);
        eq('并发去重：同一文件只打开一次读流', opens, 1);

        const limited = await manager.backfillContentIds({concurrency: 2, limit: 2});
        eq('limit=2 只尝试 2 首（good2/good3）',
            [limited.totalMissing, limited.skipped, limited.attempted, limited.computed, limited.failed, limited.remaining],
            [5, 1, 2, 2, 0, 2]);
        eq('good2/good3 已写入 contentId',
            [t2.contentId, t3.contentId], [sha256Of('good-2'), sha256Of('good-3')]);

        const full = await manager.backfillContentIds({concurrency: 3});
        eq('全量补齐：剩余本地失败 2 首、网络跳过 1 首',
            [full.totalMissing, full.skipped, full.attempted, full.computed, full.failed, full.remaining],
            [3, 1, 2, 0, 2, 2]);
        eq('失败条目不产生 contentId',
            [tMissing.contentId, tDir.contentId, tNetwork.contentId], [undefined, undefined, undefined]);
        eq('所有原始条目仍在曲库', manager.getAllTracks().length, 6);

        // 后台补齐并自动保存
        const bgGood = path.join(ROOT, 'background', 'bg.mp3');
        writeFile(bgGood, 'background-content');
        const bgManager = makeManager('background');
        const bgTrack = addSimpleTrack(bgManager, bgGood, 'Background');
        bgManager.scheduleContentIdBackfill();
        bgManager.scheduleContentIdBackfill(); // 运行中再次触发应合并，不重复并发读取
        const deadline = Date.now() + 5000;
        let bgSaved = null;
        while (Date.now() < deadline) {
            try {
                const parsed = readCache(bgManager.cacheFilePath);
                if (parsed.tracks && parsed.tracks[0] && parsed.tracks[0].contentId) {
                    bgSaved = parsed;
                    break;
                }
            } catch {
                // 尚未首次写盘
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        ok('后台补齐完成后自动保存 contentId 到缓存', bgSaved !== null, bgSaved);
        eq('后台补齐写入正确哈希', bgSaved && bgSaved.tracks[0].contentId, sha256Of('background-content'));
        eq('后台补齐也写入原 track 对象', bgTrack.contentId, sha256Of('background-content'));
    });

    // =====================================================================
    await group('mtime 改动 + 重扫：旧 contentId 经 Agent 解析器仍解析到新 fileId', async () => {
        const fileM = path.join(ROOT, 'mtime', 'm.mp3');
        writeFile(fileM, 'mtime-content-v1');
        const contentId = sha256Of('mtime-content-v1');
        const manager = makeManager('mtime');
        const oldTrack = addSimpleTrack(manager, fileM, 'Mtime Track');
        const oldFileId = oldTrack.fileId;
        eq('初始 ensureContentId', await manager.ensureContentId(oldTrack), contentId);

        const future = new Date(Date.now() + 120000);
        fs.utimesSync(fileM, future, future);
        const newStats = statOf(fileM);
        const newTrack = manager.addTrack({title: 'Mtime Track', artist: 'Identity Artist'}, fileM, newStats);
        ok('mtime 改动后重扫：fileId 变化（旧语义保留）', newTrack.fileId !== oldFileId, [oldFileId, newTrack.fileId]);
        eq('旧 fileId 不再解析（既有 fileId 行为）', manager.getTrackByFileId(oldFileId), undefined);
        eq('新路径条目初始未继承旧 contentId', newTrack.contentId, undefined);

        const {service} = makeAgentService(manager);
        const resolved = await resolveOrThrow(service, [contentId]);
        eq('旧 contentId 经 resolver 解析到重扫后的新曲目',
            [resolved.tracks[0].fileId, resolved.tracks[0].filePath, resolved.tracks[0].contentId],
            [newTrack.fileId, fileM, contentId]);
        eq('解析时已把 contentId 写回新条目', newTrack.contentId, contentId);
        const oldIdError = await resolveError(service, [oldFileId]);
        eq('旧 fileId 仍按既有规则报 TRACK_NOT_FOUND', oldIdError.code, 'TRACK_NOT_FOUND');
        const newIdResolved = await resolveOrThrow(service, [newTrack.fileId]);
        eq('新 fileId 可解析', newIdResolved.tracks[0].fileId, newTrack.fileId);

        // 同 fileId（同 path/size/mtime）重复扫描：保留已有 contentId，无需重算
        const sameAgain = manager.addTrack({title: 'Mtime Track'}, fileM, statOf(fileM));
        eq('相同 fileId 重复扫描继承 contentId', sameAgain.contentId, contentId);
        eq('相同 fileId 保持不变', sameAgain.fileId, newTrack.fileId);
    });

    // =====================================================================
    await group('移动/重命名 + validate/重扫：按内容哈希重关联（旧条目保留或已清理两种路径）', async () => {
        // 路径 A：validate 清理旧条目后再重扫新路径（缓存暂时完全忘记旧 contentId）
        const oldPathA = path.join(ROOT, 'moveA', 'old.mp3');
        const newPathA = path.join(ROOT, 'moveA', 'nested', 'renamed.mp3');
        writeFile(oldPathA, 'move-content-A');
        const contentA = sha256Of('move-content-A');
        const managerA = makeManager('moveA');
        const trackA = addSimpleTrack(managerA, oldPathA, 'Move A');
        const oldIdA = trackA.fileId;
        eq('初始哈希', await managerA.ensureContentId(trackA), contentA);
        ensureDir(path.dirname(newPathA));
        fs.renameSync(oldPathA, newPathA);
        const validation = await managerA.validateCachedTracks();
        eq('validate 识别旧路径失效', validation.invalid.map((i) => i.reason), ['file_not_found']);
        eq('removeInvalidTracks 清理 1 条', managerA.removeInvalidTracks(validation.invalid), 1);
        eq('旧条目清理后曲库为空', managerA.getAllTracks().length, 0);
        eq('无新条目时旧 contentId 解析为 null', await managerA.resolveTrackByContentId(contentA), null);

        const newTrackA = addSimpleTrack(managerA, newPathA, 'Move A');
        ok('新路径 fileId 不同', newTrackA.fileId !== oldIdA);
        const {service: serviceA} = makeAgentService(managerA);
        const resolvedA = await resolveOrThrow(serviceA, [contentA]);
        eq('清理后重扫：旧 contentId 仍解析到新路径曲目',
            [resolvedA.tracks[0].fileId, resolvedA.tracks[0].filePath, resolvedA.tracks[0].contentId],
            [newTrackA.fileId, newPathA, contentA]);

        // 路径 B：旧条目仍在缓存（尚未 validate），新条目加入后同时存在两条同哈希条目
        const oldPathB = path.join(ROOT, 'moveB', 'old.mp3');
        const newPathB = path.join(ROOT, 'moveB', 'renamed.mp3');
        writeFile(oldPathB, 'move-content-B');
        const contentB = sha256Of('move-content-B');
        const managerB = makeManager('moveB');
        const trackB = addSimpleTrack(managerB, oldPathB, 'Move B');
        eq('初始哈希 B', await managerB.ensureContentId(trackB), contentB);
        fs.renameSync(oldPathB, newPathB);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const newTrackB = addSimpleTrack(managerB, newPathB, 'Move B');
        eq('两条同哈希条目暂存', managerB.getAllTracks().length, 2);
        const resolvedB = await managerB.resolveTrackByContentId(contentB);
        eq('优先返回文件仍存在的新条目', resolvedB && resolvedB.fileId, newTrackB.fileId);
        eq('getTrackByContentId 同样优先新条目', managerB.getTrackByContentId(contentB).fileId, newTrackB.fileId);
        await managerB.validateCachedTracks().then((r) => managerB.removeInvalidTracks(r.invalid));
        eq('validate 清理旧路径后只剩新条目', managerB.getAllTracks().map((t) => t.fileId), [newTrackB.fileId]);
        eq('清理后旧 contentId 仍命中新条目', managerB.getTrackByContentId(contentB).fileId, newTrackB.fileId);
    });

    // =====================================================================
    await group('内容改变：旧 contentId 不再错误指向已修改文件', async () => {
        const fileC = path.join(ROOT, 'changed', 'c.mp3');
        writeFile(fileC, 'content-v1');
        const contentV1 = sha256Of('content-v1');
        const contentV2 = sha256Of('content-v2-longer-bytes');
        const manager = makeManager('changed');
        const track = addSimpleTrack(manager, fileC, 'Change Track');
        eq('初始哈希', await manager.ensureContentId(track), contentV1);
        writeFile(fileC, 'content-v2-longer-bytes');
        const future = new Date(Date.now() + 60000);
        fs.utimesSync(fileC, future, future);
        const changedTrack = manager.addTrack({title: 'Change Track'}, fileC, statOf(fileC));
        ok('内容改变重扫：fileId 变化且不继承旧哈希',
            changedTrack.fileId !== track.fileId && changedTrack.contentId === undefined);
        eq('旧 contentId 解析：补齐后仍找不到 → null', await manager.resolveTrackByContentId(contentV1), null);
        eq('补齐已写入新内容哈希', changedTrack.contentId, contentV2);
        eq('新 contentId 解析到当前曲目', (await manager.resolveTrackByContentId(contentV2)).fileId, changedTrack.fileId);
        eq('旧 contentId 仍不可解析', await manager.resolveTrackByContentId(contentV1), null);
    });

    // =====================================================================
    await group('旧缓存（无 contentId）fallback / 搜索不触发哈希 / 惰性补齐触发路径', async () => {
        const fileL = path.join(ROOT, 'legacy', 'legacy.mp3');
        writeFile(fileL, 'legacy-content');
        const contentL = sha256Of('legacy-content');
        const stats = statOf(fileL);
        const legacyCache = {
            lastUpdated: 123,
            scannedDirectories: [path.dirname(fileL)],
            tracks: [{
                fileId: 'legacy-id',
                filePath: fileL,
                fileName: 'legacy.mp3',
                fileSize: stats.size,
                lastModified: stats.mtime.getTime(),
                addedToCache: 100,
                hasCover: false,
                title: 'Legacy Track',
                artist: 'Old Artist'
            }],
            playlists: [],
            ignoredFiles: [],
            statistics: {totalTracks: 1, totalSize: stats.size, totalPlaylists: 0, lastScanTime: 0, scanDuration: 0}
        };
        const manager = makeManager('legacy', legacyCache);
        await manager.loadCache();
        const legacy = manager.getAllTracks()[0];
        eq('旧缓存加载不报错且 contentId 缺省', legacy.contentId, undefined);
        eq('旧缓存 fileId/path 查询保持', [manager.getTrackByFileId('legacy-id').title, manager.getTrackByPath(fileL).fileId],
            ['Legacy Track', 'legacy-id']);
        eq('旧缓存无 contentId 时 getTrackByContentId 返回 undefined', manager.getTrackByContentId(contentL), undefined);

        const {service, registry} = makeAgentService(manager);
        let reads = 0;
        const originalCreateReadStream = fs.createReadStream;
        fs.createReadStream = function (...args) {
            reads++;
            return originalCreateReadStream.apply(fs, args);
        };
        let searchResult;
        try {
            searchResult = await registry.call('library_search_tracks', {});
        } finally {
            fs.createReadStream = originalCreateReadStream;
        }
        ok('搜索成功', searchResult.ok, searchResult);
        eq('library_search_tracks 返回 contentId=null 且不触发文件哈希', searchResult.data.items[0].contentId, null);
        eq('搜索期间未打开任何文件读流（避免每次搜索全量 hash）', reads, 0);

        // 直接用 contentId 引用：lazy 补齐缺失项后命中（无需先 ensureContentId）
        const resolved = await resolveOrThrow(service, [contentL, 'legacy-id', fileL]);
        eq('旧缓存 fileId/filePath fallback 与 contentId 惰性补齐均解析到同一曲目',
            resolved.tracks.map((t) => t.fileId), ['legacy-id', 'legacy-id', 'legacy-id']);
        eq('解析结果暴露规范化 contentId', resolved.tracks.map((t) => t.contentId), [contentL, contentL, contentL]);
        eq('补齐后缓存条目写入 contentId', legacy.contentId, contentL);

        const searchAfter = await registry.call('library_search_tracks', {});
        eq('补齐后搜索返回 contentId', searchAfter.data.items[0].contentId, contentL);
        eq('补齐后按 contentId 同步索引命中', manager.getTrackByContentId(contentL).fileId, 'legacy-id');
    });

    // =====================================================================
    await group('SimilarityService：pool / scoreBreakdown / 公式与分数一致', async () => {
        const radioDir = path.join(ROOT, 'radio-small');
        ensureDir(radioDir);
        const pA = path.join(ROOT, 'radio-small', 'A.mp3');
        const pB = path.join(ROOT, 'radio-small', 'B.mp3');
        const pC = path.join(ROOT, 'radio-small', 'C.mp3');
        writeFile(pA, 'a');
        writeFile(pB, 'b');
        writeFile(pC, 'c');
        const tracks = [
            {path: pA, file: 'A.mp3', title: 'A', artist: 'X', duration: 100, tempo: 120, keyIndex: 0, keyName: 'C', keyMode: 'major', mood: 'happy', style: 'pop', valence: 0.5, arousal: 0.5},
            {path: pB, file: 'B.mp3', title: 'B', artist: 'X', duration: 100, tempo: 120, keyIndex: 0, keyName: 'C', keyMode: 'major', mood: 'happy', style: 'pop', valence: 0.5, arousal: 0.5},
            {path: pC, file: 'C.mp3', title: 'C', artist: 'Y', duration: 100, tempo: 90, keyIndex: 5, keyName: 'F', keyMode: 'major', mood: 'sad', style: 'rock', valence: -0.5, arousal: -0.5}
        ];
        const dim = 2;
        const moodDim = 2;
        const styleDim = 2;
        const payload = {
            version: 1, generatedAt: '2026-01-01', model: 'small', count: 3, dim, moodDim, styleDim,
            emotions: ['happy', 'sad'], styles: ['pop', 'rock'],
            offsets: {emb: 0, mood: 3 * dim, style: 3 * dim + 3 * moodDim},
            vectorFile: 'vectors.f32', tracks
        };
        const vectors = new Float32Array(3 * (dim + moodDim + styleDim));
        // emb: A=[1,0], B=[0.5,0], C=[0,1]
        vectors.set([1, 0, 0.5, 0, 0, 1], 0);
        // mood: A=[1,0], B=[1,0], C=[0,1]
        vectors.set([1, 0, 1, 0, 0, 1], payload.offsets.mood);
        // style: A=[1,0], B=[0,1], C=[0,1]
        vectors.set([1, 0, 0, 1, 0, 1], payload.offsets.style);
        fs.writeFileSync(path.join(radioDir, 'radio.json'), JSON.stringify(payload), 'utf8');
        fs.writeFileSync(path.join(radioDir, 'vectors.f32'), Buffer.from(vectors.buffer), 'utf8');
        fs.writeFileSync(path.join(radioDir, 'label-overrides.json'), '{}', 'utf8');

        const similarity = new SimilarityService(radioDir, undefined, path.join(ROOT, 'no-shipped'));
        await similarity.load();
        eq('小快照加载成功', similarity.status.ready, true);

        const all = similarity.similar(pA, 10);
        eq('默认全库候选（不含自身，3 首中 2 首）', all.map((p) => path.basename(p.path)), ['B.mp3', 'C.mp3']);
        const poolB = similarity.similar(pA, 10, {pool: [pB]});
        eq('pool 只保留池内候选', poolB.map((p) => path.basename(p.path)), ['B.mp3']);
        eq('pool 候选分数与全库一致', poolB[0].score, all.find((p) => p.path === pB).score);
        eq('pool 含未知路径 → 忽略后无候选返回 []', similarity.similar(pA, 10, {pool: ['C:\\nope.mp3']}), []);
        eq('pool 与全库相同的 2 条时顺序一致', similarity.similar(pA, 10, {pool: [pB, pC]}).map((p) => p.path),
            all.map((p) => p.path));
        eq('pool 空数组 = 不限制', similarity.similar(pA, 10, {pool: []}).map((p) => p.path), all.map((p) => p.path));

        const scores = similarity.scoreAll(similarity.indexOf(pA));
        const bIndex = similarity.indexOf(pB);
        const breakdownB = similarity.scoreBreakdown(pA, pB);
        eq('breakdown.total === scoreAll（float32）', breakdownB.total, scores[bIndex]);
        ok('breakdown 含正 emb/mood/bpm/key 分量与 style=0（A/B style 向量正交）',
            breakdownB.emb > 0 && breakdownB.mood > 0 && breakdownB.bpm > 0 && breakdownB.key > 0 && breakdownB.style === 0,
            breakdownB);
        ok('五分量之和 ≈ total（float32 舍入误差内）',
            Math.abs(breakdownB.emb + breakdownB.style + breakdownB.mood + breakdownB.bpm + breakdownB.key - breakdownB.total) < 1e-6,
            breakdownB);
        eq('scoreBreakdown 未知路径 → null', similarity.scoreBreakdown(pA, 'C:\\nope.mp3'), null);
        eq('scoreBreakdown 自身 → total 1（与 scoreAll 自相似特判一致）', similarity.scoreBreakdown(pA, pA).total, 1);
    });

    // =====================================================================
    await group('library_similar_tracks：只保留曲库内曲目（电台快照多出的曲目被过滤，仍取满 k）', async () => {
        const radioDir = path.join(ROOT, 'radio-ghost');
        ensureDir(radioDir);
        const libPaths = [0, 1, 2, 3].map((i) => path.join(ROOT, 'radio-ghost', 'lib', `L${i}.mp3`));
        const ghostPath = path.join(ROOT, 'radio-ghost', 'not-in-library', 'Ghost.mp3');
        for (const p of libPaths) writeFile(p, path.basename(p));
        writeFile(ghostPath, 'ghost');
        const tracks = [
            {path: libPaths[0], file: 'L0.mp3', title: 'L0', artist: 'Art', duration: 100, tempo: 120, keyIndex: 0, keyName: 'C', keyMode: 'major', mood: 'happy', style: 'pop', valence: 0.5, arousal: 0.5},
            {path: ghostPath, file: 'Ghost.mp3', title: 'Ghost', artist: 'Ghost', duration: 100, tempo: 120, keyIndex: 0, keyName: 'C', keyMode: 'major', mood: 'happy', style: 'pop', valence: 0.5, arousal: 0.5},
            {path: libPaths[1], file: 'L1.mp3', title: 'L1', artist: 'Art', duration: 100, tempo: 120, keyIndex: 0, keyName: 'C', keyMode: 'major', mood: 'happy', style: 'pop', valence: 0.5, arousal: 0.5},
            {path: libPaths[2], file: 'L2.mp3', title: 'L2', artist: 'Art', duration: 100, tempo: 90, keyIndex: 5, keyName: 'F', keyMode: 'major', mood: 'sad', style: 'rock', valence: -0.5, arousal: -0.5},
            {path: libPaths[3], file: 'L3.mp3', title: 'L3', artist: 'Art', duration: 100, tempo: 90, keyIndex: 5, keyName: 'F', keyMode: 'major', mood: 'sad', style: 'rock', valence: -0.5, arousal: -0.5}
        ];
        const dim = 2;
        const moodDim = 2;
        const styleDim = 2;
        const count = tracks.length;
        const payload = {
            version: 1, generatedAt: '2026-01-01', model: 'ghost', count, dim, moodDim, styleDim,
            emotions: ['happy', 'sad'], styles: ['pop', 'rock'],
            offsets: {emb: 0, mood: count * dim, style: count * dim + count * moodDim},
            vectorFile: 'vectors.f32', tracks
        };
        const vectors = new Float32Array(count * (dim + moodDim + styleDim));
        for (let i = 0; i < count; i++) {
            if (i === 0 || i === 1) continue;
            vectors.set([0.2, 0], 0 * (dim) + i * dim);
            vectors.set([0.5, 0], payload.offsets.mood + i * moodDim);
            vectors.set([0.5, 0], payload.offsets.style + i * styleDim);
        }
        // seed 与 ghost 向量相同（ghost 分数最高，但不在曲库，必须过滤）
        vectors.set([1, 0], 0);
        vectors.set([1, 0], 1 * dim);
        vectors.set([1, 0], payload.offsets.mood + 0);
        vectors.set([1, 0], payload.offsets.mood + moodDim);
        vectors.set([1, 0], payload.offsets.style + 0);
        vectors.set([1, 0], payload.offsets.style + styleDim);
        fs.writeFileSync(path.join(radioDir, 'radio.json'), JSON.stringify(payload), 'utf8');
        fs.writeFileSync(path.join(radioDir, 'vectors.f32'), Buffer.from(vectors.buffer));
        fs.writeFileSync(path.join(radioDir, 'label-overrides.json'), '{}', 'utf8');

        const libraryTracks = libPaths.map((p, i) => ({
            fileId: `lib-${i}`,
            contentId: `sha256:${i.toString(16).padStart(64, '0')}`,
            filePath: p,
            fileName: path.basename(p),
            fileSize: 1,
            lastModified: 1,
            addedToCache: 1,
            hasCover: false,
            title: `L${i}`,
            artist: 'Art'
        }));
        const fakeManager = {
            async loadCache() {},
            getAllTracks() { return libraryTracks; }
        };
        const similarity = new SimilarityService(radioDir, undefined, path.join(ROOT, 'no-shipped'));
        const {registry} = makeAgentService(fakeManager, similarity);

        const result = await registry.call('library_similar_tracks', {seed: 'lib-0', k: 3});
        ok('返回成功', result.ok, result);
        eq('ghost 分数最高但被过滤；仍取满 k=3 条曲库内曲目',
            result.data.results.map((r) => r.fileId), ['lib-1', 'lib-2', 'lib-3']);
        ok('不包含不在曲库的 ghost', result.data.results.every((r) => r.filePath !== ghostPath));
        const k2 = await registry.call('library_similar_tracks', {seed: 'lib-0', k: 1});
        eq('k 限制在过滤后仍生效（k=1 → 最高分曲库候选）', k2.data.results.map((r) => r.fileId), ['lib-1']);
        const poolGhost = await registry.call('library_similar_tracks', {
            seed: 'lib-0', pool: [ghostPath, 'lib-2']
        });
        eq('pool 引用必须能解析到曲库；ghost 并非曲库曲目 → TRACK_NOT_FOUND',
            [poolGhost.ok, poolGhost.error && poolGhost.error.code], [false, 'TRACK_NOT_FOUND']);
    });

    // =====================================================================
    await group('10k 曲库：contentId 索引查询与 library_similar_tracks 延迟', async () => {
        // 10k 缓存（带 contentId）加载 + 按 contentId 查询
        const N = 10000;
        const benchTracks = [];
        for (let i = 0; i < N; i++) {
            benchTracks.push({
                fileId: `syn-${i}`,
                contentId: `sha256:${i.toString(16).padStart(64, '0')}`,
                filePath: `C:\\SyntheticBench\\Track ${String(i).padStart(5, '0')}.mp3`,
                fileName: `Track ${String(i).padStart(5, '0')}.mp3`,
                fileSize: 1000 + i,
                lastModified: 1700000000000,
                addedToCache: 1700000000000 + i,
                hasCover: false,
                title: `Track ${String(i).padStart(5, '0')}`,
                artist: `Artist ${i % 100}`,
                album: `Album ${i % 50}`,
                duration: 120,
                genre: ['Synthetic'],
                year: 2024
            });
        }
        const cachePath = path.join(ROOT, 'caches', 'bench10k.json');
        ensureDir(path.dirname(cachePath));
        fs.writeFileSync(cachePath, JSON.stringify({
            lastUpdated: Date.now(),
            scannedDirectories: [],
            tracks: benchTracks,
            playlists: [],
            ignoredFiles: [],
            statistics: {totalTracks: N, totalSize: 0, totalPlaylists: 0, lastScanTime: 0, scanDuration: 0}
        }), 'utf8');
        const benchManager = new LibraryCacheManager(null, {cacheFilePath: cachePath});
        await benchManager.loadCache();
        // 预热索引重建
        eq('10k 缓存 contentId 持久化命中', benchManager.getTrackByContentId(benchTracks[5000].contentId).fileId, 'syn-5000');
        const tLookup0 = performance.now();
        let lookupOk = true;
        for (let i = 0; i < 1000; i++) {
            const idx = (i * 97) % N;
            const found = benchManager.getTrackByContentId(benchTracks[idx].contentId);
            if (!found || found.fileId !== `syn-${idx}`) {
                lookupOk = false;
                break;
            }
        }
        const lookupMs = performance.now() - tLookup0;
        ok('1000 次 contentId 查询全部正确', lookupOk);
        console.log(`\n  10k contentId 索引 1000 次查询: ${lookupMs.toFixed(1)} ms`);
        ok('10k contentId 查询 1000 次 < 200ms', lookupMs < 200, lookupMs.toFixed(1));
        const tSearch0 = performance.now();
        const foundTracks = benchManager.searchTracks('Track 099');
        const searchMs = performance.now() - tSearch0;
        eq('10k 文本搜索命中 100 首', foundTracks.length, 100);
        console.log(`  10k searchTracks 文本查询: ${searchMs.toFixed(1)} ms`);
        ok('10k searchTracks < 200ms', searchMs < 200, searchMs.toFixed(1));

        // 10k 电台快照：全部曲库曲目 + 1 首不在曲库的 ghost
        const radioDir = path.join(ROOT, 'radio-10k');
        ensureDir(radioDir);
        const dim = 4;
        const moodDim = 2;
        const styleDim = 2;
        const radioCount = N + 1;
        const radioTracks = [];
        const vectors = new Float32Array(radioCount * (dim + moodDim + styleDim));
        const offsets = {emb: 0, mood: radioCount * dim, style: radioCount * dim + radioCount * moodDim};
        const ghostPath = 'C:\\NotInLibrary\\Ghost.mp3';
        // radio index 0 = library[0] (seed)；index 1 = ghost；index 2..N = library[1..N-1]
        for (let r = 0; r < radioCount; r++) {
            let libIndex;
            let trackPath;
            let title;
            if (r === 0) { libIndex = 0; trackPath = benchTracks[0].filePath; title = benchTracks[0].title; }
            else if (r === 1) { libIndex = -1; trackPath = ghostPath; title = 'Ghost'; }
            else { libIndex = r - 1; trackPath = benchTracks[libIndex].filePath; title = benchTracks[libIndex].title; }
            const tempo = libIndex === 0 ? 120 : 100 + (libIndex % 60);
            const keyIndex = libIndex === 0 ? 0 : libIndex % 12;
            radioTracks.push({
                path: trackPath, file: path.basename(trackPath), title, artist: 'Bench',
                duration: 120, tempo, keyIndex, keyName: 'C', keyMode: 'major',
                mood: 'happy', style: 'pop', valence: 0.5, arousal: 0.5
            });
            const embOffset = offsets.emb + r * dim;
            const moodOffset = offsets.mood + r * moodDim;
            const styleOffset = offsets.style + r * styleDim;
            if (r === 0 || r === 1) {
                vectors.set([1, 0, 0, 0], embOffset);
                vectors.set([1, 0], moodOffset);
                vectors.set([1, 0], styleOffset);
            } else {
                vectors.set([0.2, 0, 0, 0], embOffset);
                vectors.set([0.5, 0], moodOffset);
                vectors.set([0.5, 0], styleOffset);
            }
        }
        const radioPayload = {
            version: 1, generatedAt: '2026-01-01', model: 'bench-10k', count: radioCount,
            dim, moodDim, styleDim,
            emotions: ['happy', 'sad'], styles: ['pop', 'rock'],
            offsets, vectorFile: 'vectors.f32', tracks: radioTracks
        };
        fs.writeFileSync(path.join(radioDir, 'radio.json'), JSON.stringify(radioPayload), 'utf8');
        fs.writeFileSync(path.join(radioDir, 'vectors.f32'), Buffer.from(vectors.buffer));
        fs.writeFileSync(path.join(radioDir, 'label-overrides.json'), '{}', 'utf8');

        const similarity = new SimilarityService(radioDir, undefined, path.join(ROOT, 'no-shipped'));
        // 使用只读曲目列表（真实缓存里的假路径文件不存在；contentId 解析走字段匹配路径）
        const benchListManager = {
            async loadCache() {},
            getAllTracks() { return benchTracks; }
        };
        const {registry} = makeAgentService(benchListManager, similarity);
        const warm = await registry.call('library_similar_tracks', {seed: 'syn-0', k: 10});
        ok('10k 相似推荐预热调用成功', warm.ok, warm.error);
        eq('10k 结果恰好 k=10 且 ghost（最高分但不在曲库）被过滤',
            warm.data.results.length, 10);
        ok('10k 结果全部在曲库且不含 ghost', warm.data.results.every((r) => r.filePath !== ghostPath));
        ok('10k 结果分数降序', warm.data.results.every((r, i, arr) => i === 0 || arr[i - 1].score >= r.score));

        const timings = [];
        for (let i = 0; i < 3; i++) {
            const t0 = performance.now();
            const r = await registry.call('library_similar_tracks', {seed: 'syn-0', k: 10, explain: true});
            const ms = performance.now() - t0;
            timings.push(ms);
            ok(`10k 相似推荐 + explain 第 ${i + 1} 次成功`, r.ok && r.data.results.length === 10, r.error);
            ok(`10k explain breakdown.total === score（第 ${i + 1} 次）`,
                r.data.results.every((item) => item.breakdown && item.breakdown.total === item.score));
        }
        console.log(`  10k library_similar_tracks + explain: ${timings.map((t) => `${t.toFixed(1)}ms`).join(' / ')}`);
        ok('10k library_similar_tracks 每次 < 200ms', timings.every((t) => t < 200), timings);

        // contentId 引用 + pool（fake manager 无 manager 方法时走字段匹配）
        const seedContent = benchTracks[0].contentId;
        const contentSeedResult = await registry.call('library_similar_tracks', {seed: seedContent, k: 3});
        ok('10k seed=contentId 可解析', contentSeedResult.ok && contentSeedResult.data.seed.fileId === 'syn-0', contentSeedResult.error);
        eq('10k seed.contentId 返回', contentSeedResult.data.seed.contentId, seedContent);
        const poolResult = await registry.call('library_similar_tracks', {
            seed: 'syn-0', k: 5, pool: [benchTracks[123].contentId, benchTracks[456].contentId]
        });
        ok('10k pool=contentId 引用成功', poolResult.ok, poolResult.error);
        eq('10k pool 只返回池内两首', poolResult.data.results.map((r) => r.fileId).sort(), ['syn-123', 'syn-456']);
    });

    console.log('\n');
    console.log(`===== RESULT: passed=${passed} failed=${failed} =====`);
    if (failures.length > 0) {
        console.log('FAILURES:');
        for (const item of failures) console.log(`- ${item.name}\n${item.detail}`);
        process.exitCode = 1;
    } else {
        console.log('ALL TESTS PASSED');
    }
}

main().catch((error) => {
    console.error('TEST HARNESS ERROR:', error);
    process.exitCode = 2;
});
