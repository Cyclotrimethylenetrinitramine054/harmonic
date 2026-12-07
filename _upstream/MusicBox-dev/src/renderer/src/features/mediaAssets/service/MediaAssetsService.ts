import {coversGateway, lyricsGateway} from '@/infrastructure/electron';
import type {EmbeddedLyricsData} from '@api/types/electron';

export interface LocalCoverFileResult {
    success: boolean;
    filePath?: string;
    fileName?: string;
    error?: string;
}

export interface CoverImageDataResult {
    success: boolean;
    data?: number[];
    mimeType?: string;
    error?: string;
}

export interface LocalLyricsFileResult {
    success: boolean;
    filePath?: string;
    fileName?: string;
    error?: string;
}

export interface LocalLyricsContentResult {
    success: boolean;
    content?: string;
    error?: string;
}

export interface EmbeddedLyricsResult {
    success: boolean;
    lyrics?: EmbeddedLyricsData;
    source?: string;
    error?: string;
}

export class MediaAssetsService {
    async checkLocalCover(
        coverDir: string,
        title: string,
        artist: string,
        album: string,
        isAlbum = false
    ): Promise<LocalCoverFileResult> {
        return await coversGateway.checkLocalCover(coverDir, title, artist, album, isAlbum);
    }

    async saveCoverFile(
        coverDir: string,
        fileName: string,
        imageData: unknown,
        dataType: string
    ): Promise<LocalCoverFileResult> {
        return await coversGateway.saveCoverFile(coverDir, fileName, imageData, dataType);
    }

    async readCoverImage(filePath: string): Promise<CoverImageDataResult> {
        return await coversGateway.readCoverImage(filePath);
    }

    /** 艺术家头像搜索（只走用户自定义源） */
    async searchArtistImages(payload: {keyword: string; limit?: number; custom?: string[]}) {
        return await coversGateway.searchArtistImages(payload);
    }

    /** 关键词搜候选封面（手动选择用） */
    async searchOnlineCovers(payload: {title?: string; artist?: string; album?: string; limit?: number; sources?: {itunes?: boolean; custom?: string[]}}) {
        return await coversGateway.searchOnline(payload);
    }

    async saveManualCover(coverDir: string, fileName: string, imageUrl: string, indexKey?: string): Promise<LocalCoverFileResult> {
        return await coversGateway.saveManualCover({coverDir, fileName, imageUrl, indexKey});
    }

    /** 读取手动封面索引：{ 'artist|名字' | 'album|歌手::专辑' : 绝对路径 } */
    async getManualCoverIndex(coverDir: string): Promise<Record<string, string>> {
        const result = await coversGateway.getManualIndex({coverDir});
        return result?.success && result.index ? result.index : {};
    }

    async checkManualCover(coverDir: string, fileName: string): Promise<LocalCoverFileResult> {
        return await coversGateway.checkManualCover({coverDir, fileName});
    }

    async searchLocalLyrics(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string,
        extension: string
    ): Promise<LocalLyricsFileResult> {
        return await lyricsGateway.searchLocalFiles(lyricsDir, title, artist, album, extension);
    }

    async readLocalLyricsFile(filePath: string): Promise<LocalLyricsContentResult> {
        return await lyricsGateway.readLocalFile(filePath);
    }

    async saveLyricsToLocal(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string,
        content: string,
        format: string
    ): Promise<LocalLyricsFileResult> {
        return await lyricsGateway.saveToLocal(lyricsDir, title, artist, album, content, format);
    }

    /** 手动指定歌词：复制进 <lyricsDir>/manual/ 并登记 manual 索引 */
    async importLyricsFile(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string,
        sourcePath: string,
        format = ''
    ): Promise<LocalLyricsFileResult> {
        return await lyricsGateway.importFile(lyricsDir, title, artist, album, sourcePath, format);
    }

    /** 查询手动指定的歌词（manual 索引命中才返回） */
    async getManualLyrics(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string
    ): Promise<LocalLyricsFileResult> {
        return await lyricsGateway.getManualLyrics(lyricsDir, title, artist, album);
    }

    async getEmbeddedLyrics(filePath: string): Promise<EmbeddedLyricsResult> {
        return await lyricsGateway.getEmbedded(filePath);
    }
}

export const mediaAssetsService = new MediaAssetsService();




