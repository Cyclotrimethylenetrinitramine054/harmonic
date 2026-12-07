import {ElectronNamespaceAdapter} from './ElectronBridge';
import type {EmbeddedLyricsData} from '@api/types/electron';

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

class LyricsGateway extends ElectronNamespaceAdapter<'lyrics'> {
    constructor() {
        super('lyrics');
    }

    readLocalFile(filePath: string): Promise<LocalLyricsContentResult> {
        return this.call('readLocalFile', filePath);
    }

    searchLocalFiles(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string,
        extension: string
    ): Promise<LocalLyricsFileResult> {
        return this.call('searchLocalFiles', lyricsDir, title, artist, album, extension);
    }

    saveToLocal(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string,
        content: string,
        format: string
    ): Promise<LocalLyricsFileResult> {
        return this.call('saveToLocal', lyricsDir, title, artist, album, content, format);
    }

    /** 手动指定歌词：复制进 <lyricsDir>/manual/ 并登记 manual 索引 */
    importFile(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string,
        sourcePath: string,
        format = ''
    ): Promise<LocalLyricsFileResult> {
        return this.call('importFile', lyricsDir, title, artist, album, sourcePath, format);
    }

    /** 查询手动指定的歌词（manual 索引命中才返回） */
    getManualLyrics(
        lyricsDir: string,
        title: string,
        artist: string,
        album: string
    ): Promise<LocalLyricsFileResult> {
        return this.call('getManualLyrics', lyricsDir, title, artist, album);
    }

    getEmbedded(filePath: string): Promise<EmbeddedLyricsResult> {
        return this.call('getEmbedded', filePath);
    }
}

export const lyricsGateway = new LyricsGateway();
