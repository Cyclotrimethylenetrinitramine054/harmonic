import {networkRequestClient} from '@/shared/network';
import {urlValidator} from '@utils/URLValidator';
import type {CoverResult, ImageFormat} from '@api/types';
import {embeddedCoverManager} from './EmbeddedCoverManager';
import {localCoverManager} from './LocalCoverManager';
import {mediaAssetsService} from './MediaAssetsService';

export class CoverLookupService {
    private readonly transientObjectUrls = new Set<string>();

    async getCover(
        title: string,
        artist: string,
        album = '',
        filePath: string | null = null,
        forceRefresh = false
    ): Promise<CoverResult> {
        try {
            if (forceRefresh) {
                if (filePath) {
                    embeddedCoverManager.clearCacheForFile(filePath);
                }
                localCoverManager.clearCacheForTrack(title, artist, album);
            }

            if (filePath) {
                // 用户手动指定过的封面优先级最高：内嵌标签本身也常常是错的
                const manualCover = await this.getManualCover(title, artist, album);
                if (manualCover.success) {
                    return manualCover;
                }
            }

            // 其次是「手动指定的专辑封面」（键 album|歌曲艺术家::歌曲专辑）。
            // 曲库列表/播放队列按单曲解析封面，不带上这一层就会和专辑页显示不一致。
            const manualAlbumCover = await this.getManualAlbumCover(artist, album);
            if (manualAlbumCover.success) {
                return manualAlbumCover;
            }

            if (filePath) {
                const embeddedCover = await this.getEmbeddedCover(filePath);
                if (embeddedCover.success) {
                    return embeddedCover;
                }
            }

            const localCover = await this.getLocalCover(title, artist, album);
            if (localCover.success) {
                return localCover;
            }

            const networkCover = await this.getNetworkCover(title, artist, album);
            if (networkCover.success) {
                const cachedCover = await this.saveCoverToLocalCache(title, artist, album, networkCover.imageData);
                if (cachedCover) {
                    this.releaseTransientObjectUrl(networkCover.imageUrl);
                    return cachedCover;
                }
                return networkCover;
            }

            return {success: false, error: '未找到封面'};
        } catch (error) {
            this.logError(`封面获取失败: ${title}`, error);
            return {
                success: false,
                error: this.getErrorMessage(error)
            };
        }
    }

    async getEmbeddedCover(filePath: string): Promise<CoverResult> {
        try {
            const embeddedResult: any = await embeddedCoverManager.getEmbeddedCover(filePath);
            if (embeddedResult.success && embeddedResult.url) {
                if (embeddedResult.url.startsWith('blob:')) {
                    return this.createEmbeddedCoverResult(embeddedResult);
                }

                const isValidUrl = urlValidator
                    ? await urlValidator.isValidUrl(embeddedResult.url)
                    : true;
                if (isValidUrl) {
                    return this.createEmbeddedCoverResult(embeddedResult);
                }
            }

            return {success: false};
        } catch (error) {
            return {
                success: false,
                error: this.getErrorMessage(error)
            };
        }
    }

    /** 用户手动指定过的封面（存于 <封面缓存目录>/manual/） */
    async getManualCover(title: string, artist: string, album = ''): Promise<CoverResult> {
        try {
            const manual = await localCoverManager.checkManualCover(title, artist, album);
            if (manual.success && manual.filePath) {
                return {
                    success: true,
                    // 统一转成 blob URL：<img> 直接吃 file:// 在部分环境会失败，
                    // 而曲库列表是直接 set src 的，不做转换就会出现「换了但没显示」
                    imageUrl: await this.convertLocalCoverToBlobUrl(manual.filePath),
                    type: 'local-file',
                    source: 'manual',
                    filePath: manual.filePath
                };
            }
            return {success: false};
        } catch (error) {
            return {success: false, error: this.getErrorMessage(error)};
        }
    }

    /**
     * 用户手动指定的「专辑封面」（manual/index.json 里的 album|歌手::专辑）。
     * 供曲库列表、播放队列等「按单曲解析封面」的场景复用专辑页那张图；
     * 艺术家头像（artist|）不在这个键空间里，不会被当成曲目封面。
     */
    async getManualAlbumCover(artist: string, album = ''): Promise<CoverResult> {
        try {
            if (!artist || !album) {
                return {success: false};
            }
            const manual = await localCoverManager.checkManualAlbumCover(artist, album);
            if (manual.success && manual.url) {
                return {
                    success: true,
                    imageUrl: manual.url,
                    type: 'local-file',
                    source: 'manual',
                    filePath: manual.filePath
                };
            }
            return {success: false, error: manual.error};
        } catch (error) {
            // 索引缺失/损坏、文件不存在：静默回落
            return {success: false, error: this.getErrorMessage(error)};
        }
    }

    /** 本地封面文件 → blob URL；失败时退回 file:// */
    private async convertLocalCoverToBlobUrl(filePath: string): Promise<string> {
        try {
            const result = await mediaAssetsService.readCoverImage(filePath);
            if (result.success && result.data?.length) {
                const blob = new Blob([new Uint8Array(result.data)], {type: result.mimeType || 'image/jpeg'});
                return URL.createObjectURL(blob);
            }
        } catch (error) {
            console.warn('⚠️ 手动封面转 blob 失败:', error);
        }
        return `file://${filePath}`;
    }

    async getLocalCover(title: string, artist: string, album = ''): Promise<CoverResult> {        const localCoverResult: any = await localCoverManager.checkLocalCover(title, artist, album);
        if (localCoverResult.success) {
            return {
                success: true,
                imageUrl: `file://${localCoverResult.filePath}`,
                type: 'local-file',
                source: 'local-cache',
                filePath: localCoverResult.filePath
            };
        }

        return {success: false, error: '获取本地缓存封面失败'};
    }

    async getNetworkCover(title: string, artist: string, album = ''): Promise<CoverResult> {
        try {
            const params = new URLSearchParams();
            if (title) params.append('title', title);
            // 有标题时不拼艺术家：作者名经常把搜索结果带偏（翻唱、合辑、多版本、同名不同曲），

            // 实测命中率反而更低。艺术家只作为「没有标题」时的兜底（如歌手头像场景）。

            if (!title && artist) params.append('artist', artist);
            if (album) params.append('album', album);

            const url = `https://api.lrc.cx/cover?${params.toString()}`;
            const response = await networkRequestClient.fetchWithRetry(url);
            const contentType = response.headers.get('content-type');

            if (contentType && contentType.startsWith('image/')) {
                const blob = await response.blob();
                return {
                    success: true,
                    imageUrl: this.createTransientObjectUrl(blob),
                    type: 'blob',
                    source: 'api',
                    imageData: blob
                };
            }

            if (response.redirected) {
                return {
                    success: true,
                    imageUrl: response.url,
                    type: 'url',
                    source: 'api',
                    imageData: response.url
                };
            }

            const text = await response.text();
            if (text.startsWith('http')) {
                const imageUrl = text.trim();
                return {
                    success: true,
                    imageUrl,
                    type: 'url',
                    source: 'api',
                    imageData: imageUrl
                };
            }

            throw new Error('无效的封面响应格式');
        } catch (error) {
            this.logError('网络封面获取失败', error);
            return {
                success: false,
                error: this.getErrorMessage(error)
            };
        }
    }

    clearCacheForFile(filePath: string): void {
        embeddedCoverManager.clearCacheForFile(filePath);
    }

    clearCacheForTrack(title: string, artist: string, album = ''): void {
        localCoverManager.clearCacheForTrack(title, artist, album);
    }

    clearAllCache(): void {
        if (typeof (embeddedCoverManager as any).clearAllCache === 'function') {
            (embeddedCoverManager as any).clearAllCache();
        }
        if (typeof (localCoverManager as any).clearAllCache === 'function') {
            (localCoverManager as any).clearAllCache();
        }
        localCoverManager.invalidateManualCoverCache();
        this.clearTransientObjectUrls();
        console.log('✅ Success: 已清除所有封面缓存');
    }

    destroy(): void {
        this.clearAllCache();
    }

    private createEmbeddedCoverResult(embeddedResult: any): CoverResult {
        return {
            success: true,
            imageUrl: embeddedResult.url,
            type: 'embedded',
            source: 'embedded-cover',
            format: embeddedResult.format,
            size: embeddedResult.size,
            mimeType: embeddedResult.mimeType
        };
    }

    private async saveCoverToLocalCache(
        title: string,
        artist: string,
        album: string,
        imageData: CoverResult['imageData']
    ): Promise<CoverResult | null> {
        try {
            if (!imageData) {
                return null;
            }

            if (!localCoverManager.getCoverDirectory()) {
                console.warn('⚠️ CoverLookupService: 未设置封面缓存目录，跳过本地缓存保存');
                return null;
            }

            const imageFormat = this.detectImageFormat(imageData);
            const saveResult = await localCoverManager.saveCoverToCache(title, artist, album, imageData, imageFormat);
            if (!saveResult.success || !saveResult.filePath) {
                return null;
            }

            console.log(`💾 Cache: 封面已保存到本地缓存: ${title} - ${artist}`);
            return {
                success: true,
                imageUrl: `file://${saveResult.filePath}`,
                type: 'local-file',
                source: 'local-cache',
                filePath: saveResult.filePath
            };
        } catch (error) {
            this.logError('保存封面到本地缓存时发生错误', error);
            return null;
        }
    }

    private detectImageFormat(imageData: CoverResult['imageData']): ImageFormat {
        let imageFormat: ImageFormat = 'jpg';
        if (imageData instanceof Blob) {
            console.log(`🖼️ Cover: Blob MIME类型 - ${imageData.type}`);
            if (imageData.type.includes('png')) imageFormat = 'png';
            else if (imageData.type.includes('webp')) imageFormat = 'webp';
            else if (imageData.type.includes('gif')) imageFormat = 'gif';
            else if (imageData.type.includes('jpeg') || imageData.type.includes('jpg')) {
                imageFormat = 'jpg';
            }
        } else if (typeof imageData === 'string') {
            if (imageData.includes('.png') || imageData.includes('png')) imageFormat = 'png';
            else if (imageData.includes('.webp') || imageData.includes('webp')) imageFormat = 'webp';
            else if (imageData.includes('.gif') || imageData.includes('gif')) imageFormat = 'gif';
        }

        return imageFormat;
    }

    private createTransientObjectUrl(blob: Blob): string {
        const objectUrl = URL.createObjectURL(blob);
        this.transientObjectUrls.add(objectUrl);
        return objectUrl;
    }

    private releaseTransientObjectUrl(url: string | null | undefined): void {
        if (!url || !this.transientObjectUrls.has(url)) {
            return;
        }

        URL.revokeObjectURL(url);
        this.transientObjectUrls.delete(url);
    }

    private clearTransientObjectUrls(): void {
        this.transientObjectUrls.forEach((url) => {
            try {
                URL.revokeObjectURL(url);
            } catch (error) {
                console.warn('⚠️ CoverLookupService: 释放临时封面URL失败:', error);
            }
        });
        this.transientObjectUrls.clear();
    }

    private logError(message: string, error: unknown): void {
        console.error(`❌ CoverLookupService: ${message}`, error);
    }

    private getErrorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}

export const coverLookupService = new CoverLookupService();
