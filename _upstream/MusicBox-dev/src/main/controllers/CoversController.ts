// 封面控制器

import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import * as http from 'http';
import {BaseController, Controller, IpcHandle} from '../decorators/IpcHandler';
import {cleanCoverFileName} from '../utils/string';
import {generateCoverSearchPatterns, findBestCoverMatch} from '../utils/FileSearch';

interface DirCache {
    files: string[];
    expiresAt: number;
}

const DIR_CACHE_TTL = 60_000;
const IMAGE_MIME_TYPES: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml'
};

function getImageMimeType(filePath: string): string | null {
    return IMAGE_MIME_TYPES[path.extname(filePath).toLowerCase()] || null;
}

async function downloadImageFromUrl(url: string, filePath: string): Promise<{ success: boolean; error?: string }> {
    return new Promise(resolve => {
        const client = url.startsWith('https') ? https : http;
        const req = (client as any).get(url, (response: any) => {
            if (response.statusCode === 200) {
                const stream = fs.createWriteStream(filePath);
                response.pipe(stream);
                stream.on('finish', () => {
                    stream.close();
                    resolve({success: true});
                });
                stream.on('error', (e: any) => {
                    fs.unlink(filePath, () => {
                    });
                    resolve({success: false, error: e.message});
                });
            } else {
                resolve({success: false, error: `HTTP ${response.statusCode}`});
            }
        });
        req.on('error', (e: any) => resolve({success: false, error: e.message}));
        req.setTimeout(10000, () => {
            req.destroy();
            resolve({success: false, error: '下载超时'});
        });
    });
}

@Controller('covers')
export class CoversController extends BaseController {
    private dirCache = new Map<string, DirCache>();

    /** 同一关键词 3 秒内只放行一次：避免误触/连点把上游接口当成免费 API 刷 */
    private static readonly SEARCH_THROTTLE_MS = 3000;
    private readonly lastSearchAt = new Map<string, number>();

    /**
     * 简单限流。
     *
     * @param key 限流键（关键词或 `artist:关键词`）。
     * @returns null 表示放行；否则返回给前端展示的错误文案。
     */
    private throttle(key: string): string | null {
        const now = Date.now();
        const last = this.lastSearchAt.get(key) ?? 0;
        if (now - last < CoversController.SEARCH_THROTTLE_MS) {
            return '搜索过于频繁，请稍后再试';
        }
        if (this.lastSearchAt.size > 200) this.lastSearchAt.clear();
        this.lastSearchAt.set(key, now);
        return null;
    }

    constructor() {
        super();
    }

    private async getCachedDir(coverDir: string): Promise<string[]> {
        const now = Date.now();
        const cached = this.dirCache.get(coverDir);
        if (cached && cached.expiresAt > now) return cached.files;
        const files = await fs.promises.readdir(coverDir);
        this.dirCache.set(coverDir, {files, expiresAt: now + DIR_CACHE_TTL});
        return files;
    }

    @IpcHandle('covers:checkLocalCover')
    async checkLocalCover(
        coverDir: string,
        title: string,
        artist: string,
        album: string,
        isAlbum = false
    ): Promise<{ success: boolean; filePath?: string; fileName?: string; error?: string }> {
        try {
            try {
                await fs.promises.access(coverDir);
            } catch {
                return {success: false, error: '封面缓存目录不存在'};
            }

            const files = await this.getCachedDir(coverDir);
            const imageFiles = files.filter(f => ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(path.extname(f).toLowerCase()));

            if (isAlbum) {
                const cleanArtist = cleanCoverFileName(artist);
                const cleanAlbum = cleanCoverFileName(album);
                const expectedBase = album
                    ? `${cleanArtist}_${cleanAlbum}__ALBUM`.toLowerCase()
                    : `${cleanArtist}__ARTIST`.toLowerCase();

                const matched = imageFiles.find(f => path.parse(f).name.toLowerCase() === expectedBase);
                if (matched) {
                    return {success: true, filePath: path.join(coverDir, matched), fileName: matched};
                }
                return {success: false, error: '未找到匹配的封面文件'};
            } else {
                const searchPatterns = generateCoverSearchPatterns(title, artist, album);
                const matched = findBestCoverMatch(imageFiles, searchPatterns);
                if (matched) {
                    return {success: true, filePath: path.join(coverDir, matched), fileName: matched};
                }
                return {success: false, error: '未找到匹配的封面文件'};
            }
        } catch (error: any) {
            return {success: false, error: error.message};
        }
    }

    @IpcHandle('covers:saveCoverFile')
    async saveCoverFile(
        coverDir: string,
        fileName: string,
        imageData: any,
        dataType: string
    ): Promise<{ success: boolean; filePath?: string; fileName?: string; error?: string }> {
        try {
            await fs.promises.mkdir(coverDir, {recursive: true});
            const fullPath = path.join(coverDir, fileName);
            const invalidate = () => this.dirCache.delete(coverDir);

            if (dataType === 'arrayBuffer') {
                await fs.promises.writeFile(fullPath, Buffer.from(imageData));
                invalidate();
                return {success: true, filePath: fullPath, fileName};
            } else if (dataType === 'string' || typeof imageData === 'string') {
                if (imageData.startsWith('http')) {
                    const result = await downloadImageFromUrl(imageData, fullPath);
                    if (result.success) invalidate();
                    return result.success ? {success: true, filePath: fullPath, fileName} : {
                        success: false,
                        error: result.error
                    };
                } else {
                    const base64Data = imageData.replace(/^data:image\/[a-z]+;base64,/, '');
                    await fs.promises.writeFile(fullPath, base64Data, 'base64');
                    invalidate();
                    return {success: true, filePath: fullPath, fileName};
                }
            } else if (imageData instanceof Buffer) {
                await fs.promises.writeFile(fullPath, imageData);
                invalidate();
                return {success: true, filePath: fullPath, fileName};
            }
            return {success: false, error: `不支持的图片数据格式: ${typeof imageData}`};
        } catch (error: any) {
            return {success: false, error: error.message};
        }
    }

    @IpcHandle('covers:readCoverImage')
    async readCoverImage(filePath: string): Promise<{ success: boolean; data?: number[]; mimeType?: string; error?: string }> {
        try {
            const mimeType = getImageMimeType(filePath);
            if (!mimeType) {
                return {success: false, error: '不支持的封面图片格式'};
            }

            const buffer = await fs.promises.readFile(filePath);
            return {
                success: true,
                data: Array.from(buffer),
                mimeType
            };
        } catch (error: any) {
            return {success: false, error: error.message};
        }
    }

    // ------------------------------------------------------------------
    // 手动搜索封面：自动获取靠文本猜，错得多，所以给用户一个挑选入口。
    // 手动结果存在 <封面缓存目录>/manual/ 下，检索时优先级高于内嵌封面。
    // ------------------------------------------------------------------

    /** 用关键词搜候选封面：iTunes 官方源 + 用户自定义源，并行 + 硬超时 + 限流 */
    @IpcHandle('covers:searchOnline')
    async searchOnline(payload: {
        title?: string;
        artist?: string;
        album?: string;
        limit?: number;
        /** 封面源：iTunes 官方公开接口 + 用户自定义 URL 模板（不内置任何第三方平台抓取） */
        sources?: {itunes?: boolean; custom?: string[]};
    }): Promise<{ success: boolean; candidates?: CoverCandidate[]; error?: string; sources?: string[] }> {
        try {
            const keyword = [payload.title, payload.artist, payload.album]
                .filter(Boolean)
                .join(' ')
                .trim();
            if (!keyword) return {success: false, error: '搜索关键词为空'};

            const throttled = this.throttle(keyword);
            if (throttled) return {success: false, error: throttled};

            const limit = Math.min(Math.max(payload.limit ?? 12, 1), 25);
            const useItunes = payload.sources?.itunes !== false;
            const customSources = (payload.sources?.custom ?? [])
                .map((template) => template.trim())
                .filter(Boolean)
                .slice(0, 5);

            // 所有源并行；单个源失败不影响其它源
            const tasks: Array<Promise<CoverCandidate[]>> = [];
            if (useItunes) {
                tasks.push(searchItunesSongs(keyword, limit).catch((error) => {
                    console.warn('⚠️ iTunes 封面搜索失败:', error?.message || error);
                    return [] as CoverCandidate[];
                }));
            }
            for (const template of customSources) {
                tasks.push(searchCustomSource(template, keyword, limit).catch((error) => {
                    console.warn('⚠️ 自定义封面源失败:', template, error?.message || error);
                    return [] as CoverCandidate[];
                }));
            }
            if (tasks.length === 0) return {success: false, error: '没有启用任何封面源'};

            const groups = await Promise.all(tasks);
            const seen = new Set<string>();
            const candidates: CoverCandidate[] = [];
            for (const group of groups) {
                for (const candidate of group) {
                    if (!candidate.imageUrl || seen.has(candidate.imageUrl)) continue;
                    seen.add(candidate.imageUrl);
                    candidates.push(candidate);
                    if (candidates.length >= limit * 3) break;
                }
            }

            if (candidates.length === 0) {
                return {success: false, error: '没有搜到结果（可能是网络问题或自定义源格式不符）'};
            }
            const sources = Array.from(new Set(candidates.map((c) => c.source)));
            return {success: true, candidates, sources};
        } catch (error: any) {
            return {success: false, error: error?.message || String(error)};
        }
    }

    /**
     * 艺术家头像搜索：只走用户自定义源（`{q}` = 歌手名）。
     *
     * 不再内置任何平台抓取：之前用两个商业平台的歌手搜索接口，
     * 属于未授权调用，公开发布后不合规也不体面。
     */
    @IpcHandle('covers:searchArtistImages')
    async searchArtistImages(payload: {
        keyword: string;
        limit?: number;
        custom?: string[];
    }): Promise<{success: boolean; candidates?: CoverCandidate[]; error?: string; sources?: string[]}> {
        try {
            const keyword = typeof payload?.keyword === 'string' ? payload.keyword.trim() : '';
            if (!keyword) return {success: false, error: '搜索关键词为空'};
            const limit = Math.min(Math.max(payload.limit ?? 12, 1), 25);

            const throttled = this.throttle(`artist:${keyword}`);
            if (throttled) return {success: false, error: throttled};

            const templates = (payload.custom ?? [])
                .map((template) => template.trim())
                .filter(Boolean)
                .slice(0, 5);
            if (templates.length === 0) {
                return {success: false, error: '未配置自定义封面源（设置 → 封面源）'};
            }

            const groups = await Promise.all(
                templates.map((template) =>
                    searchCustomSource(template, keyword, limit).catch((error) => {
                        console.warn('⚠️ 自定义封面源失败:', template, error?.message || error);
                        return [] as CoverCandidate[];
                    })
                )
            );

            const seen = new Set<string>();
            const candidates: CoverCandidate[] = [];
            for (const group of groups) {
                for (const candidate of group) {
                    const key = candidate.imageUrl.split('?')[0];
                    if (!key || seen.has(key)) continue;
                    seen.add(key);
                    candidates.push(candidate);
                }
            }

            if (candidates.length === 0) return {success: false, error: '没有搜到该艺术家的头像'};

            // 先筛：存在完全同名的歌手时，只保留同名结果（否则会混进「Aimer呀」这类近似名账号）
            const normalized = keyword.toLowerCase();
            const exactMatches = candidates.filter((item) => (item.title || '').trim().toLowerCase() === normalized);
            const pool = exactMatches.length > 0 ? exactMatches : candidates;

            // 名字相关度排序：完全一致 > 前缀 > 包含 > 其它（避免同名近似的杂项排前面）
            const scoreOf = (candidate: CoverCandidate): number => {
                const name = (candidate.title || '').trim().toLowerCase();
                if (!name) return 3;
                if (name === normalized) return 0;
                if (name.startsWith(normalized) || normalized.startsWith(name)) return 1;
                if (name.includes(normalized) || normalized.includes(name)) return 2;
                return 3;
            };
            pool.sort((a, b) => scoreOf(a) - scoreOf(b));

            const sources = Array.from(new Set(pool.map((item) => item.source)));
            return {success: true, candidates: pool.slice(0, limit * 2), sources};
        } catch (error: any) {
            return {success: false, error: error?.message || String(error)};
        }
    }

    /** 把用户选中的封面下载到 manual 目录，返回落盘路径 */
    @IpcHandle('covers:saveManualCover')
    async saveManualCover(payload: {
        coverDir: string;
        fileName: string;
        imageUrl: string;
        indexKey?: string;
    }): Promise<{ success: boolean; filePath?: string; error?: string }> {
        try {
            if (!payload?.coverDir || !payload?.fileName || !payload?.imageUrl) {
                return {success: false, error: '参数不完整'};
            }
            const manualDir = path.join(payload.coverDir, 'manual');
            await fs.promises.mkdir(manualDir, {recursive: true});
            const ext = path.extname(new URL(payload.imageUrl).pathname) || '.jpg';
            const fullPath = path.join(manualDir, `${payload.fileName}${ext}`);
            const result = await downloadImageFromUrl(payload.imageUrl, fullPath);
            if (!result.success) return {success: false, error: result.error};
            this.dirCache.delete(manualDir);
            if (payload.indexKey) {
                await mergeManualIndex(manualDir, payload.indexKey, path.basename(fullPath));
            }
            return {success: true, filePath: fullPath};
        } catch (error: any) {
            return {success: false, error: error?.message || String(error)};
        }
    }

    /** 手动封面索引：artist|名字 / album|歌手::专辑 → 绝对路径（供艺术家头像、专辑封面复用） */
    @IpcHandle('covers:getManualIndex')
    async getManualIndex(payload: {coverDir: string}): Promise<{
        success: boolean;
        index?: Record<string, string>;
        error?: string;
    }> {
        try {
            if (!payload?.coverDir) return {success: false, error: '缺少封面目录'};
            const manualDir = path.join(payload.coverDir, 'manual');
            const raw = await readManualIndex(manualDir);
            const index: Record<string, string> = {};
            for (const [key, fileName] of Object.entries(raw)) {
                index[key] = path.join(manualDir, fileName);
            }
            return {success: true, index};
        } catch (error: any) {
            return {success: false, error: error?.message || String(error)};
        }
    }

    /** 查找手动指定过的封面（manual 目录下按 fileName 精确匹配） */
    @IpcHandle('covers:checkManualCover')
    async checkManualCover(payload: {
        coverDir: string;
        fileName: string;
    }): Promise<{ success: boolean; filePath?: string; error?: string }> {
        try {
            if (!payload?.coverDir || !payload?.fileName) {
                return {success: false, error: '参数不完整'};
            }
            const manualDir = path.join(payload.coverDir, 'manual');
            let files: string[];
            try {
                files = await fs.promises.readdir(manualDir);
            } catch {
                return {success: false, error: '没有手动封面'};
            }
            const target = payload.fileName.toLowerCase();
            const hit = files.find((file) => {
                const parsed = path.parse(file);
                return parsed.name.toLowerCase() === target;
            });
            if (!hit) return {success: false, error: '没有手动封面'};
            return {success: true, filePath: path.join(manualDir, hit)};
        } catch (error: any) {
            return {success: false, error: error?.message || String(error)};
        }
    }
}

interface CoverCandidate {
    source: string;
    imageUrl: string;
    thumbnailUrl: string;
    title: string;
    artist: string;
    album: string;
}

/** 取 JSON，带硬超时与 UA。硬超时同时覆盖 DNS/握手阶段（socket 空闲超时管不到）。 */
function fetchJson(url: string, timeoutMs = 6000): Promise<any> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error: Error | null, data?: any): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) reject(error);
            else resolve(data);
        };

        const req = https.get(
            url,
            {headers: {'User-Agent': 'MusicBox/0.2 (local player)', 'Accept': 'application/json'}},
            (response) => {
                if (response.statusCode !== 200) {
                    response.resume();
                    finish(new Error(`HTTP ${response.statusCode}`));
                    return;
                }
                const chunks: Buffer[] = [];
                response.on('data', (chunk: Buffer) => chunks.push(chunk));
                response.on('end', () => {
                    try {
                        finish(null, JSON.parse(Buffer.concat(chunks).toString('utf-8')));
                    } catch (error) {
                        finish(error as Error);
                    }
                });
            }
        );
        const timer = setTimeout(() => {
            req.destroy();
            finish(new Error('搜索超时'));
        }, timeoutMs);
        req.on('error', (error) => finish(error));
    });
}

/** iTunes 歌曲搜索：官方公开接口，作为默认封面源 */
async function searchItunesSongs(keyword: string, limit: number): Promise<CoverCandidate[]> {
    const url =
        'https://itunes.apple.com/search?media=music&entity=song' +
        `&limit=${limit}&term=${encodeURIComponent(keyword)}`;
    const body = await fetchJson(url);
    const results = Array.isArray(body?.results) ? body.results : [];

    return results.flatMap((item: any) => {
        const art: string = item?.artworkUrl100 || item?.artworkUrl60 || '';
        if (!art) return [];
        const large = art.replace(/\/\d+x\d+bb\./, '/600x600bb.');
        return [{
            source: 'iTunes',
            imageUrl: large,
            thumbnailUrl: art,
            title: item?.trackName || '',
            artist: item?.artistName || '',
            album: item?.collectionName || ''
        } as CoverCandidate];
    });
}

/**
 * 自定义源：用户提供 URL 模板（`{q}` 占位关键词，`{n}` 占位数量），
 * 我们把返回 JSON 里所有像图片地址的字符串收集起来当候选。
 *
 * 不要求特定返回结构 —— 各家 API 字段名五花八门，逐个适配不现实；
 * 「嗅探图片 URL」能覆盖绝大多数搜图接口，代价是元数据（歌手/专辑）可能缺失。
 */
async function searchCustomSource(
    template: string,
    keyword: string,
    limit: number
): Promise<CoverCandidate[]> {
    const url = template
        .replace(/\{q\}/g, encodeURIComponent(keyword))
        .replace(/\{n\}/g, String(limit));
    if (!/^https?:\/\//i.test(url)) throw new Error('URL 模板必须以 http(s):// 开头');

    const body = await fetchJson(url);
    const urls = collectImageUrls(body);
    const host = (() => {
        try {
            return new URL(url).hostname;
        } catch {
            return '自定义源';
        }
    })();

    return urls.slice(0, limit).map((imageUrl) => ({
        source: host,
        imageUrl,
        thumbnailUrl: imageUrl,
        title: '',
        artist: '',
        album: ''
    }) as CoverCandidate);
}

/** 深度优先收集 JSON 里像图片地址的字符串（限深度与数量，避免超大响应） */
function collectImageUrls(node: unknown, depth = 0, out: string[] = []): string[] {
    if (depth > 6 || out.length >= 60) return out;
    if (typeof node === 'string') {
        if (/^https?:\/\/[^\s"']+\.(jpg|jpeg|png|webp|gif)(\?[^\s"']*)?$/i.test(node)) {
            out.push(node);
        }
        return out;
    }
    if (Array.isArray(node)) {
        for (const item of node) collectImageUrls(item, depth + 1, out);
        return out;
    }
    if (node && typeof node === 'object') {
        for (const value of Object.values(node as Record<string, unknown>)) {
            collectImageUrls(value, depth + 1, out);
        }
    }
    return out;
}


const MANUAL_INDEX_FILE = 'index.json';

/** 读取 manual 目录下的封面索引（键 → 文件名） */
async function readManualIndex(manualDir: string): Promise<Record<string, string>> {
    try {
        const text = await fs.promises.readFile(path.join(manualDir, MANUAL_INDEX_FILE), 'utf8');
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const result: Record<string, string> = {};
            for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
                if (typeof key === 'string' && typeof value === 'string') result[key] = value;
            }
            return result;
        }
    } catch {
        // 没有索引文件或内容损坏：按空索引处理
    }
    return {};
}

/** 写入一条索引（原子替换，避免半截文件） */
async function mergeManualIndex(manualDir: string, key: string, fileName: string): Promise<void> {
    const index = await readManualIndex(manualDir);
    index[key] = fileName;
    const target = path.join(manualDir, MANUAL_INDEX_FILE);
    const temp = `${target}.tmp`;
    await fs.promises.writeFile(temp, JSON.stringify(index, null, 2), 'utf8');
    await fs.promises.rename(temp, target);
}



