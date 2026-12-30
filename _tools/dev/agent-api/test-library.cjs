/**
 * W2 AgentLibraryService 隔离测试（不读写真实 userData / 曲库）。
 *
 * 运行：node _tools/dev/agent-api/test-library.cjs
 * 前置：由 run-tests.cjs 把主进程编译到 temp/agent-api-p0-wd/build（或设置 AGENT_API_BUILD_DIR）。
 *
 * 数据：每次运行在 temp/agent-api-p0-wd/library-fixtures/ 下重新生成的合成曲目、
 * radio.json/vectors.f32/label-overrides.json（fixture 与产物都在 temp，不依赖真实用户数据）；
 * 标签链使用真实的 SimilarityService + LabelOverrideService；其余 deps 为 fake。
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const {performance} = require('perf_hooks');

const {WORK_DIR, BUILD_DIR} = require(path.join(__dirname, '_paths.cjs'));
const DIST = BUILD_DIR;
const {AgentLibraryService} = require(path.join(DIST, 'agent', 'AgentLibraryService.js'));
const {ToolRegistry} = require(path.join(DIST, 'agent', 'ToolRegistry.js'));
const {SimilarityService} = require(path.join(DIST, 'services', 'radio', 'SimilarityService.js'));
const {
    MAX_TRACK_LYRICS_CHARS,
    normalizeTrackAssets,
    normalizeTrackCover,
    normalizeTrackLyrics
} = require(path.join(DIST, 'agent', 'libraryTrackAssets.js'));

const FIXTURES = path.join(WORK_DIR, 'library-fixtures');
const CASE_DIR = path.join(FIXTURES, 'case');
const MUSIC = path.join(CASE_DIR, 'Music');
const OUTSIDE = path.join(CASE_DIR, 'Outside');
const UNREG = path.join(CASE_DIR, 'Unregistered');
const MISSING_DIR = path.join(CASE_DIR, 'MissingMusic');
const FILE_AS_ROOT = path.join(CASE_DIR, 'not-a-dir.txt');
const RADIO_DIR = path.join(CASE_DIR, 'radio');
const USER_DATA = path.join(CASE_DIR, 'userData');

const norm = (p) => String(p).replace(/\//g, '\\').toLowerCase();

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

// ── fixture 文件 ──────────────────────────────────────────
function ensureDir(dir) {
    fs.mkdirSync(dir, {recursive: true});
}

function writeDummy(filePath, content = 'x') {
    ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, content);
}

function resetFixtures() {
    fs.rmSync(FIXTURES, {recursive: true, force: true});
    ensureDir(MUSIC);
    ensureDir(path.join(MUSIC, 'sub'));
    ensureDir(path.join(MUSIC, 'z'));
    ensureDir(OUTSIDE);
    ensureDir(OUTSIDE + '2');
    ensureDir(UNREG);
    ensureDir(RADIO_DIR);
    ensureDir(USER_DATA);
    writeDummy(path.join(MUSIC, 'A.mp3'));
    writeDummy(path.join(MUSIC, 'sub', 'B.flac'));
    writeDummy(path.join(MUSIC, 'C.wav'));
    writeDummy(path.join(MUSIC, 'D.ogg'));
    writeDummy(path.join(MUSIC, 'z', 'Alpha2.flac'));
    writeDummy(path.join(OUTSIDE, 'O.mp3'));
    writeDummy(path.join(OUTSIDE + '2', 'X.mp3'));
    writeDummy(FILE_AS_ROOT, 'not a directory');
    // 供 add_tracks 用
    writeDummy(path.join(MUSIC, 'new1.mp3'));
    writeDummy(path.join(MUSIC, 'new2.flac'));
    writeDummy(path.join(MUSIC, 'new3.mp3'));
    writeDummy(path.join(MUSIC, 'new5.mp3'));
    writeDummy(path.join(MUSIC, 'new6.mp3'));
    writeDummy(path.join(MUSIC, 'new7.mp3'));
    writeDummy(path.join(MUSIC, 'new8.mp3'));
    writeDummy(path.join(MUSIC, 'poison.mp3'));
    writeDummy(path.join(MUSIC, 'ignored.mp3'));
    writeDummy(path.join(MUSIC, 'bad.txt'));
    writeDummy(path.join(UNREG, 'newunreg.mp3'));
    writeDummy(path.join(UNREG, 'newunreg2.mp3'));
    ensureDir(path.join(MUSIC, 'dir.mp3'));
}

resetFixtures();

function makeTrack({id, filePath, title, artist, album, duration, genre, year, addedToCache, contentId}) {
    const stats = fs.statSync(filePath);
    return {
        fileId: id,
        filePath,
        fileName: path.basename(filePath),
        fileSize: stats.size,
        lastModified: Math.trunc(stats.mtimeMs),
        addedToCache,
        hasCover: false,
        title,
        artist,
        album,
        duration,
        genre,
        year,
        ...(contentId ? {contentId} : {})
    };
}

const CONTENT_A = `sha256:${'a'.repeat(64)}`;
const CONTENT_B = `sha256:${'b'.repeat(64)}`;
const A_PATH = path.join(MUSIC, 'A.mp3');
const E_PATH = path.join(MUSIC, 'z', 'Alpha2.flac');
const B_PATH = path.join(MUSIC, 'sub', 'B.flac');
const D_PATH = path.join(MUSIC, 'D.ogg');
const C_PATH = path.join(MUSIC, 'C.wav');
const O_PATH = path.join(OUTSIDE, 'O.mp3');
const X_PATH = path.join(OUTSIDE + '2', 'X.mp3');

const BASE_TRACKS = [
    makeTrack({id: 'id-c', filePath: C_PATH, title: 'Gamma', artist: 'Art A', album: 'Alb3', duration: 240, genre: [], year: 2018, addedToCache: 3000}),
    makeTrack({id: 'id-o', filePath: O_PATH, title: 'Omega', artist: 'Art O', album: 'Alb6', duration: 150, genre: 'Ambient', year: 2017, addedToCache: 4000}),
    makeTrack({id: 'id-a', filePath: A_PATH, title: 'Alpha', artist: 'Art A', album: 'Alb1', duration: 200, genre: ['Rock', 'Alt'], year: 2020, addedToCache: 1000, contentId: CONTENT_A}),
    makeTrack({id: 'id-e', filePath: E_PATH, title: 'Alpha', artist: 'Art E', album: 'Alb5', duration: 210, genre: ['Electronic'], year: 2021, addedToCache: 1500}),
    makeTrack({id: 'id-b', filePath: B_PATH, title: 'beta', artist: 'Art B', album: 'Alb2', duration: 180, genre: 'Jazz', year: 2019, addedToCache: 2000, contentId: CONTENT_B}),
    makeTrack({id: 'id-d', filePath: D_PATH, title: 'Delta', artist: 'Art D', album: 'Alb4', duration: 230, genre: ['Pop'], year: 2022, addedToCache: 500}),
    makeTrack({id: 'id-x', filePath: X_PATH, title: 'Xi', artist: 'Art X', album: 'Alb7', duration: 100, genre: ['Noise'], year: 2016, addedToCache: 5000})
];

// ── 电台快照：4 首已分析（A/E/B/D），A 的路径故意改成大写+正斜杠测试归一化 ──
function writeRadioFixture() {
    const radioPathForA = A_PATH.replace(/\\/g, '/').toUpperCase();
    const radioTracks = [
        {path: radioPathForA, file: 'A.mp3', title: 'Alpha', artist: 'Art A', duration: 200, tempo: 120, keyIndex: 0, keyName: 'C', keyMode: 'major', mood: 'happy', style: 'pop', valence: 0.5, arousal: 0.2},
        {path: E_PATH, file: 'Alpha2.flac', title: 'Alpha', artist: 'Art E', duration: 210, tempo: 110, keyIndex: 0, keyName: 'C', keyMode: 'major', mood: 'happy', style: 'pop', valence: 0.5, arousal: 0.4},
        {path: B_PATH, file: 'B.flac', title: 'beta', artist: 'Art B', duration: 180, tempo: 90, keyIndex: 9, keyName: 'A', keyMode: 'minor', mood: 'sad', style: 'rock', valence: -0.5, arousal: -0.2},
        {path: D_PATH, file: 'D.ogg', title: 'Delta', artist: 'Art D', duration: 230, tempo: 140, keyIndex: 5, keyName: 'F', keyMode: 'major', mood: 'calm', style: 'jazz', valence: 0.5, arousal: 0.9}
    ];
    const dim = 4;
    const moodDim = 16;
    const styleDim = 16;
    const n = radioTracks.length;
    const payload = {
        version: 1,
        generatedAt: '2026-01-01 00:00:00',
        model: 'test-model',
        count: n,
        dim,
        moodDim,
        styleDim,
        emotions: Array.from({length: moodDim}, (_, i) => `mood${i}`),
        styles: Array.from({length: styleDim}, (_, i) => `style${i}`),
        offsets: {emb: 0, mood: n * dim, style: n * dim + n * moodDim},
        vectorFile: 'vectors.f32',
        tracks: radioTracks
    };
    fs.writeFileSync(path.join(RADIO_DIR, 'radio.json'), JSON.stringify(payload), 'utf8');
    fs.writeFileSync(path.join(RADIO_DIR, 'vectors.f32'), Buffer.alloc(n * (dim + moodDim + styleDim) * 4));
    const overrides = {};
    overrides[norm(A_PATH)] = {updatedAt: '2026-01-01T00:00:00.000Z', valence: 0.25};
    overrides[norm(B_PATH)] = {updatedAt: '2026-01-01T00:00:00.000Z', mood: 'calm', style: 'jazz', valence: -0.1, arousal: 0.9};
    fs.writeFileSync(path.join(RADIO_DIR, 'label-overrides.json'), JSON.stringify(overrides, null, 2), 'utf8');
}

writeRadioFixture();

// ── fake deps ─────────────────────────────────────────────
class FakeCacheManager {
    constructor(tracks, playlists, scannedDirectories) {
        this.tracks = tracks;
        this.playlists = playlists;
        this.scannedDirectories = scannedDirectories;
        this.loadCacheCalls = 0;
        this.saveCalls = 0;
        this.playlistSeq = 0;
        this.onLoad = null;
        this.ignore = new Set();
    }
    async loadCache() {
        this.loadCacheCalls++;
        if (this.onLoad) await this.onLoad(this);
    }
    getAllTracks() { return this.tracks; }
    getScannedDirectories() { return this.scannedDirectories; }
    getAllPlaylists() { return [...this.playlists]; }
    getPlaylistById(id) { return this.playlists.find((p) => p.id === id); }
    getTrackByFileId(id) { return this.tracks.find((t) => t.fileId === id); }
    getTrackByPath(filePath) { return this.tracks.find((t) => t.filePath === filePath); }
    async saveCache() { this.saveCalls++; }
    createPlaylist(name, description = '') {
        if (!name || !name.trim()) throw new Error('歌单名称不能为空');
        if (!Array.isArray(this.playlists)) this.playlists = [];
        if (this.playlists.find((p) => p.name === name.trim())) throw new Error('歌单名称已存在');
        const playlist = {
            id: `gen-p${++this.playlistSeq}`,
            name: name.trim(),
            description: description.trim(),
            trackIds: [],
            createdAt: Date.now(),
            updatedAt: Date.now()
        };
        this.playlists.push(playlist);
        return playlist;
    }
    renamePlaylist(playlistId, newName) {
        if (!newName || !newName.trim()) throw new Error('歌单名称不能为空');
        const playlist = this.getPlaylistById(playlistId);
        if (!playlist) throw new Error('歌单不存在');
        if (this.playlists.find((p) => p.id !== playlistId && p.name === newName.trim())) {
            throw new Error('歌单名称已存在');
        }
        playlist.name = newName.trim();
        playlist.updatedAt = Date.now();
        return playlist;
    }
    addTrackToPlaylist(playlistId, trackFileId) {
        const playlist = this.getPlaylistById(playlistId);
        if (!playlist) throw new Error('歌单不存在');
        const track = this.tracks.find((t) => t.fileId === trackFileId);
        if (!track) throw new Error('歌曲不存在');
        if (!Array.isArray(playlist.trackIds)) playlist.trackIds = [];
        if (playlist.trackIds.includes(trackFileId)) throw new Error('歌曲已在歌单中');
        playlist.trackIds.push(trackFileId);
        playlist.updatedAt = Date.now();
        return playlist;
    }
    removeTrackFromPlaylist(playlistId, trackFileId) {
        const playlist = this.getPlaylistById(playlistId);
        if (!playlist) throw new Error('歌单不存在');
        if (!Array.isArray(playlist.trackIds)) playlist.trackIds = [];
        const index = playlist.trackIds.indexOf(trackFileId);
        if (index === -1) throw new Error('歌曲不在歌单中');
        playlist.trackIds.splice(index, 1);
        playlist.updatedAt = Date.now();
        return playlist;
    }
}

function makePlaylists() {
    return [
        {id: 'p1', name: 'Road Trip', description: 'driving', trackIds: ['id-a', 'missing-1', 'id-b'], createdAt: 101, updatedAt: 102},
        {id: 'p2', name: 'A', description: '', trackIds: ['id-a'], createdAt: 103, updatedAt: 104},
        {id: 'p3', name: 'a', description: 'lower', trackIds: ['id-b', 'id-a'], createdAt: 105, updatedAt: 106},
        {id: 'p4', name: 'Beta Mix', description: '', trackIds: [], createdAt: 107, updatedAt: 108},
        {id: 'p5', name: 'beta mix', description: '', trackIds: ['id-c'], createdAt: 109, updatedAt: 110},
        {id: 'p6', name: 'Empty List', description: '', trackIds: ['missing-only'], createdAt: 111, updatedAt: 112}
    ];
}

const AUDIO_EXTS = ['.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.wma', '.ape'];

class FakeLibraryController {
    constructor(manager) {
        this.manager = manager;
        this.parseFailNames = new Set(['poison.mp3']);
        this.scanFailDirs = new Set(['ScanFail']);
        this.scanCalls = 0;
        this.metaCalls = 0;
        this.broadcastCalls = 0;
        this.seq = 0;
    }
    notifyLibraryUpdated() {
        this.broadcastCalls++;
        this.lastBroadcastTracks = this.manager.getAllTracks();
    }
    async getTrackMetadata(filePath) {
        this.metaCalls++;
        if (!filePath || !fs.existsSync(filePath)) return null;
        if (this.parseFailNames.has(path.basename(filePath))) return null;
        const title = path.basename(filePath, path.extname(filePath));
        return {
            filePath,
            title,
            artist: 'Fake Artist',
            album: 'Fake Album',
            duration: 123,
            bitrate: 320000,
            sampleRate: 44100,
            year: 2024,
            genre: ['Fake'],
            embeddedLyrics: null
        };
    }
    async addTrackToLibrary(audioFile) {
        const p = audioFile && audioFile.filePath;
        if (!p) return {success: false, error: 'missing filePath'};
        const existing = this.manager.tracks.find((t) => t.filePath === p);
        if (existing) return {success: true, track: existing, isNew: false};
        if (this.manager.ignore.has(p)) {
            // 模拟 LibraryController.addTrackToLibrary 被忽略列表拦下时的返回值（success:true / track:null）
            return {success: true, track: null, isNew: true};
        }
        const stats = fs.statSync(p);
        const track = {
            fileId: `gen-${++this.seq}`,
            filePath: p,
            fileName: path.basename(p),
            fileSize: stats.size,
            lastModified: Math.trunc(stats.mtimeMs),
            addedToCache: Date.now(),
            hasCover: false,
            title: audioFile.title,
            artist: audioFile.artist,
            album: audioFile.album,
            duration: audioFile.duration,
            bitrate: audioFile.bitrate,
            sampleRate: audioFile.sampleRate,
            year: audioFile.year,
            genre: audioFile.genre,
            embeddedLyrics: audioFile.embeddedLyrics
        };
        this.manager.tracks.push(track);
        return {success: true, track, isNew: true};
    }
    async scanDirectory(dir) {
        this.scanCalls++;
        if (this.scanFailDirs.has(path.basename(dir))) return false;
        const files = [];
        const walk = (d) => {
            for (const entry of fs.readdirSync(d, {withFileTypes: true})) {
                const fp = path.join(d, entry.name);
                if (entry.isDirectory()) walk(fp);
                else if (AUDIO_EXTS.includes(path.extname(entry.name).toLowerCase())) files.push(fp);
            }
        };
        walk(dir);
        for (const filePath of files) {
            if (this.manager.tracks.some((t) => t.filePath === filePath)) continue;
            const stats = fs.statSync(filePath);
            const title = path.basename(filePath, path.extname(filePath));
            this.manager.tracks.push({
                fileId: `scan-${++this.seq}`,
                filePath,
                fileName: path.basename(filePath),
                fileSize: stats.size,
                lastModified: Math.trunc(stats.mtimeMs),
                addedToCache: Date.now(),
                hasCover: false,
                title,
                artist: 'Scan Artist',
                album: 'Scan Album',
                duration: 100,
                genre: 'Scan',
                year: 2024
            });
        }
        return true;
    }
}

class FakeSettingsController {
    constructor(folders, userDataDir = USER_DATA) {
        this.folders = [...folders];
        this.userDataDir = userDataDir;
        this.calls = 0;
        this.failNext = false;
        this.writeSettings();
    }
    writeSettings() {
        ensureDir(this.userDataDir);
        fs.writeFileSync(
            path.join(this.userDataDir, 'music-folders-settings.json'),
            JSON.stringify({
                musicFolders: this.folders,
                autoScanEnabled: false,
                scanFrequency: 'on_startup',
                lastScanTime: 0
            }, null, 2),
            'utf8'
        );
    }
    async addMusicFolder(folderPath) {
        this.calls++;
        if (this.failNext) {
            this.failNext = false;
            return {success: false};
        }
        if (!this.folders.includes(folderPath)) this.folders.push(folderPath);
        this.writeSettings();
        return {success: true, settings: {musicFolders: [...this.folders]}};
    }
}

function makeAnalysisState(overrides = {}) {
    return {
        running: false,
        stage: 'idle',
        exitCode: null,
        log: ['secret log line'],
        root: 'C:\\Users\\developer\\very\\long\\project\\root',
        message: '',
        discovered: null,
        pending: null,
        skipped: null,
        environment: {state: 'ready', exe: 'C:\\Users\\developer\\python.exe', details: 'ok'},
        canPrepare: true,
        preparing: false,
        ...overrides
    };
}

class FakeAnalysisController {
    constructor() {
        this.state = makeAnalysisState();
        this.runCalls = 0;
        this.statusCalls = 0;
        this.prepareCalls = 0;
        this.runResultOverride = null;
    }
    reset(overrides = {}) {
        this.state = makeAnalysisState(overrides);
        this.runResultOverride = null;
        this.runCalls = 0;
    }
    async status() {
        this.statusCalls++;
        return {...this.state};
    }
    async run() {
        this.runCalls++;
        if (this.runResultOverride) return this.runResultOverride;
        this.state = {...this.state, running: true, stage: 'analyzing', discovered: 100, pending: 3, skipped: 97, message: ''};
        return {started: true, status: {...this.state}};
    }
    async prepare() {
        this.prepareCalls++;
        throw new Error('prepare should never be called by AgentLibraryService');
    }
}

function makeService() {
    const manager = new FakeCacheManager(JSON.parse(JSON.stringify(BASE_TRACKS)), makePlaylists(), [MUSIC, OUTSIDE, MUSIC]);
    const settings = new FakeSettingsController([MUSIC, OUTSIDE, MISSING_DIR, FILE_AS_ROOT]);
    const libraryController = new FakeLibraryController(manager);
    const analysisController = new FakeAnalysisController();
    const similarity = new SimilarityService(RADIO_DIR);
    const service = new AgentLibraryService({
        libraryCacheManager: manager,
        similarity,
        libraryController,
        settingsController: settings,
        analysisController,
        userDataDir: USER_DATA
    });
    const registry = new ToolRegistry();
    service.registerTools(registry);
    return {manager, settings, libraryController, analysisController, similarity, service, registry};
}

function ids(items) {
    return items.map((item) => item.fileId);
}

async function main() {
    const {manager, settings, libraryController, analysisController, similarity, service, registry} = makeService();
    const call = (name, args) => registry.call(name, args);
    const dataOf = async (name, args) => {
        const result = await registry.call(name, args);
        if (!result.ok) throw new Error(`${name} 失败: ${JSON.stringify(result.error)}`);
        return result.data;
    };
    const errorOf = async (name, args) => {
        const result = await registry.call(name, args);
        if (result.ok) throw new Error(`${name} 意外成功: ${JSON.stringify(result.data)}`);
        return result.error;
    };

    await group('注册与参数 schema', async () => {
        for (const name of ['library_get_folders', 'library_search_tracks', 'library_similar_tracks', 'library_list_playlists', 'library_get_playlist',
            'library_create_playlist', 'library_add_to_playlist', 'library_remove_from_playlist', 'library_rename_playlist',
            'library_add_tracks', 'library_add_folder', 'analysis_status', 'analysis_run']) {
            ok(`registered ${name}`, registry.has(name));
        }
        ok('system_info 不由 W2 注册', !registry.has('system_info'));
        ok('playlist_play 不由 W2 注册', !registry.has('playlist_play'));
        ok('library_get_track 经桥注册在 AgentApiController', !registry.has('library_get_track'));
        ok('library_get_favorites 经桥注册在 AgentApiController', !registry.has('library_get_favorites'));
        ok('library_get_recent 经桥注册在 AgentApiController', !registry.has('library_get_recent'));
        ok('library_set_favorite 经桥注册在 AgentApiController', !registry.has('library_set_favorite'));
        const extra = await errorOf('library_search_tracks', {bogus: 1});
        eq('未知参数 → INVALID_ARGUMENT', extra.code, 'INVALID_ARGUMENT');
        const limit0 = await errorOf('library_search_tracks', {limit: 0});
        eq('limit=0 → INVALID_ARGUMENT', limit0.code, 'INVALID_ARGUMENT');
        const limit201 = await errorOf('library_search_tracks', {limit: 201});
        eq('limit=201 → INVALID_ARGUMENT', limit201.code, 'INVALID_ARGUMENT');
        const emptyId = await errorOf('library_get_playlist', {id: ''});
        eq('get_playlist 空 id → INVALID_ARGUMENT', emptyId.code, 'INVALID_ARGUMENT');
        const both = await errorOf('library_get_playlist', {id: 'p1', name: 'Road Trip'});
        eq('get_playlist id+name → INVALID_ARGUMENT', both.code, 'INVALID_ARGUMENT');
        const badFolderArg = await errorOf('library_get_folders', {x: 1});
        eq('get_folders 额外参数 → INVALID_ARGUMENT', badFolderArg.code, 'INVALID_ARGUMENT');
        eq('create_playlist 缺 name → INVALID_ARGUMENT', (await errorOf('library_create_playlist', {})).code, 'INVALID_ARGUMENT');
        eq('create_playlist 未知参数 → INVALID_ARGUMENT', (await errorOf('library_create_playlist', {name: 'x', bogus: 1})).code, 'INVALID_ARGUMENT');
        eq('add_to_playlist 缺 playlist → INVALID_ARGUMENT', (await errorOf('library_add_to_playlist', {track: 'id-a'})).code, 'INVALID_ARGUMENT');
        eq('add_to_playlist tracks 空数组 → INVALID_ARGUMENT', (await errorOf('library_add_to_playlist', {playlist: 'p1', tracks: []})).code, 'INVALID_ARGUMENT');
        eq('remove_from_playlist 缺 playlist → INVALID_ARGUMENT', (await errorOf('library_remove_from_playlist', {track: 'id-a'})).code, 'INVALID_ARGUMENT');
        eq('rename_playlist 缺 newName → INVALID_ARGUMENT', (await errorOf('library_rename_playlist', {playlist: 'p1'})).code, 'INVALID_ARGUMENT');
    });

    await group('ensureReady / loadCache 只读一次', async () => {
        await dataOf('library_list_playlists');
        eq('预载 manager 不会重复 loadCache', manager.loadCacheCalls, 0);
        ok('similarity.load 已生效（覆盖后 A.valence=0.25）', similarity.info(A_PATH) !== null && similarity.info(A_PATH).valence === 0.25,
            similarity.info(A_PATH));

        // 空内存（模拟尚未加载）+ 并发两次调用：只应 loadCache 一次
        const emptyManager = new FakeCacheManager([], [], []);
        let loaded = 0;
        emptyManager.onLoad = async (mgr) => {
            loaded++;
            await new Promise((resolve) => setTimeout(resolve, 15));
            mgr.tracks.push(BASE_TRACKS[2]);
        };
        const emptyService = new AgentLibraryService({
            libraryCacheManager: emptyManager,
            similarity: new SimilarityService(RADIO_DIR),
            libraryController: new FakeLibraryController(emptyManager),
            settingsController: new FakeSettingsController([], path.join(CASE_DIR, 'userDataEmpty')),
            analysisController: new FakeAnalysisController(),
            userDataDir: USER_DATA
        });
        const emptyRegistry = new ToolRegistry();
        emptyService.registerTools(emptyRegistry);
        const [r1, r2] = await Promise.all([
            emptyRegistry.call('library_list_playlists', {}),
            emptyRegistry.call('library_search_tracks', {})
        ]);
        ok('空库并发首读成功', r1.ok && r2.ok, [r1, r2]);
        eq('空库并发首读只 loadCache 一次', emptyManager.loadCacheCalls, 1);
        eq('空库首读后曲目可见', r2.data && r2.data.total, 1);
        await emptyRegistry.call('library_list_playlists', {});
        eq('已加载后再次调用不重复读盘', emptyManager.loadCacheCalls, 1);
        ok('onLoad 只执行一次', loaded === 1, loaded);
    });

    await group('library_get_folders', async () => {
        const data = await dataOf('library_get_folders', {});
        eq('返回字段集合', Object.keys(data).sort(), ['analyzedTracks', 'folders', 'missing', 'scannedDirectories', 'totalTracks']);
        eq('folders 数量（2 个可用根）', data.folders.length, 2);
        const music = data.folders.find((f) => f.path === MUSIC);
        const outside = data.folders.find((f) => f.path === OUTSIDE);
        ok('MUSIC 根存在', Boolean(music) && music.exists === true);
        ok('OUTSIDE 根存在', Boolean(outside) && outside.exists === true);
        eq('MUSIC trackCount=5（含子目录；不含 Outside2 的 X）', music.trackCount, 5);
        eq('OUTSIDE trackCount=1（不误计 Outside2）', outside.trackCount, 1);
        eq('missing 数量 2', data.missing.length, 2);
        const missingDir = data.missing.find((m) => m.path === MISSING_DIR);
        const fileRoot = data.missing.find((m) => m.path === FILE_AS_ROOT);
        ok('missing 目录原因沿用 readMusicFolderRoots 原文', Boolean(missingDir) && missingDir.reason.includes('目录不存在'), missingDir);
        ok('missing 非目录原因沿用原文', Boolean(fileRoot) && fileRoot.reason.includes('不是目录'), fileRoot);
        eq('scannedDirectories 去重保序', data.scannedDirectories, [MUSIC, OUTSIDE]);
        eq('totalTracks=7', data.totalTracks, 7);
        eq('analyzedTracks=4', data.analyzedTracks, 4);
    });

    await group('library_search_tracks：基础与字段', async () => {
        const data = await dataOf('library_search_tracks', {});
        eq('无过滤 total=7 offset=0 limit=50', [data.total, data.offset, data.limit, data.items.length], [7, 0, 50, 7]);
        eq('默认 title asc（Alpha 同值按 filePath 稳定）', ids(data.items), ['id-a', 'id-e', 'id-b', 'id-d', 'id-c', 'id-o', 'id-x']);
        const itemA = data.items.find((i) => i.fileId === 'id-a');
        eq('item 字段恰好 12 个', Object.keys(itemA).sort(),
            ['album', 'analyzed', 'artist', 'contentId', 'duration', 'fileId', 'fileName', 'filePath', 'genre', 'tags', 'title', 'year']);
        eq('A contentId 返回', itemA.contentId, CONTENT_A);
        eq('无 contentId 的曲目返回 null', data.items.find((i) => i.fileId === 'id-c').contentId, null);
        eq('genre 数组 → 逗号字符串', itemA.genre, 'Rock, Alt');
        eq('未返回 embeddedLyrics/cover 等大字段', ['embeddedLyrics', 'cover', 'hasCover'].filter((k) => k in itemA), []);
        eq('tags 字段恰好 8 个', Object.keys(itemA.tags).sort(),
            ['arousal', 'keyIndex', 'keyMode', 'keyName', 'mood', 'style', 'tempo', 'valence']);
        eq('A tags 为覆盖后最终值（valence 0.25，base 0.5）', itemA.tags,
            {style: 'pop', mood: 'happy', tempo: 120, keyIndex: 0, keyName: 'C', keyMode: 'major', valence: 0.25, arousal: 0.2});
        const itemB = data.items.find((i) => i.fileId === 'id-b');
        eq('B tags 为覆盖后最终值（jazz/calm/-0.1/0.9）', itemB.tags,
            {style: 'jazz', mood: 'calm', tempo: 90, keyIndex: 9, keyName: 'A', keyMode: 'minor', valence: -0.1, arousal: 0.9});
        const itemC = data.items.find((i) => i.fileId === 'id-c');
        eq('未分析曲目 tags=null、analyzed=false', [itemC.analyzed, itemC.tags], [false, null]);
        eq('空数组 genre → 空字符串', itemC.genre, '');
        eq('year 保留', itemA.year, 2020);
        ok('X（Outside2）未分析且未被任何根误计', data.items.find((i) => i.fileId === 'id-x').analyzed === false);
    });

    await group('library_search_tracks：文本 / 风格 / 情绪', async () => {
        eq('text alpha（大小写不敏感）', ids((await dataOf('library_search_tracks', {text: 'ALPHA'})).items), ['id-a', 'id-e']);
        eq('text 前后空格被 trim / 命中 artist', ids((await dataOf('library_search_tracks', {text: ' art a '})).items), ['id-a', 'id-c']);
        eq('text 命中 album', ids((await dataOf('library_search_tracks', {text: 'alb2'})).items), ['id-b']);
        eq('text 命中 fileName', ids((await dataOf('library_search_tracks', {text: 'b.flac'})).items), ['id-b']);
        eq('text 无命中', (await dataOf('library_search_tracks', {text: 'no-such'})).total, 0);

        eq('style POP（大小写不敏感）', ids((await dataOf('library_search_tracks', {style: 'POP'})).items), ['id-a', 'id-e']);
        eq('style jazz（B 覆盖后命中）', ids((await dataOf('library_search_tracks', {style: 'jazz'})).items), ['id-b', 'id-d']);
        eq('style rock（B 覆盖后不再命中）', (await dataOf('library_search_tracks', {style: 'rock'})).total, 0);
        eq('style 合法但无匹配', (await dataOf('library_search_tracks', {style: 'Traditional Chinese Music'})).total, 0);
        const badStyle = await errorOf('library_search_tracks', {style: 'not-a-style'});
        eq('非法 style → INVALID_ARGUMENT', badStyle.code, 'INVALID_ARGUMENT');
        ok('非法 style 附 16 个允许值', Array.isArray(badStyle.details.allowed) && badStyle.details.allowed.length === 16
            && badStyle.details.allowed.includes('pop') && badStyle.details.field === 'style', badStyle.details);
        const emptyStyle = await errorOf('library_search_tracks', {style: ''});
        eq('空 style → INVALID_ARGUMENT', emptyStyle.code, 'INVALID_ARGUMENT');
        const badMood = await errorOf('library_search_tracks', {mood: 'bogus'});
        eq('非法 mood → INVALID_ARGUMENT', badMood.code, 'INVALID_ARGUMENT');
        ok('非法 mood 附 16 个允许值', Array.isArray(badMood.details.allowed) && badMood.details.allowed.length === 16
            && badMood.details.allowed.includes('happy'), badMood.details);

        eq('mood HAPPY（大小写不敏感）', ids((await dataOf('library_search_tracks', {mood: 'HAPPY'})).items), ['id-a', 'id-e']);
        eq('mood calm（B/D）', ids((await dataOf('library_search_tracks', {mood: 'calm'})).items), ['id-b', 'id-d']);
        eq('mood sad（B 覆盖后不再命中）', (await dataOf('library_search_tracks', {mood: 'sad'})).total, 0);
    });

    await group('library_search_tracks：BPM / 调性 / valence / arousal / analyzed', async () => {
        eq('bpm 120..130（含边界）', ids((await dataOf('library_search_tracks', {bpmMin: 120, bpmMax: 130})).items), ['id-a']);
        eq('bpm 110..120（含双边界，title 排序）', ids((await dataOf('library_search_tracks', {bpmMin: 110, bpmMax: 120})).items), ['id-a', 'id-e']);
        eq('bpm 130..140', ids((await dataOf('library_search_tracks', {bpmMin: 130, bpmMax: 140})).items), ['id-d']);
        eq('bpmMax 90（含边界）', ids((await dataOf('library_search_tracks', {bpmMax: 90})).items), ['id-b']);
        eq('bpmMin 141 无命中', (await dataOf('library_search_tracks', {bpmMin: 141})).total, 0);
        eq('bpmMin>bpmMax → INVALID_ARGUMENT', (await errorOf('library_search_tracks', {bpmMin: 200, bpmMax: 100})).code, 'INVALID_ARGUMENT');
        eq('bpmMin<0 → 参数非法 INVALID_ARGUMENT', (await errorOf('library_search_tracks', {bpmMin: -1})).code, 'INVALID_ARGUMENT');
        eq('bpmMax>400 → 参数非法 INVALID_ARGUMENT', (await errorOf('library_search_tracks', {bpmMax: 401})).code, 'INVALID_ARGUMENT');

        eq('keyName C', ids((await dataOf('library_search_tracks', {keyName: 'C'})).items), ['id-a', 'id-e']);
        eq('keyName C + keyMode minor 无命中', (await dataOf('library_search_tracks', {keyName: 'C', keyMode: 'minor'})).total, 0);
        eq('keyName A + keyMode minor', ids((await dataOf('library_search_tracks', {keyName: 'A', keyMode: 'minor'})).items), ['id-b']);
        eq('keyName F', ids((await dataOf('library_search_tracks', {keyName: 'F'})).items), ['id-d']);
        eq('keyName 小写 c 被 schema 拒绝', (await errorOf('library_search_tracks', {keyName: 'c'})).code, 'INVALID_ARGUMENT');
        eq('keyMode 大写被 schema 拒绝', (await errorOf('library_search_tracks', {keyMode: 'Major'})).code, 'INVALID_ARGUMENT');

        eq('valenceMin 0.3（A 已覆盖为 0.25 被排除）', ids((await dataOf('library_search_tracks', {valenceMin: 0.3})).items), ['id-e', 'id-d']);
        eq('valenceMax -0.1（含边界）', ids((await dataOf('library_search_tracks', {valenceMax: -0.1})).items), ['id-b']);
        eq('valence 0.5..0.5（同值按 title 稳定）', ids((await dataOf('library_search_tracks', {valenceMin: 0.5, valenceMax: 0.5})).items), ['id-e', 'id-d']);
        eq('valenceMin>valenceMax → INVALID_ARGUMENT', (await errorOf('library_search_tracks', {valenceMin: 0.8, valenceMax: 0.2})).code, 'INVALID_ARGUMENT');
        eq('valenceMin 超出 [-1,1] → INVALID_ARGUMENT', (await errorOf('library_search_tracks', {valenceMin: 2})).code, 'INVALID_ARGUMENT');

        eq('arousalMin 0.9（B/D，同值按 title）', ids((await dataOf('library_search_tracks', {arousalMin: 0.9})).items), ['id-b', 'id-d']);
        eq('arousalMax 0.2（含边界）', ids((await dataOf('library_search_tracks', {arousalMax: 0.2})).items), ['id-a']);
        eq('arousalMin 0.41', ids((await dataOf('library_search_tracks', {arousalMin: 0.41})).items), ['id-b', 'id-d']);
        eq('arousalMin>arousalMax → INVALID_ARGUMENT', (await errorOf('library_search_tracks', {arousalMin: 0.5, arousalMax: -0.5})).code, 'INVALID_ARGUMENT');

        eq('analyzed=true → 4 首已分析', ids((await dataOf('library_search_tracks', {analyzed: true})).items), ['id-a', 'id-e', 'id-b', 'id-d']);
        eq('analyzed=false → 3 首未分析', ids((await dataOf('library_search_tracks', {analyzed: false})).items), ['id-c', 'id-o', 'id-x']);
        eq('analyzed=false + text gamma', ids((await dataOf('library_search_tracks', {analyzed: false, text: 'gamma'})).items), ['id-c']);
        const conflict = await errorOf('library_search_tracks', {analyzed: false, style: 'pop'});
        eq('analyzed=false + 标签条件 → INVALID_ARGUMENT', conflict.code, 'INVALID_ARGUMENT');
        ok('冲突错误 details 列出标签字段', Array.isArray(conflict.details.conflictingFields) && conflict.details.conflictingFields.includes('style'), conflict.details);
        eq('analyzed=true + text alpha', ids((await dataOf('library_search_tracks', {analyzed: true, text: 'alpha'})).items), ['id-a', 'id-e']);
        eq('仅 text 不限制分析状态', ids((await dataOf('library_search_tracks', {text: 'alpha'})).items), ['id-a', 'id-e']);
        eq('bpmMin 0 缺省只在已分析中过滤', ids((await dataOf('library_search_tracks', {bpmMin: 0})).items), ['id-a', 'id-e', 'id-b', 'id-d']);
    });

    await group('library_search_tracks：组合过滤', async () => {
        const combo = await dataOf('library_search_tracks', {
            style: 'pop', mood: 'happy', bpmMin: 115, bpmMax: 125,
            keyName: 'C', keyMode: 'major', valenceMin: 0, valenceMax: 1, arousalMin: 0, arousalMax: 1
        });
        eq('复合条件命中 A', ids(combo.items), ['id-a']);
        const combo2 = await dataOf('library_search_tracks', {text: 'alpha', style: 'pop', bpmMin: 111});
        eq('text+style+bpm 组合命中 A（E bpm=110 被排除）', ids(combo2.items), ['id-a']);
        const combo3 = await dataOf('library_search_tracks', {style: 'pop', bpmMin: 110, bpmMax: 120, sort: 'bpm', order: 'desc'});
        eq('组合 + 排序', ids(combo3.items), ['id-a', 'id-e']);
    });

    await group('library_search_tracks：排序与分页', async () => {
        const expectedUnanalyzed = ['id-c', 'id-o', 'id-x'];
        const search = async (args) => dataOf('library_search_tracks', args);

        eq('bpm asc：未分析置后', ids((await search({sort: 'bpm', order: 'asc'})).items),
            ['id-b', 'id-e', 'id-a', 'id-d', ...expectedUnanalyzed]);
        eq('bpm desc：未分析仍置后', ids((await search({sort: 'bpm', order: 'desc'})).items),
            ['id-d', 'id-a', 'id-e', 'id-b', ...expectedUnanalyzed]);
        eq('valence asc', ids((await search({sort: 'valence', order: 'asc'})).items),
            ['id-b', 'id-a', 'id-e', 'id-d', ...expectedUnanalyzed]);
        eq('valence desc（E/D 同值仍按 title 升序）', ids((await search({sort: 'valence', order: 'desc'})).items),
            ['id-e', 'id-d', 'id-a', 'id-b', ...expectedUnanalyzed]);
        eq('arousal asc（B/D 同值按 title）', ids((await search({sort: 'arousal', order: 'asc'})).items),
            ['id-a', 'id-e', 'id-b', 'id-d', ...expectedUnanalyzed]);
        eq('arousal desc（同值 tie-break 不反转）', ids((await search({sort: 'arousal', order: 'desc'})).items),
            ['id-b', 'id-d', 'id-e', 'id-a', ...expectedUnanalyzed]);
        eq('title asc', ids((await search({sort: 'title', order: 'asc'})).items),
            ['id-a', 'id-e', 'id-b', 'id-d', 'id-c', 'id-o', 'id-x']);
        eq('title desc（Alpha 同值仍 A→E）', ids((await search({sort: 'title', order: 'desc'})).items),
            ['id-x', 'id-o', 'id-c', 'id-d', 'id-b', 'id-a', 'id-e']);
        eq('artist asc（Art A 同值按 title：Alpha→Gamma）', ids((await search({sort: 'artist', order: 'asc'})).items),
            ['id-a', 'id-c', 'id-b', 'id-d', 'id-e', 'id-o', 'id-x']);
        eq('artist desc', ids((await search({sort: 'artist', order: 'desc'})).items),
            ['id-x', 'id-o', 'id-e', 'id-d', 'id-b', 'id-a', 'id-c']);
        eq('duration asc', ids((await search({sort: 'duration', order: 'asc'})).items),
            ['id-x', 'id-o', 'id-b', 'id-a', 'id-e', 'id-d', 'id-c']);
        eq('duration desc', ids((await search({sort: 'duration', order: 'desc'})).items),
            ['id-c', 'id-d', 'id-e', 'id-a', 'id-b', 'id-o', 'id-x']);
        eq('addedAt asc（读书库 addedToCache 字段）', ids((await search({sort: 'addedAt', order: 'asc'})).items),
            ['id-d', 'id-a', 'id-e', 'id-b', 'id-c', 'id-o', 'id-x']);
        eq('addedAt desc', ids((await search({sort: 'addedAt', order: 'desc'})).items),
            ['id-x', 'id-o', 'id-c', 'id-b', 'id-e', 'id-a', 'id-d']);
        eq('非法 sort → INVALID_ARGUMENT', (await errorOf('library_search_tracks', {sort: 'bogus'})).code, 'INVALID_ARGUMENT');
        eq('非法 order → INVALID_ARGUMENT', (await errorOf('library_search_tracks', {order: 'up'})).code, 'INVALID_ARGUMENT');

        const page = await search({limit: 2, offset: 1});
        eq('分页 limit=2 offset=1', {total: page.total, offset: page.offset, limit: page.limit, ids: ids(page.items)},
            {total: 7, offset: 1, limit: 2, ids: ['id-e', 'id-b']});
        const bigPage = await search({limit: 200, offset: 100});
        eq('offset 超出范围 → 空 items，total 不变', [bigPage.total, bigPage.items.length], [7, 0]);
        eq('limit 非整数 → INVALID_ARGUMENT', (await errorOf('library_search_tracks', {limit: 1.5})).code, 'INVALID_ARGUMENT');
        eq('offset 负数 → INVALID_ARGUMENT', (await errorOf('library_search_tracks', {offset: -1})).code, 'INVALID_ARGUMENT');
        eq('offset 超出 1e9 → INVALID_ARGUMENT', (await errorOf('library_search_tracks', {offset: 1000000001})).code, 'INVALID_ARGUMENT');
    });

    await group('library_list_playlists / library_get_playlist', async () => {
        const list = await dataOf('library_list_playlists', {});
        eq('歌单数量', list.playlists.length, 6);
        eq('列表项字段恰好 6 个', Object.keys(list.playlists[0]).sort(),
            ['createdAt', 'description', 'id', 'name', 'trackCount', 'updatedAt']);
        const p1 = list.playlists.find((p) => p.id === 'p1');
        eq('p1 trackCount=3（含失效 id）', p1.trackCount, 3);
        ok('列表项不含 trackIds', !('trackIds' in list.playlists[0]));

        const byId = await dataOf('library_get_playlist', {id: 'p1'});
        eq('播放列表详情字段', Object.keys(byId.playlist).sort(), ['createdAt', 'description', 'id', 'name', 'updatedAt']);
        eq('p1 返回 id/name/description/timestamps', byId.playlist,
            {id: 'p1', name: 'Road Trip', description: 'driving', createdAt: 101, updatedAt: 102});
        eq('p1 tracks 按 trackIds 顺序且跳过 missing-1', ids(byId.tracks), ['id-a', 'id-b']);
        eq('p1 missingTrackIds', byId.missingTrackIds, ['missing-1']);
        eq('TrackSummary 恰好 8 字段', Object.keys(byId.tracks[0]).sort(),
            ['album', 'artist', 'contentId', 'duration', 'fileId', 'fileName', 'filePath', 'title']);
        eq('TrackSummary 值', byId.tracks[0], {
            fileId: 'id-a', contentId: CONTENT_A, filePath: A_PATH, fileName: 'A.mp3', title: 'Alpha', artist: 'Art A', album: 'Alb1', duration: 200
        });

        eq('按 name 精确', ids((await dataOf('library_get_playlist', {name: 'Road Trip'})).tracks), ['id-a', 'id-b']);
        eq('按 name 大小写不敏感 + trim', ids((await dataOf('library_get_playlist', {name: ' road trip '})).tracks), ['id-a', 'id-b']);
        eq('name=A 精确匹配 p2（不被 p3 的 ci 干扰）', (await dataOf('library_get_playlist', {name: 'A'})).playlist.id, 'p2');
        eq('name=a 精确匹配 p3', (await dataOf('library_get_playlist', {name: 'a'})).playlist.id, 'p3');
        eq('p3 tracks 顺序保持', ids((await dataOf('library_get_playlist', {name: 'a'})).tracks), ['id-b', 'id-a']);
        eq('精确匹配优先（Beta Mix → p4，即使 p5 ci 同名）', (await dataOf('library_get_playlist', {name: 'Beta Mix'})).playlist.id, 'p4');
        const ambiguous = await errorOf('library_get_playlist', {name: 'BETA MIX'});
        eq('无精确时多个 ci 匹配 → PLAYLIST_AMBIGUOUS', ambiguous.code, 'PLAYLIST_AMBIGUOUS');
        eq('歧义候选 candidates', ambiguous.details.candidates,
            [{id: 'p4', name: 'Beta Mix'}, {id: 'p5', name: 'beta mix'}]);
        const emptyList = await dataOf('library_get_playlist', {id: 'p6'});
        eq('歌单曲目全失效时正常返回空 tracks + missing', [emptyList.tracks.length, emptyList.missingTrackIds], [0, ['missing-only']]);
        eq('id 不存在 → PLAYLIST_NOT_FOUND', (await errorOf('library_get_playlist', {id: 'nope'})).code, 'PLAYLIST_NOT_FOUND');
        eq('name 不存在 → PLAYLIST_NOT_FOUND', (await errorOf('library_get_playlist', {name: 'Nope'})).code, 'PLAYLIST_NOT_FOUND');
        eq('既无 id 也无 name → INVALID_ARGUMENT', (await errorOf('library_get_playlist', {})).code, 'INVALID_ARGUMENT');
        eq('只有空白 id → INVALID_ARGUMENT', (await errorOf('library_get_playlist', {id: '   '})).code, 'INVALID_ARGUMENT');
    });

    await group('resolvePlaylistForPlay', async () => {
        const r1 = await service.resolvePlaylistForPlay({playlist: 'p1'});
        eq('playlist 字符串 id 解析', ids(r1.tracks), ['id-a', 'id-b']);
        eq('playlist 失效 id 进入 missingTrackIds', r1.missingTrackIds, ['missing-1']);
        ok('PlaybackTrack 含 fileId/filePath/title', r1.tracks[0].fileId === 'id-a' && r1.tracks[0].filePath === A_PATH
            && r1.tracks[0].title === 'Alpha', r1.tracks[0]);
        eq('PlaybackTrack 保留 genre 数组原样', r1.tracks[0].genre, ['Rock', 'Alt']);
        eq('playlist 对象 {name}', ids((await service.resolvePlaylistForPlay({playlist: {name: 'road trip'}})).tracks), ['id-a', 'id-b']);
        eq('playlist 对象 {id}', ids((await service.resolvePlaylistForPlay({playlist: {id: 'p1'}})).tracks), ['id-a', 'id-b']);
        eq('playlist 字符串 name 精确', ids((await service.resolvePlaylistForPlay({playlist: 'Road Trip'})).tracks), ['id-a', 'id-b']);
        eq('playlist 字符串 name 大小写不敏感', ids((await service.resolvePlaylistForPlay({playlist: 'road trip'})).tracks), ['id-a', 'id-b']);
        eq('playlist 字符串 A → p2', ids((await service.resolvePlaylistForPlay({playlist: 'A'})).tracks), ['id-a']);
        eq('playlist 字符串 BETA MIX → PLAYLIST_AMBIGUOUS', (await (async () => {
            try { await service.resolvePlaylistForPlay({playlist: 'BETA MIX'}); return 'ok'; } catch (e) { return e.code; }
        })()), 'PLAYLIST_AMBIGUOUS');
        eq('playlist 不存在 → PLAYLIST_NOT_FOUND', (await (async () => {
            try { await service.resolvePlaylistForPlay({playlist: 'nope'}); return 'ok'; } catch (e) { return e.code; }
        })()), 'PLAYLIST_NOT_FOUND');
        eq('playlist 全失效 → QUEUE_EMPTY', (await (async () => {
            try { await service.resolvePlaylistForPlay({playlist: 'p6'}); return 'ok'; } catch (e) { return e.code; }
        })()), 'QUEUE_EMPTY');
        for (const [label, input] of [
            ['对象同时含 id+name', {playlist: {id: 'p1', name: 'Road Trip'}}],
            ['对象为空', {playlist: {}}],
            ['空字符串 playlist', {playlist: ''}],
            ['playlist 与 tracks 同时提供', {playlist: 'p1', tracks: ['id-a']}],
            ['两者都不提供', {}]
        ]) {
            eq(`${label} → INVALID_ARGUMENT`, (await (async () => {
                try { await service.resolvePlaylistForPlay(input); return 'ok'; } catch (e) { return e.code; }
            })()), 'INVALID_ARGUMENT');
        }

        const aVariant = A_PATH.replace(/\\/g, '/').toUpperCase();
        const r2 = await service.resolvePlaylistForPlay({tracks: ['id-b', aVariant]});
        eq('tracks 引用：fileId + 归一化路径（大小写/斜杠）', ids(r2.tracks), ['id-b', 'id-a']);
        eq('tracks 输入 missingTrackIds 为空', r2.missingTrackIds, []);
        const r3 = await service.resolvePlaylistForPlay({tracks: ['id-a', aVariant]});
        eq('同曲不同引用不删重、保持顺序', ids(r3.tracks), ['id-a', 'id-a']);
        let unresolvedCode = 'ok';
        let unresolvedDetails = null;
        try {
            await service.resolvePlaylistForPlay({tracks: ['id-a', 'no-such-id', 'X:\\Not\\There.mp3', 'no-such-id']});
        } catch (e) {
            unresolvedCode = e.code;
            unresolvedDetails = e.details;
        }
        eq('任一引用失败整次 TRACK_NOT_FOUND', unresolvedCode, 'TRACK_NOT_FOUND');
        eq('details.unresolved 列出全部未解析值（保序、保留重复）', unresolvedDetails && unresolvedDetails.unresolved,
            ['no-such-id', 'X:\\Not\\There.mp3', 'no-such-id']);
        eq('空 tracks → QUEUE_EMPTY', (await (async () => {
            try { await service.resolvePlaylistForPlay({tracks: []}); return 'ok'; } catch (e) { return e.code; }
        })()), 'QUEUE_EMPTY');
        eq('tracks 含空串 → INVALID_ARGUMENT', (await (async () => {
            try { await service.resolvePlaylistForPlay({tracks: ['']}); return 'ok'; } catch (e) { return e.code; }
        })()), 'INVALID_ARGUMENT');
        eq('tracks 非数组 → INVALID_ARGUMENT', (await (async () => {
            try { await service.resolvePlaylistForPlay({tracks: 'id-a'}); return 'ok'; } catch (e) { return e.code; }
        })()), 'INVALID_ARGUMENT');
    });

    await group('resolvePlaylistForPlay：contentId 引用与暴露', async () => {
        const aVariant = A_PATH.replace(/\\/g, '/').toUpperCase();
        const r1 = await service.resolvePlaylistForPlay({tracks: [CONTENT_A, 'id-b', aVariant]});
        eq('contentId + fileId + 归一化路径混合解析并保持顺序', ids(r1.tracks), ['id-a', 'id-b', 'id-a']);
        eq('PlaybackTrack 携带 contentId', r1.tracks[0].contentId, CONTENT_A);
        eq('fileId 命中时同时携带该曲 contentId', r1.tracks[1].contentId, CONTENT_B);

        const r2 = await service.resolvePlaylistForPlay({tracks: [CONTENT_A.toUpperCase(), `  ${CONTENT_A}  `]});
        eq('contentId 大小写/首尾空白容忍且规范化为小写', r2.tracks.map((t) => t.contentId), [CONTENT_A, CONTENT_A]);

        const r3 = await service.resolvePlaylistForPlay({tracks: [C_PATH]});
        ok('无 contentId 的 PlaybackTrack 不携带该键', !('contentId' in r3.tracks[0]), r3.tracks[0]);

        const badContent = `sha256:${'f'.repeat(64)}`;
        let badCode = 'ok';
        let badDetails = null;
        try {
            await service.resolvePlaylistForPlay({tracks: [badContent]});
        } catch (error) {
            badCode = error.code;
            badDetails = error.details;
        }
        eq('未知 contentId → TRACK_NOT_FOUND', badCode, 'TRACK_NOT_FOUND');
        eq('details.unresolved 保留原引用', badDetails && badDetails.unresolved, [badContent]);

        const byContent = await service.resolveTrackReference(CONTENT_B);
        eq('resolveTrackReference(contentId) 返回对应曲目', byContent && byContent.fileId, 'id-b');
        eq('resolveTrackReference(无 contentId 的 fileId)', (await service.resolveTrackReference('id-c')).fileId, 'id-c');
        eq('resolveTrackReference(未知引用) 返回 null', await service.resolveTrackReference('no-such'), null);
    });

    await group('library_add_tracks', async () => {
        const new1 = path.join(MUSIC, 'new1.mp3');
        const new2 = path.join(MUSIC, 'new2.flac');
        const baseCount = manager.tracks.length;
        const r1 = await dataOf('library_add_tracks', {paths: [new1, new2], analyze: false});
        eq('analyze=false：added 2 首', r1.added.length, 2);
        eq('added 的 TrackSummary 8 字段', Object.keys(r1.added[0]).sort(),
            ['album', 'artist', 'contentId', 'duration', 'fileId', 'fileName', 'filePath', 'title']);
        eq('新增曲目尚未计算 contentId → null', r1.added[0].contentId, null);
        eq('added 顺序与路径', r1.added.map((t) => t.filePath), [new1, new2]);
        eq('existing/failed 为空', [r1.existing, r1.failed], [[], []]);
        eq('都已在注册根内 → outsideRegisteredFolders 为空', r1.outsideRegisteredFolders, []);
        eq('analyze=false → disabled', r1.analysis, {started: false, reason: 'disabled'});
        eq('analysis.run 未被调用', analysisController.runCalls, 0);
        eq('曲库数量 +2', manager.tracks.length, baseCount + 2);

        const badTxt = path.join(MUSIC, 'bad.txt');
        const dirWithAudioExt = path.join(MUSIC, 'dir.mp3');
        const poison = path.join(MUSIC, 'poison.mp3');
        const missingFile = path.join(MUSIC, 'missing.mp3');
        const dotDotVariant = path.join(MUSIC, 'sub', '..', 'new1.mp3');
        const nullBytePath = path.join(MUSIC, 'nul.mp3') + '\0';
        const r2 = await dataOf('library_add_tracks', {
            paths: [A_PATH, badTxt, 'relative.mp3', 'network://drive/z.mp3', missingFile, dirWithAudioExt, poison, dotDotVariant, nullBytePath],
            analyze: false
        });
        eq('混合批次 added 为空', r2.added, []);
        eq('已存在（原路径 + .. 归一化后等价）进 existing', r2.existing, [A_PATH, new1]);
        eq('失败项 7 个', r2.failed.length, 7);
        const failByPath = new Map(r2.failed.map((f) => [f.path, f.error]));
        ok('不支持扩展名', String(failByPath.get(badTxt)).includes('不支持的音频格式'), failByPath.get(badTxt));
        ok('相对路径被拒绝', String(failByPath.get('relative.mp3')).includes('绝对路径'), failByPath.get('relative.mp3'));
        ok('network:// 被拒绝', String(failByPath.get('network://drive/z.mp3')).includes('network'), failByPath.get('network://drive/z.mp3'));
        ok('不存在文件失败', String(failByPath.get(missingFile)).includes('不存在或不可访问'), failByPath.get(missingFile));
        ok('扩展名对但为目录 → 不是常规文件', String(failByPath.get(dirWithAudioExt)).includes('不是常规文件'), failByPath.get(dirWithAudioExt));
        ok('元数据解析返回 null → failed', String(failByPath.get(poison)).includes('无法解析音频元数据'), failByPath.get(poison));
        ok('空字节路径失败', String(failByPath.get(nullBytePath)).includes('空字节'), failByPath.get(nullBytePath));

        const r3 = await dataOf('library_add_tracks', {paths: [A_PATH], analyze: true});
        eq('无新增 → no_new_tracks', r3.analysis, {started: false, reason: 'no_new_tracks'});
        eq('no_new_tracks 时 run 未调用', analysisController.runCalls, 0);

        analysisController.reset();
        const new3 = path.join(MUSIC, 'new3.mp3');
        const r4 = await dataOf('library_add_tracks', {paths: [new3]});
        eq('默认 analyze=true 且新增在根内 → started', r4.analysis.started, true);
        eq('analysis.run 调用 1 次', analysisController.runCalls, 1);
        eq('analysis.prepare 从未调用', analysisController.prepareCalls, 0);
        const summary = r4.analysis.status;
        ok('analysis.status 为精简摘要（running/phase/environment/progress）', summary.running === true && summary.phase === 'analyzing'
            && summary.environment.state === 'ready' && summary.progress.discovered === 100 && summary.progress.pending === 3
            && summary.progress.skipped === 97, summary);
        const summaryJson = JSON.stringify(summary);
        ok('摘要不含 log/root/解释器路径', !('log' in summary) && !('root' in summary) && !summaryJson.includes('secret log')
            && !summaryJson.includes('very\\\\long\\\\project') && !summaryJson.includes('developer\\\\python'), summary);

        // 全部在注册根外
        const unreg1 = path.join(UNREG, 'newunreg.mp3');
        const r5 = await dataOf('library_add_tracks', {paths: [unreg1], analyze: true});
        eq('未登记目录新曲 → added + outsideRegisteredFolders', [r5.added.length, r5.outsideRegisteredFolders], [1, [unreg1]]);
        eq('全部在根外 → outside_registered_folders', r5.analysis, {started: false, reason: 'outside_registered_folders'});
        eq('outside_registered_folders 时 run 未调用', analysisController.runCalls, 1);

        // 部分在内部分在外 → 触发分析
        analysisController.reset();
        const new5 = path.join(MUSIC, 'new5.mp3');
        const unreg2 = path.join(UNREG, 'newunreg2.mp3');
        const r6 = await dataOf('library_add_tracks', {paths: [new5, unreg2], analyze: true});
        eq('混合：仅根外项列入 outsideRegisteredFolders', r6.outsideRegisteredFolders, [unreg2]);
        eq('混合：存在根内新增 → started', r6.analysis.started, true);
        eq('混合：run 调用 +1', analysisController.runCalls, 1);

        // 已在运行
        analysisController.reset({running: true, stage: 'analyzing', environment: {state: 'ready'}});
        const new6 = path.join(MUSIC, 'new6.mp3');
        const r7 = await dataOf('library_add_tracks', {paths: [new6], analyze: true});
        eq('运行中 → already_running', [r7.analysis.started, r7.analysis.reason, r7.analysis.status.running], [false, 'already_running', true]);
        eq('already_running 不调用 run', analysisController.runCalls, 0);

        // 环境未就绪
        analysisController.reset({running: false, stage: 'idle', environment: {state: 'missing-packages'}});
        const new7 = path.join(MUSIC, 'new7.mp3');
        const r8 = await dataOf('library_add_tracks', {paths: [new7], analyze: true});
        eq('环境未就绪 → environment_not_ready', [r8.analysis.started, r8.analysis.reason, r8.analysis.status.environment.state],
            [false, 'environment_not_ready', 'missing-packages']);
        eq('environment_not_ready 不调用 run', analysisController.runCalls, 0);

        // 被忽略列表拦截（fake 返回 track:null / isNew:true）
        analysisController.reset();
        const ignored = path.join(MUSIC, 'ignored.mp3');
        manager.ignore.add(ignored);
        const r9 = await dataOf('library_add_tracks', {paths: [ignored], analyze: false});
        eq('addTrackToLibrary 返回 track:null → failed 而非 added', [r9.added.length, r9.failed.length, r9.failed[0].error],
            [0, 1, '曲目未能加入曲库（可能已被忽略）']);

        // 空/非法整体入参
        eq('paths 空数组 → INVALID_ARGUMENT', (await errorOf('library_add_tracks', {paths: []})).code, 'INVALID_ARGUMENT');
        eq('paths 非数组 → INVALID_ARGUMENT', (await errorOf('library_add_tracks', {paths: 'x'})).code, 'INVALID_ARGUMENT');
        eq('paths 含非字符串 → INVALID_ARGUMENT', (await errorOf('library_add_tracks', {paths: [1]})).code, 'INVALID_ARGUMENT');
        eq('analyze 非布尔 → INVALID_ARGUMENT', (await errorOf('library_add_tracks', {paths: [A_PATH], analyze: 'yes'})).code, 'INVALID_ARGUMENT');
    });

    await group('library_add_folder', async () => {
        // 新目录：3 个音频（含嵌套）
        const newFolder = path.join(CASE_DIR, 'NewFolder');
        writeDummy(path.join(newFolder, 'f1.mp3'));
        writeDummy(path.join(newFolder, 'f2.wav'));
        writeDummy(path.join(newFolder, 'nested', 'f3.flac'));
        writeDummy(path.join(newFolder, 'note.txt'));
        const beforeCount = manager.tracks.length;
        const settingsCallsBefore = settings.calls;
        analysisController.reset();
        const r1 = await dataOf('library_add_folder', {path: newFolder});
        eq('folderPath 为规范化绝对路径', r1.folderPath, newFolder);
        eq('默认登记成功', r1.registered, true);
        eq('addedCount=3（仅音频，递归）', r1.addedCount, 3);
        eq('totalCountAfter', r1.totalCountAfter, beforeCount + 3);
        eq('登记调用一次', settings.calls, settingsCallsBefore + 1);
        ok('settings 文件已写入新根', readRoots().includes(newFolder), readRoots());
        eq('登记后新根内新增 → started', r1.analysis.started, true);
        eq('run 调用 1 次', analysisController.runCalls, 1);
        const foldersAfter = await dataOf('library_get_folders', {});
        const newFolderEntry = foldersAfter.folders.find((f) => f.path === newFolder);
        ok('get_folders 显示新根 trackCount=3', Boolean(newFolderEntry) && newFolderEntry.trackCount === 3, newFolderEntry);
        eq('folders 数量 3', foldersAfter.folders.length, 3);

        const r2 = await dataOf('library_add_folder', {path: newFolder, analyze: true});
        eq('重复扫描 addedCount=0', r2.addedCount, 0);
        eq('重复扫描 → no_new_tracks', r2.analysis, {started: false, reason: 'no_new_tracks'});
        eq('no_new_tracks 不调用 run', analysisController.runCalls, 1);

        // register=false 且不在任何根 → 不触发分析
        const folder2 = path.join(CASE_DIR, 'NewFolder2');
        writeDummy(path.join(folder2, 'g1.mp3'));
        analysisController.reset();
        const r3 = await dataOf('library_add_folder', {path: folder2, register: false, analyze: true});
        eq('register=false 不登记', [r3.registered, settings.calls], [false, settingsCallsBefore + 2]);
        eq('addedCount=1 且全在根外 → outside_registered_folders',
            [r3.addedCount, r3.analysis], [1, {started: false, reason: 'outside_registered_folders'}]);
        eq('未登记目录触发 run 次数 0', analysisController.runCalls, 0);

        // register=false + analyze=false：disabled 优先
        const folder3 = path.join(MUSIC, 'sub2');
        writeDummy(path.join(folder3, 'h1.ogg'));
        const r4 = await dataOf('library_add_folder', {path: folder3, register: false, analyze: false});
        eq('analyze=false → disabled（即使有新增）', [r4.addedCount, r4.registered, r4.analysis], [1, false, {started: false, reason: 'disabled'}]);

        // register=false，但目录在已登记根内（MUSIC）→ 仍触发分析
        const folder4 = path.join(MUSIC, 'sub3');
        writeDummy(path.join(folder4, 'i1.ogg'));
        analysisController.reset();
        const r5 = await dataOf('library_add_folder', {path: folder4, register: false, analyze: true});
        eq('register=false 但在已登记根内 → started', [r5.registered, r5.addedCount, r5.analysis.started], [false, 1, true]);
        eq('根内未登记目录触发 run 1 次', analysisController.runCalls, 1);

        // 登记失败 → registered=false + warnings，且分析按未登记判断
        const folder5 = path.join(CASE_DIR, 'NewFolder5');
        writeDummy(path.join(folder5, 'j1.mp3'));
        settings.failNext = true;
        analysisController.reset();
        const r6 = await dataOf('library_add_folder', {path: folder5, analyze: true});
        eq('登记失败 registered=false', r6.registered, false);
        ok('登记失败写入 warnings', Array.isArray(r6.warnings) && r6.warnings.length === 1 && r6.warnings[0].includes('登记曲库目录失败'), r6.warnings);
        eq('登记失败时新增按未登记处理 → outside_registered_folders', r6.analysis, {started: false, reason: 'outside_registered_folders'});
        eq('登记失败不触发 run', analysisController.runCalls, 0);

        // 参数校验与扫描失败
        eq('目录不存在 → INVALID_ARGUMENT', (await errorOf('library_add_folder', {path: MISSING_DIR})).code, 'INVALID_ARGUMENT');
        eq('路径是文件 → INVALID_ARGUMENT', (await errorOf('library_add_folder', {path: FILE_AS_ROOT})).code, 'INVALID_ARGUMENT');
        eq('相对路径 → INVALID_ARGUMENT', (await errorOf('library_add_folder', {path: 'relative/dir'})).code, 'INVALID_ARGUMENT');
        eq('network:// → INVALID_ARGUMENT', (await errorOf('library_add_folder', {path: 'network://drive/music'})).code, 'INVALID_ARGUMENT');
        eq('空字节 → INVALID_ARGUMENT', (await errorOf('library_add_folder', {path: MUSIC + '\0'})).code, 'INVALID_ARGUMENT');
        eq('缺 path → INVALID_ARGUMENT', (await errorOf('library_add_folder', {})).code, 'INVALID_ARGUMENT');
        const scanFailDir = path.join(CASE_DIR, 'ScanFail');
        ensureDir(scanFailDir);
        const settingsBeforeFail = settings.calls;
        const scanFailErr = await errorOf('library_add_folder', {path: scanFailDir});
        eq('scanDirectory=false → 结构化错误 INTERNAL', scanFailErr.code, 'INTERNAL');
        ok('扫描失败消息可读', scanFailErr.message.includes('扫描文件夹失败') && scanFailErr.details.folderPath === scanFailDir, scanFailErr);
        eq('扫描失败不登记', settings.calls, settingsBeforeFail);
    });

    await group('analysis_status / analysis_run', async () => {
        analysisController.reset({
            running: true, stage: 'analyzing', discovered: 10, pending: 2, skipped: 8,
            environment: {state: 'ready', exe: 'C:\\Users\\x\\python.exe', details: 'ready'}
        });
        const running = await dataOf('analysis_status', {});
        eq('running 摘要字段', [running.running, running.phase, running.environment.state], [true, 'analyzing', 'ready']);
        eq('progress', running.progress, {discovered: 10, pending: 2, skipped: 8});
        ok('摘要不含 log/root/message', !('log' in running) && !('root' in running) && !('message' in running), Object.keys(running));
        ok('摘要 JSON 不含长路径与日志', !JSON.stringify(running).includes('secret log') && !JSON.stringify(running).includes('developer'),
            JSON.stringify(running));

        analysisController.state = makeAnalysisState({running: false, stage: 'done', exitCode: 0, discovered: 10, pending: 2, skipped: 8});
        const done = await dataOf('analysis_status', {});
        eq('完成后 running=false, phase=done', [done.running, done.phase], [false, 'done']);
        ok('观察到 running→false 迁移后给出 lastFinishedAt（ISO）', typeof done.lastFinishedAt === 'string' && !Number.isNaN(Date.parse(done.lastFinishedAt)),
            done.lastFinishedAt);

        analysisController.state = makeAnalysisState({
            running: false, stage: 'error', exitCode: 1,
            message: '导出失败：C:\\Users\\alice\\very\\long\\developer\\path\\foo.py 不存在',
            environment: {state: 'missing-packages', exe: 'C:\\Python\\python.exe', details: 'x'}
        });
        const errored = await dataOf('analysis_status', {});
        eq('error 阶段返回精简 error + environment.state', [errored.phase, errored.environment.state], ['error', 'missing-packages']);
        ok('error 中本地绝对路径被脱敏', typeof errored.error === 'string' && errored.error.includes('<path>')
            && !errored.error.includes('alice') && !errored.error.includes('very\\long'), errored.error);
        ok('progress 全为 null 时省略', !('progress' in errored), Object.keys(errored));

        analysisController.reset();
        const ran = await dataOf('analysis_run', {});
        eq('analysis_run 返回 started + 精简 status', [ran.started, ran.status.running, ran.status.phase, ran.status.environment.state],
            [true, true, 'analyzing', 'ready']);
        eq('analysis_run 调用 run 一次、prepare 零次', [analysisController.runCalls, analysisController.prepareCalls], [1, 0]);

        analysisController.runResultOverride = {
            started: false,
            status: makeAnalysisState({running: false, stage: 'idle', environment: {state: 'not-found'}})
        };
        const refused = await dataOf('analysis_run', {});
        eq('run() 返回 started:false 时原样返回', [refused.started, refused.status.environment.state], [false, 'not-found']);
        analysisController.reset();
    });

    await group('P1 歌单写操作（B1）', async () => {
        const create = (args) => dataOf('library_create_playlist', args);
        const add = (args) => dataOf('library_add_to_playlist', args);
        const remove = (args) => dataOf('library_remove_from_playlist', args);
        const rename = (args) => dataOf('library_rename_playlist', args);
        const savesBefore = manager.saveCalls;
        const broadcastsBefore = libraryController.broadcastCalls;

        // create：校验 / 重名 / 摘要 / 保存与广播
        eq('create 空 name → INVALID_ARGUMENT', (await errorOf('library_create_playlist', {name: '   '})).code, 'INVALID_ARGUMENT');
        const dupErr = await errorOf('library_create_playlist', {name: 'Road Trip'});
        eq('create 重名 → PLAYLIST_NAME_CONFLICT', dupErr.code, 'PLAYLIST_NAME_CONFLICT');
        ok('重名错误 details 含已有歌单 id 与 name',
            Boolean(dupErr.details) && dupErr.details.playlistId === 'p1' && dupErr.details.name === 'Road Trip', dupErr.details);
        eq('create 重名不写盘不广播', [manager.saveCalls, libraryController.broadcastCalls], [savesBefore, broadcastsBefore]);

        const created = await create({name: '  Commute  ', description: '  to work  '});
        eq('create 返回歌单摘要字段恰好 6 个', Object.keys(created.playlist).sort(),
            ['createdAt', 'description', 'id', 'name', 'trackCount', 'updatedAt']);
        eq('create 摘要（trim 名称/描述、空歌单）', [created.playlist.name, created.playlist.description, created.playlist.trackCount],
            ['Commute', 'to work', 0]);
        ok('create 生成 id 与时间戳', typeof created.playlist.id === 'string' && created.playlist.id.length > 0
            && typeof created.playlist.createdAt === 'number' && typeof created.playlist.updatedAt === 'number', created.playlist);
        eq('create 保存缓存并广播 library:updated', [manager.saveCalls, libraryController.broadcastCalls],
            [savesBefore + 1, broadcastsBefore + 1]);
        ok('广播载荷为曲库全部曲目', Array.isArray(libraryController.lastBroadcastTracks)
            && libraryController.lastBroadcastTracks.length === manager.tracks.length);
        const commuteId = created.playlist.id;
        const commuteDetail = await dataOf('library_get_playlist', {id: commuteId});
        eq('新歌单可被 library_get_playlist 读取', [commuteDetail.playlist.name, commuteDetail.tracks.length, commuteDetail.missingTrackIds],
            ['Commute', 0, []]);

        // add：按 fileId / 归一化路径 / 批量去重跳过 / 未解析原子失败 / 保存广播
        const save0 = manager.saveCalls;
        const bcast0 = libraryController.broadcastCalls;
        const add1 = await add({playlist: commuteId, track: 'id-a'});
        eq('add 返回 added/skipped/changed', [ids(add1.added), add1.skipped, add1.changed], [['id-a'], [], true]);
        eq('add 后摘要 trackCount=1', add1.playlist.trackCount, 1);
        eq('add 保存并广播', [manager.saveCalls, libraryController.broadcastCalls], [save0 + 1, bcast0 + 1]);

        const save1 = manager.saveCalls;
        const bcast1 = libraryController.broadcastCalls;
        const aVariant = A_PATH.replace(/\\/g, '/').toUpperCase();
        const add2 = await add({playlist: 'Commute', tracks: [aVariant, 'id-b', 'id-a']});
        eq('add 批量：路径归一化解析 + 跳过重复', [ids(add2.added), add2.changed], [['id-b'], true]);
        eq('add 批量 skipped 两条（已存在）', add2.skipped.map((item) => [item.fileId, item.reason]),
            [['id-a', 'already_in_playlist'], ['id-a', 'already_in_playlist']]);
        eq('add 批量保存并广播', [manager.saveCalls, libraryController.broadcastCalls], [save1 + 1, bcast1 + 1]);
        eq('add 后 trackCount=2', add2.playlist.trackCount, 2);

        const add3 = await add({playlist: {name: 'commute'}, track: 'id-a'});
        eq('重复添加幂等：changed=false、无新增、跳过一条',
            [add3.changed, add3.added.length, add3.skipped.length, add3.skipped[0].reason], [false, 0, 1, 'already_in_playlist']);
        eq('无变更不写盘不广播', [manager.saveCalls, libraryController.broadcastCalls], [save1 + 1, bcast1 + 1]);

        const addMissing = await errorOf('library_add_to_playlist', {playlist: 'Commute', tracks: ['id-c', 'no-such', 'id-c']});
        eq('add 含未解析引用 → TRACK_NOT_FOUND', addMissing.code, 'TRACK_NOT_FOUND');
        eq('details.unresolved 保序', addMissing.details.unresolved, ['no-such']);
        eq('add 失败不修改歌单/不写盘', [(await dataOf('library_get_playlist', {id: commuteId})).tracks.length, manager.saveCalls], [2, save1 + 1]);

        eq('add track+tracks 同时提供 → INVALID_ARGUMENT',
            (await errorOf('library_add_to_playlist', {playlist: 'Commute', track: 'id-a', tracks: ['id-b']})).code, 'INVALID_ARGUMENT');
        eq('add 都不提供 → INVALID_ARGUMENT', (await errorOf('library_add_to_playlist', {playlist: 'Commute'})).code, 'INVALID_ARGUMENT');
        eq('add 未知歌单 id → PLAYLIST_NOT_FOUND',
            (await errorOf('library_add_to_playlist', {playlist: {id: 'nope'}, track: 'id-a'})).code, 'PLAYLIST_NOT_FOUND');
        eq('add 歧义歌单名 → PLAYLIST_AMBIGUOUS',
            (await errorOf('library_add_to_playlist', {playlist: 'BETA MIX', track: 'id-a'})).code, 'PLAYLIST_AMBIGUOUS');
        const addObj = await add({playlist: {id: 'p4'}, track: 'id-c'});
        eq('add 对象 {id} 解析', [ids(addObj.added), addObj.playlist.id], [['id-c'], 'p4']);

        // remove：移除 / 幂等跳过 / 未解析原子失败
        const save2 = manager.saveCalls;
        const bcast2 = libraryController.broadcastCalls;
        const rem1 = await remove({playlist: 'Commute', track: 'id-a'});
        eq('remove 成功：removed/skipped/changed/trackCount', [ids(rem1.removed), rem1.skipped, rem1.changed, rem1.playlist.trackCount],
            [['id-a'], [], true, 1]);
        eq('remove 保存并广播', [manager.saveCalls, libraryController.broadcastCalls], [save2 + 1, bcast2 + 1]);
        const rem2 = await remove({playlist: 'Commute', tracks: ['id-a', 'id-b']});
        eq('remove 混合：不在歌单的进 skipped、在歌单的移除', [rem2.changed, ids(rem2.removed), rem2.skipped.map((item) => [item.fileId, item.reason])],
            [true, ['id-b'], [['id-a', 'not_in_playlist']]]);
        eq('remove 后 trackCount=0', rem2.playlist.trackCount, 0);
        const save3 = manager.saveCalls;
        const bcast3 = libraryController.broadcastCalls;
        const rem3 = await remove({playlist: 'Commute', track: 'id-b'});
        eq('remove 重复移除：changed=false 不写盘不广播',
            [rem3.changed, rem3.removed.length, rem3.skipped[0].reason, manager.saveCalls, libraryController.broadcastCalls],
            [false, 0, 'not_in_playlist', save3, bcast3]);
        const remMissing = await errorOf('library_remove_from_playlist', {playlist: 'Commute', tracks: ['id-b', 'ghost']});
        eq('remove 含未解析引用 → TRACK_NOT_FOUND 且不修改', [remMissing.code, manager.saveCalls], ['TRACK_NOT_FOUND', save3]);
        eq('remove 歧义歌单名 → PLAYLIST_AMBIGUOUS',
            (await errorOf('library_remove_from_playlist', {playlist: 'BETA MIX', track: 'id-a'})).code, 'PLAYLIST_AMBIGUOUS');

        // rename：成功 / 同名幂等 / 重名冲突 / 错误
        const ren1 = await rename({playlist: 'Commute', newName: ' Home '});
        eq('rename 成功：新名称 + changed', [ren1.playlist.id, ren1.playlist.name, ren1.changed], [commuteId, 'Home', true]);
        eq('rename 保存并广播', [manager.saveCalls, libraryController.broadcastCalls], [save3 + 1, bcast3 + 1]);
        const homeDetail = await dataOf('library_get_playlist', {name: 'Home'});
        eq('rename 后按新名可查', homeDetail.playlist.id, commuteId);
        eq('rename 后旧名不存在', (await errorOf('library_get_playlist', {name: 'Commute'})).code, 'PLAYLIST_NOT_FOUND');
        const renSame = await rename({playlist: {id: commuteId}, newName: '  Home  '});
        eq('rename 同名（含空格）幂等 changed=false', [renSame.changed, renSame.playlist.name], [false, 'Home']);
        eq('rename 同名不写盘不广播', [manager.saveCalls, libraryController.broadcastCalls], [save3 + 1, bcast3 + 1]);
        const renDup = await errorOf('library_rename_playlist', {playlist: 'Home', newName: 'Road Trip'});
        eq('rename 重名 → PLAYLIST_NAME_CONFLICT', renDup.code, 'PLAYLIST_NAME_CONFLICT');
        eq('rename 重名不修改', (await dataOf('library_get_playlist', {id: commuteId})).playlist.name, 'Home');
        eq('rename 新名空 → INVALID_ARGUMENT',
            (await errorOf('library_rename_playlist', {playlist: 'Home', newName: '   '})).code, 'INVALID_ARGUMENT');
        eq('rename 未知歌单 → PLAYLIST_NOT_FOUND',
            (await errorOf('library_rename_playlist', {playlist: 'nope', newName: 'X'})).code, 'PLAYLIST_NOT_FOUND');

        // clientRequestId 幂等 + FIFO 并发
        const idem1 = await create({name: 'IdemList', clientRequestId: 'pl-idem-1'});
        const idem2 = await create({name: 'IdemList', clientRequestId: 'pl-idem-1'});
        eq('create clientRequestId 重放返回同一结果', idem2, idem1);
        eq('重名歌单只有一份', manager.playlists.filter((p) => p.name === 'IdemList').length, 1);
        eq('同键异参 → INVALID_ARGUMENT/IDEMPOTENCY_KEY_CONFLICT',
            (await errorOf('library_create_playlist', {name: 'Other', clientRequestId: 'pl-idem-1'})).details.reason,
            'IDEMPOTENCY_KEY_CONFLICT');
        const savesBeforeFifo = manager.saveCalls;
        const fifo = await Promise.all([
            add({playlist: 'IdemList', track: 'id-a'}),
            add({playlist: 'IdemList', track: 'id-b'}),
            add({playlist: 'IdemList', track: 'id-c'})
        ]);
        ok('并发三个 add 全部成功', fifo.every((result) => result && result.changed === true), fifo);
        const idemDetail = await dataOf('library_get_playlist', {name: 'IdemList'});
        eq('FIFO 串行后歌单顺序稳定为 A/B/C', ids(idemDetail.tracks), ['id-a', 'id-b', 'id-c']);
        eq('并发三次各保存一次', manager.saveCalls - savesBeforeFifo, 3);
        const playable = await service.resolvePlaylistForPlay({playlist: 'IdemList'});
        eq('新建并加曲后的歌单可被 playlist_play 解析', ids(playable.tracks), ['id-a', 'id-b', 'id-c']);
    });

    await group('P1 单曲详情（B2 主进程侧）：元数据 + 标签来源', async () => {
        const baseA = await service.getTrackBase({fileId: 'id-a'});
        eq('详情字段集合（主进程侧不含 cover/lyrics）', Object.keys(baseA).sort(), ['analyzed', 'tagSource', 'tagSources', 'tags', 'track']);
        eq('A 元数据核心字段', {
            fileId: baseA.track.fileId, filePath: baseA.track.filePath, fileName: baseA.track.fileName,
            title: baseA.track.title, artist: baseA.track.artist, album: baseA.track.album,
            genre: baseA.track.genre, year: baseA.track.year, duration: baseA.track.duration,
            format: baseA.track.format, hasCover: baseA.track.hasCover, addedAt: baseA.track.addedAt
        }, {
            fileId: 'id-a', filePath: A_PATH, fileName: 'A.mp3', title: 'Alpha', artist: 'Art A', album: 'Alb1',
            genre: 'Rock, Alt', year: 2020, duration: 200, format: 'mp3', hasCover: false, addedAt: 1000
        });
        eq('元数据恰好 19 个字段', Object.keys(baseA.track).sort(), [
            'addedAt', 'album', 'albumArtist', 'artist', 'bitrate', 'disc', 'duration', 'fileId', 'fileName',
            'filePath', 'fileSize', 'format', 'genre', 'hasCover', 'lastModified', 'sampleRate', 'title', 'track', 'year'
        ]);
        eq('A 有效标签为覆盖后值', baseA.tags,
            {style: 'pop', mood: 'happy', tempo: 120, keyIndex: 0, keyName: 'C', keyMode: 'major', valence: 0.25, arousal: 0.2});
        eq('A 字段来源（仅 valence=manual）', baseA.tagSources,
            {style: 'analyzed', mood: 'analyzed', tempo: 'analyzed', keyIndex: 'analyzed', keyName: 'analyzed', keyMode: 'analyzed', valence: 'manual', arousal: 'analyzed'});
        eq('A 总来源 manual / analyzed=true', [baseA.tagSource, baseA.analyzed], ['manual', true]);

        const baseB = await service.getTrackBase({fileId: 'id-b'});
        eq('B 覆盖 4 项来源为 manual', [baseB.tagSources.style, baseB.tagSources.mood, baseB.tagSources.valence, baseB.tagSources.arousal],
            ['manual', 'manual', 'manual', 'manual']);
        eq('B tempo/key 仍为 analyzed / 总来源 manual', [baseB.tagSources.tempo, baseB.tagSources.keyName, baseB.tagSource],
            ['analyzed', 'analyzed', 'manual']);
        eq('B 有效值', baseB.tags, {style: 'jazz', mood: 'calm', tempo: 90, keyIndex: 9, keyName: 'A', keyMode: 'minor', valence: -0.1, arousal: 0.9});

        const ePathVariant = E_PATH.replace(/\\/g, '/').toUpperCase();
        const baseE = await service.getTrackBase({filePath: ePathVariant});
        eq('filePath 归一化（大小写/斜杠）可解析', baseE.track.fileId, 'id-e');
        eq('E 全部来源 analyzed', [baseE.tagSource, Object.values(baseE.tagSources).every((value) => value === 'analyzed')], ['analyzed', true]);
        eq('E 有效值', baseE.tags, {style: 'pop', mood: 'happy', tempo: 110, keyIndex: 0, keyName: 'C', keyMode: 'major', valence: 0.5, arousal: 0.4});

        const baseC = await service.getTrackBase({fileId: 'id-c'});
        eq('未分析 C：analyzed=false tags=null tagSource=none', [baseC.analyzed, baseC.tags, baseC.tagSource], [false, null, 'none']);
        eq('C tagSources 全部 none', Object.values(baseC.tagSources).every((value) => value === 'none'), true);

        const both = await service.getTrackBase({fileId: 'id-a', filePath: D_PATH});
        eq('同时提供 fileId/filePath：fileId 优先', both.track.fileId, 'id-a');
        const fallback = await service.getTrackBase({fileId: 'nope', filePath: A_PATH});
        eq('fileId 未命中回退 filePath', fallback.track.fileId, 'id-a');
        eq('无效 fileId → TRACK_NOT_FOUND', (await (async () => {
            try { await service.getTrackBase({fileId: 'nope'}); return 'ok'; } catch (error) { return error.code; }
        })()), 'TRACK_NOT_FOUND');
        eq('无 fileId/filePath → INVALID_ARGUMENT', (await (async () => {
            try { await service.getTrackBase({}); return 'ok'; } catch (error) { return error.code; }
        })()), 'INVALID_ARGUMENT');
        eq('空白 fileId/filePath → INVALID_ARGUMENT', (await (async () => {
            try { await service.getTrackBase({fileId: '  ', filePath: ''}); return 'ok'; } catch (error) { return error.code; }
        })()), 'INVALID_ARGUMENT');

        // 全字段探针（独立 service，不污染主 fixture）
        const probeTrack = {
            fileId: 'probe-1', filePath: path.join(MUSIC, 'Probe.flac'), fileName: 'Probe.flac',
            fileSize: 987654, lastModified: 111222, addedToCache: 333444, hasCover: true,
            title: 'Probe', artist: 'P', album: 'PA', albumArtist: 'Album Artist', genre: ['Jazz', 'Fusion'],
            year: 2023, trackNumber: 7, diskNumber: 2, duration: 123.4, bitrate: 900000, sampleRate: 48000,
            format: 'FLAC', contentId: `sha256:${'c'.repeat(64)}`
        };
        const probeManager = new FakeCacheManager([probeTrack], [], []);
        const probeService = new AgentLibraryService({
            libraryCacheManager: probeManager,
            similarity: new SimilarityService(RADIO_DIR),
            libraryController: new FakeLibraryController(probeManager),
            settingsController: new FakeSettingsController([]),
            analysisController: new FakeAnalysisController(),
            userDataDir: USER_DATA
        });
        const probe = await probeService.getTrackBase({filePath: probeTrack.filePath});
        eq('全字段元数据（albumArtist/track/disc/bitrate/sampleRate/format/fileSize 等）', probe.track, {
            fileId: 'probe-1', filePath: probeTrack.filePath, fileName: 'Probe.flac', title: 'Probe', artist: 'P', album: 'PA',
            albumArtist: 'Album Artist', genre: 'Jazz, Fusion', year: 2023, track: 7, disc: 2, duration: 123.4,
            bitrate: 900000, sampleRate: 48000, format: 'flac', fileSize: 987654, lastModified: 111222, addedAt: 333444, hasCover: true
        });
        eq('contentId 解析器（B3 统一 resolver）', (await probeService.resolveTrackReference(probeTrack.contentId)).fileId, 'probe-1');
        eq('getTrackBase 支持 contentId', (await probeService.getTrackBase({contentId: probeTrack.contentId})).track.fileId, 'probe-1');

        // 仅手动覆盖（未分析曲目）：有效标签取 manual 字段，其余为 null
        await similarity.overrides.set({filePath: C_PATH, style: 'rock', mood: 'sad'});
        const manualOnly = await service.getTrackBase({fileId: 'id-c'});
        eq('未分析但有手动覆盖：analyzed=false / tagSource=manual / tags 含 manual 字段',
            [manualOnly.analyzed, manualOnly.tagSource, manualOnly.tags],
            [false, 'manual', {style: 'rock', mood: 'sad', tempo: null, keyIndex: null, keyName: null, keyMode: null, valence: null, arousal: null}]);
        eq('manual-only 来源', [manualOnly.tagSources.style, manualOnly.tagSources.mood, manualOnly.tagSources.tempo, manualOnly.tagSources.valence],
            ['manual', 'manual', 'none', 'none']);
        await similarity.overrides.reset(C_PATH);
        eq('reset 后 C 恢复无标签', (await service.getTrackBase({fileId: 'id-c'})).tags, null);

        // resolveTrackSummary（供 library_set_favorite 复用）
        eq('resolveTrackSummary 7 字段摘要', await service.resolveTrackSummary('id-a'),
            {fileId: 'id-a', contentId: CONTENT_A, filePath: A_PATH, fileName: 'A.mp3', title: 'Alpha', artist: 'Art A', album: 'Alb1', duration: 200});
        eq('resolveTrackSummary 支持归一化路径',
            (await service.resolveTrackSummary(A_PATH.replace(/\\/g, '/').toUpperCase())).fileId, 'id-a');
        eq('resolveTrackSummary 无效引用 → TRACK_NOT_FOUND', (await (async () => {
            try { await service.resolveTrackSummary('nope'); return 'ok'; } catch (error) { return error.code; }
        })()), 'TRACK_NOT_FOUND');
        eq('resolveTrackSummary 空引用 → INVALID_ARGUMENT', (await (async () => {
            try { await service.resolveTrackSummary('  '); return 'ok'; } catch (error) { return error.code; }
        })()), 'INVALID_ARGUMENT');
    });

    await group('P1 收藏与最近播放列表（主进程侧聚合）', async () => {
        const favPaths = [A_PATH, X_PATH, 'C:\\Not\\InLib.mp3', A_PATH.replace(/\\/g, '/').toUpperCase(), '', 123];
        const fav = await service.getFavorites({}, favPaths);
        eq('favorites 返回结构', Object.keys(fav).sort(), ['items', 'limit', 'total']);
        eq('favorites 去重/过滤 + total/limit', [fav.total, fav.limit, fav.items.length], [3, 20, 3]);
        eq('favorites 曲库内条目补全 TrackSummary + inLibrary', fav.items[0],
            {fileId: 'id-a', contentId: CONTENT_A, filePath: A_PATH, fileName: 'A.mp3', title: 'Alpha', artist: 'Art A', album: 'Alb1', duration: 200, inLibrary: true});
        eq('favorites 曲库内 X', [fav.items[1].fileId, fav.items[1].title, fav.items[1].inLibrary], ['id-x', 'Xi', true]);
        eq('favorites 不在曲库：基础信息 + inLibrary=false', fav.items[2],
            {fileId: null, contentId: null, filePath: 'C:\\Not\\InLib.mp3', fileName: 'InLib.mp3', title: 'InLib', artist: '', album: '', duration: 0, inLibrary: false});
        eq('favorites 条目字段一致（9 个）', [Object.keys(fav.items[0]).sort(), Object.keys(fav.items[2]).sort()],
            [['album', 'artist', 'contentId', 'duration', 'fileId', 'fileName', 'filePath', 'inLibrary', 'title'],
                ['album', 'artist', 'contentId', 'duration', 'fileId', 'fileName', 'filePath', 'inLibrary', 'title']]);
        const favLimited = await service.getFavorites({limit: 2}, favPaths);
        eq('favorites limit 截断 items 但 total 为全量', [favLimited.total, favLimited.limit, favLimited.items.length], [3, 2, 2]);
        eq('favorites limit 0/101 → INVALID_ARGUMENT', [(await (async () => {
            try { await service.getFavorites({limit: 0}, []); return 'ok'; } catch (error) { return error.code; }
        })()), (await (async () => {
            try { await service.getFavorites({limit: 101}, []); return 'ok'; } catch (error) { return error.code; }
        })())], ['INVALID_ARGUMENT', 'INVALID_ARGUMENT']);
        eq('favorites 空/非数组 → 空结果', [await service.getFavorites({}, []), await service.getFavorites({}, null)],
            [{total: 0, limit: 20, items: []}, {total: 0, limit: 20, items: []}]);

        const rawRecent = [
            {filePath: A_PATH, fileId: 'stale', title: 'Old A', artist: 'Old Artist', album: 'Old Alb', duration: 1, playTime: 1700000000000},
            {filePath: 'C:\\Not\\InLib.mp3', fileName: 'InLib.mp3', title: 'Outside', artist: 'Outsider', album: 'OutAlb', duration: 42.5, playTime: 1600000000000},
            {filePath: D_PATH, playTime: 'not-a-number'},
            {filePath: ''}, null, 42, {filePath: '   '}
        ];
        const recent = await service.getRecent({}, rawRecent);
        eq('recent 返回结构', Object.keys(recent).sort(), ['items', 'limit', 'total']);
        eq('recent 过滤非法条目 + total/limit', [recent.total, recent.limit, recent.items.length], [3, 20, 3]);
        eq('recent 曲库条目以曲库元数据为准 + playTime + inLibrary', recent.items[0],
            {fileId: 'id-a', contentId: CONTENT_A, filePath: A_PATH, fileName: 'A.mp3', title: 'Alpha', artist: 'Art A', album: 'Alb1', duration: 200, playTime: 1700000000000, inLibrary: true});
        eq('recent 非曲库条目保留历史基础信息', recent.items[1],
            {fileId: null, contentId: null, filePath: 'C:\\Not\\InLib.mp3', fileName: 'InLib.mp3', title: 'Outside', artist: 'Outsider', album: 'OutAlb', duration: 42.5, playTime: 1600000000000, inLibrary: false});
        eq('recent playTime 非数字 → null', [recent.items[2].fileId, recent.items[2].inLibrary, recent.items[2].playTime], ['id-d', true, null]);
        const recentLimited = await service.getRecent({limit: 1}, rawRecent);
        eq('recent limit 截断 items 但 total 为全量', [recentLimited.total, recentLimited.limit, recentLimited.items.length], [3, 1, 1]);
        eq('recent limit 101 → INVALID_ARGUMENT', (await (async () => {
            try { await service.getRecent({limit: 101}, []); return 'ok'; } catch (error) { return error.code; }
        })()), 'INVALID_ARGUMENT');
        eq('recent 空/非数组 → 空结果', [await service.getRecent({}, []), await service.getRecent({}, null)],
            [{total: 0, limit: 20, items: []}, {total: 0, limit: 20, items: []}]);
    });

    await group('P1 单曲封面/歌词载荷归一化与截断（libraryTrackAssets）', async () => {
        eq('MAX_TRACK_LYRICS_CHARS=4000', MAX_TRACK_LYRICS_CHARS, 4000);
        eq('非对象 → 双 null', normalizeTrackAssets(null), {cover: null, lyrics: null});
        eq('空对象 → 双 null', normalizeTrackAssets({}), {cover: null, lyrics: null});

        eq('内嵌封面：映射 embedded、丢弃 blob URL',
            normalizeTrackCover({source: 'embedded-cover', type: 'embedded', url: 'blob:https://x/1', format: 'jpeg', mimeType: 'image/jpeg', size: 1234}),
            {source: 'embedded', type: 'embedded', filePath: null, url: null, format: 'jpeg', mimeType: 'image/jpeg', size: 1234});
        eq('手动封面：保留 file:// URL 与路径',
            normalizeTrackCover({source: 'manual', type: 'local-file', filePath: 'C:\\covers\\a.png', url: 'file:///C:/covers/a.png', format: 'png'}),
            {source: 'manual', type: 'local-file', filePath: 'C:\\covers\\a.png', url: 'file:///C:/covers/a.png', format: 'png', mimeType: null, size: null});
        eq('网络封面：api→network、保留 https URL、size 取整',
            normalizeTrackCover({source: 'api', type: 'url', imageUrl: 'https://img.example/a.jpg', size: 10.9}),
            {source: 'network', type: 'url', filePath: null, url: 'https://img.example/a.jpg', format: null, mimeType: null, size: 10});
        eq('data:/javascript: URL 丢弃', [
            normalizeTrackCover({source: 'local-cache', imageUrl: 'data:image/png;base64,AAA'}).url,
            normalizeTrackCover({source: 'local-cache', imageUrl: 'javascript:alert(1)'}).url
        ], [null, null]);
        eq('超长 URL 丢弃', normalizeTrackCover({source: 'network', url: 'https://x/' + 'a'.repeat(2100)}).url, null);
        eq('无来源/未知类型 → null', [
            normalizeTrackCover({url: 'https://x/a.jpg'}),
            normalizeTrackCover('bad'),
            normalizeTrackCover({source: 'unknown', type: 'weird'})
        ], [null, null, null]);

        const longLrc = '[00:01.00]' + 'a'.repeat(4100);
        const truncated = normalizeTrackLyrics({source: 'embedded', format: 'lrc', content: longLrc});
        eq('歌词截断：content 4000 / totalLength 原长 / truncated', [
            truncated.content.length, truncated.totalLength, truncated.truncated, truncated.source, truncated.format
        ], [4000, longLrc.length, true, 'embedded', 'lrc']);
        eq('短歌词不截断', normalizeTrackLyrics({source: 'local', content: 'line one\nline two'}),
            {source: 'local', format: 'plain', content: 'line one\nline two', totalLength: 17, truncated: false});
        const exactLimit = 'b'.repeat(4000);
        eq('已截断载荷保留原 totalLength', normalizeTrackLyrics({
            source: 'local', format: 'ttml', content: exactLimit, totalLength: 9000, truncated: true
        }), {source: 'local', format: 'ttml', content: exactLimit, totalLength: 9000, truncated: true});
        eq('TTML 特征自动识别',
            normalizeTrackLyrics({source: 'network-ttml', content: '<tt xmlns="http://www.w3.org/ns/ttml"><body><div><p>hi</p></div></body></tt>'}).format,
            'ttml');
        eq('LRC 特征自动识别', normalizeTrackLyrics({source: 'local', content: '[00:12.34]hello'}).format, 'lrc');
        eq('显式 format 优先', normalizeTrackLyrics({source: 'local', format: 'ttml', content: 'plain text'}).format, 'ttml');
        eq('lrc 字段兜底为 content', normalizeTrackLyrics({source: 'embedded', lrc: '[00:01.00]x'}).content, '[00:01.00]x');
        eq('空/空白歌词 → null', [
            normalizeTrackLyrics({content: ''}),
            normalizeTrackLyrics({content: '   \n '}),
            normalizeTrackLyrics({}),
            normalizeTrackLyrics(null)
        ], [null, null, null, null]);
        eq('source 缺失回落 unknown', normalizeTrackLyrics({content: 'hello'}).source, 'unknown');
        eq('整套归一化', normalizeTrackAssets({cover: {source: 'manual', filePath: 'C:\\c.jpg'}, lyrics: {source: 'local', content: 'x'}}), {
            cover: {source: 'manual', type: null, filePath: 'C:\\c.jpg', url: null, format: null, mimeType: null, size: null},
            lyrics: {source: 'local', format: 'plain', content: 'x', totalLength: 1, truncated: false}
        });
    });

    await group('getStats', async () => {
        const stats = service.getStats();
        eq('totalTracks/analyzedTracks', [stats.totalTracks, stats.analyzedTracks], [manager.tracks.length, 4]);
        eq('radio 摘要', stats.radio, {ready: true, count: 4, model: 'test-model', generatedAt: '2026-01-01 00:00:00'});
    });

    await group('library_similar_tracks：主路径 / k / 引用 / 与 radio 同分', async () => {
        const base = await dataOf('library_similar_tracks', {seed: 'id-a'});
        eq('默认 k=10：只返回已分析且曲库内的相似曲目（降序，排除 seed）', ids(base.results), ['id-e', 'id-d', 'id-b']);
        eq('seed 字段集合', Object.keys(base.seed).sort(),
            ['album', 'analyzed', 'artist', 'contentId', 'duration', 'fileId', 'fileName', 'filePath', 'title']);
        eq('seed 摘要', [base.seed.fileId, base.seed.analyzed, base.seed.contentId, base.seed.filePath],
            ['id-a', true, CONTENT_A, A_PATH]);
        eq('result 字段集合（未请求 explain）', Object.keys(base.results[0]).sort(),
            ['album', 'artist', 'contentId', 'duration', 'fileId', 'fileName', 'filePath', 'score', 'tags', 'title']);
        ok('无 breakdown 字段', !('breakdown' in base.results[0]));
        ok('分数严格降序', base.results[0].score > base.results[1].score && base.results[1].score > base.results[2].score,
            base.results.map((r) => r.score));
        ok('未分析曲目（C/O/X）不在结果中',
            base.results.every((r) => !['id-c', 'id-o', 'id-x'].includes(r.fileId)));
        eq('结果 contentId：已计算曲目返回哈希、未计算返回 null',
            base.results.map((r) => r.contentId), [null, null, CONTENT_B]);

        // 与 radio 同一打分口径：buildChain（explore=0, rng=0 固定选 top1）的下一首应与 top1 路径/分数一致
        const chain = similarity.buildChain(A_PATH, {explore: 0, rng: () => 0, limit: 2});
        eq('radio 链首为 seed 自身', norm(chain[0].path), norm(A_PATH));
        eq('radio 下一首路径 === similar top1', norm(chain[1].path), norm(base.results[0].filePath));
        eq('radio 下一首分数 === similar top1 分数', chain[1].score, base.results[0].score);
        const rawScores = similarity.scoreAll(similarity.indexOf(A_PATH));
        eq('similar top1 分数 === scoreAll（float32）', base.results[0].score, rawScores[similarity.indexOf(E_PATH)]);
        eq('similar top2 分数 === scoreAll', base.results[1].score, rawScores[similarity.indexOf(D_PATH)]);

        const byContent = await dataOf('library_similar_tracks', {seed: CONTENT_A});
        eq('seed=contentId 与 fileId 结果完全一致', byContent, base);
        const byUpperContent = await dataOf('library_similar_tracks', {seed: CONTENT_A.toUpperCase()});
        eq('seed=大写 contentId 等价', byUpperContent, base);
        const byPath = await dataOf('library_similar_tracks', {seed: A_PATH.replace(/\\/g, '/').toUpperCase()});
        eq('seed=归一化路径 结果一致', byPath, base);

        eq('k=1', ids((await dataOf('library_similar_tracks', {seed: 'id-a', k: 1})).results), ['id-e']);
        eq('k=2', ids((await dataOf('library_similar_tracks', {seed: 'id-a', k: 2})).results), ['id-e', 'id-d']);
        eq('k=50（超过候选数仍不超过 k）',
            ids((await dataOf('library_similar_tracks', {seed: 'id-a', k: 50})).results), ['id-e', 'id-d', 'id-b']);

        for (const [label, args] of [
            ['缺少 seed', {}],
            ['seed 空串', {seed: ''}],
            ['seed 非字符串', {seed: 1}],
            ['k=0', {seed: 'id-a', k: 0}],
            ['k=51', {seed: 'id-a', k: 51}],
            ['k 非整数', {seed: 'id-a', k: 1.5}],
            ['explain 非布尔', {seed: 'id-a', explain: 'yes'}],
            ['pool 空数组', {seed: 'id-a', pool: []}],
            ['pool 非数组', {seed: 'id-a', pool: 'id-b'}],
            ['pool 含非字符串', {seed: 'id-a', pool: [1]}],
            ['未知参数', {seed: 'id-a', bogus: 1}]
        ]) {
            eq(`${label} → INVALID_ARGUMENT`, (await errorOf('library_similar_tracks', args)).code, 'INVALID_ARGUMENT');
        }
        const missingSeed = await errorOf('library_similar_tracks', {seed: 'no-such-track'});
        eq('无效 seed → TRACK_NOT_FOUND', missingSeed.code, 'TRACK_NOT_FOUND');
        eq('无效 seed details.unresolved', missingSeed.details.unresolved, ['no-such-track']);
    });

    await group('library_similar_tracks：explain / pool / 未分析 / 电台不可用', async () => {
        const explained = await dataOf('library_similar_tracks', {seed: 'id-a', explain: true, k: 2});
        eq('explain 结果字段集合', Object.keys(explained.results[0]).sort(),
            ['album', 'artist', 'breakdown', 'contentId', 'duration', 'fileId', 'fileName', 'filePath', 'score', 'tags', 'title']);
        const breakdown = explained.results[0].breakdown;
        eq('breakdown 字段集合', Object.keys(breakdown).sort(), ['bpm', 'emb', 'key', 'mood', 'style', 'total']);
        eq('零向量 fixture：emb/style/mood 贡献为 0', [breakdown.emb, breakdown.style, breakdown.mood], [0, 0, 0]);
        ok('bpm/key 贡献为正', breakdown.bpm > 0 && breakdown.key > 0, breakdown);
        eq('breakdown.total === score（float32 逐位一致）', breakdown.total, explained.results[0].score);
        ok('五分量之和与 total 仅差 float32 舍入误差（<1e-6）',
            Math.abs((breakdown.emb + breakdown.style + breakdown.mood + breakdown.bpm + breakdown.key) - breakdown.total) < 1e-6,
            breakdown);
        eq('breakdown 与 SimilarityService.scoreBreakdown 一致', breakdown, similarity.scoreBreakdown(A_PATH, E_PATH));
        ok('第二项 breakdown 独立计算', explained.results[1].breakdown &&
            explained.results[1].breakdown.total === explained.results[1].score);

        const pooled = await dataOf('library_similar_tracks', {seed: 'id-a', pool: ['id-b', 'id-d']});
        eq('pool 限定候选：只返回池内且按分数降序', ids(pooled.results), ['id-d', 'id-b']);
        const pooledRefs = await dataOf('library_similar_tracks', {
            seed: CONTENT_A,
            pool: [CONTENT_B, D_PATH.replace(/\\/g, '/').toUpperCase()]
        });
        eq('pool 支持 contentId / 归一化 filePath', ids(pooledRefs.results), ['id-d', 'id-b']);
        eq('pool 重复引用去重', ids((await dataOf('library_similar_tracks', {seed: 'id-a', pool: ['id-b', 'id-b']})).results),
            ['id-b']);
        eq('pool 含未分析曲目被忽略', ids((await dataOf('library_similar_tracks', {seed: 'id-a', pool: ['id-b', 'id-c']})).results),
            ['id-b']);
        eq('pool 仅未分析 → 空结果', (await dataOf('library_similar_tracks', {seed: 'id-a', pool: ['id-c']})).results, []);
        eq('pool 仅 seed → 空结果（排除自身）', (await dataOf('library_similar_tracks', {seed: 'id-a', pool: ['id-a']})).results, []);

        const poolError = await errorOf('library_similar_tracks', {seed: 'id-a', pool: ['id-b', 'missing-pool-ref']});
        eq('pool 无效引用 → TRACK_NOT_FOUND', poolError.code, 'TRACK_NOT_FOUND');
        eq('pool 错误 details 明确字段与未解析值', poolError.details, {field: 'pool', unresolved: ['missing-pool-ref']});

        const bOnly = await dataOf('library_similar_tracks', {seed: 'id-a', pool: [CONTENT_B], explain: true});
        eq('结果只含池内 B', ids(bOnly.results), ['id-b']);
        eq('结果 contentId 返回哈希', bOnly.results[0].contentId, CONTENT_B);
        eq('结果 tags 叠加 labelOverrides（jazz/calm/-0.1/0.9）', bOnly.results[0].tags,
            {style: 'jazz', mood: 'calm', tempo: 90, keyIndex: 9, keyName: 'A', keyMode: 'minor', valence: -0.1, arousal: 0.9});
        eq('pool + explain：total === score', bOnly.results[0].breakdown.total, bOnly.results[0].score);

        const unanalyzed = await dataOf('library_similar_tracks', {seed: 'id-c'});
        eq('未分析 seed 不报错：空 results + SEED_NOT_ANALYZED', [unanalyzed.results, unanalyzed.reason], [[], 'SEED_NOT_ANALYZED']);
        ok('未分析 seed 附 hint', typeof unanalyzed.hint === 'string' && unanalyzed.hint.length > 0, unanalyzed.hint);
        eq('seed 摘要标记 analyzed=false / contentId=null', [unanalyzed.seed.fileId, unanalyzed.seed.analyzed, unanalyzed.seed.contentId],
            ['id-c', false, null]);

        const missingRadioDir = path.join(CASE_DIR, 'radio-missing');
        ensureDir(missingRadioDir);
        const noRadioSimilarity = new SimilarityService(
            missingRadioDir, undefined, path.join(CASE_DIR, 'no-shipped-radio'));
        const noRadioService = new AgentLibraryService({
            libraryCacheManager: manager,
            similarity: noRadioSimilarity,
            libraryController,
            settingsController: settings,
            analysisController,
            userDataDir: USER_DATA
        });
        const noRadioRegistry = new ToolRegistry();
        noRadioService.registerTools(noRadioRegistry);
        const unavailable = await noRadioRegistry.call('library_similar_tracks', {seed: 'id-a'});
        ok('电台数据不可用不抛错（ok:true）', unavailable.ok, unavailable);
        eq('电台数据不可用：空 results + RADIO_DATA_UNAVAILABLE',
            [unavailable.data.results, unavailable.data.reason], [[], 'RADIO_DATA_UNAVAILABLE']);
        ok('电台数据不可用附 hint', typeof unavailable.data.hint === 'string' && unavailable.data.hint.length > 0);
        eq('seed 可正常解析并标注 analyzed=false',
            [unavailable.data.seed.fileId, unavailable.data.seed.analyzed], ['id-a', false]);
    });

    await group('10k 合成曲库性能（§9.1 < 200ms）', async () => {
        const N = 10000;
        const tracks = [];
        const tagsMap = new Map();
        const styles = ['pop', 'rock', 'jazz', 'electronic', 'folk', 'classical', 'metal', 'ambient'];
        const moods = ['happy', 'sad', 'calm', 'energetic', 'romantic', 'dark'];
        for (let i = 0; i < N; i++) {
            const filePath = `C:\\Synthetic\\Artist${i % 100}\\Track ${String(i).padStart(5, '0')}.mp3`;
            tracks.push({
                fileId: `syn-${i}`,
                filePath,
                fileName: `Track ${String(i).padStart(5, '0')}.mp3`,
                title: `Track ${String(i).padStart(5, '0')}`,
                artist: `Artist ${i % 100}`,
                album: `Album ${i % 50}`,
                duration: 120 + (i % 180),
                genre: ['Synthetic'],
                year: 2020 + (i % 5),
                addedToCache: 1_000_000 + i
            });
            if (i % 10 !== 0) {
                tagsMap.set(norm(filePath), {
                    path: filePath, file: 'x', title: '', artist: '', duration: 0,
                    tempo: 60 + (i % 120), keyIndex: i % 12, keyName: 'C', keyMode: i % 2 ? 'major' : 'minor',
                    mood: moods[i % moods.length], style: styles[i % styles.length],
                    valence: ((i % 200) - 100) / 100, arousal: ((i % 180) - 90) / 100
                });
            }
        }
        const fakeManager = new FakeCacheManager(tracks, [], []);
        const fakeSimilarity = {
            async load() {},
            info(filePath) { return tagsMap.get(norm(filePath)) ?? null; },
            get status() { return {ready: true, count: tagsMap.size, model: 'syn', generatedAt: 'x', dim: 512}; }
        };
        const fakeService = new AgentLibraryService({
            libraryCacheManager: fakeManager,
            similarity: fakeSimilarity,
            libraryController: new FakeLibraryController(fakeManager),
            settingsController: new FakeSettingsController([]),
            analysisController: new FakeAnalysisController(),
            userDataDir: USER_DATA
        });
        const fakeRegistry = new ToolRegistry();
        fakeService.registerTools(fakeRegistry);
        await fakeRegistry.call('library_search_tracks', {}); // 预热 ensureReady

        const bench = async (label, args) => {
            const t0 = performance.now();
            const r = await fakeRegistry.call('library_search_tracks', args);
            const ms = performance.now() - t0;
            ok(`${label} 成功且 total=${r.ok ? r.data.total : 'ERR'}`, r.ok);
            console.log(`\n  ${label}: ${ms.toFixed(1)} ms (total=${r.ok ? r.data.total : 'ERR'}, items=${r.ok ? r.data.items.length : 0})`);
            ok(`${label} < 200ms`, ms < 200, ms.toFixed(1));
            return ms;
        };
        await bench('10k style=pop + sort bpm desc + 分页', {style: 'pop', sort: 'bpm', order: 'desc', limit: 50, offset: 10});
        await bench('10k 仅文本 "Track 099"', {text: 'track 099', limit: 50});
        await bench('10k style=pop + mood=happy + bpm 80..140 + key C major', {style: 'pop', mood: 'happy', bpmMin: 80, bpmMax: 140, keyName: 'C', keyMode: 'major'});
        await bench('10k 无过滤 title 排序', {limit: 50});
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

function readRoots() {
    // 与 MusicFolderRoots 一致的最小读取（仅用于测试断言 settings 已落盘哪些根）
    try {
        const raw = fs.readFileSync(path.join(USER_DATA, 'music-folders-settings.json'), 'utf8');
        const folders = JSON.parse(raw).musicFolders;
        return Array.isArray(folders) ? folders : [];
    } catch {
        return [];
    }
}

main().catch((error) => {
    console.error('TEST HARNESS ERROR:', error);
    process.exitCode = 2;
});
