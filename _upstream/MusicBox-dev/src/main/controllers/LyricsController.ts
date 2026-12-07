// 歌词控制器

import * as fs from 'fs';
import * as path from 'path';
import {BaseController, Controller, IpcHandle} from '../decorators/IpcHandler';
import {extractEmbeddedLyrics, getMimeTypeFromExtension} from '../utils/metadata';
import {isSafePath} from '../utils/pathSecurity';
import {generateLyricsSearchPatterns, findBestLyricsMatch} from '../utils/FileSearch';
import {NetworkFileAdapter} from '../services/network/NetworkFileAdapter';

interface DirCache {
    files: string[];
    expiresAt: number;
}

const DIR_CACHE_TTL = 60_000; // 60 秒
/** 手动指定歌词固定放在 <歌词目录>/manual/ 下，避免和目录扫描出来的文件混在一起 */
const MANUAL_LYRICS_SUBDIR = 'manual';
const MANUAL_INDEX_FILE = 'index.json';
const ALLOWED_LYRICS_EXTENSIONS = ['.lrc', '.ttml'];
const ALLOWED_LYRICS_FORMATS = ['lrc', 'ttml'];

@Controller('lyrics')
export class LyricsController extends BaseController {
    private dirCache = new Map<string, DirCache>();

    constructor(private networkFileAdapter: NetworkFileAdapter) {
        super();
    }

    private async getCachedDir(lyricsDir: string): Promise<string[]> {
        const now = Date.now();
        const cached = this.dirCache.get(lyricsDir);
        if (cached && cached.expiresAt > now) return cached.files;
        const files = await fs.promises.readdir(lyricsDir);
        this.dirCache.set(lyricsDir, {files, expiresAt: now + DIR_CACHE_TTL});
        return files;
    }

    @IpcHandle('lyrics:readLocalFile')
    async readLocalFile(filePath: string): Promise<{ success: boolean; content?: string; error?: string }> {
        const chardet = require('chardet');
        const iconv = require('iconv-lite');
        try {
            const buffer = await fs.promises.readFile(filePath);
            const detectedEncoding = chardet.detect(buffer) || 'utf8';
            const content = iconv.decode(buffer, detectedEncoding);
            return {success: true, content};
        } catch (error: any) {
            return {success: false, error: error.message};
        }
    }

    @IpcHandle('lyrics:getEmbedded')
    async getEmbedded(filePath: string): Promise<{ success: boolean; lyrics?: any; source?: string; error?: string }> {
        const mm = require('music-metadata');
        try {
            if (!filePath) {
                return {success: false, error: '无效的文件路径参数'};
            }

            const isNetwork = this.networkFileAdapter.isNetworkPath(filePath);
            if (!isNetwork) {
                try {
                    await fs.promises.access(filePath);
                } catch {
                    return {success: false, error: '指定的音频文件不存在'};
                }
            }

            let metadata;
            if (isNetwork) {
                const buffer = await this.networkFileAdapter.readFile(filePath);
                const mimeType = getMimeTypeFromExtension(path.extname(filePath));
                metadata = await mm.parseBuffer(buffer, {mimeType, size: buffer.length});
            } else {
                metadata = await mm.parseFile(filePath);
            }

            if (!metadata) return {success: false, error: '无法解析音频文件元数据'};

            const embeddedLyrics = extractEmbeddedLyrics(metadata);
            if (embeddedLyrics) {
                return {success: true, lyrics: embeddedLyrics, source: 'embedded'};
            }
            return {success: false, error: '文件中未包含内嵌歌词'};
        } catch (error: any) {
            let msg = error.message;
            if (error.code === 'ENOENT') msg = '音频文件不存在或无法访问';
            else if (error.code === 'EACCES') msg = '没有权限访问音频文件';
            return {success: false, error: msg};
        }
    }

    @IpcHandle('lyrics:searchLocalFiles')
    async searchLocalFiles(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string,
        extension = '.lrc'
    ): Promise<{ success: boolean; filePath?: string; fileName?: string; error?: string }> {
        try {
            try {
                await fs.promises.access(lyricsDir);
            } catch {
                return {success: false, error: '歌词目录不存在'};
            }

            const files = await this.getCachedDir(lyricsDir);
            const lyricsFiles = files.filter(f => path.extname(f).toLowerCase() === extension.toLowerCase());

            const searchPatterns = generateLyricsSearchPatterns(title, artist, album, extension);
            const matched = findBestLyricsMatch(lyricsFiles, searchPatterns);
            if (matched) {
                return {success: true, filePath: path.join(lyricsDir, matched), fileName: matched};
            }
            return {success: false, error: '未找到匹配的歌词文件'};
        } catch (error: any) {
            return {success: false, error: error.message};
        }
    }

    @IpcHandle('lyrics:saveToLocal')
    async saveToLocal(
        lyricsDir: string,
        title: string,
        artist: string,
        _album: string,
        content: string,
        format = 'lrc'
    ): Promise<{ success: boolean; filePath?: string; fileName?: string; error?: string }> {
        try {
            if (!lyricsDir) return {success: false, error: '歌词目录未设置'};
            await fs.promises.mkdir(lyricsDir, {recursive: true});

            let fileName = artist?.trim()
                ? `${artist.trim()} - ${title.trim()}.${format}`
                : `${title.trim()}.${format}`;
            fileName = fileName.replace(/[<>:"/\\|?*]/g, '_');
            const filePath = path.join(lyricsDir, fileName);
            await fs.promises.writeFile(filePath, content, 'utf-8');
            this.dirCache.delete(lyricsDir);
            return {success: true, filePath, fileName};
        } catch (error: any) {
            return {success: false, error: error.message};
        }
    }

    // ------------------------------------------------------------------
    // 指定歌词文件：用户自己挑一个 .lrc / .ttml，复制进 <歌词目录>/manual/
    // 并登记索引，检索时优先级高于目录扫描（用户明确指定的文件最可信）。
    // ------------------------------------------------------------------

    @IpcHandle('lyrics:importFile')
    async importFile(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string,
        sourcePath: string,
        format?: string
    ): Promise<{ success: boolean; filePath?: string; fileName?: string; error?: string }> {
        try {
            const dirCheck = this.resolveLyricsDir(lyricsDir);
            if (!dirCheck.success) return {success: false, error: dirCheck.error};

            const normalizedTitle = String(title ?? '').trim();
            if (!normalizedTitle) return {success: false, error: '缺少歌曲标题'};

            const normalizedFormat = typeof format === 'string' ? format.trim().replace(/^\./, '').toLowerCase() : '';
            if (normalizedFormat && !ALLOWED_LYRICS_FORMATS.includes(normalizedFormat)) {
                return {success: false, error: `不支持的歌词格式: ${normalizedFormat}`};
            }

            const sourceCheck = await this.resolveLyricsSource(sourcePath);
            if (!sourceCheck.success) return {success: false, error: sourceCheck.error};

            const manualDir = path.join(dirCheck.dir, MANUAL_LYRICS_SUBDIR);
            await fs.promises.mkdir(manualDir, {recursive: true});

            const existingFiles = new Set(
                (await fs.promises.readdir(manualDir)).map((name) => name.toLowerCase())
            );
            // 目标扩展名以源文件为准（format 只做合法性校验）
            const extension = path.extname(sourceCheck.path).toLowerCase();
            const fileName = this.buildManualFileName(
                String(artist ?? ''),
                normalizedTitle,
                extension,
                existingFiles
            );
            const filePath = path.join(manualDir, fileName);
            if (!isSafePath(filePath, [manualDir])) {
                return {success: false, error: '目标路径越界'};
            }

            // 用户直接从 manual 目录里再选一次时，源和目标是同一个文件，复制会失败
            const samePath = path.resolve(sourceCheck.path).toLowerCase() === path.resolve(filePath).toLowerCase();
            if (!samePath) {
                await fs.promises.copyFile(sourceCheck.path, filePath);
            }

            const indexKey = normalizeLyricsKey(normalizedTitle, String(artist ?? ''), String(album ?? ''));
            const index = await readManualLyricsIndex(manualDir);
            index[indexKey] = fileName;
            await writeManualLyricsIndex(manualDir, index);

            console.log(`✅ Lyrics: 已指定歌词 ${indexKey} → ${fileName}`);
            return {success: true, filePath, fileName};
        } catch (error: any) {
            return {success: false, error: error?.message || String(error)};
        }
    }

    @IpcHandle('lyrics:getManualLyrics')
    async getManualLyrics(
        lyricsDir: string,
        title: string,
        artist: string,
        album = ''
    ): Promise<{ success: boolean; filePath?: string; fileName?: string; error?: string }> {
        try {
            const dirCheck = this.resolveLyricsDir(lyricsDir);
            if (!dirCheck.success) return {success: false, error: dirCheck.error};

            const manualDir = path.join(dirCheck.dir, MANUAL_LYRICS_SUBDIR);
            const indexKey = normalizeLyricsKey(String(title ?? ''), String(artist ?? ''), String(album ?? ''));
            const index = await readManualLyricsIndex(manualDir);
            const fileName = index[indexKey];
            if (!fileName) return {success: false, error: '没有手动指定的歌词'};

            const filePath = path.join(manualDir, fileName);
            let problem: string | null = null;
            if (!isSafePath(filePath, [manualDir])) {
                problem = '手动歌词索引损坏';
            } else {
                try {
                    await fs.promises.access(filePath);
                } catch {
                    problem = '手动指定的歌词文件已丢失';
                }
            }

            if (problem) {
                // 索引项失效（文件被删/被挪/索引被改坏）：顺手清掉，避免每次都白查一遍
                try {
                    delete index[indexKey];
                    await writeManualLyricsIndex(manualDir, index);
                    console.warn(`⚠️ Lyrics: 已清理失效的手动歌词索引 ${indexKey} → ${fileName}`);
                } catch (cleanupError: any) {
                    console.warn(`⚠️ Lyrics: 清理失效的手动歌词索引失败: ${cleanupError?.message || cleanupError}`);
                }
                return {success: false, error: problem};
            }

            return {success: true, filePath, fileName};
        } catch (error: any) {
            return {success: false, error: error?.message || String(error)};
        }
    }

    /** 校验歌词目录：绝对路径、无越界片段、不是磁盘根目录 */
    private resolveLyricsDir(lyricsDir: string): { success: true; dir: string } | { success: false; error: string } {
        const raw = typeof lyricsDir === 'string' ? lyricsDir.trim() : '';
        if (!raw) return {success: false, error: '歌词目录未设置'};
        if (!path.isAbsolute(raw)) return {success: false, error: '歌词目录必须是绝对路径'};
        if (hasIllegalPathSegment(raw)) return {success: false, error: '歌词目录包含非法路径片段'};

        const resolved = path.resolve(raw);
        if (resolved === path.parse(resolved).root) {
            return {success: false, error: '歌词目录不能是磁盘根目录'};
        }
        return {success: true, dir: resolved};
    }

    /** 校验源歌词文件：绝对路径、无越界片段、扩展名合法、确实存在 */
    private async resolveLyricsSource(
        sourcePath: string
    ): Promise<{ success: true; path: string } | { success: false; error: string }> {
        const raw = typeof sourcePath === 'string' ? sourcePath.trim() : '';
        if (!raw) return {success: false, error: '未指定歌词文件'};
        if (!path.isAbsolute(raw)) return {success: false, error: '歌词文件必须是绝对路径'};
        if (hasIllegalPathSegment(raw)) return {success: false, error: '歌词文件路径包含非法路径片段'};

        const resolved = path.resolve(raw);
        if (!ALLOWED_LYRICS_EXTENSIONS.includes(path.extname(resolved).toLowerCase())) {
            return {success: false, error: '只支持 .lrc / .ttml 歌词文件'};
        }

        try {
            const stats = await fs.promises.stat(resolved);
            if (!stats.isFile()) return {success: false, error: '指定的路径不是文件'};
        } catch {
            return {success: false, error: '指定的歌词文件不存在'};
        }
        return {success: true, path: resolved};
    }

    /** manual 目录里的文件名：艺术家 - 歌名（清洗 Windows 非法字符，冲突加序号） */
    private buildManualFileName(
        artist: string,
        title: string,
        extension: string,
        existing: Set<string>
    ): string {
        const rawBase = artist.trim() ? `${artist.trim()} - ${title}` : title;
        const sanitized = rawBase
            .replace(/[<>:"/\\|?*]/g, '_')
            .replace(/[\u0000-\u001f]/g, '')
            .replace(/\s+/g, ' ')
            .replace(/[. ]+$/, '')
            .trim()
            .slice(0, 120);
        const base = sanitized || 'lyrics';

        let fileName = `${base}${extension}`;
        let seq = 2;
        while (existing.has(fileName.toLowerCase())) {
            fileName = `${base} (${seq})${extension}`;
            seq += 1;
        }
        return fileName;
    }
}

/** 归一化匹配键：小写 + 去首尾空白 + 空白压缩，三段用 | 连接 */
function normalizeLyricsKey(title: string, artist: string, album: string): string {
    const normalize = (value: string): string =>
        String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    return `${normalize(title)}|${normalize(artist)}|${normalize(album)}`;
}

/** 拒绝越界片段（..）与 Windows 设备路径（\\?\ 或 \\.\） */
function hasIllegalPathSegment(rawPath: string): boolean {
    if (/^[\\/]{2}[.\\?][\\/]/.test(rawPath)) return true;
    return rawPath.split(/[\\/]+/).some((segment) => segment === '..');
}

/** 读取 manual 目录下的歌词索引（归一化键 → 文件名） */
async function readManualLyricsIndex(manualDir: string): Promise<Record<string, string>> {
    try {
        const text = await fs.promises.readFile(path.join(manualDir, MANUAL_INDEX_FILE), 'utf8');
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const index: Record<string, string> = {};
            for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
                if (typeof value === 'string') index[key] = value;
            }
            return index;
        }
    } catch {
        // 没有索引文件或内容损坏：按空索引处理
    }
    return {};
}

/** 原子写回 manual 目录下的歌词索引（先写临时文件再 rename，避免半截 JSON） */
async function writeManualLyricsIndex(manualDir: string, index: Record<string, string>): Promise<void> {
    await fs.promises.mkdir(manualDir, {recursive: true});
    const target = path.join(manualDir, MANUAL_INDEX_FILE);
    const temp = `${target}.tmp`;
    await fs.promises.writeFile(temp, JSON.stringify(index, null, 2), 'utf8');
    await fs.promises.rename(temp, target);
}
