/**
 * 音乐库选择对话框组件
 */

import {Component} from "@ui/base/Component";
import {playlistDialogActionService} from "@/features/playlists/service/PlaylistDialogActionService";
import type {Playlist, Track} from "@api/types/library";

type PlaylistWithTrackIds = Playlist & {trackIds?: string[]};

class MusicLibrarySelectionDialog extends Component {
    private isVisible: boolean;
    private currentPlaylist: PlaylistWithTrackIds | null;
    private allTracks: Track[];
    private filteredTracks: Track[];
    private selectedTracks: Set<string>;
    private listenersSetup: boolean;
    private loadToken: number;
    private overlay!: HTMLElement;
    private closeBtn!: HTMLElement;
    private cancelBtn!: HTMLElement;
    private confirmBtn!: HTMLButtonElement;
    private searchInput!: HTMLInputElement;
    private selectAllBtn!: HTMLButtonElement;
    private clearSelectionBtn!: HTMLButtonElement;
    private selectedCountElement!: HTMLElement;
    private trackListContainer!: HTMLElement;

    constructor() {
        super(null, false);
        this.isVisible = false;
        this.currentPlaylist = null;
        this.allTracks = [];
        this.filteredTracks = [];
        this.selectedTracks = new Set();
        this.listenersSetup = false; // 事件监听器是否已设置
        this.loadToken = 0; // 用于丢弃过期的异步加载结果
    }

    async show(playlist: PlaylistWithTrackIds): Promise<void> {
        if (!this.ensureInitialized()) {
            return;
        }

        this.isVisible = true;
        this.currentPlaylist = playlist;
        this.overlay.style.display = 'flex';

        // 每次打开都完整重置，避免上一次的选中态/旧列表残留
        this.resetState();
        await this.loadMusicLibrary(playlist?.trackIds);
    }

    hide(): void {
        this.isVisible = false;
        this.overlay.style.display = 'none';
        this.currentPlaylist = null;
        this.selectedTracks.clear();
    }

    destroy(): void {
        this.currentPlaylist = null;
        this.allTracks = [];
        this.filteredTracks = [];
        this.selectedTracks.clear();
        this.listenersSetup = false;
        this.loadToken += 1; // 使进行中的加载结果失效
        super.destroy();
    }

    /**
     * 首次显示时初始化 DOM 与事件，之后复用。
     * 若对话框容器缺失则返回 false，下次 show() 会重试初始化。
     */
    private ensureInitialized(): boolean {
        if (this.listenersSetup) {
            return true;
        }

        this.setupElements();
        if (!this.overlay) {
            return false;
        }

        this.setupEventListeners();
        this.listenersSetup = true;
        return true;
    }

    /**
     * 清空所有选中相关状态与列表 DOM。
     */
    private resetState(): void {
        this.selectedTracks.clear();
        this.allTracks = [];
        this.filteredTracks = [];
        this.searchInput.value = '';
        this.trackListContainer.innerHTML = '';
        this.setSelectionControlsDisabled(true);
        this.updateSelectedCount();
    }

    setupElements(): void {
        this.overlay = document.getElementById('music-library-selection-dialog') as HTMLElement;
        if (!this.overlay) {
            console.error('❌ MusicLibrarySelectionDialog: 未找到对话框容器');
            return;
        }

        // 歌单详情页同样渲染了 select-all-tracks / clear-selection，
        // 必须限制在对话框内部查找，否则会拿到页面上的按钮
        this.closeBtn = this.overlay.querySelector('#music-library-close') as HTMLElement;
        this.cancelBtn = this.overlay.querySelector('#music-library-cancel') as HTMLElement;
        this.confirmBtn = this.overlay.querySelector('#music-library-confirm') as HTMLButtonElement;
        this.searchInput = this.overlay.querySelector('#library-search-input') as HTMLInputElement;
        this.selectAllBtn = this.overlay.querySelector('#select-all-tracks') as HTMLButtonElement;
        this.clearSelectionBtn = this.overlay.querySelector('#clear-selection') as HTMLButtonElement;
        this.selectedCountElement = this.overlay.querySelector('#selected-count') as HTMLElement;
        this.trackListContainer = this.overlay.querySelector('#library-track-list') as HTMLElement;
    }

    setupEventListeners(): void {
        this.addEventListenerManaged(this.closeBtn, 'click', () => this.hide());
        this.addEventListenerManaged(this.cancelBtn, 'click', () => this.hide());
        this.addEventListenerManaged(this.confirmBtn, 'click', () => {
            void this.addSelectedTracks();
        });
        this.addEventListenerManaged(this.searchInput, 'input', () => this.handleSearch());

        // 全选 / 清除选择使用事件委托（绑在遮罩层上）：
        // 按钮节点即使被重建也不会丢监听，且天然限制在对话框范围内
        this.addEventListenerManaged(this.overlay, 'click', (e: Event) => {
            const target = e.target instanceof Element ? e.target : null;
            if (!target) {
                return;
            }

            // 点击遮罩层关闭
            if (target === this.overlay) {
                this.hide();
                return;
            }

            const actionElement = target.closest('#select-all-tracks, #clear-selection') as HTMLElement | null;
            if (!actionElement) {
                return;
            }

            if (actionElement.id === 'select-all-tracks') {
                this.selectAllTracks();
            } else {
                this.clearSelection();
            }
        });

        this.addEventListenerManaged(document, 'keydown', (e: Event) => {
            const event = e as KeyboardEvent;
            if (event.key === 'Escape' && this.isVisible) {
                this.hide();
            }
        });
    }

    async loadMusicLibrary(existingTrackIds?: string[]): Promise<void> {
        const requestToken = ++this.loadToken;

        try {
            // 显示加载状态
            this.trackListContainer.innerHTML = `
                <div class="library-empty-state">
                    <div class="loading-spinner"></div>
                    <h3>加载音乐库...</h3>
                </div>
            `;
            // 加载期间禁用全选/清除，避免作用在旧数据上
            this.setSelectionControlsDisabled(true);

            const tracks = await playlistDialogActionService.getSelectableTracks(existingTrackIds);

            // 已被关闭或重新打开，丢弃过期结果
            if (requestToken !== this.loadToken || !this.isVisible) {
                return;
            }

            this.allTracks = tracks;
            // 加载期间用户可能已经输入了搜索词，这里按当前输入重新过滤
            this.applySearchFilter();
            this.renderTrackList();

        } catch (error) {
            console.error('❌ 加载音乐库失败:', error);
            if (requestToken !== this.loadToken) {
                return;
            }

            this.allTracks = [];
            this.filteredTracks = [];
            this.trackListContainer.innerHTML = `
                <div class="library-empty-state">
                    <svg class="empty-icon" viewBox="0 0 24 24">
                        <path d="M12,2C13.1,2 14,2.9 14,4C14,5.1 13.1,6 12,6C10.9,6 10,5.1 10,4C10,2.9 10.9,2 12,2M21,9V7L15,1H5C3.89,1 3,1.89 3,3V21A2,2 0 0,0 5,23H19A2,2 0 0,0 21,21V9M19,9H14V4H5V21H19V9Z"/>
                    </svg>
                    <h3>加载失败</h3>
                    <p>无法加载音乐库，请重试</p>
                </div>
            `;
        } finally {
            if (requestToken === this.loadToken) {
                // 没有可选歌曲时保持禁用
                this.setSelectionControlsDisabled(this.filteredTracks.length === 0);
            }
        }
    }

    renderTrackList(): void {
        if (this.filteredTracks.length === 0) {
            this.trackListContainer.innerHTML = `
                <div class="library-empty-state">
                    <svg class="empty-icon" viewBox="0 0 24 24">
                        <path d="M12,3V12.26C11.5,12.09 11,12 10.5,12C8.01,12 6,14.01 6,16.5S8.01,21 10.5,21S15,18.99 15,16.5V6H19V3H12Z"/>
                    </svg>
                    <h3>没有可添加的歌曲</h3>
                    <p>所有歌曲都已在歌单中，或音乐库为空</p>
                </div>
            `;
            return;
        }

        this.trackListContainer.innerHTML = this.filteredTracks.map((track, index) => {
            const trackId = track.fileId || '';
            // 按 selectedTracks 恢复勾选状态，避免重开对话框后状态错乱
            const isSelected = trackId !== '' && this.selectedTracks.has(trackId);

            return `
            <div class="library-track-item${isSelected ? ' selected' : ''}" data-track-index="${index}">
                <input type="checkbox" class="track-checkbox" data-track-id="${this.escapeHtml(trackId)}"${isSelected ? ' checked' : ''}>
                <div class="track-info">
                    <div class="track-title">${this.escapeHtml(track.title || track.fileName)}</div>
                    <div class="track-meta">${this.escapeHtml(track.artist || '未知艺术家')} • ${this.escapeHtml(track.album || '未知专辑')}</div>
                </div>
                <div class="track-duration">${this.formatDuration(track.duration)}</div>
            </div>
        `;
        }).join('');

        this.setupTrackListEvents();
    }

    setupTrackListEvents(): void {
        // 为每个歌曲项添加事件监听
        this.trackListContainer.querySelectorAll('.library-track-item').forEach(item => {
            const checkbox = item.querySelector('.track-checkbox') as HTMLInputElement | null;
            if (!checkbox) {
                return;
            }
            const trackId = checkbox.dataset.trackId;
            if (!trackId) {
                return;
            }

            // 点击整行切换选择状态
            item.addEventListener('click', (e: Event) => {
                if (!(e.target instanceof HTMLInputElement)) {
                    checkbox.checked = !checkbox.checked;
                }
                this.handleTrackSelection(trackId, checkbox.checked);
            });

            // 复选框变化事件
            checkbox.addEventListener('change', (e: Event) => {
                this.handleTrackSelection(trackId, (e.target as HTMLInputElement).checked);
            });
        });
    }

    handleTrackSelection(trackId: string, isSelected: boolean): void {
        if (isSelected) {
            this.selectedTracks.add(trackId);
        } else {
            this.selectedTracks.delete(trackId);
        }

        this.updateSelectedCount();
        this.updateTrackItemStyles();
    }

    updateTrackItemStyles(): void {
        this.trackListContainer.querySelectorAll('.library-track-item').forEach(item => {
            const checkbox = item.querySelector('.track-checkbox') as HTMLInputElement | null;
            if (!checkbox) {
                return;
            }
            const trackId = checkbox.dataset.trackId;
            const isSelected = Boolean(trackId) && this.selectedTracks.has(trackId as string);

            checkbox.checked = isSelected;
            item.classList.toggle('selected', isSelected);
        });
    }

    updateSelectedCount(): void {
        const count = this.selectedTracks.size;

        this.selectedCountElement.textContent = String(count);
        this.confirmBtn.disabled = count === 0;
        this.confirmBtn.textContent = count === 0 ? '添加选中歌曲' : `添加 ${count} 首歌曲`;
    }

    /**
     * 加载期间禁用全选/清除，避免作用在旧列表上。
     */
    private setSelectionControlsDisabled(disabled: boolean): void {
        this.selectAllBtn.disabled = disabled;
        this.clearSelectionBtn.disabled = disabled;
    }

    handleSearch(): void {
        // 清除当前选择状态（因为索引会变化）
        this.selectedTracks.clear();
        this.updateSelectedCount();

        this.applySearchFilter();
        this.renderTrackList();
        this.setSelectionControlsDisabled(this.filteredTracks.length === 0);
    }

    /**
     * 按搜索框当前内容计算 filteredTracks。
     */
    private applySearchFilter(): void {
        const query = this.searchInput.value.trim().toLowerCase();

        if (query === '') {
            this.filteredTracks = [...this.allTracks];
            return;
        }

        this.filteredTracks = this.allTracks.filter(track => {
            const title = (track.title || track.fileName || '').toLowerCase();
            const artist = (track.artist || '').toLowerCase();
            const album = (track.album || '').toLowerCase();

            return title.includes(query) ||
                artist.includes(query) ||
                album.includes(query);
        });
    }

    selectAllTracks(): void {
        this.selectedTracks.clear();
        this.filteredTracks.forEach(track => {
            if (track.fileId) {
                this.selectedTracks.add(track.fileId);
            }
        });

        this.updateTrackItemStyles();
        this.updateSelectedCount();
    }

    clearSelection(): void {
        this.selectedTracks.clear();

        this.updateTrackItemStyles();
        this.updateSelectedCount();
    }

    async addSelectedTracks(): Promise<void> {
        if (this.selectedTracks.size === 0 || !this.currentPlaylist) {
            return;
        }

        try {
            // 显示加载状态
            this.confirmBtn.disabled = true;
            this.confirmBtn.textContent = '添加中...';

            const selectedTrackIds = Array.from(this.selectedTracks);
            const {successCount, failCount} = await playlistDialogActionService.addSelectedTracks(
                this.currentPlaylist.id,
                selectedTrackIds
            );

            // 触发歌单更新事件
            this.emit('tracksAdded', {
                playlist: this.currentPlaylist,
                addedCount: successCount,
                failedCount: failCount
            });
            this.hide();

            if (failCount === 0) {
                this.emit('notification', {type: 'info', message: `成功添加 ${successCount} 首歌曲到歌单`});
            } else {
                this.emit('notification', {type: 'info', message: `添加完成：成功 ${successCount} 首，失败 ${failCount} 首`});
            }
        } catch (error) {
            console.error('❌ 批量添加歌曲失败:', error);
            this.emit('notification', {type: 'error', message: '添加歌曲失败，请重试'});
        } finally {
            // 恢复按钮状态（hide() 已清空选中态，updateSelectedCount 会同步 disabled 与文案）
            this.updateSelectedCount();
        }
    }

    formatDuration(duration?: number): string {
        if (!duration || duration <= 0) return '--:--';

        const minutes = Math.floor(duration / 60);
        const seconds = Math.floor(duration % 60);
        return `${minutes}:${seconds.toString().padStart(2, '0')}`;
    }

    escapeHtml(text: string = ''): string {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }
}

export { MusicLibrarySelectionDialog };
