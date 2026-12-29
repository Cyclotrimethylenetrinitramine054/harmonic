/**
 * Agent API 曲库/歌单/标签/添加/分析工具实现（W2）。
 *
 * 公开方法签名冻结（registerTools / getStats / resolvePlaylistForPlay）；
 * 工具契约见 docs/33-Agent接口实现方案.md §3.1–§3.3。
 *
 * 只通过构造注入的 deps 访问主进程服务，不 import electron 运行时依赖，
 * 因此可在普通 Node 进程里用 fake deps 做隔离测试。
 */

import * as fs from 'fs';
import * as path from 'path';
import {ToolError, type ToolRegistry} from './ToolRegistry';
import type {
    AgentLibraryServiceDeps,
    LibraryStats,
    PlaybackTrack,
    PlaylistPlayInput,
    PlaylistPlayResolved
} from './contracts';
import {LABEL_MOODS, LABEL_STYLES} from '../services/labels/LabelOverrideService';
import {readMusicFolderRoots} from '../services/analysis/MusicFolderRoots';
import type {CachedTrack, Playlist} from '../services/library/LibraryCacheManager';
import type {AnalysisStatus} from '../services/analysis/AnalysisRunner';
import type {RadioTrack} from '../services/radio/SimilarityService';

/**
 * 与 LibraryController.AUDIO_EXTENSIONS 保持一致（该常量未导出；改动需同步）。
 * 允许扩展名：mp3/wav/flac/ogg/m4a/aac/wma/ape。
 */
const AUDIO_EXTENSIONS = ['.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.wma', '.ape'];

/** 与 ToolRegistry 中 library_search_tracks 的 keyName enum 保持一致 */
const KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

type SearchSort = 'title' | 'artist' | 'bpm' | 'valence' | 'arousal' | 'duration' | 'addedAt';
type SearchOrder = 'asc' | 'desc';

const SEARCH_SORTS: readonly SearchSort[] = ['title', 'artist', 'bpm', 'valence', 'arousal', 'duration', 'addedAt'];
const SEARCH_ORDERS: readonly SearchOrder[] = ['asc', 'desc'];

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_OFFSET = 1_000_000_000;
const MAX_ADD_TRACKS = 500;

type AnalysisReason =
    | 'disabled'
    | 'no_new_tracks'
    | 'already_running'
    | 'environment_not_ready'
    | 'outside_registered_folders';

/** 钉死的 7 字段曲目摘要（§3.1） */
interface TrackSummary {
    fileId: string;
    filePath: string;
    fileName: string;
    title: string;
    artist: string;
    album: string;
    duration: number;
}

interface SearchTrackTags {
    style: string;
    mood: string;
    tempo: number;
    keyIndex: number;
    keyName: string;
    keyMode: string;
    valence: number;
    arousal: number;
}

interface SearchItem {
    fileId: string;
    filePath: string;
    fileName: string;
    title: string;
    artist: string;
    album: string;
    duration: number;
    genre: string;
    year: number | string | null;
    analyzed: boolean;
    tags: SearchTrackTags | null;
}

interface SearchTracksResult {
    total: number;
    offset: number;
    limit: number;
    items: SearchItem[];
}

interface FolderEntry {
    path: string;
    exists: boolean;
    trackCount: number;
}

interface MissingFolder {
    path: string;
    reason: string;
}

interface LibraryFoldersResult {
    folders: FolderEntry[];
    missing: MissingFolder[];
    scannedDirectories: string[];
    totalTracks: number;
    analyzedTracks: number;
}

interface PlaylistSummary {
    id: string;
    name: string;
    description: string;
    createdAt: number;
    updatedAt: number;
}

interface PlaylistListResult {
    playlists: Array<{
        id: string;
        name: string;
        description: string;
        trackCount: number;
        createdAt: number;
        updatedAt: number;
    }>;
}

interface GetPlaylistResult {
    playlist: PlaylistSummary;
    tracks: TrackSummary[];
    missingTrackIds: string[];
}

interface AddTracksResult {
    added: TrackSummary[];
    existing: string[];
    failed: Array<{path: string; error: string}>;
    outsideRegisteredFolders: string[];
    analysis: AnalysisTriggerSummary;
}

interface AddFolderResult {
    folderPath: string;
    registered: boolean;
    addedCount: number;
    totalCountAfter: number;
    analysis: AnalysisTriggerSummary;
    warnings?: string[];
}

interface AnalysisProgress {
    discovered: number | null;
    pending: number | null;
    skipped: number | null;
}

interface AnalysisStatusSummary {
    running: boolean;
    phase: string;
    environment: {state: string};
    progress?: AnalysisProgress;
    lastFinishedAt?: string;
    error?: string;
}

interface AnalysisTriggerSummary {
    started: boolean;
    reason?: AnalysisReason;
    status?: AnalysisStatusSummary;
}

interface SearchCandidate {
    track: CachedTrack;
    tags: RadioTrack | null;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Windows 路径比较：忽略大小写与分隔符差异（与 SimilarityService / LabelOverrideService 一致） */
function normalizePath(filePath: string): string {
    return String(filePath ?? '').replace(/\//g, '\\').toLowerCase();
}

function stripTrailingSeparators(normalizedPath: string): string {
    return normalizedPath.replace(/\\+$/, '');
}

/** 是否是 root 本身或 root 之下的路径（Windows 分隔符边界，`D:\Music` 不匹配 `D:\Music2`） */
function pathKeyUnderRoot(fileKey: string, rootKey: string): boolean {
    if (!rootKey) return false;
    return fileKey === rootKey || fileKey.startsWith(rootKey + '\\');
}

function isUnderAnyRoot(filePath: string, roots: readonly string[]): boolean {
    const key = normalizePath(filePath);
    return roots.some((root) => {
        const rootKey = stripTrailingSeparators(normalizePath(root));
        return pathKeyUnderRoot(key, rootKey);
    });
}

/** 大小写不敏感为主、大小写原文兜底：跨平台确定性排序（不依赖 ICU/locale） */
function compareText(a: string, b: string): number {
    const al = a.toLowerCase();
    const bl = b.toLowerCase();
    if (al !== bl) return al < bl ? -1 : 1;
    if (a !== b) return a < b ? -1 : 1;
    return 0;
}

function genreToString(genre: unknown): string {
    if (Array.isArray(genre)) {
        return genre
            .filter((value) => value !== null && value !== undefined)
            .map((value) => String(value))
            .join(', ');
    }
    return typeof genre === 'string' ? genre : '';
}

function toTrackSummary(track: CachedTrack): TrackSummary {
    const filePath = String(track.filePath ?? '');
    return {
        fileId: String(track.fileId ?? ''),
        filePath,
        fileName: typeof track.fileName === 'string' && track.fileName ? track.fileName : path.basename(filePath),
        title: track.title ?? '',
        artist: track.artist ?? '',
        album: track.album ?? '',
        duration: typeof track.duration === 'number' && Number.isFinite(track.duration) ? track.duration : 0
    };
}

function toPlaybackTrack(track: CachedTrack): PlaybackTrack {
    const filePath = String(track.filePath ?? '');
    const result: PlaybackTrack = {
        fileId: String(track.fileId ?? ''),
        filePath,
        fileName: typeof track.fileName === 'string' && track.fileName ? track.fileName : path.basename(filePath),
        title: track.title ?? '',
        artist: track.artist ?? '',
        album: track.album ?? '',
        duration: typeof track.duration === 'number' && Number.isFinite(track.duration) ? track.duration : 0
    };
    if (track.year !== undefined) result.year = track.year;
    if (track.genre !== undefined) result.genre = track.genre;
    return result;
}

function readOptionalString(args: Record<string, unknown>, field: string): string | undefined {
    const value = args[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
        throw new ToolError('INVALID_ARGUMENT', `参数 ${field} 必须是字符串`, {field});
    }
    return value;
}

function readRequiredString(args: Record<string, unknown>, field: string): string {
    const value = readOptionalString(args, field);
    if (value === undefined || value.trim().length === 0) {
        throw new ToolError('INVALID_ARGUMENT', `缺少参数 ${field}`, {field});
    }
    return value;
}

function readOptionalNumber(args: Record<string, unknown>, field: string): number | undefined {
    const value = args[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new ToolError('INVALID_ARGUMENT', `参数 ${field} 必须是有限数字`, {field});
    }
    return value;
}

function readOptionalInteger(args: Record<string, unknown>, field: string): number | undefined {
    const value = args[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new ToolError('INVALID_ARGUMENT', `参数 ${field} 必须是整数`, {field});
    }
    return value;
}

function readOptionalBoolean(args: Record<string, unknown>, field: string): boolean | undefined {
    const value = args[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'boolean') {
        throw new ToolError('INVALID_ARGUMENT', `参数 ${field} 必须是布尔值`, {field});
    }
    return value;
}

function readOptionalEnum<T extends string>(
    args: Record<string, unknown>,
    field: string,
    allowed: readonly T[]
): T | undefined {
    const value = args[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
        throw new ToolError('INVALID_ARGUMENT', `${field} 必须是以下之一：${allowed.join(', ')}`, {
            field,
            allowed: [...allowed]
        });
    }
    return value as T;
}

function assertRange(value: number | undefined, field: string, min: number, max: number): void {
    if (value === undefined) return;
    if (value < min || value > max) {
        throw new ToolError('INVALID_ARGUMENT', `${field} 必须在 ${min}..${max} 之间`, {field, min, max});
    }
}

export class AgentLibraryService {
    /** 内存曲库是否已确认加载（LibraryCacheManager.loadCache 自身不幂等，这里只触发一次首读） */
    private cacheLoaded = false;
    private cacheLoading: Promise<void> | null = null;
    /** getStats 是同步方法：首次调用时在后台触发预载，不阻塞返回 */
    private statsKickStarted = false;
    /** 本服务观察到的分析运行状态迁移，用于给出 lastFinishedAt（AnalysisStatus 本身无该字段） */
    private wasAnalysisRunning = false;
    private lastAnalysisFinishedAt: string | null = null;

    constructor(readonly deps: AgentLibraryServiceDeps) {}

    /** 向 registry 注册 library_* / analysis_* 工具（system_info 由 AgentApiController 负责） */
    registerTools(registry: ToolRegistry): void {
        registry.register('library_get_folders', () => this.toolGetFolders());
        registry.register('library_search_tracks', (args) => this.toolSearchTracks(args));
        registry.register('library_list_playlists', () => this.toolListPlaylists());
        registry.register('library_get_playlist', (args) => this.toolGetPlaylist(args));
        registry.register('library_add_tracks', (args) => this.toolAddTracks(args));
        registry.register('library_add_folder', (args) => this.toolAddFolder(args));
        registry.register('analysis_status', () => this.toolAnalysisStatus());
        registry.register('analysis_run', () => this.toolAnalysisRun());
    }

    /** 供 system_info 使用的计数/电台状态摘要（同步读取当前内存；未预载时触发一次后台加载） */
    getStats(): LibraryStats {
        if (!this.statsKickStarted) {
            this.statsKickStarted = true;
            void this.ensureReady().catch(() => undefined);
        }
        const tracks = this.deps.libraryCacheManager.getAllTracks();
        let analyzedTracks = 0;
        for (const track of tracks) {
            if (this.deps.similarity.info(track.filePath) !== null) analyzedTracks++;
        }
        const radio = this.deps.similarity.status;
        const stats: LibraryStats = {
            totalTracks: tracks.length,
            analyzedTracks,
            radio: {
                ready: radio.ready,
                count: radio.count
            }
        };
        if (radio.model) stats.radio.model = radio.model;
        if (radio.generatedAt) stats.radio.generatedAt = radio.generatedAt;
        if (radio.error) stats.radio.error = radio.error;
        return stats;
    }

    /** 解析 playlist_play 的 playlist/tracks 输入为渲染层可用的 Track 列表 */
    async resolvePlaylistForPlay(input: PlaylistPlayInput): Promise<PlaylistPlayResolved> {
        await this.ensureReady();
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            throw new ToolError('INVALID_ARGUMENT', '参数必须是对象');
        }
        const hasPlaylist = input.playlist !== undefined && input.playlist !== null;
        const hasTracks = input.tracks !== undefined && input.tracks !== null;
        if (hasPlaylist === hasTracks) {
            throw new ToolError('INVALID_ARGUMENT', 'playlist 与 tracks 必须且只能提供一个');
        }
        if (hasPlaylist) {
            const playlist = this.resolvePlaylistRef(input.playlist);
            return this.resolvePlaylistTracks(playlist);
        }
        return this.resolveExplicitTracks(input.tracks as unknown);
    }

    // ── 读取前准备 ──────────────────────────────────────────

    private async ensureReady(): Promise<void> {
        await this.ensureCacheLoaded();
        await this.deps.similarity.load();
    }

    /**
     * 确保 LibraryCacheManager 已读盘。
     * - 内存已有曲目 ⇒ 启动流程的 loadCache 已完成（或运行期已写入），不再重复解析；
     * - 内存为空 ⇒ 可能是尚未加载，也可能是合法空库：只发起一次 loadCache() 并等待，
     *   读完（哪怕仍为空）即视为已加载，后续以 manager 内存为准（IPC 写入立即可见）。
     */
    private async ensureCacheLoaded(): Promise<void> {
        if (this.cacheLoaded) return;
        if (this.deps.libraryCacheManager.getAllTracks().length > 0) {
            this.cacheLoaded = true;
            return;
        }
        if (!this.cacheLoading) {
            const loading = this.deps.libraryCacheManager.loadCache().then(() => {
                this.cacheLoaded = true;
            });
            const tracked = loading.finally(() => {
                if (this.cacheLoading === tracked) this.cacheLoading = null;
            });
            this.cacheLoading = tracked;
        }
        const pending = this.cacheLoading;
        if (pending) await pending;
    }

    private readMusicFolders(): ReturnType<typeof readMusicFolderRoots> {
        return readMusicFolderRoots(path.join(this.deps.userDataDir, 'music-folders-settings.json'));
    }

    private isExistingDirectory(dir: string): boolean {
        try {
            return fs.statSync(dir).isDirectory();
        } catch {
            return false;
        }
    }

    private uniqueStrings(values: readonly unknown[]): string[] {
        const seen = new Set<string>();
        const result: string[] = [];
        for (const value of values) {
            if (typeof value !== 'string' || value.length === 0) continue;
            if (seen.has(value)) continue;
            seen.add(value);
            result.push(value);
        }
        return result;
    }

    // ── 工具：曲库目录 ──────────────────────────────────────

    private async toolGetFolders(): Promise<LibraryFoldersResult> {
        await this.ensureReady();
        const manager = this.deps.libraryCacheManager;
        const tracks = manager.getAllTracks();
        const rootsInfo = this.readMusicFolders();

        const folders: FolderEntry[] = rootsInfo.roots.map((root) => {
            const rootKey = stripTrailingSeparators(normalizePath(root));
            let trackCount = 0;
            for (const track of tracks) {
                if (pathKeyUnderRoot(normalizePath(track.filePath), rootKey)) trackCount++;
            }
            return {path: root, exists: this.isExistingDirectory(root), trackCount};
        });

        let analyzedTracks = 0;
        for (const track of tracks) {
            if (this.deps.similarity.info(track.filePath) !== null) analyzedTracks++;
        }

        return {
            folders,
            missing: rootsInfo.missing.map((item) => ({path: item.path, reason: item.reason})),
            scannedDirectories: this.uniqueStrings(manager.getScannedDirectories()),
            totalTracks: tracks.length,
            analyzedTracks
        };
    }

    // ── 工具：搜索曲目 ──────────────────────────────────────

    private async toolSearchTracks(args: Record<string, unknown>): Promise<SearchTracksResult> {
        await this.ensureReady();

        const text = readOptionalString(args, 'text');
        const styleRaw = readOptionalString(args, 'style');
        const moodRaw = readOptionalString(args, 'mood');
        const bpmMin = readOptionalNumber(args, 'bpmMin');
        const bpmMax = readOptionalNumber(args, 'bpmMax');
        const keyName = readOptionalString(args, 'keyName');
        const keyModeRaw = readOptionalString(args, 'keyMode');
        const valenceMin = readOptionalNumber(args, 'valenceMin');
        const valenceMax = readOptionalNumber(args, 'valenceMax');
        const arousalMin = readOptionalNumber(args, 'arousalMin');
        const arousalMax = readOptionalNumber(args, 'arousalMax');
        const analyzed = readOptionalBoolean(args, 'analyzed');
        const sort: SearchSort = readOptionalEnum(args, 'sort', SEARCH_SORTS) ?? 'title';
        const order: SearchOrder = readOptionalEnum(args, 'order', SEARCH_ORDERS) ?? 'asc';
        const limitRaw = readOptionalInteger(args, 'limit');
        const limit = limitRaw === undefined ? DEFAULT_LIMIT : limitRaw;
        if (limit < 1 || limit > MAX_LIMIT) {
            throw new ToolError('INVALID_ARGUMENT', `limit 必须在 1..${MAX_LIMIT} 之间`, {
                field: 'limit',
                min: 1,
                max: MAX_LIMIT
            });
        }
        const offsetRaw = readOptionalInteger(args, 'offset');
        const offset = offsetRaw === undefined ? 0 : offsetRaw;
        if (offset < 0 || offset > MAX_OFFSET) {
            throw new ToolError('INVALID_ARGUMENT', `offset 必须在 0..${MAX_OFFSET} 之间`, {
                field: 'offset',
                min: 0,
                max: MAX_OFFSET
            });
        }

        const style = styleRaw === undefined ? undefined : this.normalizeLabel(styleRaw, LABEL_STYLES, 'style');
        const mood = moodRaw === undefined ? undefined : this.normalizeLabel(moodRaw, LABEL_MOODS, 'mood');

        assertRange(bpmMin, 'bpmMin', 0, 400);
        assertRange(bpmMax, 'bpmMax', 0, 400);
        if (bpmMin !== undefined && bpmMax !== undefined && bpmMin > bpmMax) {
            throw new ToolError('INVALID_ARGUMENT', 'bpmMin 不能大于 bpmMax', {bpmMin, bpmMax});
        }
        assertRange(valenceMin, 'valenceMin', -1, 1);
        assertRange(valenceMax, 'valenceMax', -1, 1);
        if (valenceMin !== undefined && valenceMax !== undefined && valenceMin > valenceMax) {
            throw new ToolError('INVALID_ARGUMENT', 'valenceMin 不能大于 valenceMax', {valenceMin, valenceMax});
        }
        assertRange(arousalMin, 'arousalMin', -1, 1);
        assertRange(arousalMax, 'arousalMax', -1, 1);
        if (arousalMin !== undefined && arousalMax !== undefined && arousalMin > arousalMax) {
            throw new ToolError('INVALID_ARGUMENT', 'arousalMin 不能大于 arousalMax', {arousalMin, arousalMax});
        }

        if (keyName !== undefined && !KEY_NAMES.includes(keyName)) {
            throw new ToolError('INVALID_ARGUMENT', `keyName 非法：${keyName}`, {
                field: 'keyName',
                allowed: [...KEY_NAMES]
            });
        }
        let keyMode: string | undefined;
        if (keyModeRaw !== undefined) {
            keyMode = keyModeRaw.toLowerCase();
            if (keyMode !== 'major' && keyMode !== 'minor') {
                throw new ToolError('INVALID_ARGUMENT', `keyMode 非法：${keyModeRaw}`, {
                    field: 'keyMode',
                    allowed: ['major', 'minor']
                });
            }
        }

        const tagFilterFields: string[] = [];
        if (style !== undefined) tagFilterFields.push('style');
        if (mood !== undefined) tagFilterFields.push('mood');
        if (bpmMin !== undefined) tagFilterFields.push('bpmMin');
        if (bpmMax !== undefined) tagFilterFields.push('bpmMax');
        if (keyName !== undefined) tagFilterFields.push('keyName');
        if (keyMode !== undefined) tagFilterFields.push('keyMode');
        if (valenceMin !== undefined) tagFilterFields.push('valenceMin');
        if (valenceMax !== undefined) tagFilterFields.push('valenceMax');
        if (arousalMin !== undefined) tagFilterFields.push('arousalMin');
        if (arousalMax !== undefined) tagFilterFields.push('arousalMax');
        const hasTagFilter = tagFilterFields.length > 0;

        if (analyzed === false && hasTagFilter) {
            throw new ToolError('INVALID_ARGUMENT', 'analyzed=false 不能与标签类过滤条件同时使用（只能搭配 text）', {
                conflictingFields: tagFilterFields
            });
        }
        const effectiveAnalyzed = analyzed === undefined ? (hasTagFilter ? true : undefined) : analyzed;

        const needle = text === undefined ? '' : text.trim().toLowerCase();

        const candidates: SearchCandidate[] = [];
        for (const track of this.deps.libraryCacheManager.getAllTracks()) {
            const tags = this.deps.similarity.info(track.filePath);
            const isAnalyzed = tags !== null;
            if (effectiveAnalyzed !== undefined && isAnalyzed !== effectiveAnalyzed) continue;

            if (needle) {
                const fileName = typeof track.fileName === 'string' && track.fileName
                    ? track.fileName
                    : path.basename(String(track.filePath ?? ''));
                const hit = [track.title, track.artist, track.album, fileName].some(
                    (value) => typeof value === 'string' && value.toLowerCase().includes(needle)
                );
                if (!hit) continue;
            }

            if (hasTagFilter) {
                if (!tags) continue;
                if (style !== undefined && String(tags.style ?? '').toLowerCase() !== style) continue;
                if (mood !== undefined && String(tags.mood ?? '').toLowerCase() !== mood) continue;
                if (bpmMin !== undefined && !(typeof tags.tempo === 'number' && tags.tempo >= bpmMin)) continue;
                if (bpmMax !== undefined && !(typeof tags.tempo === 'number' && tags.tempo <= bpmMax)) continue;
                if (keyName !== undefined && tags.keyName !== keyName) continue;
                if (keyMode !== undefined && String(tags.keyMode ?? '').toLowerCase() !== keyMode) continue;
                if (valenceMin !== undefined && !(typeof tags.valence === 'number' && tags.valence >= valenceMin)) continue;
                if (valenceMax !== undefined && !(typeof tags.valence === 'number' && tags.valence <= valenceMax)) continue;
                if (arousalMin !== undefined && !(typeof tags.arousal === 'number' && tags.arousal >= arousalMin)) continue;
                if (arousalMax !== undefined && !(typeof tags.arousal === 'number' && tags.arousal <= arousalMax)) continue;
            }

            candidates.push({track, tags});
        }

        candidates.sort((a, b) => this.compareSearchCandidates(a, b, sort, order));

        const total = candidates.length;
        const page = candidates.slice(offset, offset + limit);
        return {total, offset, limit, items: page.map((candidate) => this.toSearchItem(candidate))};
    }

    private normalizeLabel(raw: string, allowed: readonly string[], field: string): string {
        const wanted = raw.trim().toLowerCase();
        const found = allowed.find((item) => item.toLowerCase() === wanted);
        if (!found) {
            throw new ToolError('INVALID_ARGUMENT', `${field} 非法：${raw}`, {field, allowed: [...allowed]});
        }
        return found;
    }

    private compareSearchCandidates(
        a: SearchCandidate,
        b: SearchCandidate,
        sort: SearchSort,
        order: SearchOrder
    ): number {
        const direction = order === 'desc' ? -1 : 1;
        const tieBreak = (): number =>
            compareText(String(a.track.title ?? ''), String(b.track.title ?? '')) ||
            compareText(String(a.track.filePath ?? ''), String(b.track.filePath ?? ''));

        if (sort === 'bpm' || sort === 'valence' || sort === 'arousal') {
            const av = this.tagNumber(a.tags, sort);
            const bv = this.tagNumber(b.tags, sort);
            if (av === null && bv === null) return tieBreak();
            if (av === null) return 1; // 无标签一律置后（asc/desc 相同）
            if (bv === null) return -1;
            if (av !== bv) return av < bv ? -direction : direction;
            return tieBreak();
        }

        if (sort === 'duration' || sort === 'addedAt') {
            const av = this.trackNumber(a.track, sort);
            const bv = this.trackNumber(b.track, sort);
            if (av === null && bv === null) return tieBreak();
            if (av === null) return 1;
            if (bv === null) return -1;
            if (av !== bv) return av < bv ? -direction : direction;
            return tieBreak();
        }

        const aText = sort === 'title' ? String(a.track.title ?? '') : String(a.track.artist ?? '');
        const bText = sort === 'title' ? String(b.track.title ?? '') : String(b.track.artist ?? '');
        const primary = compareText(aText, bText);
        if (primary !== 0) return primary * direction;
        return tieBreak();
    }

    private tagNumber(tags: RadioTrack | null, sort: 'bpm' | 'valence' | 'arousal'): number | null {
        if (!tags) return null;
        const raw = sort === 'bpm' ? tags.tempo : sort === 'valence' ? tags.valence : tags.arousal;
        return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    }

    private trackNumber(track: CachedTrack, sort: 'duration' | 'addedAt'): number | null {
        if (sort === 'duration') {
            return typeof track.duration === 'number' && Number.isFinite(track.duration) ? track.duration : null;
        }
        const added = typeof track.addedToCache === 'number' ? track.addedToCache : track.addedAt;
        return typeof added === 'number' && Number.isFinite(added) ? added : null;
    }

    private toSearchItem(candidate: SearchCandidate): SearchItem {
        const track = candidate.track;
        const tags = candidate.tags;
        const filePath = String(track.filePath ?? '');
        return {
            fileId: String(track.fileId ?? ''),
            filePath,
            fileName: typeof track.fileName === 'string' && track.fileName ? track.fileName : path.basename(filePath),
            title: track.title ?? '',
            artist: track.artist ?? '',
            album: track.album ?? '',
            duration: typeof track.duration === 'number' && Number.isFinite(track.duration) ? track.duration : 0,
            genre: genreToString(track.genre),
            year: track.year ?? null,
            analyzed: tags !== null,
            tags: tags
                ? {
                    style: tags.style,
                    mood: tags.mood,
                    tempo: tags.tempo,
                    keyIndex: tags.keyIndex,
                    keyName: tags.keyName,
                    keyMode: tags.keyMode,
                    valence: tags.valence,
                    arousal: tags.arousal
                }
                : null
        };
    }

    // ── 工具：歌单 ──────────────────────────────────────────

    private async toolListPlaylists(): Promise<PlaylistListResult> {
        await this.ensureReady();
        const playlists = this.deps.libraryCacheManager.getAllPlaylists().map((playlist) => ({
            id: playlist.id,
            name: playlist.name,
            description: playlist.description ?? '',
            trackCount: Array.isArray(playlist.trackIds) ? playlist.trackIds.length : 0,
            createdAt: playlist.createdAt,
            updatedAt: playlist.updatedAt
        }));
        return {playlists};
    }

    private async toolGetPlaylist(args: Record<string, unknown>): Promise<GetPlaylistResult> {
        await this.ensureReady();
        const rawId = readOptionalString(args, 'id');
        const rawName = readOptionalString(args, 'name');
        const hasId = rawId !== undefined && rawId.trim().length > 0;
        const hasName = rawName !== undefined && rawName.trim().length > 0;
        if (hasId === hasName) {
            throw new ToolError('INVALID_ARGUMENT', '必须且只能提供 id 或 name 之一');
        }
        const playlist = hasId
            ? this.getPlaylistByIdOrThrow(String(rawId).trim())
            : this.findPlaylistByNameOrThrow(String(rawName));
        return this.getPlaylistPayload(playlist);
    }

    private getPlaylistByIdOrThrow(id: string): Playlist {
        const playlist = this.deps.libraryCacheManager.getPlaylistById(id);
        if (!playlist) {
            throw new ToolError('PLAYLIST_NOT_FOUND', `歌单不存在：${id}`, {id});
        }
        return playlist;
    }

    private findPlaylistByNameOrThrow(rawName: string): Playlist {
        const name = rawName.trim();
        if (!name) {
            throw new ToolError('INVALID_ARGUMENT', '歌单名称不能为空');
        }
        const all = this.deps.libraryCacheManager.getAllPlaylists();
        let matches = all.filter((playlist) => playlist.name === name);
        if (matches.length === 0) {
            const lower = name.toLowerCase();
            matches = all.filter((playlist) => String(playlist.name).toLowerCase() === lower);
        }
        if (matches.length === 0) {
            throw new ToolError('PLAYLIST_NOT_FOUND', `歌单不存在：${name}`, {name});
        }
        if (matches.length > 1) {
            throw new ToolError('PLAYLIST_AMBIGUOUS', `歌单名称匹配到多个歌单：${name}`, {
                candidates: matches.map((playlist) => ({id: playlist.id, name: playlist.name}))
            });
        }
        return matches[0];
    }

    /** 字符串：先 id 精确 → name 精确 → name 忽略大小写；对象：id/name 恰好一个 */
    private resolvePlaylistRef(ref: unknown): Playlist {
        if (typeof ref === 'string') {
            const value = ref.trim();
            if (!value) {
                throw new ToolError('INVALID_ARGUMENT', 'playlist 不能为空');
            }
            const byId = this.deps.libraryCacheManager.getPlaylistById(value);
            if (byId) return byId;
            return this.findPlaylistByNameOrThrow(value);
        }
        if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
            throw new ToolError('INVALID_ARGUMENT', 'playlist 必须是字符串或 {id?, name?}');
        }
        const record = ref as {id?: unknown; name?: unknown};
        const hasId = typeof record.id === 'string' && record.id.trim().length > 0;
        const hasName = typeof record.name === 'string' && record.name.trim().length > 0;
        if (hasId === hasName) {
            throw new ToolError('INVALID_ARGUMENT', 'playlist 对象必须且只能提供 id 或 name 之一');
        }
        if (hasId) {
            return this.getPlaylistByIdOrThrow(String(record.id).trim());
        }
        return this.findPlaylistByNameOrThrow(String(record.name));
    }

    private buildTrackById(): Map<string, CachedTrack> {
        const byId = new Map<string, CachedTrack>();
        for (const track of this.deps.libraryCacheManager.getAllTracks()) {
            if (typeof track.fileId === 'string' && track.fileId) byId.set(track.fileId, track);
        }
        return byId;
    }

    private getPlaylistPayload(playlist: Playlist): GetPlaylistResult {
        const byId = this.buildTrackById();
        const tracks: TrackSummary[] = [];
        const missingTrackIds: string[] = [];
        const seenMissing = new Set<string>();
        for (const trackId of playlist.trackIds ?? []) {
            const track = byId.get(trackId);
            if (!track) {
                if (!seenMissing.has(trackId)) {
                    seenMissing.add(trackId);
                    missingTrackIds.push(trackId);
                }
                continue;
            }
            tracks.push(toTrackSummary(track));
        }
        return {
            playlist: {
                id: playlist.id,
                name: playlist.name,
                description: playlist.description ?? '',
                createdAt: playlist.createdAt,
                updatedAt: playlist.updatedAt
            },
            tracks,
            missingTrackIds
        };
    }

    private resolvePlaylistTracks(playlist: Playlist): PlaylistPlayResolved {
        const byId = this.buildTrackById();
        const tracks: PlaybackTrack[] = [];
        const missingTrackIds: string[] = [];
        const seenMissing = new Set<string>();
        for (const trackId of playlist.trackIds ?? []) {
            const track = byId.get(trackId);
            if (!track) {
                if (!seenMissing.has(trackId)) {
                    seenMissing.add(trackId);
                    missingTrackIds.push(trackId);
                }
                continue;
            }
            tracks.push(toPlaybackTrack(track));
        }
        if (tracks.length === 0) {
            throw new ToolError('QUEUE_EMPTY', '歌单为空或所有曲目已失效', {playlistId: playlist.id});
        }
        return {tracks, missingTrackIds};
    }

    private resolveExplicitTracks(rawTracks: unknown): PlaylistPlayResolved {
        if (!Array.isArray(rawTracks)) {
            throw new ToolError('INVALID_ARGUMENT', 'tracks 必须是字符串数组');
        }
        if (rawTracks.length === 0) {
            throw new ToolError('QUEUE_EMPTY', '曲目列表为空');
        }
        const byId = this.buildTrackById();
        const byPath = new Map<string, CachedTrack>();
        for (const track of this.deps.libraryCacheManager.getAllTracks()) {
            if (typeof track.filePath !== 'string' || !track.filePath) continue;
            const key = normalizePath(track.filePath);
            if (!byPath.has(key)) byPath.set(key, track);
        }
        const resolved: CachedTrack[] = [];
        const unresolved: string[] = [];
        for (let index = 0; index < rawTracks.length; index++) {
            const ref = rawTracks[index];
            if (typeof ref !== 'string' || ref.trim().length === 0) {
                throw new ToolError('INVALID_ARGUMENT', `tracks[${index}] 必须是非空字符串`, {index});
            }
            const track = byId.get(ref) ?? byPath.get(normalizePath(ref));
            if (track) resolved.push(track);
            else unresolved.push(ref);
        }
        if (unresolved.length > 0) {
            throw new ToolError('TRACK_NOT_FOUND', `有 ${unresolved.length} 个曲目引用无法解析`, {unresolved});
        }
        return {tracks: resolved.map(toPlaybackTrack), missingTrackIds: []};
    }

    // ── 工具：添加曲目 / 文件夹 ─────────────────────────────

    private async toolAddTracks(args: Record<string, unknown>): Promise<AddTracksResult> {
        const rawPaths = args.paths;
        if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
            throw new ToolError('INVALID_ARGUMENT', 'paths 必须是非空字符串数组', {field: 'paths'});
        }
        if (rawPaths.length > MAX_ADD_TRACKS) {
            throw new ToolError('INVALID_ARGUMENT', `paths 一次最多 ${MAX_ADD_TRACKS} 个`, {
                field: 'paths',
                maxItems: MAX_ADD_TRACKS
            });
        }
        for (let index = 0; index < rawPaths.length; index++) {
            const entry = rawPaths[index];
            if (typeof entry !== 'string' || entry.trim().length === 0) {
                throw new ToolError('INVALID_ARGUMENT', `paths[${index}] 必须是非空字符串`, {index});
            }
        }
        const analyze = readOptionalBoolean(args, 'analyze') ?? true;
        await this.ensureReady();

        const added: TrackSummary[] = [];
        const existing: string[] = [];
        const failed: Array<{path: string; error: string}> = [];

        for (const rawPath of rawPaths as string[]) {
            const validation = await this.validateLocalAudioFile(rawPath);
            if (!validation.ok) {
                failed.push({path: rawPath, error: validation.error});
                continue;
            }
            const filePath = validation.filePath;
            try {
                const metadata = await this.deps.libraryController.getTrackMetadata(filePath);
                if (!metadata || typeof metadata !== 'object') {
                    failed.push({path: rawPath, error: '无法解析音频元数据'});
                    continue;
                }
                const result = await this.deps.libraryController.addTrackToLibrary({...metadata, filePath});
                if (!result || !result.success) {
                    failed.push({path: rawPath, error: result?.error || '添加到曲库失败'});
                    continue;
                }
                if (result.isNew) {
                    if (!result.track) {
                        failed.push({path: rawPath, error: result.error || '曲目未能加入曲库（可能已被忽略）'});
                        continue;
                    }
                    added.push(toTrackSummary(result.track));
                } else {
                    existing.push(String(result.track?.filePath ?? filePath));
                }
            } catch (error) {
                failed.push({path: rawPath, error: errorMessage(error)});
            }
        }

        const addedPaths = added.map((item) => item.filePath);
        const roots = this.readMusicFolders().roots;
        const outsideRegisteredFolders = addedPaths.filter((filePath) => !isUnderAnyRoot(filePath, roots));
        const analysis = await this.triggerAnalysis(analyze, addedPaths, roots);
        return {added, existing, failed, outsideRegisteredFolders, analysis};
    }

    private async validateLocalAudioFile(
        rawPath: string
    ): Promise<{ok: true; filePath: string} | {ok: false; error: string}> {
        if (rawPath.includes('\0')) {
            return {ok: false, error: '路径包含非法字符（空字节）'};
        }
        if (/^network:/i.test(rawPath)) {
            return {ok: false, error: '不支持 network:// 路径，仅接受本机绝对路径'};
        }
        if (!path.isAbsolute(rawPath)) {
            return {ok: false, error: '必须是本机绝对路径'};
        }
        const resolved = path.resolve(rawPath);
        const ext = path.extname(resolved).toLowerCase();
        if (!AUDIO_EXTENSIONS.includes(ext)) {
            return {ok: false, error: `不支持的音频格式：${ext || '(无扩展名)'}`};
        }
        let stats: fs.Stats;
        try {
            stats = await fs.promises.stat(resolved);
        } catch (error) {
            return {ok: false, error: `文件不存在或不可访问：${errorMessage(error)}`};
        }
        if (!stats.isFile()) {
            return {ok: false, error: '不是常规文件'};
        }
        return {ok: true, filePath: resolved};
    }

    private async validateLocalDirectory(rawPath: string): Promise<string> {
        if (rawPath.includes('\0')) {
            throw new ToolError('INVALID_ARGUMENT', '路径包含非法字符（空字节）');
        }
        if (/^network:/i.test(rawPath)) {
            throw new ToolError('INVALID_ARGUMENT', '不支持 network:// 路径，仅接受本机绝对路径');
        }
        if (!path.isAbsolute(rawPath)) {
            throw new ToolError('INVALID_ARGUMENT', '必须是本机绝对路径');
        }
        const resolved = path.resolve(rawPath);
        let stats: fs.Stats;
        try {
            stats = await fs.promises.stat(resolved);
        } catch (error) {
            throw new ToolError('INVALID_ARGUMENT', `目录不存在或不可访问：${errorMessage(error)}`, {path: rawPath});
        }
        if (!stats.isDirectory()) {
            throw new ToolError('INVALID_ARGUMENT', '路径不是目录', {path: rawPath});
        }
        return resolved;
    }

    private async toolAddFolder(args: Record<string, unknown>): Promise<AddFolderResult> {
        const rawPath = readRequiredString(args, 'path');
        const register = readOptionalBoolean(args, 'register') ?? true;
        const analyze = readOptionalBoolean(args, 'analyze') ?? true;
        await this.ensureReady();

        const folderPath = await this.validateLocalDirectory(rawPath);
        const manager = this.deps.libraryCacheManager;
        const beforePaths = new Set(manager.getAllTracks().map((track) => String(track.filePath ?? '')));

        const scanned = await this.deps.libraryController.scanDirectory(folderPath);
        if (!scanned) {
            throw new ToolError('INTERNAL', `扫描文件夹失败：${path.basename(folderPath)}（请检查目录权限或音频文件是否可读）`, {
                folderPath
            });
        }

        let registered = false;
        const warnings: string[] = [];
        if (register) {
            try {
                const result = await this.deps.settingsController.addMusicFolder(folderPath);
                registered = Boolean(result?.success);
                if (!registered) warnings.push('登记曲库目录失败（设置控制器返回 success=false）');
            } catch (error) {
                warnings.push(`登记曲库目录失败：${errorMessage(error)}`);
            }
        }

        const afterTracks = manager.getAllTracks();
        const addedTracks = afterTracks.filter((track) => !beforePaths.has(String(track.filePath ?? '')));
        const addedPaths = addedTracks
            .map((track) => String(track.filePath ?? ''))
            .filter((value) => value.length > 0);
        // 目录刚登记时已写盘；此处直接重读设置文件，使新目录立即参与「是否在根目录内」的判断
        const roots = this.readMusicFolders().roots;
        const analysis = await this.triggerAnalysis(analyze, addedPaths, roots);
        const result: AddFolderResult = {
            folderPath,
            registered,
            addedCount: addedTracks.length,
            totalCountAfter: afterTracks.length,
            analysis
        };
        if (warnings.length > 0) result.warnings = warnings;
        return result;
    }

    private async triggerAnalysis(
        analyze: boolean,
        addedPaths: readonly string[],
        roots: readonly string[]
    ): Promise<AnalysisTriggerSummary> {
        if (!analyze) return {started: false, reason: 'disabled'};
        if (addedPaths.length === 0) return {started: false, reason: 'no_new_tracks'};
        if (!addedPaths.some((filePath) => isUnderAnyRoot(filePath, roots))) {
            return {started: false, reason: 'outside_registered_folders'};
        }
        const status = await this.deps.analysisController.status();
        const summary = this.summarizeAnalysisStatus(status);
        if (status.running || status.preparing) {
            return {started: false, reason: 'already_running', status: summary};
        }
        if (!status.environment || status.environment.state !== 'ready') {
            return {started: false, reason: 'environment_not_ready', status: summary};
        }
        const runResult = await this.deps.analysisController.run();
        const runSummary = this.summarizeAnalysisStatus(runResult.status);
        if (!runResult.started) {
            let reason: AnalysisReason | undefined;
            if (runResult.status.running || runResult.status.preparing) {
                reason = 'already_running';
            } else if (!runResult.status.environment || runResult.status.environment.state !== 'ready') {
                reason = 'environment_not_ready';
            }
            return reason ? {started: false, reason, status: runSummary} : {started: false, status: runSummary};
        }
        return {started: true, status: runSummary};
    }

    // ── 工具：分析状态 / 运行 ───────────────────────────────

    private async toolAnalysisStatus(): Promise<AnalysisStatusSummary> {
        const status = await this.deps.analysisController.status();
        return this.summarizeAnalysisStatus(status);
    }

    private async toolAnalysisRun(): Promise<{started: boolean; status: AnalysisStatusSummary}> {
        const result = await this.deps.analysisController.run();
        return {started: Boolean(result.started), status: this.summarizeAnalysisStatus(result.status)};
    }

    /** 裁剪 AnalysisStatus：去日志/长路径/解释器路径，保留运行态、阶段、环境与进度 */
    private summarizeAnalysisStatus(status: AnalysisStatus): AnalysisStatusSummary {
        const running = Boolean(status.running);
        if (this.wasAnalysisRunning && !running) {
            this.lastAnalysisFinishedAt = new Date().toISOString();
        }
        this.wasAnalysisRunning = running;

        const summary: AnalysisStatusSummary = {
            running,
            phase: status.stage,
            environment: {state: String(status.environment?.state ?? 'unknown')}
        };
        const progress: AnalysisProgress = {
            discovered: status.discovered ?? null,
            pending: status.pending ?? null,
            skipped: status.skipped ?? null
        };
        if (progress.discovered !== null || progress.pending !== null || progress.skipped !== null) {
            summary.progress = progress;
        }
        if (this.lastAnalysisFinishedAt) summary.lastFinishedAt = this.lastAnalysisFinishedAt;
        if (status.stage === 'error' && typeof status.message === 'string' && status.message.trim()) {
            summary.error = this.sanitizeMessage(status.message);
        }
        return summary;
    }

    /** 错误文案里的本地绝对路径替换为 <path>，避免把用户目录/解释器路径带进 Agent 输出 */
    private sanitizeMessage(message: string): string {
        const sanitized = message
            .replace(/[A-Za-z]:\\[^\s"'，。；;）)]+/g, '<path>')
            .replace(/\\\\[^\s"'，。；;）)]+/g, '<path>');
        return sanitized.length > 300 ? `${sanitized.slice(0, 300)}…` : sanitized;
    }
}
