/**
 * 首页组件
 *
 * 结构：一块「工作室台面」式的页头（问候 / 曲库账目 / 操作）+ 一块实时频谱舞台。
 * 频谱数据来自 Rust 引擎（native getSpectrum → IPC），拿不到时退回程序化包络。
 */

import {Component} from "@ui/base/Component";
import {homeLibraryActionService} from "@/features/library/service/HomeLibraryActionService";
import {libraryPageDataService} from "@/features/library/service/LibraryPageDataService";
import {playbackUiStateService} from "@/features/playback/service/PlaybackUiStateService";
import {nativeAudioGateway} from "@/infrastructure/electron";
import {showToast} from "@utils/index.js";
import {bindAnalysisButton} from "@/features/radio/AnalysisButtonController";
import type {Track} from "@api/types/library";

/** 频谱柱数量（与 Rust 侧 getSpectrum() 的 64 段对齐） */
const SPECTRUM_BAR_COUNT = 64;
/** 每帧最大时间步长，防止切后台回来时跳变 */
const MAX_FRAME_DELTA = 0.05;
/** 频谱轮询间隔（毫秒）：25Hz 足够，避免 IPC 太密 */
const SPECTRUM_POLL_INTERVAL_MS = 40;
/** 超过这个时间没拿到新数据就不再用旧频谱 */
const SPECTRUM_STALE_MS = 600;
/** 「正在播放」文字信息的刷新间隔 */
const NOW_PLAYING_REFRESH_MS = 500;

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 按小时给出问候语 */
function greetingForHour(hour: number): string {
    if (hour < 5) return '夜深了';
    if (hour < 9) return '早上好';
    if (hour < 11) return '上午好';
    if (hour < 13) return '中午好';
    if (hour < 17) return '下午好';
    if (hour < 19) return '傍晚好';
    return '晚上好';
}

/** 账目里的时长：7时9分 / 42分 */
function formatLedgerDuration(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return '—';
    const totalMinutes = Math.round(seconds / 60);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours > 0) return `${hours}时${minutes}分`;
    return `${minutes}分`;
}

/**
 * 曲库总量是否有效：数字要 > 0；时长是字符串，空值与 `—` 视为未知。
 */
function isUsableTotal(total: number | string): boolean {
    if (typeof total === 'number') return Number.isFinite(total) && total > 0;
    const text = String(total ?? '').trim();
    return text.length > 0 && text !== '—';
}

/**
 * 账目数字的「当前 / 总数」形态：`37/125`、`2时7分/9时33分`。
 *
 * - 总数有效：统一显示 `${value}/${total}`（两边相等也照旧显示，保持一致）；
 * - 总数无效（曲库还没加载出来）：只显示当前值，避免出现 `37/0`、`2时7分/—`。
 */
function pairText(value: number | string, total: number | string): string {
    const valueText = String(value ?? '').trim();
    const left = valueText.length > 0 ? valueText : '0';
    if (!isUsableTotal(total)) return left;
    return `${left}/${total}`;
}

/** 页头日期：2026.12.02 周三 */
function formatHeroDate(date: Date): string {
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())} ${WEEKDAYS[date.getDay()]}`;
}

class HomePage extends Component {
    private container: any;
    private tracks: Track[];
    recentTracks: Track[];
    _lastTracksHash: string | null;
    private visualizationAnimation: number | null;
    private visualizationResizeObserver: ResizeObserver | null;
    private visualizationLevels: number[];
    private visualizationPhase: number;
    private visualizationLastFrameTime: number;
    /** 最近一次从原生引擎拿到的真实频谱（64 段 0..1） */
    private spectrumData: number[] | null;
    private spectrumFetchedAt: number;
    private spectrumRequestInFlight: boolean;
    private spectrumLastRequestAt: number;
    /** 「正在播放」文案缓存，避免每帧改 DOM */
    private nowPlayingSignature: string;
    private nowPlayingCheckedAt: number;
    /** 播放状态订阅（队列变化 → 刷新账目） */
    private unsubscribePlayback: (() => void) | null;
    /** 曲库总量缓存：只随 this.tracks 变化重算，队列变化时不重算 */
    private libraryTotals: {tracks: number; artists: number; albums: number; duration: string};

    constructor(container: string | Element | null) {
        super(container);
        this.container = this.element;
        this.tracks = [];
        this.recentTracks = [];
        this._lastTracksHash = null; // 防重复机制
        this.visualizationAnimation = null;
        this.visualizationResizeObserver = null;
        this.visualizationLevels = [];
        this.visualizationPhase = 0;
        this.visualizationLastFrameTime = 0;
        this.spectrumData = null;
        this.spectrumFetchedAt = 0;
        this.spectrumRequestInFlight = false;
        this.spectrumLastRequestAt = 0;
        this.nowPlayingSignature = '';
        this.nowPlayingCheckedAt = 0;
        this.unsubscribePlayback = null;
        this.libraryTotals = {tracks: 0, artists: 0, albums: 0, duration: '—'};
        this.setupElements();
    }

    async show(): Promise<void> {
        if (this.element) {
            (this.element as HTMLElement).style.display = 'block';
        }

        // 只有在没有tracks数据时才获取，避免重复调用
        if (!this.tracks || this.tracks.length === 0) {
            this.tracks = await homeLibraryActionService.loadTracks();
            this._lastTracksHash = this._generateTracksHash(this.tracks);
        }

        this.render();
    }

    // 生成tracks的简单哈希值
    _generateTracksHash(tracks: Track[] | null | undefined): string {
        if (!tracks || tracks.length === 0) return 'empty';
        const sample = tracks.slice(0, 3).map(t => t.filePath || t.title).join('|');
        return `${tracks.length}_${sample}`;
    }

    hide(): void {
        this.stopAudioVisualization();
        if (this.container) {
            this.container.innerHTML = '';
            // #content-area 是多页面共用的节点：hide 只清内容不藏节点，
            // 下一个页面的内容会被"盖"在主页上（历史 bug）。可见性必须一起交还。
            (this.container as HTMLElement).style.display = 'none';
        }
    }

    destroy(): void {
        this.stopAudioVisualization();
        if (this.unsubscribePlayback) {
            this.unsubscribePlayback();
            this.unsubscribePlayback = null;
        }
        super.destroy();
    }

    setupElements(): void {
        this.container = this.element;
    }

    /** 播放队列账目：曲目 / 艺术家 / 专辑 / 总时长（跟着当前队列走，不是整个曲库） */
    getQueueLedger(): {tracks: number; artists: number; albums: number; duration: string} {
        const tracks = playbackUiStateService.getPlaylist() ?? [];
        const artists = new Set<string>();
        const albums = new Set<string>();
        let duration = 0;
        for (const track of tracks) {
            artists.add(track.artist || '未知艺术家');
            albums.add(`${track.albumArtist || track.artist || '未知艺术家'}::${track.album || '未知专辑'}`);
            duration += Number(track.duration) || 0;
        }
        return {
            tracks: tracks.length,
            artists: artists.size,
            albums: albums.size,
            duration: formatLedgerDuration(duration)
        };
    }

    /**
     * 刷新「曲库总量」缓存。
     *
     * `this.tracks` 就是整个曲库（`loadTracks()` 返回全量），因此这里直接复用
     * `libraryPageDataService` 的去重规则（艺术家按分隔符拆分、专辑键 = 名称 + 专辑艺术家），
     * 保证首页数字和「艺术家页 / 专辑页」对得上，不另写一套。
     */
    refreshLibraryTotals(): void {
        const tracks = this.tracks ?? [];
        let durationSeconds = 0;
        for (const track of tracks) {
            durationSeconds += Number(track.duration) || 0;
        }
        this.libraryTotals = {
            tracks: tracks.length,
            artists: libraryPageDataService.buildArtists(tracks).length,
            albums: libraryPageDataService.buildAlbums(tracks).length,
            duration: formatLedgerDuration(durationSeconds)
        };
    }

    /** 队列变化时只更新账目数字，不重建整页（避免频谱画布重启） */
    updateLedgerDom(): void {
        if (!this.container) return;
        const ledger = this.getQueueLedger();
        const totals = this.libraryTotals;
        const values: Array<[string, string]> = [
            ['tracks', pairText(ledger.tracks, totals.tracks)],
            ['artists', pairText(ledger.artists, totals.artists)],
            ['albums', pairText(ledger.albums, totals.albums)],
            ['duration', pairText(ledger.duration, totals.duration)]
        ];
        for (const [role, text] of values) {
            const el = this.container.querySelector(`[data-role="ledger-${role}"]`) as HTMLElement | null;
            if (el && el.textContent !== text) el.textContent = text;
        }
    }

    /** 订阅播放状态，队列变动时刷新账目 */
    watchPlaybackQueue(): void {
        if (this.unsubscribePlayback) return;
        this.unsubscribePlayback = playbackUiStateService.subscribe(() => {
            this.updateLedgerDom();
        });
    }

    // 事件监听
    setupHomeEventListeners(): void {
        if (!this.container) return;

        const toggleVisualizerBtn = this.container.querySelector('#toggle-visualizer');
        if (toggleVisualizerBtn) {
            toggleVisualizerBtn.addEventListener('click', () => {
                this.toggleAudioVisualizer();
            });
        }
    }

    /** 开 / 关频谱（按钮状态与 canvas 的 .active 类保持同步） */
    toggleAudioVisualizer(): void {
        if (!this.container) return;

        const stage = this.container.querySelector('.spectrum-stage') as HTMLElement | null;
        const visualizer = this.container.querySelector('#audio-visualizer') as HTMLElement | null;
        const button = this.container.querySelector('#toggle-visualizer') as HTMLElement | null;
        if (!visualizer || !stage) return;

        const isActive = visualizer.classList.contains('active');
        if (isActive) {
            visualizer.classList.remove('active');
            stage.classList.add('is-paused');
            button?.classList.remove('active');
            button?.setAttribute('aria-pressed', 'false');
            this.stopAudioVisualization();
        } else {
            visualizer.classList.add('active');
            stage.classList.remove('is-paused');
            button?.classList.add('active');
            button?.setAttribute('aria-pressed', 'true');
            this.startAudioVisualization();
        }
    }

    startAudioVisualization(): void {
        if (!this.container) return;
        this.stopAudioVisualization();

        const canvas = this.container.querySelector('#audio-visualizer') as HTMLCanvasElement | null;
        if (!canvas) return;

        const ctx = canvas.getContext('2d', {alpha: true});
        if (!ctx) return;

        this.visualizationLevels = new Array(SPECTRUM_BAR_COUNT).fill(0) as number[];
        this.visualizationPhase = 0;
        this.visualizationLastFrameTime = 0;

        // 按 devicePixelRatio 设置位图尺寸，否则高分屏上线条会发虚
        const resizeCanvas = (): void => {
            const rect = canvas.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;
            const dpr = Math.min(window.devicePixelRatio || 1, 2);
            const nextWidth = Math.round(rect.width * dpr);
            const nextHeight = Math.round(rect.height * dpr);
            if (canvas.width !== nextWidth || canvas.height !== nextHeight) {
                canvas.width = nextWidth;
                canvas.height = nextHeight;
            }
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        };

        resizeCanvas();
        if (typeof ResizeObserver !== 'undefined') {
            this.visualizationResizeObserver = new ResizeObserver(() => resizeCanvas());
            this.visualizationResizeObserver.observe(canvas);
        }

        const animate = (timestamp: number): void => {
            const delta = this.visualizationLastFrameTime > 0
                ? Math.min(MAX_FRAME_DELTA, (timestamp - this.visualizationLastFrameTime) / 1000)
                : MAX_FRAME_DELTA;
            this.visualizationLastFrameTime = timestamp;

            resizeCanvas();
            if (!document.hidden) {
                this.pollSpectrum();
                this.refreshNowPlaying(timestamp);
                this.drawSpectrumFrame(ctx, canvas.clientWidth, canvas.clientHeight, delta);
            }
            this.visualizationAnimation = this.requestAnimationFrameManaged(animate);
        };

        this.visualizationAnimation = this.requestAnimationFrameManaged(animate);
    }

    stopAudioVisualization(): void {
        if (this.visualizationAnimation !== null) {
            this.cancelAnimationFrameManaged(this.visualizationAnimation);
            this.visualizationAnimation = null;
        }
        if (this.visualizationResizeObserver) {
            this.visualizationResizeObserver.disconnect();
            this.visualizationResizeObserver = null;
        }
        this.visualizationLastFrameTime = 0;
    }

    /**
     * 轮询原生引擎的实时频谱（节流 + 单飞）。
     *
     * 失败/引擎未初始化时静默回退到程序化包络，不影响可视化的显示。
     */
    pollSpectrum(): void {
        if (this.spectrumRequestInFlight) return;
        const now = performance.now();
        if (now - this.spectrumLastRequestAt < SPECTRUM_POLL_INTERVAL_MS) return;
        if (!nativeAudioGateway.isAvailable()) return;
        if (typeof nativeAudioGateway.api.getSpectrum !== 'function') return;

        this.spectrumLastRequestAt = now;
        this.spectrumRequestInFlight = true;
        nativeAudioGateway.api.getSpectrum()
            .then((result) => {
                if (result?.success && Array.isArray(result.spectrum) && result.spectrum.length > 0) {
                    this.spectrumData = result.spectrum.map((value) => Math.min(1, Math.max(0, Number(value) || 0)));
                    this.spectrumFetchedAt = performance.now();
                }
            })
            .catch(() => {
                // 引擎未初始化 / IPC 失败：保持最后一次数据，超时后回退
            })
            .finally(() => {
                this.spectrumRequestInFlight = false;
            });
    }

    /** 最近一次真实频谱是否还新鲜 */
    isSpectrumFresh(): boolean {
        return !!this.spectrumData
            && this.spectrumData.length > 0
            && performance.now() - this.spectrumFetchedAt < SPECTRUM_STALE_MS;
    }

    /** 频谱舞台右上角的「正在播放」：状态变化时才改 DOM */
    refreshNowPlaying(timestamp: number): void {
        if (timestamp - this.nowPlayingCheckedAt < NOW_PLAYING_REFRESH_MS) return;
        this.nowPlayingCheckedAt = timestamp;
        if (!this.container) return;

        const current = playbackUiStateService.getCurrentTrackSnapshot();
        const playing = playbackUiStateService.isPlaying();
        const trackLabel = current
            ? `${current.title || '未知曲目'}${current.artist ? ` — ${current.artist}` : ''}`
            : '未播放';
        const signature = `${playing ? 'playing' : 'idle'}|${trackLabel}`;
        if (signature === this.nowPlayingSignature) return;
        this.nowPlayingSignature = signature;

        const stage = this.container.querySelector('.spectrum-stage') as HTMLElement | null;
        const trackEl = this.container.querySelector('[data-role="spectrum-track"]') as HTMLElement | null;
        if (trackEl) trackEl.textContent = trackLabel;
        if (stage) stage.classList.toggle('is-playing', playing);
    }

    /**
     * 画一帧频谱：以中线为轴的上下对称柱状频谱（不再做浮动卡片，直接铺在页面上）。
     *
     * 有真实频谱（Rust 引擎，64 段 0..1）就用真实数据；
     * 否则用程序化包络（三层正弦）兜底，保证没有音频时画面也不是死的。
     */
    drawSpectrumFrame(ctx: CanvasRenderingContext2D, width: number, height: number, delta: number): void {
        if (width <= 0 || height <= 0) return;

        const playing = playbackUiStateService.isPlaying();
        const freshSpectrum = this.isSpectrumFresh() ? this.spectrumData : null;
        const freshEnergy = freshSpectrum ? Math.max(...freshSpectrum) : 0;
        const realSpectrum = freshSpectrum && (playing || freshEnergy > 0.03) ? freshSpectrum : null;
        const realCount = realSpectrum?.length ?? 0;

        this.visualizationPhase += delta * (playing ? 2.2 : 1.1);
        const phase = this.visualizationPhase;

        const dark = document.documentElement.getAttribute('data-theme') === 'dark';
        const centerY = height * 0.5;
        const maxHalfHeight = Math.max(12, height * 0.42);
        const count = this.visualizationLevels.length;
        const slot = width / count;
        const barWidth = Math.max(2, slot * 0.52);
        const smooth = Math.min(1, delta * (realSpectrum ? 16 : 10));

        ctx.clearRect(0, 0, width, height);

        // 刻度线：中轴 + 上下各一条，弱到只提供结构感
        ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(16, 18, 22, 0.07)';
        ctx.lineWidth = 1;
        for (const offset of [0, -0.5, 0.5]) {
            const y = Math.round(centerY + maxHalfHeight * offset) + 0.5;
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(width, y);
            ctx.stroke();
        }

        // 上半：尖端亮；下半：镜像、更淡
        const upperGradient = ctx.createLinearGradient(0, centerY - maxHalfHeight, 0, centerY);
        const lowerGradient = ctx.createLinearGradient(0, centerY, 0, centerY + maxHalfHeight);
        if (dark) {
            upperGradient.addColorStop(0, 'rgba(198, 218, 255, 0.95)');
            upperGradient.addColorStop(0.6, 'rgba(122, 160, 255, 0.55)');
            upperGradient.addColorStop(1, 'rgba(122, 160, 255, 0.10)');
            lowerGradient.addColorStop(0, 'rgba(122, 160, 255, 0.10)');
            lowerGradient.addColorStop(0.6, 'rgba(122, 160, 255, 0.38)');
            lowerGradient.addColorStop(1, 'rgba(198, 218, 255, 0.50)');
        } else {
            upperGradient.addColorStop(0, 'rgba(51, 94, 234, 0.92)');
            upperGradient.addColorStop(0.6, 'rgba(51, 94, 234, 0.45)');
            upperGradient.addColorStop(1, 'rgba(51, 94, 234, 0.08)');
            lowerGradient.addColorStop(0, 'rgba(51, 94, 234, 0.08)');
            lowerGradient.addColorStop(0.6, 'rgba(51, 94, 234, 0.30)');
            lowerGradient.addColorStop(1, 'rgba(51, 94, 234, 0.50)');
        }

        for (let index = 0; index < count; index++) {
            let target: number;
            if (realSpectrum) {
                // 段数不一致时按比例取样（正常都是 64 段）
                const sourceIndex = Math.min(realCount - 1, Math.floor((index / count) * realCount));
                target = realSpectrum[sourceIndex] ?? 0;
            } else {
                const ratio = count === 1 ? 0 : index / (count - 1);
                const tilt = 0.30 + 0.70 * Math.pow(1 - ratio, 0.6);
                const swell = 0.5 + 0.5 * Math.sin(phase * 1.7 + index * 0.38 + Math.sin(phase * 0.6 + index * 0.11) * 1.4);
                const jitter = 0.55 + 0.45 * Math.sin(phase * (2.3 + (index % 9) * 0.21) + index * 1.7);
                target = Math.min(1, (playing ? 1 : 0.3) * tilt * (0.28 + 0.72 * swell * jitter));
            }

            const level = this.visualizationLevels[index] + (target - this.visualizationLevels[index]) * smooth;
            this.visualizationLevels[index] = level;

            const halfHeight = Math.max(1, level * maxHalfHeight);
            const left = index * slot + (slot - barWidth) / 2;
            const radius = Math.min(1.5, barWidth / 2);

            ctx.fillStyle = upperGradient;
            this.barPath(ctx, left, centerY - halfHeight, barWidth, halfHeight, radius, true);
            ctx.fill();

            ctx.fillStyle = lowerGradient;
            this.barPath(ctx, left, centerY, barWidth, halfHeight, radius, false);
            ctx.fill();
        }
    }

    /** 柱体路径：roundTop 为 true 时圆上端（向上生长），否则圆下端（镜像倒影） */
    barPath(
        ctx: CanvasRenderingContext2D,
        x: number,
        y: number,
        width: number,
        height: number,
        radius: number,
        roundTop = true
    ): void {
        const r = Math.max(0, Math.min(radius, width / 2, height));
        ctx.beginPath();
        if (roundTop) {
            ctx.moveTo(x, y + height);
            ctx.lineTo(x, y + r);
            ctx.quadraticCurveTo(x, y, x + r, y);
            ctx.lineTo(x + width - r, y);
            ctx.quadraticCurveTo(x + width, y, x + width, y + r);
            ctx.lineTo(x + width, y + height);
        } else {
            ctx.moveTo(x, y);
            ctx.lineTo(x, y + height - r);
            ctx.quadraticCurveTo(x, y + height, x + r, y + height);
            ctx.lineTo(x + width - r, y + height);
            ctx.quadraticCurveTo(x + width, y + height, x + width, y + height - r);
            ctx.lineTo(x + width, y);
        }
        ctx.closePath();
    }

    render(): void {
        if (!this.container) return;

        const now = new Date();
        // 队列账目跟着播放队列走；总数来自曲库，先在拼 markup 前刷新一次缓存
        this.refreshLibraryTotals();
        const ledger = this.getQueueLedger();
        const greeting = greetingForHour(now.getHours());
        const dateLabel = formatHeroDate(now);

        this.container.innerHTML = `
            <div class="page-content clean-home">
                <header class="home-hero">
                    <div class="home-eyebrow">
                        <span class="home-brand">MusicBox</span>
                        <span class="home-date">${dateLabel}</span>
                    </div>

                    <h1 class="home-greeting">${greeting}<span class="home-greeting-mark">.</span></h1>

                    <div class="home-ledger">
                        <div class="home-ledger-item">
                            <span class="home-ledger-label">曲目</span>
                            <span class="home-ledger-value" data-role="ledger-tracks">${pairText(ledger.tracks, this.libraryTotals.tracks)}</span>
                        </div>
                        <div class="home-ledger-item">
                            <span class="home-ledger-label">艺术家</span>
                            <span class="home-ledger-value" data-role="ledger-artists">${pairText(ledger.artists, this.libraryTotals.artists)}</span>
                        </div>
                        <div class="home-ledger-item">
                            <span class="home-ledger-label">专辑</span>
                            <span class="home-ledger-value" data-role="ledger-albums">${pairText(ledger.albums, this.libraryTotals.albums)}</span>
                        </div>
                        <div class="home-ledger-item">
                            <span class="home-ledger-label">总时长</span>
                            <span class="home-ledger-value" data-role="ledger-duration">${pairText(ledger.duration, this.libraryTotals.duration)}</span>
                        </div>

                        <div class="home-actions">
                            <button class="home-action primary" id="scan-folder-btn">
                                <svg viewBox="0 0 24 24" aria-hidden="true">
                                    <path d="M10,4H4C2.89,4 2,4.89 2,6V18A2,2 0 0,0 4,20H20A2,2 0 0,0 22,18V8C22,6.89 21.1,6 20,6H12L10,4Z"/>
                                </svg>
                                <span>扫描文件夹</span>
                            </button>
                            <button class="home-action" id="refresh-library-btn"
                                    title="重新扫描已添加的音乐文件夹，查找新歌">
                                <svg viewBox="0 0 24 24" aria-hidden="true">
                                    <path d="M17.65,6.35C16.2,4.9 14.21,4 12,4A8,8 0 0,0 4,12A8,8 0 0,0 12,20C15.73,20 18.84,17.45 19.73,14H17.65C16.83,16.33 14.61,18 12,18A6,6 0 0,1 6,12A6,6 0 0,1 12,6C13.66,6 15.14,6.69 16.22,7.78L13,11H20V4L17.65,6.35Z"/>
                                </svg>
                                <span>刷新曲库</span>
                            </button>
                            <button class="home-action" id="analyze-home-btn" data-role="analyze-btn"
                                    title="分析曲库（情绪 / 风格 / BPM）">
                                <svg viewBox="0 0 24 24" aria-hidden="true">
                                    <path d="M3,10h2v4H3zM7,6h2v12H7zM11,3h2v18h-2zM15,7h2v10h-2zM19,10h2v4h-2z"/>
                                </svg>
                                <span>分析曲库</span>
                            </button>
                        </div>
                    </div>
                </header>

                <section class="spectrum-stage" aria-label="实时频谱">
                    <div class="spectrum-head">
                        <div class="spectrum-title">
                            <span class="spectrum-name">实时频谱</span>
                        </div>
                        <div class="spectrum-now">
                            <span class="spectrum-dot" aria-hidden="true"></span>
                            <span class="spectrum-track" data-role="spectrum-track">未播放</span>
                        </div>
                        <button class="spectrum-toggle active" id="toggle-visualizer" title="开 / 关频谱" aria-pressed="true">
                            <svg viewBox="0 0 24 24" aria-hidden="true">
                                <path d="M3,2H5V22H3V2M7,12H9V22H7V12M11,6H13V22H11V6M15,9H17V22H15V9M19,13H21V22H19V13Z"/>
                            </svg>
                        </button>
                    </div>

                    <div class="spectrum-canvas-wrap">
                        <canvas id="audio-visualizer" class="audio-visualizer active"></canvas>
                    </div>

                    <div class="spectrum-axis" aria-hidden="true">
                        <span>63</span><span>125</span><span>250</span><span>500</span>
                        <span>1k</span><span>2k</span><span>4k</span><span>8k</span><span>16k</span>
                    </div>
                </section>
            </div>
        `;

        this.setupPageEventListeners();
        this.nowPlayingSignature = '';
        this.nowPlayingCheckedAt = 0;
        this.watchPlaybackQueue();
        this.refreshNowPlaying(performance.now());
        this.startAudioVisualization();
    }

    setupPageEventListeners(): void {
        if (!this.container) return;

        this.setupHomeEventListeners();

        // 扫描文件夹按钮
        const scanBtn = this.container.querySelector('#scan-folder-btn') as HTMLButtonElement | null;
        if (scanBtn) {
            scanBtn.addEventListener('click', async () => {
                const labelEl = scanBtn.querySelector('span');
                const originalLabel = labelEl?.textContent ?? '扫描文件夹';
                // 立刻进入「扫描中」：禁用按钮 + 换文案，避免连点重复扫描
                scanBtn.disabled = true;
                scanBtn.classList.add('is-scanning');
                if (labelEl) labelEl.textContent = '扫描中…';

                try {
                    const beforeCount = this.tracks?.length ?? 0;
                    const result = await homeLibraryActionService.scanSelectedFolder();

                    if (result.cancelled) {
                        // 用户主动取消：不打扰
                        return;
                    }

                    if (result.failed) {
                        showToast('扫描失败：目录读取或解析出错，请重试', 'error', 3000);
                        return;
                    }

                    const total = result.tracks.length;
                    const added = typeof result.added === 'number' ? result.added : Math.max(0, total - beforeCount);
                    showToast(
                        added > 0
                            ? `扫描完成：新增 ${added} 首，曲库共 ${total} 首`
                            : `扫描完成：没有发现新歌曲，曲库共 ${total} 首`,
                        'success'
                    );

                    if (result.changed) {
                        this.tracks = result.tracks;
                        this.render();
                    }
                } catch (error) {
                    console.error('❌ 扫描文件夹失败:', error);
                    showToast('扫描失败：目录读取或解析出错，请重试', 'error', 3000);
                } finally {
                    // 异常 / 取消 / 成功都要复原，别让按钮卡在扫描中
                    scanBtn.disabled = false;
                    scanBtn.classList.remove('is-scanning');
                    const restoreEl = scanBtn.querySelector('span');
                    if (restoreEl) restoreEl.textContent = originalLabel;
                }
            });
        }

        // 刷新曲库按钮：重新扫描已登记的音乐文件夹
        const refreshBtn = this.container.querySelector('#refresh-library-btn') as HTMLButtonElement | null;
        if (refreshBtn) {
            refreshBtn.addEventListener('click', async () => {
                const labelEl = refreshBtn.querySelector('span');
                const originalLabel = labelEl?.textContent ?? '刷新曲库';
                // 立刻进入「刷新中」：禁用按钮 + 换文案，避免连点重复扫描
                refreshBtn.disabled = true;
                refreshBtn.classList.add('is-scanning');
                if (labelEl) labelEl.textContent = '刷新中…';

                try {
                    const beforeCount = this.tracks?.length ?? 0;
                    const result = await homeLibraryActionService.refreshLibrary();

                    if (result.noFolders) {
                        showToast('还没有添加音乐文件夹，请先点击「扫描文件夹」', 'info', 3200);
                        return;
                    }

                    if (result.failed) {
                        showToast('刷新失败：已添加的音乐文件夹无法读取或解析，请重试', 'error', 3000);
                        return;
                    }

                    const total = result.tracks.length;
                    const added = typeof result.added === 'number' ? result.added : Math.max(0, total - beforeCount);
                    const failedFolders = result.failedFolders ?? 0;
                    const failureNote = failedFolders > 0 ? `（${failedFolders} 个文件夹扫描失败）` : '';
                    showToast(
                        added > 0
                            ? `刷新完成：新增 ${added} 首，曲库共 ${total} 首${failureNote}`
                            : `刷新完成：没有发现新歌曲，曲库共 ${total} 首${failureNote}`,
                        failedFolders > 0 ? 'info' : 'success',
                        3000
                    );

                    if (result.changed) {
                        this.tracks = result.tracks;
                        this.render();
                    }
                } catch (error) {
                    console.error('❌ 刷新曲库失败:', error);
                    showToast('刷新失败：目录读取或解析出错，请重试', 'error', 3000);
                } finally {
                    // 异常 / 成功都要复原，别让按钮卡在刷新中
                    refreshBtn.disabled = false;
                    refreshBtn.classList.remove('is-scanning');
                    const restoreEl = refreshBtn.querySelector('span');
                    if (restoreEl) restoreEl.textContent = originalLabel;
                }
            });
        }

        // 首页每次 render 都会重建 DOM：分析按钮必须重新绑定（控制器内部幂等）
        bindAnalysisButton();
    }
}

export {HomePage};

