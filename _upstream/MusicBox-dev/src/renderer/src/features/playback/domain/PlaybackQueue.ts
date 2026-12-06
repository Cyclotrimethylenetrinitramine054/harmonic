import type {MusicBoxAPIEvents} from '@api/types/events';
import type {PlayMode} from '@api/types/playback';
import type {Track} from '@api/types/track';

type Emit = <K extends keyof MusicBoxAPIEvents>(event: K, data: MusicBoxAPIEvents[K]) => void;

/** 电台模式的播放计划由 RadioPlanner + MusicBoxAPI 生成后整表替换，队列只负责顺序推进 */

/** 随机兜底时避开的最近播放条数 */
const RANDOM_HISTORY_WINDOW = 20;

interface PlaybackQueueOptions {
    emit: Emit;
    persistPlayMode: (mode: PlayMode) => void;
}

export class PlaybackQueue {
    private readonly emit: Emit;
    private readonly persistPlayMode: (mode: PlayMode) => void;
    private playHistory: number[] = [];
    private playMode: PlayMode = 'sequence';

    constructor({emit, persistPlayMode}: PlaybackQueueOptions) {
        this.emit = emit;
        this.persistPlayMode = persistPlayMode;
    }

    clearHistory(): void {
        this.playHistory = [];
    }

    pushHistory(index: number): void {
        if (index === -1) return;

        this.playHistory.push(index);
        if (this.playHistory.length > 50) {
            this.playHistory.shift();
        }
    }

    removeLastHistoryIndexIfMatches(index: number): void {
        if (this.playHistory.length > 0 && this.playHistory[this.playHistory.length - 1] === index) {
            this.playHistory.pop();
        }
    }

    setPlayMode(mode: unknown): boolean {
        const validModes: PlayMode[] = ['sequence', 'shuffle', 'repeat-one', 'radio'];
        if (!validModes.includes(mode as PlayMode)) {
            return false;
        }

        this.playMode = mode as PlayMode;
        this.emit('playModeChanged', this.playMode);
        this.persistPlayMode(this.playMode);
        return true;
    }

    getPlayMode(): PlayMode {
        return this.playMode;
    }

    togglePlayMode(): PlayMode {
        const modes: PlayMode[] = ['sequence', 'shuffle', 'repeat-one', 'radio'];
        const currentIndex = modes.indexOf(this.playMode);
        const nextIndex = (currentIndex + 1) % modes.length;
        this.setPlayMode(modes[nextIndex]);
        return this.playMode;
    }

    getNextTrackIndex(playlist: Track[], currentIndex: number): number {
        if (playlist.length === 0) return -1;

        switch (this.playMode) {
            case 'sequence':
                return (currentIndex + 1) % playlist.length;
            case 'shuffle':
                if (playlist.length === 1) return 0;
                return this.pickRandomAvoidingHistory(playlist.length, currentIndex);
            case 'repeat-one':
                return currentIndex;
            case 'radio':
                // 电台模式：进入时已按相似度生成整条播放计划（见 MusicBoxAPI.regenerateRadioQueue），
                // 这里只需顺序推进；到尾部循环回开头，再次进入电台模式会重新生成。
                return (currentIndex + 1) % playlist.length;
            default:
                return (currentIndex + 1) % playlist.length;
        }
    }

    getPreviousTrackIndex(playlist: Track[], currentIndex: number): number {
        if (playlist.length === 0) return -1;

        // 电台模式的队列就是一条已经排好的链路，上一首直接沿列表往回走；
        // 不能用播放历史（历史里可能是跳着来的），否则会来回打转甚至绕成环。
        if (this.playMode === 'radio') {
            return Math.max(0, currentIndex - 1);
        }

        if (this.playHistory.length > 0) {
            return this.playHistory[this.playHistory.length - 1];
        }

        switch (this.playMode) {
            case 'sequence':
                return currentIndex > 0 ? currentIndex - 1 : playlist.length - 1;
            case 'shuffle':
                if (playlist.length === 1) return 0;
                let randomIndex = Math.floor(Math.random() * playlist.length);
                while (randomIndex === currentIndex) {
                    randomIndex = Math.floor(Math.random() * playlist.length);
                }
                return randomIndex;
            case 'repeat-one':
                return currentIndex;
            default:
                return currentIndex > 0 ? currentIndex - 1 : playlist.length - 1;
        }
    }

    /**
     * 在整张列表里随机挑一首，避开当前曲目和最近播放过的索引。
     * 随机/电台模式在候选缓存未就绪时用它兜底，避免退化成「纯随机」而重复播放。
     */
    private pickRandomAvoidingHistory(length: number, currentIndex: number): number {
        if (length <= 1) return 0;

        const recent = new Set(this.playHistory.slice(-RANDOM_HISTORY_WINDOW));
        recent.add(currentIndex);

        const pool: number[] = [];
        for (let i = 0; i < length; i++) {
            if (!recent.has(i)) pool.push(i);
        }
        if (pool.length === 0) {
            return Math.floor(Math.random() * length);
        }
        return pool[Math.floor(Math.random() * pool.length)];
    }
}
