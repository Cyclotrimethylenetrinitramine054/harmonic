/**
 * 指定歌词文件
 * 用户在右键菜单里挑一个 .lrc / .ttml，把它复制进 <歌词目录>/manual/ 并登记
 * manual 索引；之后这首歌的本地歌词查找会优先命中这个文件。
 */

import {showToast} from '@/utils';
import {settingsStore} from '@/features/settings/service/SettingsStore';
import {playbackStoreProvider} from '@/features/playback/service/PlaybackStoreProvider';
import {desktopLyricsService} from '@/features/desktopLyrics/service/DesktopLyricsService';
import type {Track} from '@api/types/track';
import {mediaAssetsService} from './MediaAssetsService';
import {localLyricsManager} from './LocalLyricsManager';
import {lyricsContentService} from './LyricsContentService';

/** 歌词文件选择框允许的扩展名（主进程还会再校验一次） */
const LYRICS_FILE_EXTENSIONS = ['lrc', 'ttml'];

interface DialogOpenFileResult {
    success?: boolean;
    filePaths?: string[];
    canceled?: boolean;
}

class LyricsFileImportService {
    /**
     * 为指定歌曲手动指定歌词文件
     * @param {Track} track - 目标歌曲（右键菜单那一首）
     * @returns {Promise<boolean>} 是否成功指定（取消或失败返回 false）
     */
    async importLyricsForTrack(track: Track | null): Promise<boolean> {
        if (!track || !track.title) {
            showToast('缺少歌曲信息，无法指定歌词', 'error');
            return false;
        }

        const lyricsDirectory = this.getLyricsDirectory();
        if (!lyricsDirectory) {
            showToast('请先在设置中指定本地歌词目录', 'error');
            return false;
        }

        const sourcePath = await this.pickLyricsFile();
        if (!sourcePath) {
            return false;
        }

        console.log(`📝 LyricsImport: 指定歌词 ${track.title} - ${track.artist || '未知艺术家'} ← ${sourcePath}`);

        const result = await mediaAssetsService.importLyricsFile(
            lyricsDirectory,
            track.title,
            track.artist || '',
            track.album || '',
            sourcePath
        );

        if (!result.success) {
            console.error(`❌ LyricsImport: 指定歌词失败 - ${result.error || '未知错误'}`);
            showToast(result.error || '指定歌词失败', 'error');
            return false;
        }

        showToast(`歌词已指定：${result.fileName || ''}`, 'success');
        console.log(`✅ LyricsImport: 歌词文件已登记 - ${result.fileName}`);

        // 清掉本地查找缓存，否则下次仍会命中旧的空结果
        localLyricsManager.clearCache();
        await this.reloadLyrics(track);
        return true;
    }

    /**
     * 读取设置里的本地歌词目录
     * @returns {string} 歌词目录（未设置为空串）
     */
    private getLyricsDirectory(): string {
        try {
            const settings = settingsStore.load();
            return typeof settings.lyricsDirectory === 'string' ? settings.lyricsDirectory.trim() : '';
        } catch (error) {
            console.error('❌ LyricsImport: 读取歌词目录设置失败:', error);
            return '';
        }
    }

    /**
     * 弹系统文件选择框挑一个歌词文件
     * @returns {Promise<string|null>} 选中文件路径；取消返回 null
     */
    private async pickLyricsFile(): Promise<string | null> {
        try {
            const selected = await window.electronAPI.dialog.openFile({
                properties: ['openFile'],
                title: '指定歌词文件',
                filters: [{name: '歌词文件', extensions: LYRICS_FILE_EXTENSIONS}]
            }) as DialogOpenFileResult;

            if (!selected || selected.canceled || !Array.isArray(selected.filePaths) || selected.filePaths.length === 0) {
                console.log('ℹ️ LyricsImport: 用户取消了歌词文件选择');
                return null;
            }

            return selected.filePaths[0];
        } catch (error) {
            console.error('❌ LyricsImport: 打开歌词文件选择框失败:', error);
            showToast('打开文件选择框失败', 'error');
            return null;
        }
    }

    /**
     * 指定后重新加载一次歌词（清掉曲目上残留的旧解析结果，再走一遍歌词查找）
     * @param {Track} track - 目标歌曲
     * @returns {Promise<void>}
     */
    private async reloadLyrics(track: Track): Promise<void> {
        const target = this.resolveReloadTarget(track);
        this.resetTrackLyrics(target);

        try {
            const result = await lyricsContentService.loadTrackLyrics(target);
            if (result.success && result.lyrics.length > 0) {
                await desktopLyricsService.syncLyrics(result.lyrics);
                console.log(`🔄 LyricsImport: 歌词已重新加载（来源=${result.source || 'unknown'}，${result.lyrics.length} 行）`);
            } else {
                console.warn(`⚠️ LyricsImport: 歌词重新加载未成功 - ${result.error || '未知原因'}`);
            }
        } catch (error) {
            console.error('❌ LyricsImport: 歌词重新加载失败:', error);
        }

        // 歌词页组件按曲目路径缓存了上一次的加载结果（LyricsTrackInfoController.lastTrackPath、
        // LyricsLoaderController.lastLoadedTrackId），只改数据不会重绘；这里广播事件，
        // 页面侧接上监听即可刷新（接入点见交付说明）。
        document.dispatchEvent(new CustomEvent('lyrics:reload', {detail: {track: target}}));
        console.log('📣 LyricsImport: 已广播 lyrics:reload');
    }

    /**
     * 正在播的就是这首歌时，重载播放中的曲目对象（歌词页/桌面歌词认的是它）
     * @param {Track} track - 右键菜单那一首
     * @returns {Track} 应重载的曲目对象
     */
    private resolveReloadTarget(track: Track): Track {
        const currentTrack = playbackStoreProvider.getState().currentTrack as Track | null;
        if (currentTrack && sameTrackPath(currentTrack.filePath, track.filePath)) {
            return currentTrack;
        }
        return track;
    }

    /**
     * 清掉曲目上缓存的歌词结果，强制下次重新解析
     * @param {Track} track - 目标歌曲
     */
    private resetTrackLyrics(track: Track): void {
        delete track.lyrics;
        delete track.lrcText;
        delete track.lyricsContent;
        delete track.lyricsFormat;
    }
}

/** Windows 路径等价比较：忽略分隔符与大小写 */
function sameTrackPath(left?: string, right?: string): boolean {
    const normalize = (value?: string): string => String(value || '').replace(/\//g, '\\').toLowerCase();
    const normalizedLeft = normalize(left);
    return Boolean(normalizedLeft) && normalizedLeft === normalize(right);
}

export const lyricsFileImportService = new LyricsFileImportService();

/** 右键菜单「指定歌词文件」的入口 */
export async function importLyricsForTrack(track: Track | null): Promise<boolean> {
    return await lyricsFileImportService.importLyricsForTrack(track);
}

export {LyricsFileImportService};
