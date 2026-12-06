import {ElectronNamespaceAdapter} from './ElectronBridge';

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

class CoversGateway extends ElectronNamespaceAdapter<'covers'> {
    constructor() {
        super('covers');
    }

    checkLocalCover(
        coverDir: string,
        title: string,
        artist: string,
        album: string,
        isAlbum = false
    ): Promise<LocalCoverFileResult> {
        return this.call('checkLocalCover', coverDir, title, artist, album, isAlbum);
    }

    saveCoverFile(
        coverDir: string,
        fileName: string,
        imageData: unknown,
        dataType: string
    ): Promise<LocalCoverFileResult> {
        return this.call('saveCoverFile', coverDir, fileName, imageData, dataType);
    }

    readCoverImage(filePath: string): Promise<CoverImageDataResult> {
        return this.call('readCoverImage', filePath);
    }

    /** 关键词搜候选封面（iTunes + 自定义源），返回多张供用户挑选 */
    searchOnline(payload: {title?: string; artist?: string; album?: string; limit?: number; sources?: {itunes?: boolean; custom?: string[]}}): Promise<{
        success: boolean;
        candidates?: Array<{
            source: string;
            imageUrl: string;
            thumbnailUrl: string;
            title: string;
            artist: string;
            album: string;
        }>;
        sources?: string[];
        error?: string;
    }> {
        return this.call('searchOnline', payload);
    }

    searchArtistImages(payload: {keyword: string; limit?: number; custom?: string[]}): Promise<{
        success: boolean;
        candidates?: Array<{source: string; imageUrl: string; thumbnailUrl: string; title: string; artist: string; album: string}>;
        sources?: string[];
        error?: string;
    }> {
        return this.call('searchArtistImages', payload);
    }

    saveManualCover(payload: {coverDir: string; fileName: string; imageUrl: string; indexKey?: string}): Promise<LocalCoverFileResult> {
        return this.call('saveManualCover', payload);
    }

    getManualIndex(payload: {coverDir: string}): Promise<{success: boolean; index?: Record<string, string>; error?: string}> {
        return this.call('getManualIndex', payload.coverDir);
    }

    checkManualCover(payload: {coverDir: string; fileName: string}): Promise<LocalCoverFileResult> {
        return this.call('checkManualCover', payload);
    }
}

export const coversGateway = new CoversGateway();



