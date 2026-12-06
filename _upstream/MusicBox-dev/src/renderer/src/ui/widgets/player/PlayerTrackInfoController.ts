import type {PlayerCoverArtController} from "@ui/widgets/player/PlayerCoverArtController";
import type {Track} from "@api/types/track";
import {RadioMetaPresenter} from "@/features/radio/RadioMetaPresenter";

interface PlayerTrackInfoControllerOptions {
    trackTitle: HTMLElement;
    trackArtist: HTMLElement;
    /** 情绪/风格/BPM/调性 标签行，迷你模式下可能不存在 */
    trackRadioMeta?: HTMLElement | null;
    coverArtController: PlayerCoverArtController;
    setDuration: (duration: number) => void;
    getCurrentTime: () => number;
    isMiniModeActive: () => boolean;
    clearMiniModeLyrics: () => void;
    loadMiniModeTrackLyrics: (track: Track | null, currentTime: number) => Promise<void>;
}

class PlayerTrackInfoController {
    private readonly trackTitle: HTMLElement;
    private readonly trackArtist: HTMLElement;
    private readonly coverArtController: PlayerCoverArtController;
    private readonly setDuration: (duration: number) => void;
    private readonly getCurrentTime: () => number;
    private readonly isMiniModeActive: () => boolean;
    private readonly clearMiniModeLyrics: () => void;
    private readonly loadMiniModeTrackLyrics: (track: Track | null, currentTime: number) => Promise<void>;
    private readonly radioMeta: RadioMetaPresenter;

    private currentTrack: Track | null = null;

    constructor(options: PlayerTrackInfoControllerOptions) {
        this.trackTitle = options.trackTitle;
        this.trackArtist = options.trackArtist;
        this.radioMeta = new RadioMetaPresenter(options.trackRadioMeta ?? null);
        this.coverArtController = options.coverArtController;
        this.setDuration = options.setDuration;
        this.getCurrentTime = options.getCurrentTime;
        this.isMiniModeActive = options.isMiniModeActive;
        this.clearMiniModeLyrics = options.clearMiniModeLyrics;
        this.loadMiniModeTrackLyrics = options.loadMiniModeTrackLyrics;
    }

    getCurrentTrack(): Track | null {
        return this.currentTrack;
    }

    async updateTrackInfo(track: Track | null): Promise<void> {
        this.currentTrack = track;
        if (!track) {
            this.radioMeta.clear();
            return;
        }

        this.trackTitle.textContent = track.title || '未知歌曲';
        this.trackArtist.textContent = track.artist || '未知艺术家';
        this.setDuration(track.duration || 0);
        // 内容标签（情绪/风格/BPM/调性）异步取，不阻塞封面与歌词
        void this.radioMeta.showFor(track);

        if (this.isMiniModeActive()) {
            this.clearMiniModeLyrics();
            await Promise.all([
                this.coverArtController.updateTrackCover(track),
                this.loadMiniModeTrackLyrics(track, this.getCurrentTime())
            ]);
            return;
        }

        await this.coverArtController.updateTrackCover(track);
    }

    reset(): void {
        this.currentTrack = null;
        this.radioMeta.clear();
    }
}

export {PlayerTrackInfoController};
