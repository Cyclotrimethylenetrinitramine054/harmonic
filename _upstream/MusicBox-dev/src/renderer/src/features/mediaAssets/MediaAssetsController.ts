import {mediaAssetsService} from './service/MediaAssetsService';
import type {
    EmbeddedLyricsResult,
    LocalCoverFileResult,
    LocalLyricsContentResult,
    LocalLyricsFileResult
} from './service/MediaAssetsService';

class MediaAssetsController {
    async checkLocalCover(
        coverDir: string,
        title: string,
        artist: string,
        album: string,
        isAlbum = false
    ): Promise<LocalCoverFileResult> {
        return await mediaAssetsService.checkLocalCover(coverDir, title, artist, album, isAlbum);
    }

    async saveCoverFile(
        coverDir: string,
        fileName: string,
        imageData: unknown,
        dataType: string
    ): Promise<LocalCoverFileResult> {
        return await mediaAssetsService.saveCoverFile(coverDir, fileName, imageData, dataType);
    }

    async searchLocalLyrics(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string,
        extension: string
    ): Promise<LocalLyricsFileResult> {
        return await mediaAssetsService.searchLocalLyrics(lyricsDir, title, artist, album, extension);
    }

    async readLocalLyricsFile(filePath: string): Promise<LocalLyricsContentResult> {
        return await mediaAssetsService.readLocalLyricsFile(filePath);
    }

    async saveLyricsToLocal(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string,
        content: string,
        format: string
    ): Promise<LocalLyricsFileResult> {
        return await mediaAssetsService.saveLyricsToLocal(lyricsDir, title, artist, album, content, format);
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
        return await mediaAssetsService.importLyricsFile(lyricsDir, title, artist, album, sourcePath, format);
    }

    /** 查询手动指定的歌词（manual 索引命中才返回） */
    async getManualLyrics(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string
    ): Promise<LocalLyricsFileResult> {
        return await mediaAssetsService.getManualLyrics(lyricsDir, title, artist, album);
    }

    async getEmbeddedLyrics(filePath: string): Promise<EmbeddedLyricsResult> {
        return await mediaAssetsService.getEmbeddedLyrics(filePath);
    }
}

export const mediaAssetsController = new MediaAssetsController();
export {MediaAssetsController};
