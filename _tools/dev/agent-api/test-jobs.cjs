'use strict';

/**
 * P1 C1 长任务作业化测试（隔离临时目录 fixture，不读写真实 userData / 曲库）。
 *
 * 覆盖：
 * - AgentJobService：queued/running/completed/failed/canceled/canceling 生命周期、取消（排队/运行/终态/幂等）、
 *   TTL 过期、最大条数淘汰与 BUSY；
 * - 工具/schema/scope/REST 路由：28 工具（admin 28 / control 25）、job_status/job_cancel 为 control、
 *   wait/waitMs 参数校验、GET /api/v1/jobs/status 与 POST /api/v1/jobs/cancel；
 * - library_add_folder / library_add_tracks：默认同步兼容 + jobId、wait:false 快速返回、waitMs 上限不抛超时、
 *   进度计数、取消（当前批次/当前文件结束后停）、失败状态、clientRequestId 幂等；
 * - analysis_run：默认立即返回（不等待分析完成）、wait:false、waitMs 等待完成、未启动/阶段失败/取消语义、
 *   轮询在终态后停止（定时器不泄漏）；
 * - 真实 LibraryController.scanDirectoryWithProgress：阶段进度、增量入库/保存、可协作取消、IPC 旧接口兼容。
 *
 * 运行：node _tools/dev/agent-api/test-jobs.cjs
 * 前置：由 run-tests.cjs 把主进程编译到 temp/agent-api-p0-wd/build（或设置 AGENT_API_BUILD_DIR）。
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const path = require('path');
const {performance} = require('perf_hooks');

const {WORK_DIR, BUILD_DIR, agentModule} = require(path.join(__dirname, '_paths.cjs'));

const {AgentJobService, JOB_CANCEL_NOTE, ANALYSIS_JOB_CANCEL_NOTE} = agentModule('AgentJobService');
const {AgentLibraryService} = agentModule('AgentLibraryService');
const {ToolRegistry, ToolError, TOOL_DEFINITIONS} = agentModule('ToolRegistry');
const {RestRouter, AGENT_REST_ROUTES} = agentModule('RestRouter');

const fakeElectron = {
    ipcMain: {handle() {}, removeHandler() {}, on() {}},
    BrowserWindow: class {},
    app: {}
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    // 编译产物位于 temp/ 下，无法沿 node_modules 解析到应用依赖；LibraryController 的传递 import 只需占位
    if (request === 'webdav' || request === 'node-smb2') return {};
    return originalLoad.apply(this, arguments);
};
const {LibraryController} = require(path.join(BUILD_DIR, 'controllers', 'LibraryController.js'));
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
        console.log(`\n✗ ${name}\n${error.message.split('\n').slice(0, 12).join('\n')}`);
    }
}

function ok(name, cond, detail) {
    if (cond) {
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function deferred() {
    let resolve;
    const promise = new Promise((r) => {
        resolve = r;
    });
    return {promise, resolve};
}

// ── fixture ───────────────────────────────────────────────
const FIXTURES = path.join(WORK_DIR, 'jobs-fixtures');
const BASE = path.join(FIXTURES, 'base');
const ADD_DIR = path.join(BASE, 'AddTracks');
const SMALL_DIR = path.join(BASE, 'SmallFolder');
const CANCEL_FOLDER_DIR = path.join(BASE, 'CancelFolder');
const BIG_FAKE_DIR = path.join(BASE, 'BigFakeFolder');
const FAIL_DIR = path.join(BASE, 'ScanFail');
const REAL_FOLDER = path.join(BASE, 'RealFolder');
const REAL_CANCEL_DIR = path.join(BASE, 'RealCancelFolder');
const REAL_BIG_DIR = path.join(BASE, 'RealBigFolder');

function ensureDir(dir) {
    fs.mkdirSync(dir, {recursive: true});
}

function writeDummy(filePath, content = 'x') {
    ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, content);
}

function resetFixtures() {
    fs.rmSync(FIXTURES, {recursive: true, force: true});
    for (const dir of [ADD_DIR, SMALL_DIR, CANCEL_FOLDER_DIR, BIG_FAKE_DIR, FAIL_DIR, REAL_FOLDER, REAL_CANCEL_DIR, REAL_BIG_DIR]) {
        ensureDir(dir);
    }
    for (let i = 1; i <= 10; i++) {
        writeDummy(path.join(ADD_DIR, `t${i}.mp3`));
    }
    writeDummy(path.join(ADD_DIR, 'poison.mp3'));
    writeDummy(path.join(ADD_DIR, 'note.txt'));
    for (let i = 1; i <= 5; i++) {
        writeDummy(path.join(SMALL_DIR, `s${i}.mp3`));
    }
    for (let i = 1; i <= 30; i++) {
        writeDummy(path.join(CANCEL_FOLDER_DIR, `c${String(i).padStart(2, '0')}.mp3`));
    }
    for (let i = 1; i <= 30; i++) {
        writeDummy(path.join(BIG_FAKE_DIR, `b${String(i).padStart(2, '0')}.mp3`));
    }
    // 10 个根目录 mp3 + 3 个嵌套 flac + 1 个 poison.mp3 = 14 个音频（note.txt 被忽略）
    for (let i = 1; i <= 13; i++) {
        const sub = i > 10 ? path.join('nested', `r${i}.flac`) : `r${i}.mp3`;
        writeDummy(path.join(REAL_FOLDER, sub));
    }
    writeDummy(path.join(REAL_FOLDER, 'poison.mp3'));
    writeDummy(path.join(REAL_FOLDER, 'note.txt'));
    for (let i = 1; i <= 25; i++) {
        writeDummy(path.join(REAL_CANCEL_DIR, `k${String(i).padStart(2, '0')}.mp3`));
    }
    for (let i = 1; i <= 100; i++) {
        writeDummy(path.join(REAL_BIG_DIR, `big${String(i).padStart(3, '0')}.mp3`));
    }
}

resetFixtures();

// ── fake deps ─────────────────────────────────────────────
class FakeCacheManager {
    constructor() {
        this.tracks = [];
        this.scannedDirectories = [];
        this.scanStatistics = [];
        this.saved = 0;
        this.loadCalls = 0;
        this.ignore = new Set();
    }

    async loadCache() {
        this.loadCalls++;
    }

    async saveCache() {
        this.saved++;
    }

    getAllTracks() {
        return this.tracks;
    }

    getScannedDirectories() {
        return this.scannedDirectories;
    }

    addTrack(trackData, filePath, stats) {
        if (this.ignore.has(filePath)) return null;
        const existingIndex = this.tracks.findIndex((t) => t.filePath === filePath);
        const track = {
            fileId: `id-${this.tracks.length + 1}-${Math.random().toString(36).slice(2, 8)}`,
            filePath,
            fileName: path.basename(filePath),
            fileSize: stats ? stats.size : 1,
            lastModified: stats ? Math.trunc(stats.mtimeMs) : 1,
            addedToCache: Date.now(),
            hasCover: false,
            ...trackData
        };
        if (existingIndex >= 0) {
            track.fileId = this.tracks[existingIndex].fileId;
            this.tracks[existingIndex] = track;
        } else {
            this.tracks.push(track);
        }
        return track;
    }

    addTracks(batch) {
        const added = [];
        for (const item of batch) {
            const track = this.addTrack(item.trackData, item.filePath, item.stats);
            if (track) added.push(track);
        }
        return added;
    }

    addScannedDirectory(dir) {
        if (!this.scannedDirectories.includes(dir)) this.scannedDirectories.push(dir);
    }

    updateScanStatistics(startTime, duration) {
        this.scanStatistics.push({startTime, duration});
    }
}

class FakeSettingsController {
    constructor(folders, userDataDir) {
        this.folders = [...folders];
        this.userDataDir = userDataDir;
        this.calls = 0;
        this.failNext = false;
        this.delayMs = 0;
        this.writeSettings();
    }

    writeSettings() {
        ensureDir(this.userDataDir);
        fs.writeFileSync(
            path.join(this.userDataDir, 'music-folders-settings.json'),
            JSON.stringify({musicFolders: this.folders, autoScanEnabled: false, scanFrequency: 'on_startup', lastScanTime: 0}, null, 2),
            'utf8'
        );
    }

    async addMusicFolder(folderPath) {
        this.calls++;
        if (this.delayMs > 0) await sleep(this.delayMs);
        if (this.failNext) {
            this.failNext = false;
            return {success: false};
        }
        if (!this.folders.includes(folderPath)) this.folders.push(folderPath);
        this.writeSettings();
        return {success: true, settings: {musicFolders: [...this.folders]}};
    }
}

class FakeSimilarity {
    constructor() {
        this.loadCalls = 0;
        this.failLoad = null;
    }

    async load() {
        this.loadCalls++;
        if (this.failLoad) throw this.failLoad;
    }

    info() {
        return null;
    }

    get status() {
        return {ready: true, count: 0};
    }
}

function makeAnalysisState(overrides = {}) {
    return {
        running: false,
        stage: 'idle',
        exitCode: null,
        log: [],
        root: null,
        message: '',
        discovered: null,
        pending: null,
        skipped: null,
        environment: {state: 'ready', exe: 'C:\\Users\\x\\python.exe', details: 'ready'},
        canPrepare: true,
        preparing: false,
        ...overrides
    };
}

class FakeAnalysisController {
    constructor() {
        this.reset();
    }

    reset() {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.state = makeAnalysisState();
        this.runCalls = 0;
        this.statusCalls = 0;
        this.finishDelayMs = null;
        this.finishPatch = {running: false, stage: 'done', message: '分析完成'};
        this.nextRunResult = null;
        this.runError = null;
    }

    async status() {
        this.statusCalls++;
        return {...this.state};
    }

    async run() {
        this.runCalls++;
        if (this.runError) throw this.runError;
        if (this.nextRunResult) {
            const override = this.nextRunResult;
            this.nextRunResult = null;
            const status = {...makeAnalysisState(), ...(override.status ?? {})};
            this.state = status;
            return {started: Boolean(override.started), status: {...status}};
        }
        this.state = makeAnalysisState({
            running: true,
            stage: 'analyzing',
            discovered: 100,
            pending: 3,
            skipped: 97,
            environment: {state: 'ready', exe: 'C:\\Users\\x\\python.exe', details: 'ready'}
        });
        if (this.finishDelayMs !== null) {
            const patch = this.finishPatch;
            this.timer = setTimeout(() => {
                this.timer = null;
                this.state = {...this.state, ...patch};
            }, this.finishDelayMs);
        }
        return {started: true, status: {...this.state}};
    }
}

const AUDIO_EXTS = ['.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.wma', '.ape'];

function walkAudioFiles(dir) {
    const files = [];
    const walk = (current) => {
        for (const entry of fs.readdirSync(current, {withFileTypes: true})) {
            const fp = path.join(current, entry.name);
            if (entry.isDirectory()) walk(fp);
            else if (AUDIO_EXTS.includes(path.extname(entry.name).toLowerCase())) files.push(fp);
        }
    };
    walk(dir);
    return files.sort();
}

class FakeJobLibraryController {
    constructor(manager, options = {}) {
        this.manager = manager;
        this.itemDelayMs = options.itemDelayMs ?? 0;
        this.scanDelayMs = options.scanDelayMs ?? 0;
        this.batchSize = options.batchSize ?? 5;
        this.parseFailNames = new Set(options.parseFailNames ?? ['poison.mp3']);
        this.scanCalls = 0;
        this.scanWithProgressCalls = 0;
    }

    async getTrackMetadata(filePath) {
        if (this.itemDelayMs > 0) await sleep(this.itemDelayMs);
        if (!filePath || !fs.existsSync(filePath)) return null;
        if (this.parseFailNames.has(path.basename(filePath))) return null;
        return {
            filePath,
            title: path.basename(filePath, path.extname(filePath)),
            artist: 'Fake Artist',
            album: 'Fake Album',
            duration: 10,
            bitrate: 128000,
            sampleRate: 44100,
            year: 2024,
            genre: ['Fake'],
            embeddedLyrics: null
        };
    }

    async addTrackToLibrary(audioFile) {
        const filePath = audioFile && audioFile.filePath;
        if (!filePath) return {success: false, error: 'missing filePath'};
        const existing = this.manager.tracks.find((t) => t.filePath === filePath);
        if (existing) return {success: true, track: existing, isNew: false};
        const stats = fs.existsSync(filePath) ? fs.statSync(filePath) : {size: 1, mtimeMs: 1};
        const track = this.manager.addTrack({
            title: audioFile.title,
            artist: audioFile.artist,
            album: audioFile.album,
            duration: audioFile.duration,
            bitrate: audioFile.bitrate,
            sampleRate: audioFile.sampleRate,
            year: audioFile.year,
            genre: audioFile.genre,
            embeddedLyrics: audioFile.embeddedLyrics
        }, filePath, stats);
        if (!track) return {success: true, track: null, isNew: true};
        return {success: true, track, isNew: true};
    }

    async scanDirectory(dir) {
        this.scanCalls++;
        if (path.basename(dir) === 'ScanFail') return false;
        for (const filePath of walkAudioFiles(dir)) {
            if (this.manager.tracks.some((t) => t.filePath === filePath)) continue;
            this.manager.addTrack({title: path.basename(filePath, path.extname(filePath)), artist: 'A', album: 'B', duration: 1}, filePath, fs.statSync(filePath));
        }
        return true;
    }

    async scanDirectoryWithProgress(dir, options = {}) {
        this.scanWithProgressCalls++;
        const shouldCancel = options.shouldCancel ?? (() => false);
        const report = options.onProgress ?? (() => {});
        if (path.basename(dir) === 'ScanFail') {
            return {success: false, canceled: false, totalFiles: 0, processed: 0, parsed: 0, failed: 0, added: 0, error: 'scan failed'};
        }
        report({phase: 'discovering', processed: 0, total: 0, added: 0, failed: 0});
        const files = walkAudioFiles(dir);
        const total = files.length;
        let processed = 0;
        let parsed = 0;
        let failed = 0;
        let added = 0;
        const known = new Set(this.manager.getAllTracks().map((t) => t.filePath));
        report({phase: 'scanning', processed: 0, total, added: 0, failed: 0});
        for (let i = 0; i < files.length; i += this.batchSize) {
            if (shouldCancel()) break;
            if (this.scanDelayMs > 0) await sleep(this.scanDelayMs);
            const batch = files.slice(i, i + this.batchSize);
            for (const filePath of batch) {
                if (this.parseFailNames.has(path.basename(filePath))) {
                    failed++;
                } else {
                    parsed++;
                    if (!known.has(filePath)) {
                        this.manager.addTrack({
                            title: path.basename(filePath, path.extname(filePath)),
                            artist: 'Scan Artist',
                            album: 'Scan Album',
                            duration: 10
                        }, filePath, fs.statSync(filePath));
                        known.add(filePath);
                        added++;
                    }
                }
                processed++;
            }
            report({phase: 'scanning', processed, total, added, failed});
            if (shouldCancel()) {
                return {success: true, canceled: true, totalFiles: total, processed, parsed, failed, added};
            }
        }
        if (shouldCancel()) {
            return {success: true, canceled: true, totalFiles: total, processed, parsed, failed, added};
        }
        report({phase: 'saving', processed, total, added, failed});
        if (parsed > 0) {
            this.manager.addScannedDirectory(dir);
            await this.manager.saveCache();
        }
        return {success: true, canceled: false, totalFiles: total, processed, parsed, failed, added};
    }
}

let envSeq = 0;

function makeEnv(options = {}) {
    const userDataDir = path.join(FIXTURES, `env-${++envSeq}`, 'userData');
    ensureDir(userDataDir);
    const manager = options.manager ?? new FakeCacheManager();
    const settings = new FakeSettingsController(options.roots ?? [BASE], userDataDir);
    const libraryController = options.libraryController ?? new FakeJobLibraryController(manager, options.library ?? {});
    const analysisController = options.analysisController ?? new FakeAnalysisController();
    const similarity = options.similarity ?? new FakeSimilarity();
    const serviceOptions = {
        libraryCacheManager: manager,
        similarity,
        libraryController,
        settingsController: settings,
        analysisController,
        userDataDir,
        analysisPollIntervalMs: options.pollIntervalMs ?? 10
    };
    if (options.jobService) serviceOptions.jobService = options.jobService;
    const service = new AgentLibraryService(serviceOptions);
    const registry = new ToolRegistry();
    service.registerTools(registry);
    return {manager, settings, libraryController, analysisController, similarity, service, registry, userDataDir};
}

async function dataOf(env, name, args, scope) {
    const result = await env.registry.call(name, args, scope ? {scope} : undefined);
    if (!result.ok) throw new Error(`${name} 失败: ${JSON.stringify(result.error)}`);
    return result.data;
}

async function errorOf(env, name, args, scope) {
    const result = await env.registry.call(name, args, scope ? {scope} : undefined);
    if (result.ok) throw new Error(`${name} 意外成功: ${JSON.stringify(result.data)}`);
    return result.error;
}

async function waitForJob(env, jobId, predicate, timeoutMs = 4000, intervalMs = 10) {
    const deadline = Date.now() + timeoutMs;
    let snapshot = null;
    while (Date.now() < deadline) {
        const result = await env.registry.call('job_status', {jobId});
        if (!result.ok) throw new Error(`job_status(${jobId}) 失败: ${JSON.stringify(result.error)}`);
        snapshot = result.data;
        if (!predicate || predicate(snapshot)) return snapshot;
        await sleep(intervalMs);
    }
    throw new Error(`等待任务 ${jobId} 超时，最后快照: ${JSON.stringify(snapshot)}`);
}

function makeRealLibraryController(manager, options = {}) {
    const events = [];
    const parseDelayMs = options.parseDelayMs ?? 0;
    const windowManager = {
        getMainWindow: () => ({
            webContents: {
                send(channel, payload) {
                    events.push({channel, payload});
                }
            }
        })
    };
    const networkFileAdapter = {isNetworkPath: () => false};
    const parseMetadata = async (fp) => {
        if (parseDelayMs > 0) await sleep(parseDelayMs);
        if (path.basename(fp).includes('poison')) throw new Error('坏标签');
        return {
            title: path.basename(fp, path.extname(fp)),
            artist: 'Real Artist',
            album: 'Real Album',
            duration: 123,
            bitrate: 320000,
            sampleRate: 44100,
            year: 2024,
            genre: ['Real'],
            embeddedLyrics: null
        };
    };
    const controller = new LibraryController(manager, {}, {}, networkFileAdapter, windowManager, parseMetadata, {});
    return {controller, events};
}

async function main() {
    // =====================================================================
    await group('AgentJobService 生命周期 / 取消 / TTL / 上限', async () => {
        let clock = 100000;
        const jobService = new AgentJobService({maxJobs: 20, ttlMs: 1000, now: () => clock});

        // queued → running → completed
        const gate = deferred();
        const seen = [];
        const job = jobService.startJob('library_add_folder', async (ctx) => {
            seen.push(ctx.tool);
            ctx.setPhase('scanning');
            ctx.setProgress({processed: 1, total: 2, added: 1});
            await gate.promise;
            return {folderPath: 'X', addedCount: 1};
        });
        ok('jobId 为 UUID', UUID_RE.test(job.jobId), job.jobId);
        const initial = jobService.getJob(job.jobId);
        eq('初始 queued 快照', [initial.status, initial.phase, initial.cancelRequested], ['queued', 'queued', false]);
        eq('初始 progress 全 0', initial.progress, {processed: 0, total: 0, added: 0, existing: 0, failed: 0});
        ok('startedAt 为 ISO 时间', !Number.isNaN(Date.parse(initial.startedAt)), initial.startedAt);
        ok('queued 时无 finishedAt/result/error', !('finishedAt' in initial) && !('result' in initial) && !('error' in initial));

        await tick();
        const running = jobService.getJob(job.jobId);
        eq('runner 开始后 running + 阶段/计数', [running.status, running.phase, running.progress.processed, running.progress.total, running.progress.added],
            ['running', 'scanning', 1, 2, 1]);
        eq('runner 只执行一次', seen, ['library_add_folder']);
        gate.resolve();
        await job.done;
        const done = jobService.getJob(job.jobId);
        eq('完成后 completed + result', [done.status, done.phase, done.result], ['completed', 'completed', {folderPath: 'X', addedCount: 1}]);
        ok('完成后有 finishedAt', typeof done.finishedAt === 'string' && !Number.isNaN(Date.parse(done.finishedAt)), done.finishedAt);

        // 抛 ToolError → failed + 结构化 error
        const failedJob = jobService.startJob('library_add_tracks', async () => {
            throw new ToolError('SCAN_FAIL', 'boom', {why: 1});
        });
        await failedJob.done;
        const failedSnap = jobService.getJob(failedJob.jobId);
        eq('抛 ToolError → failed/error', [failedSnap.status, failedSnap.phase, failedSnap.error],
            ['failed', 'failed', {code: 'SCAN_FAIL', message: 'boom', details: {why: 1}}]);
        ok('失败无 result', !('result' in failedSnap));

        // 抛普通异常：不泄漏内部 message
        const internalJob = jobService.startJob('library_add_tracks', async () => {
            throw new Error('secret internal path C:\\Users\\alice\\x.mp3');
        });
        await internalJob.done;
        const internalSnap = jobService.getJob(internalJob.jobId);
        eq('普通异常 → INTERNAL 且不泄漏消息', [internalSnap.status, internalSnap.error.code, internalSnap.error.message],
            ['failed', 'INTERNAL', 'Internal error while executing tool: library_add_tracks']);
        ok('INTERNAL 错误不含内部路径', !JSON.stringify(internalSnap).includes('alice'));

        // ctx.fail 保留 result 但标记 failed
        const domainFail = jobService.startJob('analysis_run', async (ctx) => {
            ctx.fail({code: 'ANALYSIS_NOT_STARTED', message: 'not started', details: {reason: 'environment_not_ready'}});
            return {started: false};
        });
        await domainFail.done;
        const domainSnap = jobService.getJob(domainFail.jobId);
        eq('ctx.fail → failed + 保留 result/error', [domainSnap.status, domainSnap.result, domainSnap.error],
            ['failed', {started: false}, {code: 'ANALYSIS_NOT_STARTED', message: 'not started', details: {reason: 'environment_not_ready'}}]);

        // queued 取消：不执行 runner，直接 canceled
        let ranQueued = false;
        const queuedJob = jobService.startJob('library_add_folder', async () => {
            ranQueued = true;
            return {ok: true};
        });
        const canceledQueued = jobService.cancelJob(queuedJob.jobId);
        eq('queued 取消 → 立即 canceled', [canceledQueued.status, canceledQueued.cancelRequested, canceledQueued.phase],
            ['canceled', true, 'canceled']);
        ok('queued 取消带 cancelNote', canceledQueued.cancelNote === JOB_CANCEL_NOTE, canceledQueued.cancelNote);
        await queuedJob.done;
        await tick();
        eq('queued 取消后 runner 未执行', ranQueued, false);

        // running 取消：canceling → 协作停止 → canceled；重复取消幂等
        const cancelJob = jobService.startJob('library_add_tracks', async (ctx) => {
            for (let i = 0; i < 20; i++) {
                if (ctx.isCancelRequested()) return {stoppedAt: i, canceled: true};
                ctx.setProgress({processed: i, total: 20});
                await sleep(5);
            }
            return {stoppedAt: 20};
        });
        await sleep(8);
        const canceling = jobService.cancelJob(cancelJob.jobId);
        eq('running 取消 → canceling + cancelRequested', [canceling.status, canceling.cancelRequested], ['canceling', true]);
        ok('canceling 带“当前批次结束后停”说明', canceling.cancelNote.includes('当前批次结束后停止'), canceling.cancelNote);
        const cancelingAgain = jobService.cancelJob(cancelJob.jobId);
        eq('重复取消保持 canceling', [cancelingAgain.status, cancelingAgain.cancelRequested], ['canceling', true]);
        await cancelJob.done;
        const canceledSnap = jobService.getJob(cancelJob.jobId);
        eq('runner 协作停止后 canceled + 部分结果', [canceledSnap.status, canceledSnap.cancelRequested, canceledSnap.result.canceled],
            ['canceled', true, true]);
        ok('停止发生在当前条目之后（stoppedAt < 20）', canceledSnap.result.stoppedAt >= 1 && canceledSnap.result.stoppedAt < 20, canceledSnap.result);
        const afterCancel = jobService.cancelJob(cancelJob.jobId);
        eq('已 canceled 再取消幂等', [afterCancel.status, afterCancel.cancelRequested, afterCancel.finishedAt],
            ['canceled', true, canceledSnap.finishedAt]);

        // 已完成任务取消：no-op 原样返回
        const cancelDone = jobService.cancelJob(job.jobId);
        eq('已 completed 取消 no-op', [cancelDone.status, cancelDone.cancelRequested, cancelDone.result],
            ['completed', false, {folderPath: 'X', addedCount: 1}]);
        eq('未知 job get/cancel 返回 null', [jobService.getJob('nope'), jobService.cancelJob('nope')], [null, null]);

        // TTL：终态 1000ms 后过期；运行中不过期
        clock += 999;
        ok('TTL 未到仍可查询', jobService.getJob(job.jobId) !== null);
        clock += 1;
        eq('TTL 到期后 getJob=null（清理终态）', jobService.getJob(job.jobId), null);
        const longRunning = jobService.startJob('library_add_folder', async () => {
            await sleep(30);
            return {ok: 1};
        });
        await tick();
        clock += 100000;
        ok('运行中任务不会因 TTL 被清理', jobService.getJob(longRunning.jobId) !== null);
        await longRunning.done;

        // 上限：优先淘汰最旧终态；全为运行中则 BUSY
        let maxClock = 200000;
        const limited = new AgentJobService({maxJobs: 2, ttlMs: 60000, now: () => maxClock});
        const j1 = limited.startJob('library_add_folder', async () => ({n: 1}));
        await j1.done;
        maxClock += 10;
        const gate2 = deferred();
        const j2 = limited.startJob('library_add_folder', async () => {
            await gate2.promise;
            return {n: 2};
        });
        await tick();
        const j3 = limited.startJob('library_add_folder', async () => ({n: 3}));
        await j3.done;
        eq('超过上限淘汰最旧终态 j1', limited.getJob(j1.jobId), null);
        ok('保留运行中 j2 与新任务 j3', limited.getJob(j2.jobId) !== null && limited.getJob(j3.jobId) !== null);
        maxClock += 10;
        const gate4 = deferred();
        const j4 = limited.startJob('library_add_folder', async () => {
            await gate4.promise;
            return {n: 4};
        });
        await tick();
        let busyError = null;
        try {
            limited.startJob('library_add_folder', async () => ({n: 5}));
        } catch (error) {
            busyError = error;
        }
        ok('全为运行中且达上限 → BUSY', busyError instanceof ToolError && busyError.code === 'BUSY', busyError && busyError.code);
        gate2.resolve();
        gate4.resolve();
        await j2.done;
        await j4.done;
        await longRunning.done;
    });

    // =====================================================================
    await group('工具定义 / scope / REST 路由', async () => {
        eq('工具总数 28', TOOL_DEFINITIONS.length, 28);
        const minimal = new ToolRegistry();
        eq('admin 可用 28', minimal.list('admin').length, 28);
        eq('control 可用 25', minimal.list('control').length, 25);
        const defMap = new Map(TOOL_DEFINITIONS.map((d) => [d.name, d]));
        eq('job_status/job_cancel 为 control 只读/写工具', [
            defMap.get('job_status').requiredScope,
            defMap.get('job_status').annotations.readOnlyHint,
            defMap.get('job_cancel').requiredScope,
            defMap.get('job_cancel').annotations.readOnlyHint
        ], ['control', true, 'control', false]);
        for (const name of ['library_add_tracks', 'library_add_folder', 'analysis_run']) {
            const def = defMap.get(name);
            ok(`${name} 仍为 admin`, def.requiredScope === 'admin');
            eq(`${name} wait/waitMs schema`, [
                def.inputSchema.properties.wait.type,
                def.inputSchema.properties.waitMs.type,
                def.inputSchema.properties.waitMs.minimum,
                def.inputSchema.properties.waitMs.maximum
            ], ['boolean', 'integer', 0, 600000]);
        }
        const routeKeys = AGENT_REST_ROUTES.map((r) => `${r.method} ${r.path}`);
        eq('REST 路由数 28', AGENT_REST_ROUTES.length, 28);
        ok('REST 含 job 路由', routeKeys.includes('GET /api/v1/jobs/status') && routeKeys.includes('POST /api/v1/jobs/cancel'));

        const seen = [];
        const fakeRegistry = {
            async call(tool, args, context) {
                seen.push({tool, args, context});
                return {ok: true, data: {tool, args}};
            }
        };
        const router = new RestRouter(fakeRegistry);
        const statusRes = await router.handle('GET', new URL('http://127.0.0.1:39821/api/v1/jobs/status?jobId=job-42'), undefined, 'control');
        eq('GET /jobs/status 200 并映射 job_status', [statusRes.status, statusRes.body.data.tool, statusRes.body.data.args],
            [200, 'job_status', {jobId: 'job-42'}]);
        const cancelRes = await router.handle('POST', new URL('http://127.0.0.1:39821/api/v1/jobs/cancel'),
            {jobId: 'job-42', clientRequestId: 'req-1'}, 'control');
        eq('POST /jobs/cancel 200 并映射 job_cancel', [cancelRes.status, cancelRes.body.data.tool, cancelRes.body.data.args],
            [200, 'job_cancel', {jobId: 'job-42', clientRequestId: 'req-1'}]);
        eq('REST 传递 control scope', seen.map((s) => s.context.scope), ['control', 'control']);
        const wrongMethod = await router.handle('POST', new URL('http://127.0.0.1:39821/api/v1/jobs/status'), {jobId: 'x'}, 'control');
        eq('错误方法 405', [wrongMethod.status, wrongMethod.body.error.code], [405, 'METHOD_NOT_ALLOWED']);
    });

    // =====================================================================
    await group('library_add_folder：默认同步 / wait:false / waitMs / 取消 / 失败', async () => {
        // 默认同步兼容 + jobId
        const env = makeEnv({library: {scanDelayMs: 5, batchSize: 2}});
        const syncRes = await dataOf(env, 'library_add_folder', {path: SMALL_DIR, analyze: false});
        ok('默认同步返回旧字段 + jobId', syncRes.folderPath === SMALL_DIR && syncRes.registered === true &&
            syncRes.addedCount === 5 && syncRes.totalCountAfter === 5 && syncRes.analysis.started === false &&
            syncRes.analysis.reason === 'disabled' && UUID_RE.test(syncRes.jobId), syncRes);
        const syncStatus = await dataOf(env, 'job_status', {jobId: syncRes.jobId}, 'control');
        eq('同步完成后 job_status completed', [syncStatus.status, syncStatus.tool, syncStatus.phase, syncStatus.cancelRequested],
            ['completed', 'library_add_folder', 'completed', false]);
        eq('job 结果包含完整旧结构字段', [syncStatus.result.folderPath, syncStatus.result.registered, syncStatus.result.addedCount,
            syncStatus.result.totalCountAfter, syncStatus.result.analysis.reason],
            [SMALL_DIR, true, 5, 5, 'disabled']);
        eq('job 进度 processed/total/added', [syncStatus.progress.processed, syncStatus.progress.total,
            syncStatus.progress.added, syncStatus.progress.failed], [5, 5, 5, 0]);
        eq('同步登记写盘一次', env.settings.calls, 1);
        ok('job 无 result.canceled', !('canceled' in syncStatus.result));

        // wait:false 快速返回排队/运行快照（30 文件 × 30ms/批 = 180ms）
        const env2 = makeEnv({library: {scanDelayMs: 30, batchSize: 5}});
        const t0 = performance.now();
        const ack = await dataOf(env2, 'library_add_folder', {path: BIG_FAKE_DIR, analyze: false, wait: false});
        const elapsed = performance.now() - t0;
        ok('wait:false 快速返回（<1000ms）', elapsed < 1000, elapsed.toFixed(1));
        ok('wait:false 立即返回 queued/running 与 jobId', UUID_RE.test(ack.jobId) && ['queued', 'running'].includes(ack.status) &&
            typeof ack.phase === 'string' && ack.progress && typeof ack.progress.total === 'number' && !('result' in ack), ack);
        eq('wait:false 初始 queued（重活尚未开始）', ack.status, 'queued');
        const mid = await waitForJob(env2, ack.jobId, (s) => s.progress.processed > 0 && s.status === 'running');
        ok('中途可看到 scanning 阶段与计数', mid.phase === 'scanning' && mid.progress.processed > 0 && mid.progress.total === 30, mid);
        const finished = await waitForJob(env2, ack.jobId, (s) => s.status === 'completed');
        eq('wait:false 任务最终完成', [finished.result.addedCount, finished.progress.processed, finished.progress.added, finished.progress.total],
            [30, 30, 30, 30]);
        ok('wait:false 无超时且 phase 终态为 completed', finished.phase === 'completed' && typeof finished.finishedAt === 'string');

        // waitMs 上限到期返回运行中快照而不是 TIMEOUT
        const env3 = makeEnv({library: {scanDelayMs: 40, batchSize: 5}});
        const t1 = performance.now();
        const partial = await dataOf(env3, 'library_add_folder', {path: BIG_FAKE_DIR, analyze: false, wait: true, waitMs: 30, register: false});
        const waitElapsed = performance.now() - t1;
        ok('waitMs=30 按时返回（<300ms）', waitElapsed < 300, waitElapsed.toFixed(1));
        ok('waitMs 到期返回运行中快照（不抛超时）', UUID_RE.test(partial.jobId ?? '') &&
            ['queued', 'running'].includes(partial.status) && !('finishedAt' in partial) && !('result' in partial), partial);
        const partialDone = await waitForJob(env3, partial.jobId, (s) => s.status === 'completed');
        eq('waitMs 超时后任务继续并完成', [partialDone.result.addedCount, partialDone.progress.added], [30, 30]);

        // waitMs 足够大时在期限内完成 → 返回旧结构 + jobId
        const env4 = makeEnv({library: {scanDelayMs: 5, batchSize: 2}});
        const syncWithin = await dataOf(env4, 'library_add_folder', {path: SMALL_DIR, analyze: false, wait: true, waitMs: 5000});
        eq('waitMs 内完成返回同步结果 + jobId', [syncWithin.addedCount, UUID_RE.test(syncWithin.jobId)], [5, true]);

        // 取消目录扫描：canceling → 当前批次结束后 canceled；不登记/不触发分析
        const env5 = makeEnv({library: {scanDelayMs: 30, batchSize: 5}});
        const cancelFolderAck = await dataOf(env5, 'library_add_folder', {path: CANCEL_FOLDER_DIR, wait: false, register: true, analyze: true});
        await waitForJob(env5, cancelFolderAck.jobId, (s) => s.status === 'running' && s.progress.processed >= 5);
        const cancelResp = await dataOf(env5, 'job_cancel', {jobId: cancelFolderAck.jobId}, 'control');
        eq('job_cancel 返回 canceling + cancelRequested', [cancelResp.status, cancelResp.cancelRequested], ['canceling', true]);
        ok('cancelNote 明确当前批次结束后停', cancelResp.cancelNote === JOB_CANCEL_NOTE, cancelResp.cancelNote);
        const canceled = await waitForJob(env5, cancelFolderAck.jobId, (s) => ['canceled', 'completed', 'failed'].includes(s.status));
        eq('目录扫描最终 canceled', [canceled.status, canceled.cancelRequested, canceled.result.canceled, canceled.result.registered],
            ['canceled', true, true, false]);
        ok('取消后停止后续批次（processed < 30）', canceled.progress.processed > 0 && canceled.progress.processed < 30, canceled.progress);
        eq('取消任务不登记目录也不触发分析', [env5.settings.calls, env5.analysisController.runCalls], [0, 0]);
        ok('取消后已入库曲目数等于部分 added', env5.manager.tracks.length === canceled.result.addedCount && canceled.result.addedCount > 0,
            {tracks: env5.manager.tracks.length, added: canceled.result.addedCount});
        const cancelAgain = await dataOf(env5, 'job_cancel', {jobId: cancelFolderAck.jobId}, 'control');
        eq('已 canceled 再取消幂等', [cancelAgain.status, cancelAgain.cancelRequested, cancelAgain.finishedAt],
            ['canceled', true, canceled.finishedAt]);
        const cancelFinished = await dataOf(env, 'job_cancel', {jobId: syncRes.jobId}, 'control');
        eq('已完成任务取消 no-op', [cancelFinished.status, cancelFinished.cancelRequested, cancelFinished.result.addedCount],
            ['completed', false, 5]);

        // 扫描失败：同步抛出旧 INTERNAL 错误（附 jobId），任务状态 failed
        const env6 = makeEnv({library: {}});
        const failError = await errorOf(env6, 'library_add_folder', {path: FAIL_DIR});
        eq('扫描失败保持 INTERNAL + 旧文案', [failError.code, failError.message.includes('扫描文件夹失败'), failError.details.folderPath],
            ['INTERNAL', true, FAIL_DIR]);
        ok('失败错误附 jobId', UUID_RE.test(failError.details.jobId ?? ''), failError.details);
        const failedJob = await dataOf(env6, 'job_status', {jobId: failError.details.jobId}, 'control');
        eq('失败任务 job_status=failed', [failedJob.status, failedJob.phase, failedJob.error.code, failedJob.error.details.folderPath],
            ['failed', 'failed', 'INTERNAL', FAIL_DIR]);
        eq('扫描失败不登记目录', env6.settings.calls, 0);
        // wait:false 扫描失败不抛错，随后可查 failed
        const env7 = makeEnv({library: {}});
        const failAck = await dataOf(env7, 'library_add_folder', {path: FAIL_DIR, wait: false});
        const failLater = await waitForJob(env7, failAck.jobId, (s) => s.status === 'failed');
        eq('wait:false 扫描失败在 job 中体现', [failLater.error.code, failLater.error.message.includes('扫描文件夹失败')], ['INTERNAL', true]);

        // 未知 jobId → NOT_FOUND
        const unknownStatus = await errorOf(env7, 'job_status', {jobId: 'missing-job'}, 'control');
        eq('job_status 未知 → NOT_FOUND', [unknownStatus.code, unknownStatus.details], ['NOT_FOUND', {jobId: 'missing-job'}]);
        const unknownCancel = await errorOf(env7, 'job_cancel', {jobId: 'missing-job'}, 'control');
        eq('job_cancel 未知 → NOT_FOUND', [unknownCancel.code, unknownCancel.details], ['NOT_FOUND', {jobId: 'missing-job'}]);
    });

    // =====================================================================
    await group('library_add_tracks：默认同步 / wait:false / waitMs / 取消 / 失败', async () => {
        const t1 = path.join(ADD_DIR, 't1.mp3');
        const t2 = path.join(ADD_DIR, 't2.mp3');
        const t3 = path.join(ADD_DIR, 't3.mp3');
        const env = makeEnv({library: {itemDelayMs: 5}});
        const syncRes = await dataOf(env, 'library_add_tracks', {paths: [t1, t2], analyze: false});
        ok('默认同步兼容返回 added/existing/failed/outside + jobId',
            syncRes.added.length === 2 && syncRes.existing.length === 0 && syncRes.failed.length === 0 &&
            Array.isArray(syncRes.outsideRegisteredFolders) && syncRes.analysis.reason === 'disabled' && UUID_RE.test(syncRes.jobId), syncRes);
        const trap = await dataOf(env, 'library_add_tracks', {
            paths: [t1, t3, path.join(ADD_DIR, 'poison.mp3'), path.join(ADD_DIR, 'missing.mp3'), path.join(ADD_DIR, 'note.txt')],
            analyze: false
        });
        eq('已存在/失败分类保持', [trap.added.length, trap.existing.length, trap.failed.length], [1, 1, 3]);
        eq('existing 为路径字符串', trap.existing, [t1]);
        const syncStatus = await dataOf(env, 'job_status', {jobId: trap.jobId}, 'control');
        eq('添加曲目 job 终态/计数', [syncStatus.status, syncStatus.tool, syncStatus.progress.processed, syncStatus.progress.total,
            syncStatus.progress.added, syncStatus.progress.existing, syncStatus.progress.failed],
            ['completed', 'library_add_tracks', 5, 5, 1, 1, 3]);

        // wait:false + 进度
        const env2 = makeEnv({library: {itemDelayMs: 40}});
        const paths = Array.from({length: 6}, (_, i) => path.join(ADD_DIR, `t${i + 1}.mp3`));
        const startAt = performance.now();
        const ack = await dataOf(env2, 'library_add_tracks', {paths, analyze: false, wait: false});
        const ackMs = performance.now() - startAt;
        ok('添加曲目 wait:false <1000ms 返回 jobId', ackMs < 1000 && UUID_RE.test(ack.jobId) && ack.status === 'queued', {ackMs, ack});
        const runningSnap = await waitForJob(env2, ack.jobId, (s) => s.status === 'running' && s.progress.processed >= 2);
        eq('running 时 phase=adding 且 total=6', [runningSnap.phase, runningSnap.progress.total], ['adding', 6]);
        const doneSnap = await waitForJob(env2, ack.jobId, (s) => s.status === 'completed');
        eq('wait:false 全部 added', [doneSnap.result.added.length, doneSnap.progress.processed, doneSnap.progress.added], [6, 6, 6]);

        // waitMs 到期
        const env3 = makeEnv({library: {itemDelayMs: 50}});
        const timeoutSnap = await dataOf(env3, 'library_add_tracks', {paths: paths.slice(0, 4), analyze: false, wait: true, waitMs: 25});
        ok('add_tracks waitMs 到期返回快照而非 TIMEOUT', ['queued', 'running'].includes(timeoutSnap.status) &&
            UUID_RE.test(timeoutSnap.jobId) && !('error' in timeoutSnap) && !('result' in timeoutSnap), timeoutSnap);
        const timeoutDone = await waitForJob(env3, timeoutSnap.jobId, (s) => s.status === 'completed');
        eq('add_tracks waitMs 超时后后台完成', timeoutDone.result.added.length, 4);

        // 取消：当前文件结束后停，不触发分析
        const env4 = makeEnv({library: {itemDelayMs: 30}});
        const manyPaths = Array.from({length: 10}, (_, i) => path.join(ADD_DIR, `t${i + 1}.mp3`));
        const cancelAck = await dataOf(env4, 'library_add_tracks', {paths: manyPaths, analyze: true, wait: false});
        await waitForJob(env4, cancelAck.jobId, (s) => s.status === 'running' && s.progress.processed >= 2);
        const canceling = await dataOf(env4, 'job_cancel', {jobId: cancelAck.jobId}, 'control');
        eq('add_tracks 取消中', [canceling.status, canceling.cancelRequested, canceling.cancelNote], ['canceling', true, JOB_CANCEL_NOTE]);
        const canceled = await waitForJob(env4, cancelAck.jobId, (s) => ['canceled', 'completed', 'failed'].includes(s.status));
        eq('add_tracks 取消后 canceled + 部分结果', [canceled.status, canceled.cancelRequested, canceled.result.canceled, canceled.result.analysis],
            ['canceled', true, true, undefined]);
        ok('取消后不再处理剩余文件', canceled.progress.processed >= 2 && canceled.progress.processed < 10, canceled.progress);
        eq('取消任务不触发分析', env4.analysisController.runCalls, 0);
        eq('已添加曲目保留数量与 result.added 一致', env4.manager.tracks.length, canceled.result.added.length);

        // 整任务失败：ensureReady 抛错 → INTERNAL，job failed 且错误附 jobId
        const env5 = makeEnv({library: {}});
        env5.similarity.failLoad = new Error('secret boom C:\\Users\\alice\\x');
        const loadFail = await errorOf(env5, 'library_add_tracks', {paths: [t1], analyze: false});
        eq('ensureReady 失败 → INTERNAL', [loadFail.code, loadFail.message], ['INTERNAL', 'Internal error while executing tool: library_add_tracks']);
        ok('内部错误不泄漏 secret', !JSON.stringify(loadFail).includes('secret') && !JSON.stringify(loadFail).includes('alice'));
        ok('失败错误附 jobId 供查询', UUID_RE.test(loadFail.details.jobId ?? ''), loadFail.details);
        const failedJob = await dataOf(env5, 'job_status', {jobId: loadFail.details.jobId}, 'control');
        eq('失败 job 快照', [failedJob.status, failedJob.phase, failedJob.error.code, failedJob.error.message],
            ['failed', 'failed', 'INTERNAL', 'Internal error while executing tool: library_add_tracks']);
    });

    // =====================================================================
    await group('analysis_run 作业化：默认兼容 / wait / waitMs / 失败 / 取消 / 定时器清理', async () => {
        // 默认 wait:true：立即返回启动结果，job 在后台运行
        const env = makeEnv({analysisController: new FakeAnalysisController(), pollIntervalMs: 10});
        env.analysisController.finishDelayMs = 60;
        const startAt = performance.now();
        const started = await dataOf(env, 'analysis_run', {});
        const startMs = performance.now() - startAt;
        ok('默认 analysis_run 不等待整条流水线（<50ms）', startMs < 50, startMs.toFixed(1));
        ok('默认返回 {started,status,jobId} 兼容结构', started.started === true && started.status.running === true &&
            started.status.phase === 'analyzing' && started.status.environment.state === 'ready' && UUID_RE.test(started.jobId), started);
        eq('run() 只调用一次', env.analysisController.runCalls, 1);
        const runningSnap = await waitForJob(env, started.jobId, (s) => s.status === 'running');
        eq('running 快照阶段/分析计数', [runningSnap.tool, runningSnap.phase, runningSnap.progress.discovered, runningSnap.progress.pending,
            runningSnap.progress.skipped, runningSnap.progress.total], ['analysis_run', 'analyzing', 100, 3, 97, 100]);
        const completed = await waitForJob(env, started.jobId, (s) => s.status === 'completed');
        eq('分析完成后 job completed + 结果', [completed.status, completed.phase, completed.result.started, completed.result.status.phase,
            completed.result.status.running], ['completed', 'completed', true, 'done', false]);
        eq('等待期间 run() 仍只有一次（不重复触发）', env.analysisController.runCalls, 1);
        const statusCallsAtEnd = env.analysisController.statusCalls;
        await sleep(60);
        eq('job 终态后停止轮询（无定时器泄漏）', env.analysisController.statusCalls, statusCallsAtEnd);

        // 未启动（started:false）：旧返回结构不变，job 标记 failed + result
        const env2 = makeEnv({pollIntervalMs: 5});
        env2.analysisController.nextRunResult = {
            started: false,
            status: makeAnalysisState({running: false, stage: 'idle', environment: {state: 'missing-packages', details: '缺依赖'}})
        };
        const refused = await dataOf(env2, 'analysis_run', {});
        eq('started:false 原样返回', [refused.started, refused.status.environment.state, UUID_RE.test(refused.jobId)],
            [false, 'missing-packages', true]);
        eq('started:false 不调用 status 轮询且不重试', [env2.analysisController.runCalls, env2.analysisController.statusCalls], [1, 0]);
        const refusedJob = await dataOf(env2, 'job_status', {jobId: refused.jobId}, 'control');
        eq('未启动 job=failed + ANALYSIS_NOT_STARTED + 保留 result', [refusedJob.status, refusedJob.error.code,
            refusedJob.error.details.reason, refusedJob.result.started], ['failed', 'ANALYSIS_NOT_STARTED', 'environment_not_ready', false]);

        // wait:false 立即快照；后台仍正常启动并完成
        const env3 = makeEnv({pollIntervalMs: 5});
        env3.analysisController.finishDelayMs = 30;
        const ack = await dataOf(env3, 'analysis_run', {wait: false});
        ok('analysis_run wait:false 返回 queued 快照', ack.status === 'queued' && UUID_RE.test(ack.jobId) &&
            ack.tool === 'analysis_run' && !('result' in ack), ack);
        const ackDone = await waitForJob(env3, ack.jobId, (s) => s.status === 'completed');
        eq('wait:false 后台完成且 run 一次', [ackDone.result.started, ackDone.result.status.phase, env3.analysisController.runCalls],
            [true, 'done', 1]);

        // wait:true + waitMs 足够：等待整个分析完成并返回最终 status
        const env4 = makeEnv({pollIntervalMs: 5});
        env4.analysisController.finishDelayMs = 30;
        const waitedComplete = await dataOf(env4, 'analysis_run', {wait: true, waitMs: 2000});
        eq('analysis_run waitMs 内完成返回最终摘要 + jobId', [waitedComplete.started, waitedComplete.status.running,
            waitedComplete.status.phase, UUID_RE.test(waitedComplete.jobId)], [true, false, 'done', true]);

        // wait:true + waitMs 不足：返回运行中快照
        const env5 = makeEnv({pollIntervalMs: 5});
        env5.analysisController.finishDelayMs = 200;
        const waitTimeout = await dataOf(env5, 'analysis_run', {wait: true, waitMs: 25});
        ok('analysis_run waitMs 不足返回运行中快照', UUID_RE.test(waitTimeout.jobId) &&
            ['queued', 'running'].includes(waitTimeout.status) && !('result' in waitTimeout) && !('finishedAt' in waitTimeout), waitTimeout);
        const waitTimeoutDone = await waitForJob(env5, waitTimeout.jobId, (s) => s.status === 'completed');
        eq('waitMs 超时后后台继续并完成', waitTimeoutDone.result.status.phase, 'done');

        // 分析阶段 error：job failed，error.message 用脱敏后的摘要文案；旧调用一开始已返回 started:true
        const env6 = makeEnv({pollIntervalMs: 5});
        env6.analysisController.finishDelayMs = 20;
        env6.analysisController.finishPatch = {
            running: false,
            stage: 'error',
            exitCode: 1,
            message: '导出失败：C:\\Users\\alice\\very\\long\\path\\foo.py 不存在'
        };
        const startedThenFail = await dataOf(env6, 'analysis_run', {});
        eq('阶段失败前启动调用仍返回 started:true', startedThenFail.started, true);
        const failedJob = await waitForJob(env6, startedThenFail.jobId, (s) => s.status === 'failed');
        eq('分析 error 阶段 → job failed + ANALYSIS_FAILED', [failedJob.error.code, failedJob.result.started, failedJob.result.status.phase],
            ['ANALYSIS_FAILED', true, 'error']);
        ok('失败 error.message 已脱敏', failedJob.error.message.includes('<path>') && !failedJob.error.message.includes('alice'),
            failedJob.error.message);

        // 取消分析：canceling → 当前流水线结束后 canceled；不重复触发 run
        const env7 = makeEnv({pollIntervalMs: 10});
        env7.analysisController.finishDelayMs = 80;
        const cancelTarget = await dataOf(env7, 'analysis_run', {});
        const cancelResp = await dataOf(env7, 'job_cancel', {jobId: cancelTarget.jobId}, 'control');
        eq('analysis job 取消 → canceling + cancelRequested', [cancelResp.status, cancelResp.cancelRequested], ['canceling', true]);
        ok('analysis cancelNote 说明流水线不可中断', cancelResp.cancelNote === ANALYSIS_JOB_CANCEL_NOTE &&
            cancelResp.cancelNote.includes('当前批次结束后停止'), cancelResp.cancelNote);
        const canceled = await waitForJob(env7, cancelTarget.jobId, (s) => ['canceled', 'failed', 'completed'].includes(s.status));
        eq('分析流水线结束后 job=canceled（保留最终结果）', [canceled.status, canceled.cancelRequested, canceled.result.started,
            canceled.result.status.phase], ['canceled', true, true, 'done']);
        eq('取消失败不改 run 次数且不中断已有流水线', env7.analysisController.runCalls, 1);
        const finalStatusCalls = env7.analysisController.statusCalls;
        await sleep(60);
        eq('取消并终态后同样停止轮询', env7.analysisController.statusCalls, finalStatusCalls);
        const canceledAgain = await dataOf(env7, 'job_cancel', {jobId: cancelTarget.jobId}, 'control');
        eq('已取消任务再取消幂等', [canceledAgain.status, canceledAgain.cancelRequested, canceledAgain.finishedAt],
            ['canceled', true, canceled.finishedAt]);

        // run() 抛错：默认调用抛回结构化错误并附 jobId；job failed
        const env8 = makeEnv({pollIntervalMs: 5});
        env8.analysisController.runError = new ToolError('ENV_BUSY', '分析器忙', {phase: 'preparing'});
        const runError = await errorOf(env8, 'analysis_run', {});
        eq('run() 抛 ToolError 原样返回并附 jobId', [runError.code, runError.message, runError.details.phase, UUID_RE.test(runError.details.jobId ?? '')],
            ['ENV_BUSY', '分析器忙', 'preparing', true]);
        const runFailedJob = await dataOf(env8, 'job_status', {jobId: runError.details.jobId}, 'control');
        eq('run() 抛错 → job failed 保存错误', [runFailedJob.status, runFailedJob.error.code, runFailedJob.error.message],
            ['failed', 'ENV_BUSY', '分析器忙']);

        // wait:false + run() 抛错：不产生未处理异常，job_status 可见失败
        const env9 = makeEnv({pollIntervalMs: 5});
        env9.analysisController.runError = new Error('secret raw error C:\\Users\\bob');
        const ackFail = await dataOf(env9, 'analysis_run', {wait: false});
        const ackFailSnap = await waitForJob(env9, ackFail.jobId, (s) => s.status === 'failed');
        eq('wait:false 启动抛错 → job failed INTERNAL 且不泄漏', [ackFailSnap.error.code, ackFailSnap.error.message],
            ['INTERNAL', 'Internal error while executing tool: analysis_run']);
        ok('wait:false 内部错误不含路径', !JSON.stringify(ackFailSnap).includes('bob'));
    });

    // =====================================================================
    await group('幂等 / TTL / 上限（经工具入口）', async () => {
        const t1 = path.join(ADD_DIR, 't1.mp3');
        const t2 = path.join(ADD_DIR, 't2.mp3');
        const env = makeEnv({library: {itemDelayMs: 10}});
        const first = await dataOf(env, 'library_add_tracks', {paths: [t1], analyze: false, wait: false, clientRequestId: 'job-add-1'});
        const replay = await dataOf(env, 'library_add_tracks', {paths: [t1], analyze: false, wait: false, clientRequestId: 'job-add-1'});
        eq('同 clientRequestId 重放返回同一 jobId 快照', [replay.jobId, replay.status], [first.jobId, first.status]);
        const done = await waitForJob(env, first.jobId, (s) => s.status === 'completed');
        eq('幂等只创建/执行一个 job（只入库一次）', [done.result.added.length, env.manager.tracks.length], [1, 1]);
        const conflict = await errorOf(env, 'library_add_tracks', {paths: [t2], analyze: false, wait: false, clientRequestId: 'job-add-1'});
        eq('同键异参 → INVALID_ARGUMENT + IDEMPOTENCY_KEY_CONFLICT', [conflict.code, conflict.details.reason], ['INVALID_ARGUMENT', 'IDEMPOTENCY_KEY_CONFLICT']);
        const jobCancelWrite = await dataOf(env, 'job_cancel', {jobId: first.jobId, clientRequestId: 'cancel-idem-1'}, 'control');
        const jobCancelReplay = await dataOf(env, 'job_cancel', {jobId: first.jobId, clientRequestId: 'cancel-idem-1'}, 'control');
        eq('job_cancel 复用 clientRequestId 幂等', [jobCancelReplay.status, jobCancelReplay.finishedAt, jobCancelReplay.cancelRequested],
            [jobCancelWrite.status, jobCancelWrite.finishedAt, jobCancelWrite.cancelRequested]);

        // 工具级 TTL（30ms）
        const ttlEnv = makeEnv({jobService: new AgentJobService({ttlMs: 30, maxJobs: 10}), library: {}});
        const ttlData = await dataOf(ttlEnv, 'library_add_tracks', {paths: [path.join(ADD_DIR, 't3.mp3')], analyze: false, wait: false});
        await waitForJob(ttlEnv, ttlData.jobId, (s) => s.status === 'completed');
        await sleep(55);
        const expired = await errorOf(ttlEnv, 'job_status', {jobId: ttlData.jobId}, 'control');
        eq('终态任务 TTL 过期后 job_status NOT_FOUND', expired.code, 'NOT_FOUND');

        // 工具级上限（maxJobs=2，优先淘汰最旧终态）
        const limitEnv = makeEnv({jobService: new AgentJobService({maxJobs: 2, ttlMs: 60000}), library: {}});
        const l1 = await dataOf(limitEnv, 'library_add_tracks', {paths: [path.join(ADD_DIR, 't4.mp3')], analyze: false});
        const l2 = await dataOf(limitEnv, 'library_add_tracks', {paths: [path.join(ADD_DIR, 't5.mp3')], analyze: false});
        const l3 = await dataOf(limitEnv, 'library_add_tracks', {paths: [path.join(ADD_DIR, 't6.mp3')], analyze: false, wait: false});
        const oldStatus = await errorOf(limitEnv, 'job_status', {jobId: l1.jobId}, 'control');
        eq('超上限淘汰最旧终态任务', oldStatus.code, 'NOT_FOUND');
        ok('较新的任务保留', (await dataOf(limitEnv, 'job_status', {jobId: l2.jobId}, 'control')).jobId === l2.jobId);
        eq('新任务可用', (await dataOf(limitEnv, 'job_status', {jobId: l3.jobId}, 'control')).jobId, l3.jobId);
        await waitForJob(limitEnv, l3.jobId, (s) => s.status === 'completed');
    });

    // =====================================================================
    await group('参数校验', async () => {
        const env = makeEnv({library: {}});
        for (const [name, args, label] of [
            ['library_add_folder', {path: SMALL_DIR, wait: 'yes'}, 'folder wait 非布尔'],
            ['library_add_folder', {path: SMALL_DIR, waitMs: -1}, 'folder waitMs 负数'],
            ['library_add_folder', {path: SMALL_DIR, waitMs: 1.5}, 'folder waitMs 非整数'],
            ['library_add_folder', {path: SMALL_DIR, waitMs: 600001}, 'folder waitMs 超上限'],
            ['library_add_tracks', {paths: [path.join(ADD_DIR, 't1.mp3')], wait: 1}, 'tracks wait 非布尔'],
            ['library_add_tracks', {paths: [path.join(ADD_DIR, 't1.mp3')], waitMs: '10'}, 'tracks waitMs 字符串'],
            ['analysis_run', {wait: 'false'}, 'analysis wait 非布尔'],
            ['analysis_run', {waitMs: -5}, 'analysis waitMs 负数'],
            ['job_status', {}, 'job_status 缺 jobId'],
            ['job_status', {jobId: ''}, 'job_status 空 jobId'],
            ['job_status', {jobId: 'x'.repeat(129)}, 'job_status jobId 超长'],
            ['job_status', {jobId: 'x', bogus: 1}, 'job_status 未知参数'],
            ['job_cancel', {}, 'job_cancel 缺 jobId'],
            ['job_cancel', {jobId: 123}, 'job_cancel jobId 非字符串']
        ]) {
            const error = await errorOf(env, name, args);
            eq(`${label} → INVALID_ARGUMENT`, error.code, 'INVALID_ARGUMENT');
        }
        eq('参数校验失败不创建 job（manager 无变化）', env.manager.tracks.length, 0);
    });

    // =====================================================================
    await group('真实 LibraryController.scanDirectoryWithProgress（进度/增量/取消/旧接口）', async () => {
        // 正常扫描：14 音频（含 poison 解析失败）+ note.txt；分两批（10 + 4）
        const manager = new FakeCacheManager();
        const {controller, events} = makeRealLibraryController(manager, {parseDelayMs: 2});
        const progressEvents = [];
        const result = await controller.scanDirectoryWithProgress(REAL_FOLDER, {onProgress: (p) => progressEvents.push(p)});
        eq('真实扫描成功（total=14, parsed=13, failed=1, added=13）', [result.success, result.canceled, result.totalFiles,
            result.processed, result.parsed, result.failed, result.added], [true, false, 14, 14, 13, 1, 13]);
        eq('缓存新增 13 首并登记目录', [manager.tracks.length, manager.scannedDirectories.includes(REAL_FOLDER), manager.scanStatistics.length],
            [13, true, 1]);
        ok('保存过缓存（>=1 次）', manager.saved >= 1, manager.saved);
        const phases = progressEvents.map((p) => p.phase);
        ok('进度阶段包含 discovering/scanning/saving', phases.includes('discovering') && phases.includes('scanning') && phases.includes('saving'), phases);
        const scanning = progressEvents.filter((p) => p.phase === 'scanning');
        ok('scanning 进度单调递增且 total 恒定 14', scanning.every((p) => p.total === 14) &&
            scanning.every((p, i) => i === 0 || p.processed >= scanning[i - 1].processed), scanning);
        eq('最后一条 scanning 进度 processed=14/added=13/failed=1', [
            scanning[scanning.length - 1].processed, scanning[scanning.length - 1].added, scanning[scanning.length - 1].failed
        ], [14, 13, 1]);
        const scanProgressEvents = events.filter((e) => e.channel === 'library:scanProgress');
        const updatedEvents = events.filter((e) => e.channel === 'library:updated');
        ok('保留旧 IPC 进度事件与 updated 事件', scanProgressEvents.length === 2 && scanProgressEvents[1].payload.current === 14 &&
            scanProgressEvents[1].payload.total === 14 && updatedEvents.length === 1,
            {scanProgressCount: scanProgressEvents.length, last: scanProgressEvents[1], updated: updatedEvents.length});

        // 再次扫描：added=0（已存在），parsed 仍 13
        const second = await controller.scanDirectoryWithProgress(REAL_FOLDER);
        eq('重复扫描 added=0 且不重复入库', [second.success, second.added, second.parsed, manager.tracks.length], [true, 0, 13, 13]);

        // 旧 IPC 方法 scanDirectory 复用新实现返回 boolean
        const wrapped = await controller.scanDirectory(SMALL_DIR);
        eq('scanDirectory 旧 IPC 返回 true', wrapped, true);
        const smallTracks = manager.tracks.filter((t) => t.filePath.startsWith(SMALL_DIR));
        eq('scanDirectory 旧调用同样入库 5 首', smallTracks.length, 5);

        // 取消：25 文件、BATCH_SIZE=10；处理完第一批（10）后请求取消 → 不再处理剩余 15
        const cancelManager = new FakeCacheManager();
        const cancelCtl = makeRealLibraryController(cancelManager, {parseDelayMs: 3});
        let cancelFlag = false;
        const cancelProgress = [];
        const cancelResult = await cancelCtl.controller.scanDirectoryWithProgress(REAL_CANCEL_DIR, {
            shouldCancel: () => cancelFlag,
            onProgress: (p) => {
                cancelProgress.push(p);
                if (p.phase === 'scanning' && p.processed >= 10) cancelFlag = true;
            }
        });
        eq('真实扫描取消：canceled + 当前批次结束即停', [cancelResult.success, cancelResult.canceled, cancelResult.totalFiles,
            cancelResult.processed, cancelResult.parsed, cancelResult.added], [true, true, 25, 10, 10, 10]);
        eq('取消后已入库 10 首、未登记目录/统计、缓存已冲刷', [cancelManager.tracks.length,
            cancelManager.scannedDirectories.length, cancelManager.scanStatistics.length, cancelManager.saved >= 1], [10, 0, 0, true]);
        ok('取消扫描不进入 saving 阶段', !cancelProgress.some((p) => p.phase === 'saving'), cancelProgress.map((p) => p.phase));

        // 真实 LibraryController + AgentLibraryService：100 文件大目录 wait:false 快速返回 jobId 并完成
        const bigManager = new FakeCacheManager();
        const bigHelper = makeRealLibraryController(bigManager, {parseDelayMs: 6});
        const bigEnv = makeEnv({manager: bigManager, libraryController: bigHelper.controller});
        const begin = performance.now();
        const bigAck = await dataOf(bigEnv, 'library_add_folder', {path: REAL_BIG_DIR, analyze: false, register: false, wait: false});
        const bigAckMs = performance.now() - begin;
        ok('真实大目录 wait:false 约 1s 内返回 jobId', bigAckMs < 1000 && UUID_RE.test(bigAck.jobId) && bigAck.status === 'queued',
            {bigAckMs: Number(bigAckMs.toFixed(1)), ack: bigAck});
        const bigDone = await waitForJob(bigEnv, bigAck.jobId, (s) => s.status === 'completed', 8000, 15);
        eq('真实大目录任务完成 100 首', [bigDone.result.addedCount, bigDone.progress.processed, bigDone.progress.total, bigDone.progress.added],
            [100, 100, 100, 100]);
        eq('大目录真实扫描登记=false 不写设置', bigEnv.settings.calls, 0);
    });

    console.log('\n');
    console.log(`===== RESULT: passed=${passed} failed=${failed} =====`);
    if (failures.length > 0) {
        console.log('FAILURES:');
        for (const f of failures) console.log(`- ${f.name}\n${f.detail}`);
        process.exitCode = 1;
    } else {
        console.log('ALL TESTS PASSED');
    }
}

main().catch((error) => {
    console.error('TEST HARNESS ERROR:', error);
    process.exitCode = 2;
});
