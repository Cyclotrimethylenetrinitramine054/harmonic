import type {Track} from './track';

/**
 * 播放模式。
 * `radio` 是「相似电台」：下一首由主进程按音频内容相似度挑选（见 features/radio）。
 */
export type PlayMode = 'sequence' | 'shuffle' | 'repeat-one' | 'radio';

export type PlaybackStateName = 'playing' | 'paused' | 'stopped';

export interface PlaybackStateSnapshot {
    currentTrack: Track | null;
    position: number;
    isPlaying: boolean;
    playlist: Track[];
    currentIndex: number;
    playMode: PlayMode;
    timestamp?: number;
}

export interface DesktopLyricsPlaybackState {
    isPlaying: boolean;
    position: number;
}
