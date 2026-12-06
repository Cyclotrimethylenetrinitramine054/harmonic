/**
 * 统计页组件
 */

import {Component} from "@ui/base/Component";
import {libraryPageDataService} from "@/features/library/service/LibraryPageDataService";
import {
    recentPlaybackHistoryService,
    type PlayStats,
    type RecentTrack
} from "@/features/playback/service/RecentPlaybackHistoryService";
import type {Track} from "@api/types/library";

const EMPTY_PLAY_STATS: PlayStats = {
    totalTracks: 0,
    totalDuration: 0,
    favoriteArtist: '暂无',
    uniqueArtists: 0,
    uniqueAlbums: 0,
    totalPlayedSongs: 0,
    totalPlayedDuration: 0,
    mostPlayedTracks: [],
    totalPlayCount: 0
};

class StatisticsPage extends Component {
    private container: Element | null;
    private tracks: Track[];
    private recentTracks: RecentTrack[];
    private playStats: PlayStats;
    private listenersSetup: boolean;

    constructor(container: string | Element | null) {
        super(container);
        this.container = this.element;
        this.tracks = [];
        this.recentTracks = [];
        this.playStats = {...EMPTY_PLAY_STATS};
        this.listenersSetup = false;
    }

    async show(): Promise<void> {
        if (!this.listenersSetup) {
            this.setupElements();
            this.setupAPIListeners();
            this.listenersSetup = true;
        }
        if (this.element) {
            (this.element as HTMLElement).style.display = 'block';
        }
        const pageData = await libraryPageDataService.getStatisticsPageData();
        this.tracks = pageData.tracks;
        this.loadPlayHistory();
        this.calculatePlayStats();
        this.render();
    }

    hide(): void {
        if (this.container) {
            this.container.innerHTML = '';
        }
    }

    destroy(): void {
        this.tracks.length = 0;
        this.recentTracks.length = 0;
        this.playStats = {...EMPTY_PLAY_STATS};
        this.listenersSetup = false;
        super.destroy();
    }

    setupElements(): void {
        this.container = this.element;
    }

    setupAPIListeners(): void {
        // 监听音乐库更新
        this.addAPIEventListenerManaged('libraryUpdated', (tracks: Track[]) => {
            this.tracks = tracks || [];
        });

        // 监听播放历史更新
        this.addAPIEventListenerManaged('trackChanged', (track: Track | null) => {
            this.updatePlayHistory(track as RecentTrack | null);
        });
    }

    loadPlayHistory(): void {
        this.recentTracks = recentPlaybackHistoryService.loadHistory(50);
    }

    updatePlayHistory(track: RecentTrack | null): void {
        if (!track || !track.filePath) return;
        this.loadPlayHistory();
        recentPlaybackHistoryService.updatePlayCount(track);
        this.calculatePlayStats();
    }

    calculatePlayStats(): void {
        this.playStats = recentPlaybackHistoryService.calculatePlayStats(this.tracks, this.recentTracks);
    }

    formatDuration(seconds: number): string {
        const totalMinutes = Math.floor((seconds || 0) / 60);
        const hours = Math.floor(totalMinutes / 60);
        const minutes = totalMinutes % 60;
        return hours > 0 ? `${hours}时${minutes}分` : `${minutes}分`;
    }

    render(): void {
        if (!this.container) return;

        const mostPlayedTracks = this.playStats.mostPlayedTracks || [];

        this.container.innerHTML = `
            <div class="page-content statistics-page">
                <div class="page-header">
                    <h1 class="page-title">
                        <svg class="page-icon" viewBox="0 0 24 24">
                            <path fill="currentColor" d="M16,11.78L20.24,4.45L21.97,5.45L16.74,14.5L10.23,10.75L5.46,19H22V21H2V3H4V17.54L9.5,8L16,11.78Z"/>
                        </svg>
                        音乐统计
                    </h1>
                    <p class="page-subtitle">你的音乐聆听数据</p>
                </div>

                <div class="stats-overview">
                    <div class="stats-grid">
                        <div class="stat-card primary">
                            <div class="stat-icon">🎵</div>
                            <div class="stat-number">${this.playStats.totalTracks}</div>
                            <div class="stat-label">音乐总数</div>
                        </div>
                        <div class="stat-card">
                            <div class="stat-icon">👨‍🎤</div>
                            <div class="stat-number">${this.playStats.uniqueArtists}</div>
                            <div class="stat-label">艺术家</div>
                        </div>
                        <div class="stat-card">
                            <div class="stat-icon">💿</div>
                            <div class="stat-number">${this.playStats.uniqueAlbums}</div>
                            <div class="stat-label">专辑</div>
                        </div>
                        <div class="stat-card">
                            <div class="stat-icon">⏱️</div>
                            <div class="stat-number">${this.formatDuration(this.playStats.totalDuration)}</div>
                            <div class="stat-label">音乐库时长</div>
                        </div>
                    </div>
                </div>

                <div class="stats-section">
                    <h2 class="section-title">
                        <svg class="title-icon" viewBox="0 0 24 24">
                            <path fill="currentColor" d="M13,3A9,9 0 0,0 4,12H1L4.96,16.03L9,12H6A7,7 0 0,1 13,5A7,7 0 0,1 20,12A7,7 0 0,1 13,19C11.07,19 9.32,18.21 8.06,16.94L6.64,18.36C8.27,20 10.5,21 13,21A9,9 0 0,0 22,12A9,9 0 0,0 13,3Z"/>
                        </svg>
                        播放统计
                    </h2>
                    <div class="play-stats-grid">
                        <div class="stat-card">
                            <div class="stat-number">${this.playStats.totalPlayedSongs}</div>
                            <div class="stat-label">累计播放</div>
                        </div>
                        <div class="stat-card">
                            <div class="stat-number">${this.formatDuration(this.playStats.totalPlayedDuration)}</div>
                            <div class="stat-label">聆听时长</div>
                        </div>
                        <div class="stat-card">
                            <div class="stat-number">${this.playStats.favoriteArtist}</div>
                            <div class="stat-label">最爱艺术家</div>
                        </div>
                    </div>
                </div>

                ${mostPlayedTracks.length > 0 ? `
                <div class="stats-section">
                    <h2 class="section-title">
                        <svg class="title-icon" viewBox="0 0 24 24">
                            <path fill="currentColor" d="M12,2A3,3 0 0,1 15,5V11A3,3 0 0,1 12,14A3,3 0 0,1 9,11V5A3,3 0 0,1 12,2M19,11C19,14.53 16.39,17.44 13,17.93V21H11V17.93C7.61,17.44 5,14.53 5,11H7A5,5 0 0,0 12,16A5,5 0 0,0 17,11H19Z"/>
                        </svg>
                        最常播放
                    </h2>
                    <div class="most-played-list">
                        ${mostPlayedTracks.map((track, index) => `
                            <div class="most-played-item">
                                <div class="rank">${index + 1}</div>
                                <div class="track-info">
                                    <div class="track-title">${track.title}</div>
                                    <div class="track-artist">${track.artist}</div>
                                </div>
                                <div class="play-count">${track.playCount}次</div>
                            </div>
                        `).join('')}
                    </div>
                </div>
                ` : ''}
            </div>
        `;
    }
}

export {StatisticsPage};

