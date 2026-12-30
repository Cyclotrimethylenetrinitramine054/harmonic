import {EventEmitter} from '@utils/index.js';
import {audioGateway} from '@/infrastructure/electron/AudioGateway';
import {cacheManager} from "@/shared/cache";
import {PlaybackQueue} from '@/features/playback/domain';
import {
    computeAppendedQueue,
    computeInsertTracksAfterCurrent,
    computeQueueAfterRemoval
} from '@/features/playback/domain/queueOperations';
import {AudioEngineAdapter} from '@/features/playback/service/AudioEngineAdapter';
import type {AudioEngineManagerBridge, AudioEngineType} from '@/features/playback/service/AudioEngineAdapter';
import {PlaybackPersistence} from '@/features/playback/service/PlaybackPersistence';
import {PlaybackPositionUpdateCoordinator} from '@/features/playback/service/PlaybackPositionUpdateCoordinator';
import {PlaybackRuntimeState} from '@/features/playback/service/PlaybackRuntimeState';
import {PlaybackStateSynchronizer} from '@/features/playback/service/PlaybackStateSynchronizer';
import {RadioPlanner} from '@/features/radio/RadioPlanner';
import {RadioReorderControl} from '@/features/radio/radioReorderControl';
import {bindRadioExploreSlider, subscribeRadioExplore} from '@/features/radio/radioExploreStore';
import {bindAnalysisButton} from '@/features/radio/AnalysisButtonController';
import {bindCoverContextMenu} from '@/features/radio/CoverContextMenuBinder';
import {bindCoverSourceSettings} from '@/features/radio/coverSourceStore';
import {bindLyricsSourceSettings} from '@/features/mediaAssets/service/lyricsSourceStore';
import {bindDownloadSourcesSettings} from '@/features/downloads';
import {libraryDataService} from '@/features/library/service/LibraryDataService';
import {DesktopLyricsSync} from '@/features/desktopLyrics/service/DesktopLyricsSync';
import {LibraryBridge} from '@/features/library/service/LibraryBridge';
import type {Result} from '@api/types/common';
import type {CacheValidationResult} from '@api/types/events';
import type {DesktopLyricsPlaybackState, PlayMode, PlaybackStateName} from '@api/types/playback';
import type {LyricLine} from '@api/types/lyrics';
import type {DesktopLyricsSettings, MusicBoxSettings, WasapiShareMode} from '@api/types/settings';
import type {Track} from '@api/types/track';

/** Windows 路径比较用：忽略分隔符与大小写差异 */
function normalizeRadioPath(filePath: string): string {
    return filePath.replace(/\//g, '\\').toLowerCase();
}

/** 同一次切歌在引擎回调与 API 主动 emit 之间可能相隔几十到几百毫秒，窗口内视为同一次 */
const TRACK_CHANGED_DEDUPE_MS = 1200;

/** 一次电台重排的结构化结果（供 Agent 桥接等调用方区分「没重排」与「重排失败/超时」） */
export interface RadioReorderOutcome {
    /** 本次调用是否真正启动了重排流程 */
    started: boolean;
    /** 是否成功应用了新的队列顺序 */
    applied: boolean;
    reason:
        | 'completed'
        | 'not-radio'
        | 'planner-unavailable'
        | 'missing-seed'
        | 'queue-too-short'
        | 'busy'
        | 'empty-picks'
        | 'stale'
        | 'seed-mismatch'
        | 'empty-mapped'
        | 'first-mismatch'
        | 'apply-failed'
        | 'failed';
    poolCount: number;
    chainCount: number;
    leftoverCount: number;
}

/**
 * waitForRadioReorder 的返回：completed=false 表示等待未正常落定：
 * - 默认是超时（重排本身仍在后台继续，但稍后会被代次/模式/种子校验拦截）；
 * - aborted=true 表示调用方用 AbortSignal 主动结束等待；
 * - cancelled=true 表示等待期间重排被 invalidateRadioReorders() 作废。
 */
export interface RadioReorderWaitResult {
    completed: boolean;
    outcome: RadioReorderOutcome | null;
    aborted?: boolean;
    cancelled?: boolean;
}

export class MusicBoxAPI extends EventEmitter {
    isInitialized: boolean;
    private readonly playbackRuntimeState: PlaybackRuntimeState;
    queue: PlaybackQueue;
    playbackPersistence: PlaybackPersistence;
    playbackPositionUpdates: PlaybackPositionUpdateCoordinator;
    playbackStateSynchronizer: PlaybackStateSynchronizer;
    desktopLyricsSync: DesktopLyricsSync;
    audioEngineAdapter: AudioEngineAdapter;
    libraryBridge: LibraryBridge;
    progressInterval: ReturnType<typeof setInterval> | null;
    audioEngine: AudioEngineManagerBridge | null;
    audioEngineReady: Promise<void>;
    _trackSwitchLock: boolean;
    _lyricsRequestLock: Set<string>;
    radioPlanner: RadioPlanner;
    private radioApplying = false;
    /** 正在构建（可能已被新代次取代）的电台重排数量 */
    private activeRadioBuilds = 0;
    /** 正在把电台结果写入队列的 setPlaylist promise（新代次应用前需等它收尾） */
    private radioApplyInProgress: Promise<void> | null = null;
    private radioContinuationPending = false;
    /** trackChanged 去重：引擎回调 + API 主动 emit 会对同一次切歌各发一次 */
    private lastTrackChangedKey: string | null = null;
    private lastTrackChangedAt = 0;
    private radioExploreTimer: ReturnType<typeof setTimeout> | null = null;
    private radioReorderTimer: ReturnType<typeof setTimeout> | null = null;
    /** 电台重排代次控制（A5）：新的重排使旧代次失效，等待可超时/中止/被作废 */
    private readonly radioControl = new RadioReorderControl<RadioReorderOutcome>();
    /** 仅对下一次电台重排生效的探索度（请求级，不读写全局 radio-explore 设置） */
    private nextRadioExploreOverride: number | null = null;

    constructor() {
        super();
        this.isInitialized = false;
        this.queue = new PlaybackQueue({
            emit: (event, data) => this.emit(event, data),
            persistPlayMode: (mode) => cacheManager.setLocalCache('playMode', mode)
        });
        // 电台模式：整条播放计划由 RadioPlanner 生成后替换队列
        this.radioPlanner = new RadioPlanner();
        // 设置页的探索度滑杆：拖动后在电台模式下重新生成歌单（防抖，避免拖动过程反复重排）
        bindRadioExploreSlider();
        // 顶栏「分析新歌」按钮：把 Python 分析流水线接到界面上
        bindAnalysisButton();
        // 右键封面（歌词页大图 / 底栏小图）换图
        bindCoverContextMenu();
        // 设置页「封面搜索源」分组
        bindCoverSourceSettings();
        // 设置页「歌词源」分组（TTML / LRC / 自定义模板）
        bindLyricsSourceSettings();
        // 设置页「下载源」分组（MusicFree 插件）
        bindDownloadSourcesSettings();
        subscribeRadioExplore(() => {
            if (this.radioExploreTimer !== null) {
                clearTimeout(this.radioExploreTimer);
            }
            this.radioExploreTimer = setTimeout(() => {
                this.radioExploreTimer = null;
                if (this.playMode === 'radio') {
                    void this.regenerateRadioQueue();
                }
            }, 500);
        });
        this.playbackRuntimeState = new PlaybackRuntimeState({
            playMode: this.queue.getPlayMode()
        });
        this.playbackStateSynchronizer = new PlaybackStateSynchronizer({
            getAudioEngine: () => this.audioEngine,
            runtimeState: this.playbackRuntimeState
        });
        this.playbackPersistence = new PlaybackPersistence({
            getPlaybackState: () => this.playbackRuntimeState.toPlaybackStateSnapshot()
        });
        this.playbackPositionUpdates = new PlaybackPositionUpdateCoordinator({
            emitPositionChanged: (position) => this.emit('positionChanged', position),
            syncDesktopPosition: (position) => this.syncToDesktopLyrics('position', position),
            savePosition: (position) => this.throttledSavePosition(position)
        });
        this.desktopLyricsSync = new DesktopLyricsSync({
            getCurrentState: () => ({
                currentTrack: this.playbackRuntimeState.currentTrack,
                isPlaying: this.playbackRuntimeState.isPlaying,
                position: this.playbackRuntimeState.position
            })
        });
        this.audioEngineAdapter = new AudioEngineAdapter({
            getNextTrackIndex: () => this.getNextTrackIndex(),
            getPreviousTrackIndex: () => this.getPreviousTrackIndex()
        });
        this.libraryBridge = new LibraryBridge({
            emit: (event, data) => this.emit(event, data)
        });

        // 进度跟踪
        this.progressInterval = null;

        // 音频引擎
        this.audioEngine = null;
        this.audioEngineReady = Promise.resolve();

        // 音频切换锁，防止快速切换时的竞态条件
        this._trackSwitchLock = false;

        // 歌词获取去重机制
        this._lyricsRequestLock = new Set(); // 正在请求歌词的歌曲集合

        this.audioEngineReady = this.initializeWebAudio().then(() => {
            this.setupEventListeners();
        });
    }

    async initializeWebAudio(): Promise<void> {
        this.audioEngine = await this.audioEngineAdapter.initializeWebAudio();
    }

    /**

     * 发射 trackChanged，但对「同一 filePath + 短时间窗口」的重复事件幂等。

     *

     * 引擎的 onTrackChanged 回调与 loadTrack/nextTrack/previousTrack 里的主动 emit

     * 会针对同一次切歌各发一次。UI 更新是幂等的，但订阅方把 trackChanged 当作

     * 「播放了一次」来计数（统计页 / 最近播放），重复事件会记成两次播放。

     */

    private emitTrackChangedOnce(track: Track | null): void {

        const key = track?.filePath ? normalizeRadioPath(String(track.filePath)) : '';

        const now = Date.now();

        if (key && key === this.lastTrackChangedKey && now - this.lastTrackChangedAt < TRACK_CHANGED_DEDUPE_MS) {

            return;

        }

        this.lastTrackChangedKey = key;

        this.lastTrackChangedAt = now;

        super.emit('trackChanged', track);

    }


    setupEventListeners(): void {
        // 音频引擎事件监听
        const audioEngine = this.audioEngine;
        if (audioEngine) {
            audioEngine.onTrackChanged = async (track: unknown) => {
                const state = await audioEngine.getStateSnapshot();
                const syncResult = this.playbackStateSynchronizer.applyTrackChangedState(track, state);

                // 只有在引擎索引与API索引不一致时才同步（说明是引擎主动切换的，如自动播放下一首）
                if (syncResult.indexChanged) {
                    console.log(`🔄 API: 音频引擎主动切换歌曲，同步索引: ${syncResult.previousIndex} -> ${this.currentIndex}`);
                    // 自动切歌也要进历史栈，否则随机/电台模式的「不重复」无从判断
                    this.queue.pushHistory(syncResult.previousIndex);
                    this.emit('trackIndexChanged', this.currentIndex);
                }

                this.emitTrackChangedOnce(this.currentTrack);
                await this.syncToDesktopLyrics('track', this.currentTrack);
                this.saveCurrentPlaybackState();

                // 相似电台：记录已播曲目，并为当前曲目预取下一首
                this.prepareRadioNext();
            };

            audioEngine.onPlaybackStateChanged = async (isPlaying: boolean) => {
                this.isPlaying = isPlaying;
                this.emit('playbackStateChanged', isPlaying ? 'playing' : 'paused');
                await this.syncToDesktopLyrics('playbackState', {isPlaying, position: this.position});
                this.saveCurrentPlaybackState();
            };

            audioEngine.onPositionChanged = async (position: number) => {
                this.position = position;
                this.publishPositionChanged(position);
            };

            audioEngine.onVolumeChanged = (volume: number) => {
                this.volume = volume;
                this.emit('volumeChanged', volume);
            };

            audioEngine.onDurationChanged = (filePath: string, duration: number) => {
                console.log('🎵 API: 音频时长更新:', filePath, duration.toFixed(2) + 's');
                this.updateTrackDuration(filePath, duration);
                this.emit('trackDurationUpdated', {filePath, duration});
            };
        } else {
            console.warn('⚠️ API: 音频引擎不可用，无法设置事件监听器');
        }

        // Electron IPC events（仅在音频引擎不可用时使用）
        if (audioGateway.isAvailable()) {
            audioGateway.onTrackChanged((track) => {
                if (!this.audioEngine) {
                    this.currentTrack = track;
                    this.emitTrackChangedOnce(track);
                }
            });

            audioGateway.onPlaybackStateChanged((state) => {
                if (!this.audioEngine) {
                    this.isPlaying = state === 'playing';
                    this.emit('playbackStateChanged', state as PlaybackStateName);
                }
            });

            audioGateway.onPositionChanged((position) => {
                if (!this.audioEngine) {
                    this.position = position;
                    this.publishPositionChanged(position);
                }
            });
        }

        this.libraryBridge.bindEvents();
    }

    // Audio Engine Methods
    async initializeAudio(): Promise<boolean> {
        try {
            await this.audioEngineReady;
            if (this.audioEngine) {
                this.isInitialized = true;
                return true;
            }

            const result = await audioGateway.init();
            this.isInitialized = result;
            return result;
        } catch (error) {
            console.error('Failed to initialize audio engine:', error);
            return false;
        }
    }

    async loadTrack(filePath: string): Promise<boolean> {
        try {
            await this.audioEngineReady;

            if (this.audioEngine) {
                const result = await this.audioEngine.loadTrack(filePath);
                if (result) {
                    // 记录加载前的索引，用于判断是否需要触发 trackIndexChanged
                    const previousIndex = this.currentIndex;
                    await this.playbackStateSynchronizer.syncFromEngine({position: 0});

                    //bug fix: #30 issue
                    // 如果当前索引是-1，尝试在播放列表中查找
                    // 注意：不要从audioEngine同步索引，因为setPlaylist已经设置了正确的索引
                    if (this.currentIndex === -1 && this.playlist.length > 0) {
                        this.currentIndex = this.playlist.findIndex((track) => {
                            const trackPath = track.filePath || track.path;
                            return trackPath === filePath;
                        });

                        // 如果找到了，同步到音频引擎
                        if (this.currentIndex !== -1) {
                            this.audioEngine.currentIndex = this.currentIndex;
                        }
                    } else if (this.currentIndex !== -1) {
                        // 如果已经有正确的索引（由setPlaylist设置），同步到音频引擎
                        this.audioEngine.currentIndex = this.currentIndex;
                    }

                    await this.playbackStateSynchronizer.syncFromEngine({position: 0});

                    this.emitTrackChangedOnce(this.currentTrack);
                    this.emit('durationChanged', this.duration);
                    this.publishPositionChanged(0, 'commit');

                    // 只有在索引真正变化时才触发 trackIndexChanged，避免重复触发
                    if (previousIndex !== this.currentIndex) {
                        console.log(`🔄 API: loadTrack 索引变化: ${previousIndex} -> ${this.currentIndex}`);
                        this.emit('trackIndexChanged', this.currentIndex);
                    }

                    // 同步到桌面歌词
                    await this.syncToDesktopLyrics('track', this.currentTrack);

                    // 更新播放列表中的时长信息
                    this.updateTrackDuration(filePath, this.duration);
                    // 电台模式下重新加载一首歌意味着换了队列起点，需要按相似度重排
                    this.scheduleRadioReorder(filePath);
                    return true;
                }

                return false;
            }

            const result = await audioGateway.loadTrack(filePath);
            if (result) {
                this.currentTrack = await audioGateway.getCurrentTrack();
                this.duration = await audioGateway.getDuration();
                this.position = 0;

                this.emitTrackChangedOnce(this.currentTrack);
                this.emit('durationChanged', this.duration);
                this.publishPositionChanged(0, 'commit');

                // 同步到桌面歌词
                await this.syncToDesktopLyrics('track', this.currentTrack);
                this.scheduleRadioReorder(filePath);
            }

            return result;
        } catch (error) {
            console.error('❌ 加载音频文件失败:', error);
            return false;
        }
    }

    async play(): Promise<boolean> {
        try {
            await this.audioEngineReady;

            if (this.audioEngine) {
                const hasLoadedTrack = await this.ensureAudioEngineTrackLoaded();
                if (!hasLoadedTrack) {
                    console.warn('⚠️ API: 没有可播放的已加载歌曲');
                    return false;
                }

                const result = await this.audioEngine.play();
                if (result) {
                    // 不在这里手动设置状态，让音频引擎的事件回调来处理
                    return true;
                } else {
                    console.log(`❌ API: ${this.getAudioEngineLabel()} 播放失败`);
                }

                return false;
            }

            const result = await audioGateway.play();
            if (result) {
                this.isPlaying = true;
                this.emit('playbackStateChanged', 'playing');
            }
            return result;
        } catch (error) {
            console.error('❌ 播放失败:', error);
            return false;
        }
    }

    private async ensureAudioEngineTrackLoaded(): Promise<boolean> {
        if (!this.audioEngine) {
            return true;
        }

        const state = await this.audioEngine.getStateSnapshot();
        if (state.currentTrack) {
            return true;
        }

        const track = this.getCurrentPlaybackTrack();
        const filePath = this.getTrackFilePath(track);
        if (!filePath) {
            return false;
        }

        console.log('🔄 API: 播放前补加载当前歌曲:', track?.title || filePath);
        const loadResult = await this.loadTrack(filePath);

        if (loadResult && this.position > 0) {
            await this.seek(this.position);
        }

        return loadResult;
    }

    private getCurrentPlaybackTrack(): Track | null {
        if (this.currentTrack) {
            return this.currentTrack;
        }

        if (this.currentIndex >= 0 && this.currentIndex < this.playlist.length) {
            return this.playlist[this.currentIndex];
        }

        return null;
    }

    private getTrackFilePath(track: Track | null | undefined): string | null {
        return track?.filePath || track?.path || null;
    }

    private getAudioEngineLabel(): string {
        return this.audioEngine?.getEngineType() === 'wasapi' ? 'WASAPI Engine' : 'Web Audio Engine';
    }

    async pause(): Promise<boolean> {
        try {
            if (this.audioEngine) {
                const result = await this.audioEngine.pause();
                if (result) {
                    // 不在这里手动设置状态，让音频引擎的事件回调来处理
                    return true;
                } else {
                    console.log(`❌ API: ${this.getAudioEngineLabel()} 暂停失败`);
                }

                return false;
            }

            const result = await audioGateway.pause();
            if (result) {
                this.isPlaying = false;
                this.emit('playbackStateChanged', 'paused');
            }
            return result;
        } catch (error) {
            console.error('Failed to pause:', error);
            return false;
        }
    }

    async stop(): Promise<boolean> {
        try {
            if (this.audioEngine) {
                const result = await this.audioEngine.stop();
                if (result) {
                    this.isPlaying = false;
                    this.position = 0;
                    this.emit('playbackStateChanged', 'stopped');
                    this.publishPositionChanged(0, 'commit');
                }
                return result;
            }

            const result = await audioGateway.stop();
            if (result) {
                this.isPlaying = false;
                this.position = 0;
                this.emit('playbackStateChanged', 'stopped');
                this.publishPositionChanged(0, 'commit');
            }
            return result;
        } catch (error) {
            console.error('Failed to stop:', error);
            return false;
        }
    }

    async seek(position: number): Promise<boolean> {
        try {
            if (this.audioEngine) {
                const result = await this.audioEngine.seek(position);
                if (result) {
                    this.position = position;
                    this.publishPositionChanged(position, 'commit');
                    return true;
                }

                return false;
            }

            const result = await audioGateway.seek(position);
            if (result) {
                this.position = position;
                this.publishPositionChanged(position, 'commit');
            }
            return result;
        } catch (error) {
            console.error('❌ API: seek 失败:', error);
            return false;
        }
    }

    // 设置播放位置
    // seek的别名
    async setPosition(position: number): Promise<boolean> {
        console.log('API: setPosition 被调用，位置:', position);
        return await this.seek(position);
    }

    // 快进
    async seekForward(seconds = 10): Promise<boolean> {
        try {
            const currentPosition = await this.getPosition();
            const duration = this.getDuration();

            if (!duration || duration <= 0) {
                console.warn('⚠️ 无法获取音频时长，跳过快进操作');
                return false;
            }

            // 计算新位置，确保不超过音频总时长
            const newPosition = Math.min(currentPosition + seconds, duration - 0.1);
            return await this.seek(newPosition);
        } catch (error) {
            console.error('❌ 快进失败:', error);
            return false;
        }
    }

    // 回退
    async seekBackward(seconds = 10): Promise<boolean> {
        try {
            const currentPosition = await this.getPosition();

            // 计算新位置，确保不小于0
            const newPosition = Math.max(currentPosition - seconds, 0);
            return await this.seek(newPosition);
        } catch (error) {
            console.error('❌ 回退失败:', error);
            return false;
        }
    }

    async setVolume(volume: number): Promise<boolean> {
        try {
            if (this.audioEngine) {
                const result = this.audioEngine.setVolume(volume);
                if (result) {
                    this.volume = volume;
                    this.emit('volumeChanged', volume);
                    return true;
                }

                return false;
            }

            await audioGateway.setVolume(volume);
            this.volume = volume;
            this.emit('volumeChanged', volume);
            return true;
        } catch (error) {
            console.error('Failed to set volume:', error);
            return false;
        }
    }

    getVolume(): number {
        return this.volume;
    }

    async getPosition(): Promise<number> {
        try {
            this.position = await this.audioEngine!.getPosition();
            return this.position;
        } catch (error) {
            console.error('Failed to get position:', error);
            return this.position;
        }
    }

    getCurrentTrack(): Track | null {
        try {
            this.currentTrack = this.audioEngine!.getCurrentTrack() as Track | null;
            return this.currentTrack;
        } catch (error) {
            console.error('Failed to get track:', error);
            return this.currentTrack;
        }
    }

    getDuration(): number {
        try {
            this.duration = this.audioEngine!.getDuration();
            return this.duration;
        } catch (error) {
            console.error('Failed to get duration:', error);
            return this.duration;
        }
    }

    // Playlist Methods
    async setPlaylist(tracks: Track[], startIndex = -1): Promise<boolean> {
        try {
            console.log(`🔄 API: 设置播放列表，${tracks.length}首歌曲，起始索引: ${startIndex}`);

            // 外部替换播放列表（例如用户点了别的歌）才说明队列不再是电台计划；
            // 电台自己应用歌单、以及启动时恢复上次歌单，都保持电台计划标记。
            if (!this.radioApplying) {
            }

            // 设置新播放列表时清空播放历史
            this.queue.clearHistory();

            if (this.audioEngine) {
                const result = this.audioEngine.setPlaylist(tracks, startIndex);
                if (result) {
                    this.playlist = tracks;
                    this.currentIndex = startIndex;

                    console.log(`✅ API: 播放列表设置成功，当前索引: ${this.currentIndex}`);
                    this.emit('playlistChanged', tracks);
                    this.emit('trackIndexChanged', this.currentIndex);

                    // 播放列表变更时保存状态
                    this.saveCurrentPlaybackState();
                    return true;
                }

                return false;
            }

            await audioGateway.setPlaylist(tracks);
            this.playlist = tracks;
            this.currentIndex = startIndex;
            this.emit('playlistChanged', tracks);
            this.emit('trackIndexChanged', this.currentIndex);

            // 播放列表变更时保存状态
            this.saveCurrentPlaybackState();
            this.prepareRadioNext();
            return true;
        } catch (error) {
            console.error('Failed to set playlist:', error);
            return false;
        }
    }

    /** 把一首歌插到当前曲目之后（「下一首播放」），其余曲目顺序保持不变 */
    async insertNextInQueue(track: Track): Promise<boolean> {
        try {
            if (!track || !track.filePath) return false;

            const currentPlaylist = this.playlist;
            if (currentPlaylist.length === 0) {
                // 空队列：只加入队列，不自动播放
                if (this.audioEngine) {
                    const ok = this.audioEngine.setPlaylist([track], -1);
                    if (!ok) return false;
                } else {
                    await audioGateway.setPlaylist([track]);
                }
                this.playlist = [track];
                this.currentIndex = -1;
                this.emit('playlistChanged', [track]);
                this.saveCurrentPlaybackState();
                console.log('✅ API: 下一首播放（空队列）:', track.title);
                return true;
            }

            const currentIndex = this.currentIndex;
            const insertIndex = currentIndex >= 0
                ? Math.min(currentIndex + 1, currentPlaylist.length)
                : 0;

            // 下一首已经是同一首歌时不重复插入
            const nextTrack = currentPlaylist[insertIndex];
            if (nextTrack && nextTrack.filePath === track.filePath) {
                return true;
            }

            const nextPlaylist = [...currentPlaylist];
            nextPlaylist.splice(insertIndex, 0, track);

            if (this.audioEngine) {
                const ok = this.audioEngine.setPlaylist(nextPlaylist, currentIndex);
                if (!ok) return false;
            } else {
                await audioGateway.setPlaylist(nextPlaylist);
            }

            // 插入点在当前曲目之后，currentIndex 及之前的所有索引不变
            this.playlist = nextPlaylist;
            this.emit('playlistChanged', nextPlaylist);
            this.emit('trackIndexChanged', this.currentIndex);
            this.saveCurrentPlaybackState();
            console.log(`✅ API: 下一首播放已插入（位置 ${insertIndex + 1}）:`, track.title);
            return true;
        } catch (error) {
            console.error('❌ API: 下一首播放插入失败:', error);
            return false;
        }
    }

    private async setEnginePlaylistPreserving(tracks: Track[], startIndex: number): Promise<boolean> {
        if (this.audioEngine) {
            return this.audioEngine.setPlaylist(tracks, startIndex);
        }
        await audioGateway.setPlaylist(tracks);
        return true;
    }

    /**
     * 追加曲目到队列末尾：不改变 currentTrack/currentIndex/isPlaying/mode/position，不清历史；
     * 空队列时队列变为 tracks、currentIndex=-1、不播放。
     */
    async appendToQueue(tracks: Track[]): Promise<boolean> {
        try {
            if (!Array.isArray(tracks) || tracks.length === 0) return false;
            const result = computeAppendedQueue(this.playlist, this.currentIndex, tracks);
            const applied = await this.setEnginePlaylistPreserving(result.playlist, result.currentIndex);
            if (!applied) return false;

            this.playlist = result.playlist;
            this.currentIndex = result.currentIndex;
            this.emit('playlistChanged', result.playlist);
            if (result.indexChanged) {
                this.emit('trackIndexChanged', this.currentIndex);
            }
            this.saveCurrentPlaybackState();
            return true;
        } catch (error) {
            console.error('❌ API: 追加播放队列失败:', error);
            return false;
        }
    }

    /**
     * 把曲目插到 currentIndex 之后（currentIndex==-1 且队列非空时插到 0；空队列→tracks、index=-1、不播放）。
     * 不改变当前曲目/播放状态/历史，保留 currentIndex。
     */
    async insertTracksAfterCurrent(tracks: Track[]): Promise<boolean> {
        try {
            if (!Array.isArray(tracks) || tracks.length === 0) return false;
            const result = computeInsertTracksAfterCurrent(this.playlist, this.currentIndex, tracks);
            const applied = await this.setEnginePlaylistPreserving(result.playlist, result.currentIndex);
            if (!applied) return false;

            this.playlist = result.playlist;
            this.currentIndex = result.currentIndex;
            this.emit('playlistChanged', result.playlist);
            if (result.indexChanged) {
                this.emit('trackIndexChanged', this.currentIndex);
            }
            this.saveCurrentPlaybackState();
            return true;
        } catch (error) {
            console.error('❌ API: 插入下一首播放队列失败:', error);
            return false;
        }
    }

    /**
     * 选中队列中的某个下标并加载该曲（队列顺序不变）；autoplay=true 时加载后立即播放。
     * 不清空播放历史；电台模式下 loadTrack 仍按既有逻辑延迟重排。
     */
    async selectQueueIndexAndLoad(index: number, autoplay = true): Promise<boolean> {
        try {
            const playlist = this.playlist;
            if (!Number.isInteger(index) || index < 0 || index >= playlist.length) return false;
            const filePath = this.getTrackFilePath(playlist[index]);
            if (!filePath) return false;

            const previousIndex = this.currentIndex;
            this.currentIndex = index;
            if (this.audioEngine) {
                this.audioEngine.currentIndex = index;
            }
            // 先把目标索引同步给 store（即使 previousIndex === index 也发，防止 store 因历史竞态落后）：
            // loadTrack 内部会 emit libraryTrackDurationUpdated，其监听器
            // （LibraryAppController.updatePlaybackPlaylistTrack）会读 store 当前索引并调用
            // setPlaylist(nextPlaylist, 该索引)。若 store 仍是旧索引，会把 API/引擎索引重置回旧值。
            this.emit('trackIndexChanged', index);

            const loadOk = await this.loadTrack(filePath);
            if (!loadOk) {
                // 加载失败：把 API/引擎/store 的索引一并回滚到原值
                this.currentIndex = previousIndex;
                if (this.audioEngine) {
                    this.audioEngine.currentIndex = previousIndex;
                }
                if (previousIndex !== index) {
                    this.emit('trackIndexChanged', previousIndex);
                }
                return false;
            }

            // loadTrack 期间可能有监听器按旧快照重新 setPlaylist：返回后重新钉住目标索引
            this.ensureQueueIndex(index);
            if (!autoplay) {
                this.saveCurrentPlaybackState();
                return true;
            }
            const playOk = await this.play();
            if (!playOk) {
                this.ensureQueueIndex(index);
                return false;
            }
            this.ensureQueueIndex(index);
            this.saveCurrentPlaybackState();
            return true;
        } catch (error) {
            console.error('❌ API: 切换队列曲目失败:', error);
            return false;
        }
    }

    /** 把 API 与引擎索引钉回目标值，并在不一致时通知 store（防止监听器把索引改回旧值） */
    private ensureQueueIndex(index: number): void {
        const engineIndex = this.audioEngine ? this.audioEngine.currentIndex : index;
        if (this.currentIndex !== index || engineIndex !== index) {
            this.currentIndex = index;
            if (this.audioEngine) {
                this.audioEngine.currentIndex = index;
            }
            this.emit('trackIndexChanged', index);
        }
    }

    /**
     * 删除队列中的某个下标：
     * - 非当前项：当前曲目与播放状态不变，只调整队列/索引；
     * - 当前项：由替代曲目接替（队尾则取新队尾），之前正在播放则继续播放；
     *   若队列清空则停止并清空播放状态与引擎。
     */
    async removeQueueIndex(index: number): Promise<boolean> {
        try {
            const playlist = this.playlist;
            if (!Number.isInteger(index) || index < 0 || index >= playlist.length) return false;

            const previousIndex = this.currentIndex;
            const wasPlaying = this.isPlaying;
            const result = computeQueueAfterRemoval(playlist, previousIndex, index);

            if (!result.removedCurrent) {
                const applied = await this.setEnginePlaylistPreserving(result.nextPlaylist, result.nextIndex);
                if (!applied) return false;
                // 删除非当前项会让历史里的下标可能失效，直接清空历史避免“上一首”跳错
                this.queue.clearHistory();
                this.playlist = result.nextPlaylist;
                this.currentIndex = result.nextIndex;
                this.emit('playlistChanged', result.nextPlaylist);
                if (result.nextIndex !== previousIndex) {
                    this.emit('trackIndexChanged', result.nextIndex);
                }
                this.saveCurrentPlaybackState();
                return true;
            }

            // 删除当前项
            this.queue.clearHistory();
            if (result.nextPlaylist.length === 0) {
                return await this.clearQueueAndStop();
            }

            const applied = await this.setEnginePlaylistPreserving(result.nextPlaylist, result.nextIndex);
            if (!applied) return false;
            this.playlist = result.nextPlaylist;
            this.currentIndex = result.nextIndex;
            this.emit('playlistChanged', result.nextPlaylist);
            this.emit('trackIndexChanged', result.nextIndex);
            if (wasPlaying) {
                await this.stop();
            }

            const replacementPath = this.getTrackFilePath(result.nextPlaylist[result.nextIndex]);
            if (!replacementPath) return false;
            const loadOk = await this.loadTrack(replacementPath);
            if (!loadOk) return false;
            this.ensureQueueIndex(result.nextIndex);
            if (wasPlaying) {
                const playOk = await this.play();
                if (!playOk) {
                    this.ensureQueueIndex(result.nextIndex);
                    return false;
                }
            }
            this.ensureQueueIndex(result.nextIndex);
            this.saveCurrentPlaybackState();
            return true;
        } catch (error) {
            console.error('❌ API: 移除队列曲目失败:', error);
            return false;
        }
    }

    /** 停止引擎并清空播放列表/当前曲目/位置/时长（供 removeQueueIndex 移除最后一首时使用） */
    private async clearQueueAndStop(): Promise<boolean> {
        try {
            if (this.audioEngine) {
                await this.audioEngine.stop();
                this.audioEngine.clearCurrentTrack?.();
                this.audioEngine.setPlaylist([], -1);
            } else {
                await audioGateway.stop();
                await audioGateway.setPlaylist([]);
            }

            this.queue.clearHistory();
            this.playlist = [];
            this.currentIndex = -1;
            this.currentTrack = null;
            this.isPlaying = false;
            this.position = 0;
            this.duration = 0;

            this.emit('playlistChanged', []);
            this.emit('trackIndexChanged', -1);
            this.emitTrackChangedOnce(null);
            this.emit('durationChanged', 0);
            this.emit('playbackStateChanged', 'stopped');
            this.publishPositionChanged(0, 'commit');
            this.saveCurrentPlaybackState();
            return true;
        } catch (error) {
            console.error('❌ API: 清空播放队列失败:', error);
            return false;
        }
    }

    async nextTrack(): Promise<boolean> {
        try {
            // 防止快速切换时的竞态条件
            if (this._trackSwitchLock) {
                return false;
            }

            if (this.playlist.length === 0) {
                return false;
            }

            // 设置切换锁
            this._trackSwitchLock = true;

            // 将当前索引加入播放历史（在切换到下一首之前）
            this.queue.pushHistory(this.currentIndex);

            // 根据播放模式获取下一首的索引
            const nextIndex = this.getNextTrackIndex();
            if (nextIndex === -1) {
                console.log('⚠️ 无法获取下一首歌曲索引');
                this._trackSwitchLock = false;
                return false;
            }

            const nextTrack = this.playlist[nextIndex];
            if (!nextTrack) {
                console.log('⚠️ 下一首歌曲不存在');
                this._trackSwitchLock = false;
                return false;
            }

            if (this.audioEngine) {
                // 将计算好的nextIndex传递给音频引擎
                const result = await this.audioEngine.nextTrack(nextIndex);
                if (result) {
                    // 更新API状态
                    await this.playbackStateSynchronizer.syncFromEngine({position: 0});

                    // 手动切换时，onTrackChanged回调已经在nextTrack()内部被触发
                    // 由于回调中会检查索引是否变化，这里的emit不会导致重复的trackIndexChanged
                    // 但trackChanged会重复触发，这是可以接受的（UI更新是幂等的）
                    this.emit('trackIndexChanged', this.currentIndex);
                    this.emitTrackChangedOnce(this.currentTrack);
                    this.emit('durationChanged', this.duration);
                    this.publishPositionChanged(0, 'commit');
                    this.emit('playbackStateChanged', this.isPlaying ? 'playing' : 'paused');

                    // 释放切换锁
                    this._trackSwitchLock = false;
                    return true;
                }
            }

            this.currentIndex = nextIndex;
            this.currentTrack = nextTrack;
            this.emit('trackIndexChanged', this.currentIndex);
            this.emitTrackChangedOnce(this.currentTrack);

            // 释放切换锁
            this._trackSwitchLock = false;
            return true;
        } catch (error) {
            console.error('Failed to go to next track:', error);
            // 确保在异常情况下也释放锁
            this._trackSwitchLock = false;
            return false;
        }
    }

    async previousTrack(): Promise<boolean> {
        try {
            // 防止快速切换时的竞态条件
            if (this._trackSwitchLock) {
                return false;
            }

            if (this.playlist.length === 0) {
                return false;
            }

            // 设置切换锁
            this._trackSwitchLock = true;

            // 根据播放模式获取上一首的索引
            const prevIndex = this.getPreviousTrackIndex();
            if (prevIndex === -1) {
                console.log('⚠️ 无法获取上一首歌曲索引');
                this._trackSwitchLock = false;
                return false;
            }

            // 如果从播放历史中获取到了索引，需要从历史栈中移除
            this.queue.removeLastHistoryIndexIfMatches(prevIndex);

            const prevTrack = this.playlist[prevIndex];
            if (!prevTrack) {
                console.log('⚠️ 上一首歌曲不存在');
                this._trackSwitchLock = false;
                return false;
            }

            if (this.audioEngine) {
                // 将计算好的prevIndex传递给音频引擎
                const result = await this.audioEngine.previousTrack(prevIndex);
                if (result) {
                    // 更新API状态
                    await this.playbackStateSynchronizer.syncFromEngine({position: 0});

                    this.emit('trackIndexChanged', this.currentIndex);
                    this.emitTrackChangedOnce(this.currentTrack);
                    this.emit('durationChanged', this.duration);
                    this.publishPositionChanged(0, 'commit');
                    this.emit('playbackStateChanged', this.isPlaying ? 'playing' : 'paused');

                    // 释放切换锁
                    this._trackSwitchLock = false;
                    return true;
                }
            }

            this.currentIndex = prevIndex;
            this.currentTrack = prevTrack;
            this.emit('trackIndexChanged', this.currentIndex);
            this.emitTrackChangedOnce(this.currentTrack);

            // 释放切换锁
            this._trackSwitchLock = false;
            return true;
        } catch (error) {
            console.error('Failed to go to previous track:', error);
            // 确保在异常情况下也释放锁
            this._trackSwitchLock = false;
            return false;
        }
    }

    async scanDirectory(path: string): Promise<boolean> {
        return await this.libraryBridge.scanDirectory(path);
    }

    async scanNetworkDrive(driveId: string | number, relativePath = '/'): Promise<boolean> {
        return await this.libraryBridge.scanNetworkDrive(driveId, relativePath);
    }

    async addTrackToLibrary(audioFile: Partial<Track> | unknown): Promise<{success: boolean; track?: Track; error?: string; isNew?: boolean}> {
        return await this.libraryBridge.addTrackToLibrary(audioFile);
    }

    // 音乐库缓存方法
    async loadCachedTracks(): Promise<Track[]> {
        return await this.libraryBridge.loadCachedTracks();
    }

    async validateCache(): Promise<CacheValidationResult | null> {
        return await this.libraryBridge.validateCache();
    }

    async clearCache(): Promise<boolean> {
        return await this.libraryBridge.clearCache();
    }

    // 歌单封面管理方法
    async updatePlaylistCover(playlistId: string, imagePath: string): Promise<Result> {
        return await this.libraryBridge.updatePlaylistCover(playlistId, imagePath);
    }

    async getPlaylistCover(playlistId: string): Promise<{success: boolean; coverPath?: string; error?: string}> {
        return await this.libraryBridge.getPlaylistCover(playlistId);
    }

    async removePlaylistCover(playlistId: string): Promise<Result> {
        return await this.libraryBridge.removePlaylistCover(playlistId);
    }

    stopProgressTracking(): void {
        if (this.progressInterval) {
            clearInterval(this.progressInterval);
            this.progressInterval = null;
        }
    }

    setPlayMode(mode: unknown): boolean {
        const wasRadio = this.playMode === 'radio';
        const changed = this.queue.setPlayMode(mode);
        this.playMode = this.queue.getPlayMode();
        this.prepareRadioNext();
        if (this.playMode === 'radio' && !wasRadio) {
            void this.regenerateRadioQueue();
        }
        return changed;
    }

    getPlayMode(): PlayMode {
        return this.queue.getPlayMode();
    }

    togglePlayMode(): PlayMode {
        const wasRadio = this.playMode === 'radio';
        this.playMode = this.queue.togglePlayMode();
        this.prepareRadioNext();
        if (this.playMode === 'radio' && !wasRadio) {
            void this.regenerateRadioQueue();
        }
        return this.playMode;
    }

    /**
     * 电台模式下换队列/换起点后，延迟触发一次相似度重排。
     *
     * 场景：已经在电台模式，用户点了另一个歌单的「播放全部」或风格分类 —— 
     * 这时 API 只收到 setPlaylist + loadTrack，没有模式切换，不会走 regenerate，
     * 队列就会按歌单原顺序播下去。这里以刚加载的曲目为种子补一次重排。
     *
     * 200ms 延迟是为了等 setPlaylist / 引擎状态稳定；只保留最后一次请求。
     */
    private scheduleRadioReorder(seedPath: string): void {
        if (this.playMode !== 'radio' || this.radioApplying) return;
        if (this.radioReorderTimer !== null) {
            clearTimeout(this.radioReorderTimer);
        }
        this.radioReorderTimer = setTimeout(() => {
            this.radioReorderTimer = null;
            if (this.playMode !== 'radio') return;
            void this.regenerateRadioQueue(seedPath);
        }, 200);
    }

    /**
     * 切进电台模式时，**基于当前队列重排**：
     * 以正在播放的曲目为种子，在当前播放列表范围内按相似度平滑游走，全程不重复。
     *
     * 关键点：不把队列换成全库链路，只重排已有曲目；
     * 没分析过的曲目（没有向量，排不进去）按原顺序补到队尾，一首都不丢。
     */
    regenerateRadioQueue(seedPathOverride?: string, exploreOverride?: number | null): Promise<void> {
        return this.startRadioReorder(seedPathOverride, exploreOverride);
    }

    /**
     * 设置仅对下一次电台重排生效的探索度（请求级，不调用 setRadioExplore、不写 localStorage）。
     * 下一次 performRadioReorder（无论是否真正生成链路）会消费并清除它；传 null 可主动清除。
     */
    setNextRadioExploreOverride(explore: number | null): void {
        this.nextRadioExploreOverride = typeof explore === 'number' && Number.isFinite(explore)
            ? Math.min(1, Math.max(0, explore))
            : null;
    }

    /**
     * 开启新一代电台重排（A5）：每次调用都会 revision+1、epoch+1，不再复用旧 in-flight。
     * 旧代次即使仍在后台计算，也会因 `isCurrent(epoch)` 失败而不会应用结果。
     */
    private startRadioReorder(seedPathOverride?: string, exploreOverride?: number | null): Promise<void> {
        return this.radioControl
            .start((epoch) => this.performRadioReorder(epoch, seedPathOverride, exploreOverride))
            .then(() => undefined);
    }

    private async performRadioReorder(
        epoch: number,
        seedPathOverride?: string,
        exploreOverride?: number | null
    ): Promise<RadioReorderOutcome> {
        // 请求级探索度：显式参数优先，其次消费 setNextRadioExploreOverride 的一次性覆盖；用后即清
        const effectiveExploreOverride = typeof exploreOverride === 'number' && Number.isFinite(exploreOverride)
            ? Math.min(1, Math.max(0, exploreOverride))
            : this.nextRadioExploreOverride;
        this.nextRadioExploreOverride = null;
        const queuePathCount = this.playlist
            .map((track) => String(track?.filePath ?? ''))
            .filter((path) => path.length > 0)
            .length;

        const staleOutcome = (): RadioReorderOutcome => ({
            started: true,
            applied: false,
            reason: 'stale',
            poolCount: queuePathCount,
            chainCount: 0,
            leftoverCount: 0
        });
        if (!this.radioControl.isCurrent(epoch)) {
            return {...staleOutcome(), started: false};
        }
        if (this.playMode !== 'radio') {
            return {started: false, applied: false, reason: 'not-radio', poolCount: queuePathCount, chainCount: 0, leftoverCount: 0};
        }
        if (!this.radioPlanner.available) {
            console.warn('⚠️ 电台数据不可用，跳过重排');
            return {started: false, applied: false, reason: 'planner-unavailable', poolCount: queuePathCount, chainCount: 0, leftoverCount: 0};
        }
        const currentTrack = this.playbackRuntimeState.currentTrack;
        const seedPath = seedPathOverride || String(currentTrack?.filePath ?? '');
        if (!seedPath) {
            return {started: false, applied: false, reason: 'missing-seed', poolCount: queuePathCount, chainCount: 0, leftoverCount: 0};
        }
        const queuePaths = this.playlist
            .map((track) => String(track?.filePath ?? ''))
            .filter((path) => path.length > 0);
        if (queuePaths.length < 2) {
            return {started: false, applied: false, reason: 'queue-too-short', poolCount: queuePaths.length, chainCount: 0, leftoverCount: 0};
        }

        const baseOutcome: RadioReorderOutcome = {
            started: true,
            applied: false,
            reason: 'failed',
            poolCount: queuePaths.length,
            chainCount: 0,
            leftoverCount: 0
        };
        this.activeRadioBuilds += 1;
        const startedAt = Date.now();
        try {
            const picks = await this.radioPlanner.buildPlaylist(
                seedPath,
                undefined,
                queuePaths,
                effectiveExploreOverride ?? undefined
            );
            if (!this.radioControl.isCurrent(epoch)) {
                return staleOutcome();
            }
            if (this.playMode !== 'radio') {
                return {...baseOutcome, reason: 'not-radio'};
            }
            if (picks.length === 0) {
                return {...baseOutcome, reason: 'empty-picks'};
            }

            // 生成期间可能已经切歌 / 切模式：结果只对「当时那首、电台模式」有效，
            // 否则 index 0 会和实际在播的曲目错位，表现为队列混乱
            if (String(this.playbackRuntimeState.currentTrack?.filePath ?? '') !== seedPath) {
                console.log('📻 电台重排已过期（期间切歌），丢弃');
                return {...baseOutcome, reason: 'stale'};
            }
            // 种子必须还在分析快照里，否则链路会从别的歌开始
            if (normalizeRadioPath(picks[0].path) !== normalizeRadioPath(seedPath)) {
                console.warn('⚠️ 当前曲目不在分析快照中，保持原队列不动');
                return {...baseOutcome, reason: 'seed-mismatch'};
            }

            const mapped = await this.mapPicksToTracks(picks);
            if (!this.radioControl.isCurrent(epoch)) {
                return staleOutcome();
            }
            if (mapped.length === 0) {
                return {...baseOutcome, reason: 'empty-mapped'};
            }
            if (normalizeRadioPath(String(mapped[0].filePath)) !== normalizeRadioPath(seedPath)) {
                console.warn('⚠️ 电台重排首曲不在曲库，保持原队列不动');
                return {...baseOutcome, reason: 'first-mismatch'};
            }

            // 没有被排进链路的曲目（例如未分析过的）原序补到队尾，保证队列不丢歌
            const pickedKeys = new Set(picks.map((pick) => normalizeRadioPath(pick.path)));
            const leftovers = this.playlist.filter(
                (track) => !pickedKeys.has(normalizeRadioPath(String(track?.filePath ?? '')))
            );
            const tracks = [...mapped, ...leftovers];

            // 上一次 setPlaylist 应用尚未完成时先等它收尾，保证最终队列属于最新代次
            while (this.radioApplyInProgress) {
                await this.radioApplyInProgress;
            }
            // 写入队列前再确认一次代次/模式/种子仍然有效，避免过期链路覆盖当前队列
            if (!this.radioControl.isCurrent(epoch)) {
                return staleOutcome();
            }
            if (this.playMode !== 'radio') {
                return {...baseOutcome, reason: 'not-radio'};
            }
            if (String(this.playbackRuntimeState.currentTrack?.filePath ?? '') !== seedPath) {
                console.log('📻 电台重排已过期（期间切歌），丢弃');
                return {...baseOutcome, reason: 'stale'};
            }

            // 链首就是当前曲目，索引设为 0 不会打断正在播放的音频（引擎只更新队列）
            this.radioApplying = true;
            let releaseApply: () => void = () => undefined;
            const applyPromise = new Promise<void>((resolve) => {
                releaseApply = resolve;
            });
            this.radioApplyInProgress = applyPromise;
            let applied = false;
            try {
                applied = await this.setPlaylist(tracks, 0);
            } finally {
                releaseApply();
                if (this.radioApplyInProgress === applyPromise) {
                    this.radioApplyInProgress = null;
                }
                this.radioApplying = false;
            }
            if (!applied) {
                return {
                    ...baseOutcome,
                    reason: 'apply-failed',
                    chainCount: mapped.length,
                    leftoverCount: leftovers.length
                };
            }
            console.log(
                `📻 相似电台：已按相似度重排 ${mapped.length} 首` +
                (leftovers.length ? `，未分析曲目 ${leftovers.length} 首置于队尾` : '') +
                `（耗时 ${Date.now() - startedAt} ms）`
            );
            return {
                started: true,
                applied: true,
                reason: 'completed',
                poolCount: queuePaths.length,
                chainCount: mapped.length,
                leftoverCount: leftovers.length
            };
        } catch (error) {
            console.warn('⚠️ 相似电台重排失败:', error);
            return {...baseOutcome, reason: 'failed'};
        } finally {
            this.activeRadioBuilds = Math.max(0, this.activeRadioBuilds - 1);
        }
    }

    /** 最近一次电台重排（含未启动原因）；从未触发或最近一次被 invalidate 时为 null */
    getLastRadioReorderOutcome(): RadioReorderOutcome | null {
        return this.radioControl.getLastOutcome();
    }

    getRadioReorderRevision(): number {
        return this.radioControl.getRevision();
    }

    isRadioReorderInFlight(): boolean {
        return this.radioControl.isInFlight();
    }

    /**
     * 取消尚未触发的电台重排定时器（探索度 500ms 防抖、loadTrack 后 200ms 防抖）。
     * 仅供 Agent 播放编排等需要「显式触发且只重排一次」的调用方使用；不影响已在进行的重排。
     */
    cancelScheduledRadioReorders(): void {
        if (this.radioExploreTimer !== null) {
            clearTimeout(this.radioExploreTimer);
            this.radioExploreTimer = null;
        }
        if (this.radioReorderTimer !== null) {
            clearTimeout(this.radioReorderTimer);
            this.radioReorderTimer = null;
        }
    }

    /**
     * 使所有在途/已排期的电台重排立即失效（A5）：暂停、新的播放意图、队列变更等调用。
     * - 当前代次作废：在途任务即使稍后算完也不会再 setPlaylist 覆盖队列；
     * - 清除防抖定时器与一次性 explore 覆盖，避免旧意图延后生效；
     * - 唤醒 waitForRadioReorder 的等待者（返回 cancelled）。
     */
    invalidateRadioReorders(): void {
        this.cancelScheduledRadioReorders();
        this.nextRadioExploreOverride = null;
        this.radioControl.invalidate();
    }

    /**
     * 等待当前进行中的电台重排结束（不取消重排本身）。
     * - 有进行中的重排：等它完成；超过 timeoutMs 返回 {completed:false, outcome:null}。
     * - 等待期间被 AbortSignal 中止 → {completed:false, outcome:null, aborted:true}；
     *   等待期间被 invalidateRadioReorders 作废 → {completed:false, outcome:null, cancelled:true}。
     * - 没有进行中的重排：传入 sinceRevision 且 revision 未变化 → {completed:true, outcome:null}
     *   （说明期间没有新的重排被触发）；否则返回最近一次重排结果。
     */
    async waitForRadioReorder(
        timeoutMs = 10000,
        sinceRevision?: number,
        signal?: AbortSignal
    ): Promise<RadioReorderWaitResult> {
        return this.radioControl.waitForCompletion(timeoutMs, sinceRevision, signal);
    }

    /**
     * 电台歌单播到尾部时，以最后一首为种子续算一段新的链路并接到队尾，
     * 形成「无限电台」：既不打断播放，也不会循环回开头重听同一批歌。
     */
    async appendRadioContinuation(): Promise<void> {
        if (this.activeRadioBuilds > 0 || this.radioContinuationPending) return;
        if (this.playMode !== 'radio') return;
        const last = this.playlist[this.playlist.length - 1];
        if (!last?.filePath) return;
        const seedPath = String(last.filePath);
        const epoch = this.radioControl.getEpoch();

        this.radioContinuationPending = true;
        try {
            const picks = await this.radioPlanner.buildPlaylist(seedPath);
            // 期间可能切歌/切模式/队列被替换/被 invalidate：只有代次与队尾仍有效时才续接
            if (!this.radioControl.isCurrent(epoch)) return;
            if (this.playMode !== 'radio') return;
            if (String(this.playlist[this.playlist.length - 1]?.filePath ?? '') !== seedPath) return;
            if (picks.length === 0) return;

            // 链首就是队尾那首，去掉后接到末尾，避免同一首连播两次
            const extra = await this.mapPicksToTracks(picks.slice(1));
            if (!this.radioControl.isCurrent(epoch)) return;
            if (this.playMode !== 'radio') return;
            if (String(this.playlist[this.playlist.length - 1]?.filePath ?? '') !== seedPath) return;
            if (extra.length === 0) return;

            const merged = [...this.playlist, ...extra];
            if (this.audioEngine) {
                // 只更新队列与索引，不重新加载当前音频
                this.audioEngine.setPlaylist(merged, this.currentIndex);
            }
            this.playlist = merged;
            this.emit('playlistChanged', merged);
            console.log(`📻 相似电台：已在队尾续接 ${extra.length} 首`);
        } catch (error) {
            console.warn('⚠️ 相似电台续接失败:', error);
        } finally {
            this.radioContinuationPending = false;
        }
    }

    /**
     * 把电台链路（路径 + 快照元数据）映射成播放器用的 Track 列表。
     *
     * `onlyLibrary = true` 时**丢弃不在当前曲库里的曲目** —— 分析快照可能扫过用户
     * 后来没有加进曲库的目录，不过滤的话电台队列会出现「曲库 125 首、队列 165 首」的怪象。
     */
    private async mapPicksToTracks(
        picks: Array<{path: string; track?: {title?: string; artist?: string; duration?: number}}>,
        onlyLibrary = true
    ): Promise<Track[]> {
        if (picks.length === 0) return [];
        const libraryTracks = await libraryDataService.getTracks().catch(() => [] as Track[]);
        const byPath = new Map<string, Track>();
        for (const track of libraryTracks ?? []) {
            if (track?.filePath) byPath.set(normalizeRadioPath(String(track.filePath)), track);
        }
        const mapped: Track[] = [];
        for (const pick of picks) {
            const fromLibrary = byPath.get(normalizeRadioPath(pick.path));
            if (fromLibrary) {
                mapped.push(fromLibrary);
                continue;
            }
            if (onlyLibrary) continue;
            mapped.push({
                filePath: pick.path,
                title: pick.track?.title || pick.path,
                artist: pick.track?.artist || '',
                album: '',
                duration: pick.track?.duration ?? 0
            } as Track);
        }
        return mapped;
    }

    /**
     * 电台模式下维护队列：
     * - 只记录已播曲目，**不再因为切歌重排队列**（重排只发生在「切进电台模式」那一刻）；
     * - 播到当前队列末尾时，在队尾续接一段相似度链路，保持连续。
     */
    private prepareRadioNext(): void {
        const current = this.playbackRuntimeState.currentTrack;
        if (current?.filePath) {
            this.radioPlanner.recordPlayed(current.filePath);
        }
        if (this.playMode !== 'radio') return;
        if (this.playlist.length > 1 && this.currentIndex >= this.playlist.length - 1) {
            void this.appendRadioContinuation();
        }
    }

    getNextTrackIndex(): number {
        return this.queue.getNextTrackIndex(this.playlist, this.currentIndex);
    }

    getPreviousTrackIndex(): number {
        return this.queue.getPreviousTrackIndex(this.playlist, this.currentIndex);
    }

    updateTrackDuration(filePath: string, duration: number): void {
        // 更新当前播放列表中的时长信息
        if (this.playlist && this.playlist.length > 0) {
            const track = this.playlist.find(t => t.filePath === filePath);
            if (track) {
                track.duration = duration;
                this.emit('playlistChanged', this.playlist);
            }
        }

        // 触发全局时长更新事件，让应用层更新音乐库
        this.emit('libraryTrackDurationUpdated', {filePath, duration});
    }

    // 获取均衡器实例
    getEqualizer(): unknown {
        if (this.audioEngine) {
            return this.audioEngine.getEqualizer();
        }
        return null;
    }

    // 启用/禁用均衡器
    setEqualizerEnabled(enabled: boolean): void {
        if (this.audioEngine) {
            this.audioEngine.setEqualizerEnabled(enabled);
        }
    }

    // 设置无间隙播放状态
    setGaplessPlayback(enabled: boolean): void {
        if (this.audioEngine) {
            this.audioEngine.setGaplessPlayback(enabled);
            console.log(`🎵 API: 无间隙播放${enabled ? '启用' : '禁用'}`);
        }
    }

    // 获取无间隙播放状态
    getGaplessPlayback(): boolean {
        if (this.audioEngine) {
            return this.audioEngine.getGaplessPlayback();
        }
        return false;
    }

    async switchAudioEngine(engineType: AudioEngineType): Promise<boolean> {
        const result = await this.audioEngineAdapter.switchAudioEngine(engineType);
        if (result) {
            this.emit('audioEngineChanged', {
                engineType: this.audioEngineAdapter.getAudioEngineType()
            });
        }

        return result;
    }

    async switchWasapiShareMode(mode: WasapiShareMode): Promise<boolean> {
        return await this.audioEngineAdapter.switchWasapiShareMode(mode);
    }

    getAudioEngineType(): string {
        return this.audioEngineAdapter.getAudioEngineType();
    }

    async syncToDesktopLyrics(
        type: 'track' | 'playbackState' | 'position' | 'lyrics',
        data: Track | DesktopLyricsPlaybackState | number | LyricLine[] | string | null
    ): Promise<void> {
        return await this.desktopLyricsSync.syncToDesktopLyrics(type, data);
    }

    async loadLyricsForDesktop(track: Track): Promise<void> {
        return await this.desktopLyricsSync.loadLyricsForDesktop(track);
    }

    async toggleDesktopLyrics(): Promise<{success: boolean; visible?: boolean; error?: string}> {
        return await this.desktopLyricsSync.toggleDesktopLyrics();
    }

    throttledSavePosition(position: number): void {
        this.playbackPersistence.throttledSavePosition(position);
    }

    private publishPositionChanged(position: number, reason: 'tick' | 'commit' = 'tick'): void {
        this.playbackPositionUpdates.publish(position, {reason});
    }

    saveCurrentPlaybackState(): void {
        this.playbackPersistence.saveCurrentPlaybackState();
    }

    async syncCurrentStateToDesktopLyrics(): Promise<void> {
        return await this.desktopLyricsSync.syncCurrentStateToDesktopLyrics();
    }

    async hideDesktopLyrics(): Promise<Result> {
        return await this.desktopLyricsSync.hideDesktopLyrics();
    }

    async isDesktopLyricsVisible(): Promise<boolean> {
        return await this.desktopLyricsSync.isDesktopLyricsVisible();
    }

    async updateDesktopLyricsSettings(settings: DesktopLyricsSettings | MusicBoxSettings): Promise<Result> {
        return await this.desktopLyricsSync.updateDesktopLyricsSettings(settings);
    }

    destroy(): void {
        this.stopProgressTracking();
        this.playbackPositionUpdates.dispose();
        this.removeAllListeners();
    }

    get currentTrack(): Track | null {
        return this.playbackRuntimeState.currentTrack;
    }

    set currentTrack(track: Track | null) {
        this.playbackRuntimeState.currentTrack = track;
    }

    get isPlaying(): boolean {
        return this.playbackRuntimeState.isPlaying;
    }

    set isPlaying(isPlaying: boolean) {
        this.playbackRuntimeState.isPlaying = isPlaying;
    }

    get volume(): number {
        return this.playbackRuntimeState.volume;
    }

    set volume(volume: number) {
        this.playbackRuntimeState.volume = volume;
    }

    get position(): number {
        return this.playbackRuntimeState.position;
    }

    set position(position: number) {
        this.playbackRuntimeState.position = position;
    }

    get duration(): number {
        return this.playbackRuntimeState.duration;
    }

    set duration(duration: number) {
        this.playbackRuntimeState.duration = duration;
    }

    get playlist(): Track[] {
        return this.playbackRuntimeState.playlist;
    }

    set playlist(playlist: Track[]) {
        this.playbackRuntimeState.playlist = playlist;
    }

    get currentIndex(): number {
        return this.playbackRuntimeState.currentIndex;
    }

    set currentIndex(currentIndex: number) {
        this.playbackRuntimeState.currentIndex = currentIndex;
    }

    get playMode(): PlayMode {
        return this.playbackRuntimeState.playMode;
    }

    set playMode(playMode: PlayMode) {
        this.playbackRuntimeState.playMode = playMode;
    }

    getPlaybackRuntimeSnapshot() {
        return this.playbackRuntimeState.getSnapshot();
    }
}

export const api = new MusicBoxAPI();
