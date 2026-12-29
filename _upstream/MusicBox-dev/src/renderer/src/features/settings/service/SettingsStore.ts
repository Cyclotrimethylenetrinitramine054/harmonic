import {cacheManager} from "@/shared/cache";
import type {MusicBoxSettings} from "@api/types/settings";
import {
    DEFAULT_AUTOPLAY,
    DEFAULT_AUTO_ANALYZE_NEW_TRACKS,
    DEFAULT_REMEMBER_POSITION
} from "@/features/settings/settingDefaults";

export type SettingValue = string | number | boolean | object | null | undefined;

export interface SettingsInitialValues {
    language: string;
    autoplay: boolean;
    autoAnalyzeNewTracks: boolean;
    rememberPosition: boolean;
    desktopLyrics: boolean;
    statistics: boolean;
    recentPlay: boolean;
    artistsPage: boolean;
    albumsPage: boolean;
    showTrackCovers: boolean;
    gaplessPlayback: boolean;
    systemTray: boolean;
    trayCloseBehavior: string;
    trayStartMinimized: boolean;
    networkDriveEnabled: boolean;
    lyricsDirectory: string;
}

export interface SettingsSyncEvents {
    desktopLyricsEnabled: boolean;
    statisticsEnabled: boolean;
    recentPlayEnabled: boolean;
    artistsPageEnabled: boolean;
    albumsPageEnabled: boolean;
    gaplessPlaybackEnabled: boolean;
    networkDriveEnabled: boolean;
}

class SettingsStore {
    private readonly cacheKey = 'musicbox-settings';

    load(): MusicBoxSettings {
        return cacheManager.getLocalCache<MusicBoxSettings>(this.cacheKey) || {};
    }

    save(settings: MusicBoxSettings): void {
        cacheManager.setLocalCache(this.cacheKey, settings);
    }

    update(settings: MusicBoxSettings, key: string, value: SettingValue): MusicBoxSettings {
        const nextSettings = {
            ...settings,
            [key]: value
        };
        this.save(nextSettings);
        return nextSettings;
    }

    get<T = unknown>(settings: MusicBoxSettings, key: string, defaultValue: T | null = null): T | null {
        return (settings[key] !== undefined ? settings[key] : defaultValue) as T | null;
    }

    getInitialValues(settings: MusicBoxSettings): SettingsInitialValues {
        return {
            language: this.getString(settings, 'language', 'zh-CN'),
            // 默认开启：打开应用就接着上次的队列继续放；未显式设置时按默认值判断
            autoplay: this.getBoolean(settings, 'autoplay', DEFAULT_AUTOPLAY),
            autoAnalyzeNewTracks: this.getBoolean(settings, 'autoAnalyzeNewTracks', DEFAULT_AUTO_ANALYZE_NEW_TRACKS),
            rememberPosition: this.getBoolean(settings, 'rememberPosition', DEFAULT_REMEMBER_POSITION),
            desktopLyrics: this.getBoolean(settings, 'desktopLyrics', true),
            statistics: this.getBoolean(settings, 'statistics', true),
            recentPlay: this.getBoolean(settings, 'recentPlay', true),
            artistsPage: this.getBoolean(settings, 'artistsPage', true),
            albumsPage: this.getBoolean(settings, 'albumsPage', true),
            showTrackCovers: this.getBoolean(settings, 'showTrackCovers', true),
            gaplessPlayback: this.getBoolean(settings, 'gaplessPlayback', false),
            systemTray: this.getBoolean(settings, 'systemTray', true),
            trayCloseBehavior: this.getString(settings, 'trayCloseBehavior', 'exit'),
            trayStartMinimized: this.getBoolean(settings, 'trayStartMinimized', false),
            networkDriveEnabled: this.getBoolean(settings, 'networkDriveEnabled', false),
            lyricsDirectory: this.getString(settings, 'lyricsDirectory', '')
        };
    }

    getSyncEvents(initialValues: SettingsInitialValues): SettingsSyncEvents {
        return {
            desktopLyricsEnabled: initialValues.desktopLyrics,
            statisticsEnabled: initialValues.statistics,
            recentPlayEnabled: initialValues.recentPlay,
            artistsPageEnabled: initialValues.artistsPage,
            albumsPageEnabled: initialValues.albumsPage,
            gaplessPlaybackEnabled: initialValues.gaplessPlayback,
            networkDriveEnabled: initialValues.networkDriveEnabled
        };
    }

    private getBoolean(settings: MusicBoxSettings, key: string, defaultValue: boolean): boolean {
        return typeof settings[key] === 'boolean' ? settings[key] as boolean : defaultValue;
    }

    private getString(settings: MusicBoxSettings, key: string, defaultValue: string): string {
        return typeof settings[key] === 'string' ? settings[key] as string : defaultValue;
    }
}

export const settingsStore = new SettingsStore();
