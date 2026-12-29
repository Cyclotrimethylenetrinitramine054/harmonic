export type WasapiShareMode = 'exclusive' | 'shared';

export interface DesktopLyricsSettings {
    fontSize?: number;
    opacity?: number;
    alwaysOnTop?: boolean;
    clickThrough?: boolean;
    theme?: string;
    [key: string]: unknown;
}

export interface MusicBoxSettings {
    rememberPosition?: boolean;
    autoplay?: boolean;
    /** 添加新歌后自动分析（默认开启，可在设置页关闭） */
    autoAnalyzeNewTracks?: boolean;
    desktopLyrics?: boolean;
    desktopLyricsSettings?: DesktopLyricsSettings;
    networkDriveEnabled?: boolean;
    statistics?: boolean;
    recentPlay?: boolean;
    artistsPage?: boolean;
    albumsPage?: boolean;
    showTrackCovers?: boolean;
    /** 界面字体族名（本机已安装的字体）；留空 = 跟随系统 */
    uiFontFamily?: string;
    gaplessPlayback?: boolean;
    exclusiveMode?: boolean;
    wasapiShareMode?: WasapiShareMode;
    [key: string]: unknown;
}
