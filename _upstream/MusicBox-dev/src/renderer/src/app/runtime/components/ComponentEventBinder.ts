import type {AppComponentPort, AppNotificationPort} from "@/app/runtime/AppRuntimePorts";
import type {ComponentMap} from "@/app/runtime/components/ComponentTypes";
import type {LyricsTrack} from "@ui/widgets/lyrics/LyricsTypes";
import type {AppUIPorts} from "@/app/runtime/ui/AppUIPorts";
import {updateNotificationService} from "@/features/appShell/service";
import {playbackUiStateService} from "@/features/playback/service/PlaybackUiStateService";
import {playbackService} from "@/features/playback/service/PlaybackService";
import {trackCoverDisplayPreferenceService} from "@/features/settings/service";
import {settingsExtensionNavigationService} from "@/features/settings/service";
import {
    type ComponentBindingContext,
    type ComponentEventName,
    notifyComponentEvent
} from "./bindings/ComponentBindingTypes";
import {bindNavigationComponentEvents} from "./bindings/NavigationComponentBindings";
import {PageComponentBindings} from "./bindings/PageComponentBindings";
import {bindPlaybackComponentEvents, type PlaybackComponentBindingHost} from "@/features/playback/ui-bindings";
import {bindPlaylistComponentEvents, type PlaylistComponentBindingHost} from "@/features/playlists/ui-bindings";
import {bindSettingsComponentEvents, type SettingsComponentBindingHost} from "@/features/settings/ui-bindings";
import type {NavigationComponentBindingHost, PageComponentBindingHost} from "./bindings/ComponentBindingTypes";
import {onSongContextMenuRequest} from '@/features/contextmenu/SongContextMenuBridge';

export interface ComponentBindingPorts {
    navigation: NavigationComponentBindingHost;
    pages: PageComponentBindingHost;
    playback: PlaybackComponentBindingHost;
    playlists: PlaylistComponentBindingHost;
    settings: SettingsComponentBindingHost;
    notifications: AppNotificationPort;
}

interface ComponentEventBinderOptions {
    ports: ComponentBindingPorts;
    components: AppComponentPort;
    ui: AppUIPorts;
}

export class ComponentEventBinder {
    private readonly ports: ComponentBindingPorts;
    private readonly components: ComponentMap;
    private readonly ui: AppUIPorts;
    private readonly context: ComponentBindingContext;
    private readonly pageBindings: PageComponentBindings;

    constructor({ports, components, ui}: ComponentEventBinderOptions) {
        this.ports = ports;
        this.components = components.components;
        this.ui = ui;
        this.context = {
            components: this.components,
            content: this.ui.content,
            dialogs: this.ui.dialogs,
            playback: this.ui.playback,
            queue: this.ui.queue,
            notify: (data) => notifyComponentEvent(this.ports.notifications, data)
        };
        this.pageBindings = new PageComponentBindings({
            ...this.context,
            app: this.ports.pages
        });
    }

    bindInitialComponentEvents(): void {
        bindNavigationComponentEvents({
            ...this.context,
            app: this.ports.navigation
        });
        bindPlaybackComponentEvents({
            app: this.ports.playback,
            components: this.components,
            integrations: {
                getCurrentTrackSnapshot: () => playbackUiStateService.getCurrentTrackSnapshot()
            },
            ui: {
                showContextMenu: (x, y, track, index, selectedTracks) => {
                    this.ui.content.showContextMenu(x, y, track, index, selectedTracks);
                },
                toggleQueue: () => {
                    this.ui.queue.toggleQueue();
                },
                toggleLyricsForTrack: (track) => this.ui.playback.toggleLyricsForTrack(track)
            }
        });
        bindPlaylistComponentEvents({
            app: this.ports.playlists,
            components: this.components,
            notify: this.context.notify,
            ui: {
                showCreatePlaylistDialog: (track) => {
                    this.ui.dialogs.showCreatePlaylistDialog(track);
                },
                showContextMenu: (x, y, track, index, selectedTracks) => {
                    this.ui.content.showContextMenu(x, y, track, index, selectedTracks);
                }
            }
        });
        bindSettingsComponentEvents({
            app: this.ports.settings,
            components: this.components,
            integrations: {
                onShowUpdateDetails: (handler) => {
                    updateNotificationService.onShowUpdateDetails(handler);
                },
                onNavigateToSettingsSection: (handler) => {
                    settingsExtensionNavigationService.onNavigate(handler);
                },
                setGaplessPlayback: (enabled) => {
                    playbackService.setGaplessPlayback(enabled);
                },
                setTrackCoverDisplayPreference: (enabled) => {
                    trackCoverDisplayPreferenceService.setEnabled(enabled);
                }
            },
            ui: {
                showUpdateModal: () => {
                    this.ui.dialogs.showUpdateModal();
                },
                switchSettingsSection: (sectionName) => {
                    this.ui.dialogs.switchSettingsSection(sectionName);
                },
                updateDesktopLyricsButtonVisibility: (enabled) => {
                    return this.ui.playback.updateDesktopLyricsButtonVisibility(enabled);
                },
                updateStatisticsButtonVisibility: (enabled) => {
                    this.ui.content.updateStatisticsButtonVisibility(enabled);
                },
                updateRecentPlayButtonVisibility: (enabled) => {
                    this.ui.content.updateRecentPlayButtonVisibility(enabled);
                },
                updateArtistsPageButtonVisibility: (enabled) => {
                    this.ui.content.updateArtistsPageButtonVisibility(enabled);
                },
                updateAlbumsPageButtonVisibility: (enabled) => {
                    this.ui.content.updateAlbumsPageButtonVisibility(enabled);
                }
            }
        });
        this.pageBindings.setupComponentEvents();

        // 全应用统一的歌曲条目右键菜单：任意页面调用 requestSongContextMenu → 全局 ContextMenu
        onSongContextMenuRequest(({x, y, track, index, selectedTracks, context}) => {
            this.ui.content.showContextMenu(x, y, track, index, selectedTracks, context);
        });

        // 手动指定歌词后，歌词页按曲目路径缓存了「上一次加载结果」，只改数据不会重绘。
        // LyricsFileImportService 会广播 lyrics:reload；这里负责让歌词页重新加载一次。
        document.addEventListener('lyrics:reload', (event) => {
            const lyrics = this.components.lyrics;
            if (!lyrics) return;

            const track = (event as CustomEvent<{ track?: LyricsTrack }>).detail?.track ?? null;
            if (lyrics.isVisible && track) {
                void lyrics.reloadLyrics(track);
            } else {
                lyrics.resetLyricsCache();
            }
        });
    }

    setupComponentEvents(componentName: ComponentEventName | null = null): void {
        this.pageBindings.setupComponentEvents(componentName);
    }

    setupSingleComponentEvents(componentName: ComponentEventName | string): void {
        this.pageBindings.setupSingleComponentEvents(componentName);
    }
}
