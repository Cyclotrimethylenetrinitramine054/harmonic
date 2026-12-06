/**
 * 本地封面文件管理器
 * 负责本地封面文件的缓存、检索和管理逻辑
 */

import {mediaAssetsService} from "./MediaAssetsService";
import {settingsShellService} from "@/features/appShell/service/SettingsShellService";
import {settingsStore} from "@/features/settings/service/SettingsStore";
import type {Track} from "@api/types/track";

export interface LocalCoverResult {
    success: boolean;
    error?: string;
    filePath?: string;
    fileName?: string;
    source?: string;
    /** 已转成可显示 blob: URL 的手动封面地址 */
    url?: string;
}

type CoverImageData = string | Blob;
type CoverImageFormat = 'jpg' | 'jpeg' | 'png' | 'webp' | 'gif' | string;

/**
 * manual/index.json 的内存缓存有效期。
 * 手动封面既会在保存后被主动失效，也可能被外部（另一个窗口/手工改文件）改掉，
 * 所以再叠一层 3 秒 TTL 兜底；曲库列表滚动时不会每首歌都读盘。
 */
const MANUAL_INDEX_TTL_MS = 3000;

/** 兜底解析「手动封面目录」失败后的重试间隔，避免每次取封面都打一次 IPC */
const MANUAL_DIRECTORY_RETRY_MS = 5000;

/** 兜底猜出来的「默认封面目录」有效期：设置同步到位后要能被纠正 */
const MANUAL_DIRECTORY_GUESS_TTL_MS = 10000;

class LocalCoverManager {
    private coverDirectory: string | null;
    private readonly cache: Map<string, string>;
    private readonly maxCacheSize: number;

    /** 设置页没打开过时的兜底手动封面目录（只用于读 manual 索引，不改变写入行为） */
    private manualDirectory: string | null;
    private manualDirectoryExpiresAt: number;
    private manualDirectoryLookupAt: number;
    /** manual/index.json 的内存缓存：规范化键（小写、去空白） → 绝对文件路径 */
    private manualIndexCache: Map<string, string> | null;
    private manualIndexLoadedAt: number;
    private manualIndexLoading: Promise<Map<string, string>> | null;
    /** 手动封面文件路径 → blob URL，避免同一张专辑封面被列表里每首歌重复读盘 */
    private readonly manualCoverUrlCache: Map<string, string>;
    private readonly manualCoverUrlPending: Map<string, Promise<string | null>>;
    /** 读不出来的手动封面（索引指向的图被删了等），记下来避免每首歌都重试一次 IPC */
    private readonly manualCoverMissing: Set<string>;

    constructor() {
        this.coverDirectory = null;
        this.cache = new Map();
        this.maxCacheSize = 5;
        this.manualDirectory = null;
        this.manualDirectoryExpiresAt = 0;
        this.manualDirectoryLookupAt = 0;
        this.manualIndexCache = null;
        this.manualIndexLoadedAt = 0;
        this.manualIndexLoading = null;
        this.manualCoverUrlCache = new Map();
        this.manualCoverUrlPending = new Map();
        this.manualCoverMissing = new Set();
    }

    /**
     * 设置本地封面缓存目录
     * @param {string} directory - 封面缓存目录路径
     */
    setCoverDirectory(directory: string): void {
        this.coverDirectory = directory;
        this.cache.clear(); // 清空缓存
        // 目录换了，手动封面索引与已生成的 blob URL 全部作废
        this.invalidateManualCoverCache();
    }

    /**
     * 获取当前封面缓存目录
     * @returns {string|null} 当前设置的封面缓存目录
     */
    getCoverDirectory(): string | null {
        return this.coverDirectory;
    }

    /**
     * 生成封面文件名
     * @param {string} title - 歌曲标题
     * @param {string} artist - 艺术家
     * @param {string} album - 专辑名称
     * @returns {string} 封面文件名（不含扩展名）
     */
    generateCoverFileName(title: string, artist: string, album = ''): string {
        // 清理文件名中的非法字符
        const cleanString = (str: unknown): string => {
            if (str == null) return '';
            return String(str)
                .replace(/[<>:"/\\|?*]/g, '_')
                .replace(/\s+/g, '_')
                .substring(0, 100); // 限制长度
        };

        const cleanTitle = cleanString(title);
        const cleanArtist = cleanString(artist);
        const cleanAlbum = cleanString(album);

        // Artist-only 命名：当没有标题和专辑时，使用 艺术家__ARTIST 做强区分
        if (!cleanTitle && !cleanAlbum) {
            return `${cleanArtist}__ARTIST`;
        }
        // Album-only 命名：当没有标题时，使用 艺术家_专辑__ALBUM 做强区分
        if (!cleanTitle && cleanAlbum) {
            return `${cleanArtist}_${cleanAlbum}__ALBUM`;
        }
        // 优先使用 艺术家_歌曲_专辑 格式，如果没有专辑则使用 艺术家_歌曲
        if (cleanAlbum) {
            return `${cleanArtist}_${cleanTitle}_${cleanAlbum}`;
        } else {
            return `${cleanArtist}_${cleanTitle}`;
        }
    }

    /**
     * 生成缓存键
     * @param {string} title - 歌曲标题
     * @param {string} artist - 艺术家
     * @param {string} album - 专辑名称
     * @returns {string} 缓存键
     */
    generateCacheKey(title: string, artist: string, album = ''): string {
        const s = (v: unknown): string => (v == null ? '' : String(v)).toLowerCase();
        if (!title && !album) {
            // Artist-only 缓存键前缀，避免与单曲/专辑封面混淆
            return `artist|${s(artist)}`;
        }
        if (!title) {
            // Album-only 缓存键前缀，避免与单曲封面混淆
            return `album|${s(artist)}|${s(album)}`;
        }
        return `${s(artist)}|${s(title)}|${s(album)}`;
    }

    /**
     * 检查「用户手动指定」的封面。
     * 手动封面存在 `<封面缓存目录>/manual/` 下，命名用 generateCoverFileName，
     * 优先级高于内嵌封面——因为内嵌标签本身常常是错的。
     */
    async checkManualCover(title: string, artist: string, album = ''): Promise<LocalCoverResult> {
        try {
            // 艺术家头像 / 专辑封面允许 title 为空（用 artist / album 定位）
            if (!title && !artist && !album) {
                return {success: false, error: '缺少标题'};
            }
            const coverDirectory = await this.resolveManualDirectory();
            if (!coverDirectory) {
                return {success: false, error: '未设置封面缓存目录'};
            }
            const fileName = this.generateCoverFileName(title, artist, album);
            const result = await mediaAssetsService.checkManualCover(coverDirectory, fileName);
            if (result.success && result.filePath) {
                return {success: true, filePath: result.filePath, source: 'manual'};
            }
            return {success: false, error: '没有手动封面'};
        } catch (error) {
            return {success: false, error: error instanceof Error ? error.message : String(error)};
        }
    }

    /**
     * 查找「用户手动指定的专辑封面」。
     * 键形如 `album|歌手::专辑`（见主进程 covers:getManualIndex），
     * 曲库列表里的单曲封面要复用同一张图，才能和专辑页保持一致。
     * 只认 album| 前缀，艺术家头像（artist|）不会被当成曲目封面。
     */
    async checkManualAlbumCover(artist: string, album: string): Promise<LocalCoverResult> {
        try {
            const normalizedArtist = this.normalizeManualKeyPart(artist);
            const normalizedAlbum = this.normalizeManualKeyPart(album);
            if (!normalizedArtist || !normalizedAlbum) {
                return {success: false, error: '缺少艺术家或专辑名'};
            }

            const index = await this.getManualIndex();
            const filePath = index.get(`album|${normalizedArtist}::${normalizedAlbum}`);
            if (!filePath) {
                return {success: false, error: '没有手动专辑封面'};
            }

            const url = await this.getManualCoverUrl(filePath);
            if (!url) {
                return {success: false, error: '手动专辑封面无法读取', filePath};
            }
            return {success: true, filePath, url, source: 'manual-album'};
        } catch (error) {
            // 索引损坏 / 文件缺失 / IPC 失败：静默回落，不打断封面解析
            return {success: false, error: error instanceof Error ? error.message : String(error)};
        }
    }

    /**
     * 读取 manual/index.json（带内存缓存）。
     * 缓存策略：首次访问时读一次，之后 3 秒 TTL 内直接用内存副本；
     * 保存手动封面、切换封面缓存目录、收到封面更新事件时都会主动失效。
     */
    async getManualIndex(): Promise<Map<string, string>> {
        const now = Date.now();
        if (this.manualIndexCache && now - this.manualIndexLoadedAt < MANUAL_INDEX_TTL_MS) {
            return this.manualIndexCache;
        }
        // 并发去重：列表里多首歌同时解析封面时只发一次请求
        if (this.manualIndexLoading) {
            return this.manualIndexLoading;
        }

        const directory = await this.resolveManualDirectory();
        if (!directory) {
            return new Map();
        }

        this.manualIndexLoading = (async (): Promise<Map<string, string>> => {
            const normalized = new Map<string, string>();
            try {
                const index = await mediaAssetsService.getManualCoverIndex(directory);
                for (const [key, filePath] of Object.entries(index || {})) {
                    if (typeof key !== 'string' || typeof filePath !== 'string') continue;
                    normalized.set(this.normalizeManualKey(key), filePath);
                }
            } catch (error) {
                // index.json 缺失或损坏：按空索引处理（getManualCoverIndex 本身也会吞错）
                console.warn('⚠️ LocalCoverManager: 读取手动封面索引失败，按空索引处理', error);
            }
            this.manualIndexCache = normalized;
            this.manualIndexLoadedAt = Date.now();
            return normalized;
        })();

        try {
            return await this.manualIndexLoading;
        } finally {
            this.manualIndexLoading = null;
        }
    }

    /** 手动封面相关缓存全部失效（索引 + blob URL + 目录兜底） */
    invalidateManualCoverCache(): void {
        this.manualIndexCache = null;
        this.manualIndexLoadedAt = 0;
        this.manualIndexLoading = null;
        this.manualDirectory = null;
        this.manualDirectoryExpiresAt = 0;
        this.manualDirectoryLookupAt = 0;
        // 注意：不 revoke 旧 blob URL——正在显示的 <img> 还引用着它，
        // revoke 会直接把图变空白（与艺术家/专辑页现有的 blob 处理保持一致）。
        this.manualCoverUrlCache.clear();
        this.manualCoverUrlPending.clear();
        this.manualCoverMissing.clear();
    }

    /**
     * 解析手动封面所在目录。
     * 设置页没打开过时 `coverDirectory` 是空的，这里按设置兜底解析一次（和专辑页逻辑一致），
     * 但只用于「读」手动封面，不会改变封面写入目标；解析结果在 setCoverDirectory 时作废。
     */
    private async resolveManualDirectory(): Promise<string | null> {
        if (this.coverDirectory) return this.coverDirectory;
        if (this.manualDirectory && Date.now() < this.manualDirectoryExpiresAt) {
            return this.manualDirectory;
        }
        // 上一次解析失败：短时间内不再重试，避免列表滚动时反复打 IPC
        if (Date.now() - this.manualDirectoryLookupAt < MANUAL_DIRECTORY_RETRY_MS) {
            return null;
        }
        this.manualDirectoryLookupAt = Date.now();

        try {
            const settings = settingsStore.load();
            const savedDirectory = typeof settings.coverCacheDirectory === 'string'
                ? settings.coverCacheDirectory
                : null;
            if (savedDirectory) {
                this.manualDirectory = savedDirectory;
                // 设置里明确配过的目录：可信，缓存到 setCoverDirectory 失效为止
                this.manualDirectoryExpiresAt = Number.POSITIVE_INFINITY;
                return savedDirectory;
            }

            const resolved = await settingsShellService.getDefaultCoverCachePath();
            if (resolved?.success && resolved.path) {
                this.manualDirectory = resolved.path;
                // 只是猜的「默认目录」：设置同步可能还没到位，过一会儿再确认一次
                this.manualDirectoryExpiresAt = Date.now() + MANUAL_DIRECTORY_GUESS_TTL_MS;
                return this.manualDirectory;
            }
        } catch (error) {
            console.warn('⚠️ LocalCoverManager: 解析封面缓存目录失败', error);
        }
        this.manualDirectory = null;
        this.manualDirectoryExpiresAt = 0;
        return null;
    }

    /**
     * 手动封面文件 → blob URL，按文件路径缓存（同一张专辑封面只读一次盘）。
     * 文件读不到（索引指向的图被删了）时返回 null，让调用方静默回落到原有封面链路。
     * 缓存失效由保存封面 / 切换目录 / 封面更新事件主动触发，这里不做 TTL。
     */
    private async getManualCoverUrl(filePath: string): Promise<string | null> {
        const cached = this.manualCoverUrlCache.get(filePath);
        if (cached) return cached;
        if (this.manualCoverMissing.has(filePath)) return null;
        const pending = this.manualCoverUrlPending.get(filePath);
        if (pending) return pending;

        const task = (async (): Promise<string | null> => {
            try {
                const result = await mediaAssetsService.readCoverImage(filePath);
                if (result?.success && result.data?.length) {
                    const blob = new Blob([new Uint8Array(result.data)], {
                        type: result.mimeType || 'image/jpeg'
                    });
                    const url = URL.createObjectURL(blob);
                    this.manualCoverUrlCache.set(filePath, url);
                    return url;
                }
            } catch (error) {
                console.warn('⚠️ LocalCoverManager: 读取手动封面失败，回落原有封面链路', error);
            }
            this.manualCoverMissing.add(filePath);
            return null;
        })();

        this.manualCoverUrlPending.set(filePath, task);
        try {
            return await task;
        } finally {
            this.manualCoverUrlPending.delete(filePath);
        }
    }

    /** 索引键规范化：去空白 + 小写（手动封面的键不带大小写语义，避免因大小写不同查不到） */
    private normalizeManualKey(key: string): string {
        const lower = String(key ?? '').trim().toLowerCase();
        const albumPrefix = 'album|';
        if (lower.startsWith(albumPrefix)) {
            const separator = lower.indexOf('::', albumPrefix.length);
            if (separator >= 0) {
                const artist = lower.slice(albumPrefix.length, separator).trim();
                const album = lower.slice(separator + 2).trim();
                return `${albumPrefix}${artist}::${album}`;
            }
        }
        return lower;
    }

    private normalizeManualKeyPart(value: unknown): string {
        return value == null ? '' : String(value).trim().toLowerCase();
    }

    /** 保存用户选中的封面到 manual 目录 */
    async saveManualCover(
        title: string,
        artist: string,
        album: string,
        imageUrl: string,
        indexKey?: string
    ): Promise<LocalCoverResult> {
        try {
            if (!this.coverDirectory) {
                return {success: false, error: '未设置封面缓存目录'};
            }
            const fileName = this.generateCoverFileName(title, artist, album);
            const result = await mediaAssetsService.saveManualCover(this.coverDirectory, fileName, imageUrl, indexKey);
            if (result.success && result.filePath) {
                this.cache.clear();
                // 索引和已生成的 blob URL 里还是旧图，必须失效，否则曲库列表看不到新封面
                this.invalidateManualCoverCache();
                return {success: true, filePath: result.filePath, source: 'manual'};
            }
            return {success: false, error: result.error || '保存失败'};
        } catch (error) {
            return {success: false, error: error instanceof Error ? error.message : String(error)};
        }
    }

    /**
     * 检查本地封面缓存是否存在
     * @param {string} title - 歌曲标题
     * @param {string} artist - 艺术家
     * @param {string} album - 专辑名称
     * @returns {Promise<Object>} 检查结果
     */
    async checkLocalCover(title: string, artist: string, album = ''): Promise<LocalCoverResult> {
        try {
            if (!this.coverDirectory) {
                return {success: false, error: '未设置封面缓存目录'};
            }

            const cacheKey = this.generateCacheKey(title, artist, album);
            if (this.cache.has(cacheKey)) {
                const cachedPath = this.cache.get(cacheKey)!;
                return {
                    success: true,
                    filePath: cachedPath,
                    source: 'memory-cache'
                };
            }

            // 搜索匹配的封面文件
            const isAlbum = !title;
            const searchResult = await mediaAssetsService.checkLocalCover(
                this.coverDirectory, title, artist, album, isAlbum
            );

            if (searchResult.success && searchResult.filePath) {
                // 当没有标题时，需要验证文件命名规范以避免误命中
                if (!title) {
                    const expectedBase = this.generateCoverFileName('', artist, album);
                    const ok = searchResult.fileName && searchResult.fileName.startsWith(`${expectedBase}.`);
                    if (!ok) {
                        // 根据是否有专辑名称确定错误类型
                        const errorType = album ? 'album-only' : 'artist-only';
                        return {success: false, error: `未找到本地封面缓存（${errorType} 过滤）`};
                    }
                }
                // 添加到内存缓存
                this.addToCache(cacheKey, searchResult.filePath);
                return {
                    success: true,
                    filePath: searchResult.filePath,
                    fileName: searchResult.fileName,
                    source: 'local-cache'
                };
            } else {
                console.log(`❌ LocalCoverManager: 未找到本地封面缓存`, {
                    title: title || '(专辑模式)',
                    artist,
                    album,
                    error: searchResult.error
                });
                return {success: false, error: '未找到本地封面缓存'};
            }
        } catch (error) {
            console.error('❌ LocalCoverManager: 检查本地封面缓存失败:', error);
            return {success: false, error: error instanceof Error ? error.message : String(error)};
        }
    }

    /**
     * 保存封面到本地缓存
     * @param {string} title - 歌曲标题
     * @param {string} artist - 艺术家
     * @param {string} album - 专辑名称
     * @param {string|Blob} imageData - 图片数据（URL或Blob）
     * @param {string} imageFormat - 图片格式（jpg, png等）
     * @returns {Promise<Object>} 保存结果
     */
    async saveCoverToCache(
        title: string,
        artist: string,
        album = '',
        imageData: CoverImageData,
        imageFormat: CoverImageFormat = 'jpg'
    ): Promise<LocalCoverResult> {
        try {
            if (!this.coverDirectory) {
                return {success: false, error: '未设置封面缓存目录'};
            }
            console.log(`💾 LocalCoverManager: 保存封面到本地缓存 - ${title} by ${artist}`);

            // 生成文件名
            const fileName = this.generateCoverFileName(title, artist, album);
            let fullFileName = `${fileName}.${imageFormat}`;

            // 处理不同类型的图片数据
            let processedImageData: string | ArrayBuffer;
            let dataType: 'arrayBuffer' | 'string';

            if (imageData instanceof Blob) {
                // 将Blob转换为ArrayBuffer以便IPC传输
                console.log(`🔄 LocalCoverManager: 转换Blob数据为ArrayBuffer - ${imageData.type}`);
                processedImageData = await imageData.arrayBuffer();
                dataType = 'arrayBuffer';

                // 从Blob的MIME类型推断图片格式
                if (imageData.type.includes('png')) imageFormat = 'png';
                else if (imageData.type.includes('webp')) imageFormat = 'webp';
                else if (imageData.type.includes('gif')) imageFormat = 'gif';
                else if (imageData.type.includes('jpeg') || imageData.type.includes('jpg')) imageFormat = 'jpg';

                // 更新文件名
                const baseFileName = this.generateCoverFileName(title, artist, album);
                fullFileName = `${baseFileName}.${imageFormat}`;

            } else if (typeof imageData === 'string') {
                // 字符串类型（URL或base64）
                processedImageData = imageData;
                dataType = 'string';
            } else {
                return {success: false, error: '不支持的图片数据格式'};
            }

            // 调用主进程保存文件
            const saveResult = await mediaAssetsService.saveCoverFile(
                this.coverDirectory, fullFileName, processedImageData, dataType
            );

            if (saveResult.success) {
                // 添加到内存缓存
                const cacheKey = this.generateCacheKey(title, artist, album);
                this.addToCache(cacheKey, saveResult.filePath!);
                console.log(`✅ LocalCoverManager: 封面保存成功 - ${fullFileName}`);
                return {
                    success: true,
                    filePath: saveResult.filePath,
                    fileName: fullFileName,
                    source: 'saved-to-cache'
                };
            } else {
                console.error(`❌ LocalCoverManager: 封面保存失败 - ${saveResult.error}`);
                return {success: false, error: saveResult.error};
            }
        } catch (error) {
            console.error('❌ LocalCoverManager: 保存封面到本地缓存失败:', error);
            return {success: false, error: error instanceof Error ? error.message : String(error)};
        }
    }

    /**
     * 添加到内存缓存
     * @param {string} key - 缓存键
     * @param {string} filePath - 文件路径
     */
    addToCache(key: string, filePath: string): void {
        if (this.cache.size >= this.maxCacheSize) {
            const firstKey = this.cache.keys().next().value;
            if (firstKey) {
                this.cache.delete(firstKey);
            }
        }
        this.cache.set(key, filePath);
    }

    /**
     * 清空内存缓存
     */
    clearCache(): void {
        this.cache.clear();
    }

    /**
     * 清理特定歌曲的封面缓存
     * @param {string} title - 歌曲标题
     * @param {string} artist - 艺术家
     * @param {string} album - 专辑名称
     */
    clearCacheForTrack(title: string, artist: string, album = ''): boolean {
        const cacheKey = this.generateCacheKey(title, artist, album);
        if (this.cache.has(cacheKey)) {
            this.cache.delete(cacheKey);
            console.log(`🧹 LocalCoverManager: 清理歌曲缓存 - ${title} by ${artist}`);
            return true;
        }
        return false;
    }

    /**
     * 强制刷新特定歌曲的封面
     * @param {string} title - 歌曲标题
     * @param {string} artist - 艺术家
     * @param {string} album - 专辑名称
     * @returns {Promise<Object>} 刷新结果
     */
    async refreshCoverForTrack(title: string, artist: string, album = ''): Promise<LocalCoverResult> {
        // 清理缓存
        this.clearCacheForTrack(title, artist, album);

        // 重新检查封面
        return await this.checkLocalCover(title, artist, album);
    }

    /**
     * 预加载常用封面文件
     * @param {Array} trackList - 歌曲列表
     */
    async preloadCovers(trackList: Track[]): Promise<void> {
        if (!this.coverDirectory || !Array.isArray(trackList)) {
            return;
        }
        for (const track of trackList.slice(0, 6)) { // 预加载数量
            try {
                await this.checkLocalCover(track.title, track.artist, track.album || '');
            } catch (error) {
            }
        }
    }
}

const localCoverManager = new LocalCoverManager();
export {localCoverManager};

