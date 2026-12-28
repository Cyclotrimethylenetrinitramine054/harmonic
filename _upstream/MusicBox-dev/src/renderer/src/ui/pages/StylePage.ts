/**
 * 风格分类页：按分析得到的 style / mood 标签浏览曲库。
 *
 * 数据来自 `radio:tracks`（Python 分析快照），标签是零样本模型给的，
 * 存在偏置 —— 所以这里同时提供「按风格 / 按情绪」两种视角，只作浏览与入口，不做筛选推荐。
 */

import {Component} from '@ui/base/Component';
import {playbackController} from '@/features/playback/PlaybackController';
import {libraryDataService} from '@/features/library/service/LibraryDataService';
import {bindAnalysisButton} from '@/features/radio/AnalysisButtonController';
import {requestSongContextMenu} from '@/features/contextmenu/SongContextMenuBridge';
import type {Track} from '@api/types/track';

interface RadioTrackLike {
    path: string;
    title: string;
    artist: string;
    album?: string;
    duration?: number;
    style?: string;
    mood?: string;
    tempo?: number;
}

interface RadioBridge {
    tracks: () => Promise<RadioTrackLike[]>;
}

type GroupMode = 'style' | 'mood';

const STYLE_LABELS: Record<string, string> = {
    pop: '流行', rock: '摇滚', 'hip hop': '嘻哈', electronic: '电子', jazz: '爵士',
    classical: '古典', folk: '民谣', metal: '金属', 'r&b': 'R&B', country: '乡村',
    reggae: '雷鬼', blues: '蓝调', punk: '朋克', ambient: '氛围', soundtrack: '原声',
    'traditional Chinese music': '国风'
};

const MOOD_GROUPS: Array<{keys: string[]; label: string}> = [
    {keys: ['happy', 'hopeful', 'party', 'danceable'], label: '明亮 / 活跃'},
    {keys: ['energetic', 'aggressive', 'tense'], label: '强烈 / 紧张'},
    {keys: ['epic', 'romantic'], label: '壮阔 / 浪漫'},
    {keys: ['relaxed', 'calm', 'dreamy'], label: '安静 / 松弛'},
    {keys: ['sad', 'melancholic', 'nostalgic', 'dark'], label: '低沉 / 怀旧'}
];

/** 把 16 个情绪标签折进 5 个语义组；未列出的归到「其他」 */
function moodGroupLabel(mood: string): string {
    for (const group of MOOD_GROUPS) {
        if (group.keys.includes(mood)) return group.label;
    }
    return '其他';
}

export class StylePage extends Component {
    declare element: HTMLElement;
    isVisible = false;
    private radioTracks: RadioTrackLike[] = [];
    private libraryByPath = new Map<string, Track>();
    private mode: GroupMode = 'style';
    private selectedGroup: string | null = null;
    private loading = false;

    constructor(container: string | Element | null) {
        super(container);
        this.element.style.display = 'none';
    }

    async show(): Promise<void> {
        this.isVisible = true;
        this.element.style.display = 'block';
        this.element.className = 'style-page';
        await this.loadData();
        this.render();
    }

    hide(): void {
        this.isVisible = false;
        this.element.style.display = 'none';
    }

    destroy(): void {
        this.hide();
        this.element.innerHTML = '';
        super.destroy();
    }

    private async loadData(): Promise<void> {
        if (this.loading) return;
        this.loading = true;
        try {
            const library = await libraryDataService.getTracks().catch(() => [] as Track[]);
            this.libraryByPath.clear();
            for (const track of library ?? []) {
                if (track?.filePath) this.libraryByPath.set(String(track.filePath).toLowerCase(), track);
            }

            const bridge = (window as unknown as {electronAPI?: {radio?: RadioBridge}}).electronAPI?.radio;
            if (bridge) {
                const analyzed = (await bridge.tracks()) ?? [];
                // 分析快照可能包含「不在当前曲库」的曲目（分析时扫过、后来没加进曲库），
                // 这里只保留曲库里真实存在的，保证与「我的音乐」数量一致
                this.radioTracks = analyzed.filter((item) =>
                    this.libraryByPath.has(String(item.path).toLowerCase())
                );
            }
        } catch (error) {
            console.warn('⚠️ 风格分类页数据加载失败:', error);
        } finally {
            this.loading = false;
        }
    }

    private groups(): Array<{key: string; label: string; tracks: RadioTrackLike[]}> {
        const buckets = new Map<string, RadioTrackLike[]>();
        for (const track of this.radioTracks) {
            const raw = (this.mode === 'style' ? track.style : track.mood) || '';
            if (!raw) continue;
            // 情绪按语义聚成 5 组，避免 16 张碎片化卡片
            const key = this.mode === 'mood' ? moodGroupLabel(raw) : raw;
            const list = buckets.get(key) ?? [];
            list.push(track);
            buckets.set(key, list);
        }
        return Array.from(buckets.entries())
            .map(([key, tracks]) => ({
                key,
                label: this.mode === 'style' ? (STYLE_LABELS[key] ?? key) : key,
                tracks
            }))
            .sort((a, b) => b.tracks.length - a.tracks.length);
    }

    private render(): void {
        const groups = this.groups();
        const total = this.radioTracks.length;
        const selected = groups.find((group) => group.key === this.selectedGroup) ?? null;
        const codeLabel = this.mode === 'style' ? 'GENRES' : 'MOODS';

        this.element.innerHTML = `
            <div class="style-page-inner">
                <div class="page-header style-page-header">
                    <h1 class="page-title">风格分类</h1>
                    <p class="page-subtitle">按音频分析标签归类，共 ${total} 首已分析曲目</p>
                    <span class="style-page-code">${codeLabel} / ${groups.length} STYLES · ${total} TRACKS</span>
                    <button class="style-analyze-btn" id="analyze-style-btn" data-role="analyze-btn"
                            title="分析曲库（情绪 / 风格 / BPM）">
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M3,10h2v4H3zM7,6h2v12H7zM11,3h2v18h-2zM15,7h2v10h-2zM19,10h2v4h-2z"/>
                        </svg>
                        <span>分析曲库</span>
                    </button>
                    <div class="style-mode-switch">
                        <button class="style-mode-btn ${this.mode === 'style' ? 'active' : ''}" data-mode="style">按风格</button>
                        <button class="style-mode-btn ${this.mode === 'mood' ? 'active' : ''}" data-mode="mood">按情绪</button>
                    </div>
                </div>
                <div class="style-grid">
                    ${groups.map((group) => `
                        <div class="style-card ${group.key === this.selectedGroup ? 'active' : ''}" data-key="${this.escape(group.key)}">
                            <span class="style-card-name">${this.escape(group.label)}</span>
                            <span class="style-card-count">${group.tracks.length} 首</span>
                        </div>
                    `).join('')}
                </div>
                <div class="style-track-list">
                    ${selected ? `
                        <div class="style-group-header">
                            <div class="style-group-title">${this.escape(selected.label)}</div>
                            <div class="style-group-count">${selected.tracks.length} 首</div>
                            <button class="style-play-all-btn" data-role="play-all">播放全部</button>
                        </div>
                        ${this.renderTrackList(selected.tracks)}
                    ` : '<div class="style-empty">点击上方分类查看曲目</div>'}
                </div>
            </div>
        `;

        this.element.querySelectorAll<HTMLElement>('.style-mode-btn').forEach((button) => {
            button.addEventListener('click', () => {
                const mode = button.dataset.mode as GroupMode;
                if (mode === this.mode) return;
                this.mode = mode;
                this.selectedGroup = null;
                this.render();
            });
        });

        this.element.querySelectorAll<HTMLElement>('.style-card').forEach((card) => {
            card.addEventListener('click', () => {
                this.selectedGroup = card.dataset.key ?? null;
                this.render();
            });
        });

        this.element.querySelectorAll<HTMLElement>('.style-track-row').forEach((row) => {
            row.addEventListener('dblclick', () => {
                void this.playGroup(row.dataset.index ?? '0');
            });
            row.addEventListener('contextmenu', (event: MouseEvent) => {
                event.preventDefault();
                const group = this.groups().find((item) => item.key === this.selectedGroup);
                const index = Number.parseInt(row.dataset.index ?? '-1', 10);
                const item = group?.tracks[index];
                if (!item) return;
                requestSongContextMenu({
                    x: event.clientX,
                    y: event.clientY,
                    track: this.toPlayableTrack(item),
                    index,
                    context: 'style'
                });
            });
        });

        this.element.querySelector('[data-role="play-all"]')?.addEventListener('click', () => {
            void this.playGroup('0');
        });

        // render() 会整体重建 innerHTML（切「按风格/按情绪」也走这里）：分析按钮需重新绑定
        bindAnalysisButton();
    }

    private renderTrackList(tracks: RadioTrackLike[]): string {
        return tracks.map((track, index) => {
            // 分析快照的 title 往往只是文件名（可能含“艺术家-歌名”，顺序不固定），
            // 展示时优先用曲库里的完整元数据，避免标题与艺术家看起来对调/重复。
            const libraryTrack = this.libraryByPath.get(String(track.path).toLowerCase());
            const displayTitle = libraryTrack?.title || track.title || track.path;
            const displayArtist = libraryTrack?.artist || track.artist || '';
            return `
            <div class="style-track-row" data-index="${index}">
                <div>
                    <div class="style-track-title">${this.escape(displayTitle)}</div>
                    <div class="style-track-artist">${this.escape(track.mood || '')}</div>
                </div>
                <div class="style-track-artist">${this.escape(displayArtist)}</div>
                <div class="style-track-meta">${track.tempo ? Math.round(track.tempo) + ' BPM' : ''}</div>
            </div>
        `;
        }).join('');
    }

    private async playGroup(startIndex: string): Promise<void> {
        const groups = this.groups();
        const group = groups.find((item) => item.key === this.selectedGroup);
        if (!group) return;

        const tracks: Track[] = group.tracks.map((item) => this.toPlayableTrack(item));
        const index = Math.min(Math.max(Number.parseInt(startIndex, 10) || 0, 0), tracks.length - 1);
        if (index < 0) return;

        try {
            await playbackController.setPlaylist(tracks, index);
            await playbackController.loadTrack(String(tracks[index].filePath));
            await playbackController.play();
        } catch (error) {
            console.warn('⚠️ 风格分类页播放失败:', error);
        }
    }

    /** 优先用音乐库里的完整元数据（封面/时长），缺的用分析快照兜底 */
    private toPlayableTrack(item: RadioTrackLike): Track {
        const fromLibrary = this.libraryByPath.get(String(item.path).toLowerCase());
        if (fromLibrary) return fromLibrary;
        return {
            filePath: item.path,
            title: item.title || item.path,
            artist: item.artist || '',
            album: item.album || '',
            duration: item.duration ?? 0
        } as Track;
    }

    private escape(text: string): string {
        return String(text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }
}
