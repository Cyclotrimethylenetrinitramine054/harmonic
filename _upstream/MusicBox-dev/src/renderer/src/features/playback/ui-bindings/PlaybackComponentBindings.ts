import type {Track} from "@api/types/track";
import {openCoverSearchDialog} from "@ui/modals/CoverSearchDialog";
import {applyCoverUpdate} from '@/features/radio/CoverContextMenuBinder';
import {importLyricsForTrack} from '@/features/mediaAssets/service/LyricsFileImportService';
import {playbackController} from '@/features/playback/PlaybackController';

interface ComponentEventSource {
    on(event: string, handler: (...args: any[]) => void | Promise<void>): void;
}

interface PlaybackBindingComponents {
    trackList: ComponentEventSource;
    player: ComponentEventSource & {updateTrackInfo(track: Track): Promise<void> | void};
    playlist: ComponentEventSource;
    contextMenu: ComponentEventSource;
}

interface PlaybackBindingUI {
    showContextMenu(x: number, y: number, track: Track, index: number, selectedTracks?: Set<number>, context?: string): void;
    toggleQueue(): void;
    toggleLyricsForTrack(track: Track | null): Promise<void>;
}

interface PlaybackBindingIntegrations {
    getCurrentTrackSnapshot(): Track | null;
}

export interface PlaybackComponentBindingHost {
    handleTrackPlayed(track: Track, index: number): Promise<void>;
    handleTrackIndexChanged(index: number): void;
    handlePlaylistTrackSelected(track: Track, index: number): void;
    handlePlaylistTrackPlayed(track: Track, index: number): Promise<void>;
    handlePlaylistTrackRemoved(track: Track, index: number): Promise<void>;
    handlePlaylistCleared(): Promise<void>;
    addToPlaylist(track: Track): void | Promise<void>;
    handleAddToCustomPlaylist(track: Track, index: number): Promise<void>;
    handleDeleteTrack(track: Track, index: number): Promise<void>;
    handleBatchDelete(selectedTracks: Set<number> | null | undefined, track: Track, index: number): Promise<void>;
    handleEditTrackInfo(track: Track, index: number): Promise<void>;
}

interface PlaybackComponentBindingContext {
    app: PlaybackComponentBindingHost;
    components: PlaybackBindingComponents;
    integrations: PlaybackBindingIntegrations;
    ui: PlaybackBindingUI;
}

interface TrackEventPayload {
    track: Track;
    index: number;
}

interface ContextMenuPayload extends TrackEventPayload {
    selectedTracks?: Set<number>;
    _index?: number;
}

export function bindPlaybackComponentEvents({
    app,
    components,
    integrations,
    ui
}: PlaybackComponentBindingContext): void {
    components.trackList.on('trackPlayed', async (track: Track, index: number) => {
        await app.handleTrackPlayed(track, index);
    });

    components.trackList.on(
        'trackRightClick',
        (track: Track, index: number, x: number, y: number, selectedTracks?: Set<number>) => {
            ui.showContextMenu(x, y, track, index, selectedTracks, 'library');
        }
    );

    // 播放队列条目右键：上下文标记为 queue，菜单里会多出「移出播放队列」
    components.playlist.on(
        'trackRightClick',
        ({track, index}: TrackEventPayload, x: number, y: number) => {
            ui.showContextMenu(x, y, track, index, undefined, 'queue');
        }
    );

    components.player.on('togglePlaylist', () => {
        ui.toggleQueue();
    });

    components.player.on('toggleLyrics', async () => {
        await ui.toggleLyricsForTrack(integrations.getCurrentTrackSnapshot());
    });

    components.player.on('trackIndexChanged', (index: number) => {
        app.handleTrackIndexChanged(index);
    });

    components.playlist.on('trackSelected', ({track, index}: TrackEventPayload) => {
        app.handlePlaylistTrackSelected(track, index);
    });

    components.playlist.on('trackPlayed', async ({track, index}: TrackEventPayload) => {
        await app.handlePlaylistTrackPlayed(track, index);
    });

    components.playlist.on('trackRemoved', async ({track, index}: TrackEventPayload) => {
        await app.handlePlaylistTrackRemoved(track, index);
    });

    components.playlist.on('playlistCleared', async () => {
        await app.handlePlaylistCleared();
    });

    components.contextMenu.on('play', async ({track, index}: ContextMenuPayload) => {
        await app.handleTrackPlayed(track, index);
    });

    components.contextMenu.on('addToPlaylist', ({track}: ContextMenuPayload) => {
        void app.addToPlaylist(track);
    });

    components.contextMenu.on('addToCustomPlaylist', async ({track, index}: ContextMenuPayload) => {
        await app.handleAddToCustomPlaylist(track, index);
    });

    components.contextMenu.on('delete', async ({track, index}: ContextMenuPayload) => {
        await app.handleDeleteTrack(track, index);
    });

    components.contextMenu.on('batchDelete', async ({selectedTracks, track, index}: ContextMenuPayload) => {
        await app.handleBatchDelete(selectedTracks, track, index);
    });

    components.contextMenu.on('editInfo', async ({track, index}: ContextMenuPayload) => {
        await app.handleEditTrackInfo(track, index);
    });

    // 手动更换封面：搜索候选 → 点选保存（优先级高于内嵌封面）
    components.contextMenu.on('changeCover', async ({track}: ContextMenuPayload) => {
        const savedPath = await openCoverSearchDialog(track);
        if (!savedPath) return;
        await applyCoverUpdate(track, savedPath);
        const current = integrations.getCurrentTrackSnapshot();
        if (current && current.filePath === track.filePath) {
            await components.player.updateTrackInfo(current);
        }
    });

    // 指定歌词文件：复制进 <歌词目录>/manual/ 并登记索引（优先级高于目录扫描）
    components.contextMenu.on('setLyrics', async ({track}: ContextMenuPayload) => {
        await importLyricsForTrack(track);
    });

    // 下一首播放：直接插到当前曲目之后，其余曲目顺序不变
    components.contextMenu.on('playNext', async ({track}: ContextMenuPayload) => {
        if (!track) return;
        const ok = await playbackController.insertNextInQueue(track);
        if (!ok) {
            console.warn('⚠️ 下一首播放失败:', track.title);
        }
    });

    // 打开文件位置：在系统资源管理器中定位并选中该文件
    components.contextMenu.on('openLocation', async ({track}: ContextMenuPayload) => {
        const filePath = track?.filePath;
        if (!filePath) return;
        try {
            await window.electronAPI?.showItemInFolder?.(filePath);
        } catch (error) {
            console.warn('⚠️ 打开文件位置失败:', error);
        }
    });

    // 移出播放队列：复用队列自身的移除逻辑（会同步当前索引/播放状态）
    components.contextMenu.on('removeFromQueue', async ({track, index}: ContextMenuPayload) => {
        await app.handlePlaylistTrackRemoved(track, index);
    });
}
