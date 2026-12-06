import {playbackService} from './PlaybackService';
import type {Track} from '@api/types/track';

/**
 * 把播放状态接到 Windows 的 **系统媒体控件（SMTC）** 上。
 *
 * 为什么必须有这一层：
 * - 键盘上的多媒体键、蓝牙耳机的「上一首/下一首」，在 Windows 10/11 上大多不是普通热键，
 *   而是走系统媒体会话（SMTC / AVRCP）。没有注册媒体会话的应用**收不到这些按键**。
 * - 我们的 globalShortcut 只能抢到「原始按键」，实测表现就是：
 *   暂停/播放偶尔能生效（被当成普通键），而耳机与键盘的「下一首」完全没反应。
 * - 浏览器侧接入 SMTC 的标准做法就是 `navigator.mediaSession`：
 *   设置 metadata + actionHandler 之后，Windows 会把媒体键路由到本应用，
 *   任务栏/锁屏的媒体浮层也会显示歌曲信息。
 *
 * 设计取舍：
 * - 媒体键交给 SMTC，组合键（Ctrl+Alt+Space 等）仍走 globalShortcut，避免同一个按键触发两次；
 * - 所有动作复用 playbackController，不新造一套播放控制。
 */
export interface MediaSessionActions {
    toggle(): Promise<boolean>;
    next(): Promise<boolean>;
    previous(): Promise<boolean>;
    seekBackward(): Promise<boolean>;
    seekForward(): Promise<boolean>;
}


class MediaSessionController {
    private actions: MediaSessionActions | null = null;
    private started = false;
    private playing = false;
    /** 最近一次播放位置：positionChanged 事件里带过来，避免在同步函数里 await 异步 API */
    private lastPosition = 0;

    /** 启动：注册 action handler 并订阅播放事件（只生效一次） */
    start(actions: MediaSessionActions): void {
        if (this.started) return;
        if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
            console.info('ℹ️ 当前环境不支持 Media Session，媒体键将退回原始热键处理');
            return;
        }
        this.started = true;
        this.actions = actions;

        this.bindActionHandlers();
        playbackService.on('trackChanged', () => this.syncMetadata());
        playbackService.on('playbackStateChanged', (state) => this.syncPlaybackState(state));
        playbackService.on('durationChanged', () => this.syncPositionState());
        playbackService.on('positionChanged', (position) => {
            this.lastPosition = Number(position) || 0;
            this.syncPositionState();
        });

        this.syncMetadata();
        this.syncPlaybackState(playbackService.getInitialState().isPlaying ? 'playing' : 'paused');
        console.log('🎧 Media Session 已注册（系统媒体键 / 耳机按键将走 SMTC）');
    }

    private bindActionHandlers(): void {
        const session = navigator.mediaSession;
        const actions = this.actions as MediaSessionActions;

        const safe = (name: string, handler: () => Promise<unknown> | unknown): void => {
            try {
                session.setActionHandler(name as MediaSessionAction, () => {
                    try {
                        const result = handler();
                        if (result instanceof Promise) {
                            result.catch((error: unknown) => {
                                console.warn(`⚠️ Media Session 动作 ${name} 失败:`, error);
                            });
                        }
                    } catch (error) {
                        console.warn(`⚠️ Media Session 动作 ${name} 抛错:`, error);
                    }
                });
            } catch (error) {
                // 某些动作在旧内核不支持，忽略即可
                console.debug(`Media Session 不支持动作 ${name}:`, error);
            }
        };

        safe('play', async () => {
            if (!this.playing) await actions.toggle();
        });
        safe('pause', async () => {
            if (this.playing) await actions.toggle();
        });
        safe('previoustrack', () => actions.previous());
        safe('nexttrack', () => actions.next());
        safe('stop', async () => {
            if (this.playing) await actions.toggle();
        });
        safe('seekbackward', () => actions.seekBackward());
        safe('seekforward', () => actions.seekForward());
    }

    private currentTrack(): Track | null {
        try {
            return playbackService.getCurrentTrack();
        } catch {
            return null;
        }
    }

    private syncMetadata(): void {
        if (!this.started) return;
        const track = this.currentTrack();
        if (!track) {
            navigator.mediaSession.metadata = null;
            return;
        }
        // 只放必要字段：封面走 artwork 需要可访问的 URL，本地文件路径在 SMTC 里不保证可用
        navigator.mediaSession.metadata = new MediaMetadata({
            title: track.title || track.filePath?.split(/[\\/]/).pop() || '未知曲目',
            artist: track.artist || '未知艺术家',
            album: track.album || ''
        });
    }

    private syncPlaybackState(state?: string): void {
        if (!this.started) return;
        const normalized = String(state ?? '').toLowerCase();
        this.playing = normalized === 'playing';
        try {
            navigator.mediaSession.playbackState = this.playing ? 'playing' : 'paused';
        } catch (error) {
            console.debug('设置 mediaSession.playbackState 失败:', error);
        }
        this.syncPositionState();
    }

    /** 位置进度：Windows 媒体浮层用它画进度条；非法值会让 setPositionState 抛错，必须先夹紧 */
    private syncPositionState(): void {
        if (!this.started || typeof navigator.mediaSession.setPositionState !== 'function') return;
        try {
            const duration = playbackService.getDuration();
            const position = this.lastPosition;
            if (!Number.isFinite(duration) || duration <= 0) return;
            const clamped = Math.min(Math.max(position, 0), duration);
            navigator.mediaSession.setPositionState({
                duration,
                position: clamped,
                playbackRate: 1
            });
        } catch (error) {
            console.debug('setPositionState 失败（忽略）:', error);
        }
    }
}

export const mediaSessionController = new MediaSessionController();
