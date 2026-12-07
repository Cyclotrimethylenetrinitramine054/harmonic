import {cacheManager} from '@/shared/cache';
import {networkRequestClient} from '@/shared/network';
import type {LyricLine, LyricsFormat, LyricsResult, NetworkLyricsSearchResult} from '@api/types';
import {embeddedLyricsManager} from './EmbeddedLyricsManager';
import {localLyricsManager} from './LocalLyricsManager';
import {getLyricsSourceSettings} from './lyricsSourceStore';
import {ttmlParser} from './TTMLParser';

export interface LyricsTemplateValues {
    title: string;
    artist: string;
    album: string;
    index: number;
}

/**
 * 把自定义歌词源模板里的占位符替换成 URL 编码后的值。
 * `{t}` 歌名、`{a}` 艺术家、`{al}` 专辑、`{n}` 数量（歌词查询固定取 1，与封面源语义一致）。
 */
export function applyLyricsTemplate(template: string, values: LyricsTemplateValues): string {
    const encode = (value: string): string => encodeURIComponent(value.trim());
    return template
        .replace(/\{t\}/gi, encode(values.title))
        .replace(/\{a\}/gi, encode(values.artist))
        .replace(/\{al\}/gi, encode(values.album))
        .replace(/\{n\}/gi, encodeURIComponent('1'));
}

export class LyricsLookupService {
    private readonly lyricsRequestLock = new Set<string>();

    async getLyrics(
        title: string,
        artist: string,
        album = '',
        filePath: string | null = null
    ): Promise<LyricsResult> {
        const lyricsKey = `${title}_${artist}_${album || ''}`;

        if (this.lyricsRequestLock.has(lyricsKey)) {
            return {success: false, error: '歌词获取已在进行中'};
        }

        this.lyricsRequestLock.add(lyricsKey);
        console.log(`📝 Lyrics: 获取歌词: ${title} - ${artist}${filePath ? ` (${filePath})` : ''}`);

        try {
            // 用户手动指定的歌词优先级最高：既然是自己挑的文件，就不该被内嵌歌词盖掉
            const manualLyrics = await this.getManualLyrics(title, artist, album);
            if (manualLyrics) {
                return manualLyrics;
            }

            if (filePath) {
                const embeddedLyrics = await this.getEmbeddedLyrics(filePath);
                if (embeddedLyrics.success) {
                    return embeddedLyrics;
                }
            }

            const localLyrics = await this.getLocalLyrics(title, artist, album);
            if (localLyrics.success) {
                return localLyrics;
            }

            const sourceSettings = getLyricsSourceSettings();
            console.log(
                `🔧 Config: 歌词搜索源: 自定义=${sourceSettings.custom.length}个, TTML=${sourceSettings.ttml ? '开' : '关'}, LRC=${sourceSettings.lrc ? '开' : '关'}`
            );

            const customLyrics = await this.getNetworkCustomLyrics(title, artist, album, sourceSettings.custom);
            if (customLyrics.success && customLyrics.content) {
                await this.saveLyricsToLocal(title, artist, album, customLyrics.content, customLyrics.format ?? 'lrc');
                return customLyrics;
            }

            if (sourceSettings.ttml) {
                const ttmlLyrics = await this.getNetworkTTMLLyrics(title, artist, album);
                if (ttmlLyrics.success && ttmlLyrics.content) {
                    await this.saveLyricsToLocal(title, artist, album, ttmlLyrics.content, 'ttml');
                    return ttmlLyrics;
                }
            } else {
                console.log('🔧 Config: 已关闭 TTML 源，跳过');
            }

            if (sourceSettings.lrc) {
                const lrcLyrics = await this.getNetworkLRCLyrics(title, artist, album);
                if (lrcLyrics.success && lrcLyrics.content) {
                    await this.saveLyricsToLocal(title, artist, album, lrcLyrics.content, 'lrc');
                    return lrcLyrics;
                }
            } else {
                console.log('🔧 Config: 已关闭 LRC 源，跳过');
            }

            return {success: false, error: '未找到歌词'};
        } catch (error) {
            this.logError(`歌词获取失败: ${title}`, error);
            return {
                success: false,
                error: this.getErrorMessage(error),
                source: 'error'
            };
        } finally {
            this.lyricsRequestLock.delete(lyricsKey);
        }
    }

    /**
     * 查询用户手动指定的歌词（<歌词目录>/manual/ 下的索引）。
     * 命中时优先于内嵌歌词返回；未命中/读取失败返回 null，继续原有查找流程。
     */
    private async getManualLyrics(title: string, artist: string, album: string): Promise<LyricsResult | null> {
        try {
            const manual = await localLyricsManager.getManualLyrics(title, artist, album);
            if (!manual || !manual.success || !manual.content) {
                return null;
            }

            console.log(`✅ Success: 命中手动指定的歌词文件 ${manual.fileName || ''}`);
            if (manual.format === 'ttml') {
                return {
                    success: true,
                    content: manual.content,
                    format: 'ttml',
                    source: 'local',
                    filePath: manual.filePath,
                    fileName: manual.fileName
                };
            }

            return {
                success: true,
                lrc: manual.content,
                format: 'lrc',
                source: 'local',
                filePath: manual.filePath,
                fileName: manual.fileName
            };
        } catch (error) {
            console.warn('⚠️ LyricsLookupService: 手动歌词查询失败，继续默认流程:', error);
            return null;
        }
    }

    async getEmbeddedLyrics(filePath: string): Promise<LyricsResult> {
        try {
            const embeddedResult: LyricsResult = await embeddedLyricsManager.getEmbeddedLyrics(filePath) as LyricsResult;
            if (embeddedResult.success) {
                return embeddedResult;
            }

            return {success: false};
        } catch (error) {
            return {
                success: false,
                error: this.getErrorMessage(error)
            };
        }
    }

    async getLocalLyrics(title: string, artist: string, album = ''): Promise<LyricsResult> {
        try {
            const localResult: LyricsResult = await localLyricsManager.getLyrics(title, artist, album);
            if (!localResult.success) {
                return {success: false};
            }

            if (localResult.format === 'ttml') {
                return {
                    success: true,
                    content: localResult.content,
                    format: 'ttml',
                    source: 'local',
                    filePath: localResult.filePath,
                    fileName: localResult.fileName
                };
            }

            return {
                success: true,
                lrc: localResult.content,
                format: 'lrc',
                source: 'local',
                filePath: localResult.filePath,
                fileName: localResult.fileName
            };
        } catch (error) {
            return {
                success: false,
                error: this.getErrorMessage(error)
            };
        }
    }

    async searchTTMLLyrics(title: string): Promise<NetworkLyricsSearchResult[]> {
        try {
            const response = await fetch('https://amlldb.bikonoo.com/api/search-lyrics', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    query: title.trim(),
                    type: 'all'
                })
            });

            if (!response.ok) {
                throw new Error(`TTML搜索请求失败: ${response.status}`);
            }

            const results = await response.json();
            return Array.isArray(results) ? results : [];
        } catch (error) {
            console.error(`🚫 Network: TTML歌词搜索失败: ${this.getErrorMessage(error)}`);
            return [];
        }
    }

    matchBestLyrics(
        results: NetworkLyricsSearchResult[],
        title: string,
        artist: string,
        album = ''
    ): NetworkLyricsSearchResult | null {
        if (!results || results.length === 0) {
            return null;
        }

        const normalize = (value: string | undefined | null): string =>
            value ? value.toLowerCase().trim().replace(/\s+/g, '') : '';

        const normalizedTitle = normalize(title);
        const normalizedArtist = normalize(artist);
        const normalizedAlbum = normalize(album);

        const titleMatchedResults = results.filter(result => {
            const resultTitles = (result as any).titles || [result.title];
            return resultTitles.some((candidateTitle: string) => normalize(candidateTitle) === normalizedTitle);
        });

        if (titleMatchedResults.length === 0) {
            console.log(`🔌 API: [LyricsLookupService] 未找到歌名完全匹配的TTML歌词 (搜索词="${title}")`);
            console.log(`🔌 API: [LyricsLookupService] 搜索到${results.length}条结果，但没有一条歌名完全匹配`);
            return null;
        }

        console.log(`🔌 API: [LyricsLookupService] 找到${titleMatchedResults.length}条歌名匹配的结果 (共${results.length}条)`);

        const scoreResult = (result: NetworkLyricsSearchResult): number => {
            let score = 100;

            if (artist) {
                const resultArtists = (result as any).artists || [result.artist];
                const artistMatch = resultArtists.some((candidateArtist: string) =>
                    normalize(candidateArtist) === normalizedArtist
                );
                if (artistMatch) {
                    score += 50;
                } else {
                    const partialMatch = resultArtists.some(
                        (candidateArtist: string) =>
                            normalize(candidateArtist).includes(normalizedArtist) ||
                            normalizedArtist.includes(normalize(candidateArtist))
                    );
                    if (partialMatch) score += 25;
                }
            }

            if (album) {
                const resultAlbums = (result as any).albums || [(result as any).album];
                const albumMatch = resultAlbums.some((candidateAlbum: string) =>
                    normalize(candidateAlbum) === normalizedAlbum
                );
                if (albumMatch) {
                    score += 30;
                } else {
                    const partialMatch = resultAlbums.some(
                        (candidateAlbum: string) =>
                            normalize(candidateAlbum).includes(normalizedAlbum) ||
                            normalizedAlbum.includes(normalize(candidateAlbum))
                    );
                    if (partialMatch) score += 15;
                }
            }

            return score;
        };

        const scoredResults = titleMatchedResults
            .map(result => ({
                result,
                score: scoreResult(result)
            }))
            .sort((a, b) => b.score - a.score);

        console.log('📝 Lyrics: TTML匹配结果 (前3名):');
        scoredResults.slice(0, 3).forEach((item, index) => {
            console.log(`📝 Lyrics:   ${index + 1}. [分数=${item.score}] ${item.result.title} - ${item.result.artist}`);
        });

        const bestResult = scoredResults[0].result;
        console.log(`✅ Success: 选择最佳匹配: ${bestResult.title} - ${bestResult.artist} (分数=${scoredResults[0].score})`);
        return bestResult;
    }

    async downloadTTMLLyrics(platform: string, file: string): Promise<string> {
        try {
            const url = `https://amlldb.bikonoo.com/${platform}/${file}`;
            console.log(`🌐 Network: 下载TTML歌词: ${url}`);

            const response = await fetch(url);
            if (!response.ok) {
                throw new Error(`下载失败: ${response.status}`);
            }

            const content = await response.text();
            if (!content || content.trim() === '') {
                throw new Error('歌词内容为空');
            }

            return content;
        } catch (error) {
            this.logError('TTML歌词下载失败', error);
            throw error;
        }
    }

    async getNetworkTTMLLyrics(title: string, artist: string, album = ''): Promise<LyricsResult> {
        try {
            console.log(`🌐 Network: 尝试网络获取TTML歌词: ${title} - ${artist}`);

            const searchResults = await this.searchTTMLLyrics(title);
            if (searchResults.length === 0) {
                console.warn('⚠️ LyricsLookupService: TTML搜索无结果');
                return {success: false, error: 'TTML搜索无结果'};
            }

            const bestMatch = this.matchBestLyrics(searchResults, title, artist, album);
            if (!bestMatch) {
                console.warn('⚠️ LyricsLookupService: 未找到匹配的TTML歌词');
                return {success: false, error: '未找到匹配的TTML歌词'};
            }

            const content = await this.downloadTTMLLyrics(
                (bestMatch as any).platform,
                (bestMatch as any).file
            );

            console.log(`✅ Success: 成功获取TTML歌词 (来源: ${(bestMatch as any).platform})`);
            const metadata = {
                title: bestMatch.title,
                artist: bestMatch.artist,
                album: (bestMatch as any).album?.[0] || (bestMatch as any).albums?.[0],
                platform: (bestMatch as any).platform
            };

            return {
                success: true,
                content: content.trim(),
                format: 'ttml',
                source: 'network-ttml',
                data: metadata,
                metadata
            };
        } catch (error) {
            this.logError('网络TTML歌词获取失败', error);
            return {
                success: false,
                error: this.getErrorMessage(error)
            };
        }
    }

    /**
     * 按用户配置的模板逐个请求自定义歌词源，返回第一个能解析出歌词行的结果。
     * 模板为空时不发任何请求，直接返回失败。
     */
    async getNetworkCustomLyrics(
        title: string,
        artist: string,
        album = '',
        templates: string[] = getLyricsSourceSettings().custom
    ): Promise<LyricsResult> {
        const candidates = templates
            .map(template => template.trim())
            .filter(template => template.length > 0);

        if (candidates.length === 0) {
            return {success: false, error: '未配置自定义歌词源'};
        }

        console.log(`🌐 Network: 尝试自定义歌词源 (共${candidates.length}个): ${title} - ${artist}`);

        for (let index = 0; index < candidates.length; index++) {
            const template = candidates[index];
            const url = applyLyricsTemplate(template, {title, artist, album, index: index + 1});

            try {
                console.log(`🌐 Network: 自定义歌词源 #${index + 1}: ${url}`);
                const response = await networkRequestClient.fetchWithRetry(url, {
                    timeout: 8000,
                    maxRetries: 1
                });
                const lyricsText = await this.readCustomSourceContent(response);

                if (!lyricsText) {
                    console.warn(`⚠️ LyricsLookupService: 自定义歌词源 #${index + 1} 没有可用歌词内容`);
                    continue;
                }

                const format: LyricsFormat = ttmlParser.isValidTTML(lyricsText) ? 'ttml' : 'lrc';
                if (this.parse(lyricsText, format).length === 0) {
                    console.warn(`⚠️ LyricsLookupService: 自定义歌词源 #${index + 1} 返回的内容不是 LRC/TTML`);
                    continue;
                }

                console.log(`✅ Success: 自定义歌词源 #${index + 1} 命中`);
                return {
                    success: true,
                    content: lyricsText,
                    format,
                    // LyricsSource 类型只有内置来源，自定义源按解析格式归入网络来源
                    source: format === 'ttml' ? 'network-ttml' : 'network-lrc',
                    data: {template, url}
                };
            } catch (error) {
                this.logError(`自定义歌词源 #${index + 1} 请求失败`, error);
            }
        }

        return {success: false, error: '自定义歌词源未找到歌词'};
    }

    async getNetworkLRCLyrics(title: string, artist: string, album = ''): Promise<LyricsResult> {
        try {
            console.log(`🌐 Network: 尝试网络获取LRC歌词: ${title}`);
            const params = new URLSearchParams();
            // 默认 LRC 源按歌名搜索命中率最高；同时带上艺术家常常直接搜不到，所以只在没有歌名时才用艺术家
            if (title) params.append('title', title);
            if (!title && artist) params.append('artist', artist);
            if (album) params.append('album', album);

            const url = `https://api.lrc.cx/lyrics?${params.toString()}`;
            const response = await networkRequestClient.fetchWithRetry(url);
            const lrcText = await response.text();

            if (!lrcText || lrcText.trim() === '') {
                console.warn('⚠️ LyricsLookupService: LRC歌词内容为空');
                return {success: false, error: 'LRC歌词内容为空'};
            }

            console.log('✅ Success: 成功获取LRC歌词');
            return {
                success: true,
                content: lrcText.trim(),
                format: 'lrc',
                source: 'network-lrc'
            };
        } catch (error) {
            this.logError('网络LRC歌词获取失败', error);
            return {
                success: false,
                error: this.getErrorMessage(error)
            };
        }
    }

    cacheLyrics(title: string, artist: string, album: string, lyricsData: Record<string, unknown>): void {
        cacheManager.setLyricsCache(title, artist, album, lyricsData);
    }

    parseLRC(lrcText: string): LyricLine[] {
        try {
            const lines = lrcText.split('\n');
            const lyrics: LyricLine[] = [];
            const timeRegex = /\[(\d{2}):(\d{2})\.(\d{2,3})]/g;

            for (const line of lines) {
                const matches = [...line.matchAll(timeRegex)];
                if (matches.length === 0) {
                    continue;
                }

                const content = line.replace(timeRegex, '').trim();
                if (!content) {
                    continue;
                }

                for (const match of matches) {
                    const minutes = parseInt(match[1]);
                    const seconds = parseInt(match[2]);
                    const milliseconds = parseInt(match[3].padEnd(3, '0'));
                    const time = minutes * 60 + seconds + milliseconds / 1000;

                    lyrics.push({
                        time,
                        content,
                        type: 'line'
                    });
                }
            }

            lyrics.sort((a, b) => a.time - b.time);
            console.log(`✅ Success: LRC解析成功，共 ${lyrics.length} 行歌词`);
            return lyrics;
        } catch (error) {
            this.logError('LRC解析失败', error);
            return [];
        }
    }

    parseTTML(ttmlText: string): LyricLine[] {
        return ttmlParser.parse(ttmlText);
    }

    parse(lyricsText: string, format: LyricsFormat | null = null): LyricLine[] {
        if (!lyricsText) return [];

        if (format === 'ttml' || (!format && ttmlParser.isValidTTML(lyricsText))) {
            return this.parseTTML(lyricsText);
        }

        return this.parseLRC(lyricsText);
    }

    /**
     * 读取自定义源的响应：JSON 就从中抽歌词字符串，否则当纯文本。
     * 返回 null 表示这个源没有可用内容。
     */
    private async readCustomSourceContent(response: Response): Promise<string | null> {
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        const raw = await response.text();
        const text = raw.trim();

        if (!text) {
            return null;
        }

        // Content-Type 不可靠时按首字符兜底；LRC 以 [ 开头会走 JSON.parse 失败再退回纯文本
        const looksLikeJson = contentType.includes('json') || text.startsWith('{') || text.startsWith('[');
        if (!looksLikeJson) {
            return text;
        }

        try {
            const payload = JSON.parse(text) as unknown;
            return this.extractLyricsFromJson(payload);
        } catch {
            return text;
        }
    }

    /** 递归找 lrc / lyrics / lyric / content 字段（先按字段名优先，再按内容像不像歌词兜底） */
    private extractLyricsFromJson(payload: unknown): string | null {
        const candidates = this.collectJsonStrings(payload, 0, []);
        for (const candidate of candidates) {
            if (this.isLikelyLyrics(candidate)) {
                return candidate;
            }
        }

        return null;
    }

    /**
     * 收集 JSON 里的字符串值。对象里优先走 lrc / lyrics / lyric / content 这些键，
     * 保证 `{data: {lrc: "..."}, other: "..."}` 这种结构先看到 lrc。
     */
    private collectJsonStrings(node: unknown, depth: number, output: string[]): string[] {
        if (depth > 6 || node === null || node === undefined) {
            return output;
        }

        if (typeof node === 'string') {
            const trimmed = node.trim();
            if (trimmed) output.push(trimmed);
            return output;
        }

        if (typeof node !== 'object') {
            return output;
        }

        if (Array.isArray(node)) {
            for (const item of node) {
                this.collectJsonStrings(item, depth + 1, output);
            }
            return output;
        }

        const record = node as Record<string, unknown>;
        const keys = Object.keys(record);
        const preferredKeys = keys.filter(key => ['lrc', 'lyrics', 'lyric', 'content'].includes(key.toLowerCase()));
        const otherKeys = keys.filter(key => !preferredKeys.includes(key));

        for (const key of [...preferredKeys, ...otherKeys]) {
            this.collectJsonStrings(record[key], depth + 1, output);
        }

        return output;
    }

    /** 粗判一段字符串是不是带时间轴的歌词（LRC 的 [mm:ss.xx] 或 TTML） */
    private isLikelyLyrics(value: string): boolean {
        const text = value.trim();
        if (!text) return false;
        if (ttmlParser.isValidTTML(text)) return true;
        return /\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?]/.test(text);
    }

    private async saveLyricsToLocal(
        title: string,
        artist: string,
        album: string,
        content: string,
        format: LyricsFormat
    ): Promise<void> {
        try {
            const result: any = await localLyricsManager.saveLyrics(title, artist, album, content, format);
            if (result.success) {
                console.log(`💾 Cache: 歌词已缓存到本地: ${result.fileName}`);
            } else {
                console.warn(`⚠️ LyricsLookupService: 歌词缓存到本地失败: ${result.error}`);
            }
        } catch (error) {
            this.logError('保存歌词到本地时出错', error);
        }
    }

    private logError(message: string, error: unknown): void {
        console.error(`❌ LyricsLookupService: ${message}`, error);
    }

    private getErrorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}

export const lyricsLookupService = new LyricsLookupService();
