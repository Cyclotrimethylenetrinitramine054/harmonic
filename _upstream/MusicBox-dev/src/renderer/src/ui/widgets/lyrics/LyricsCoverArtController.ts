import {urlValidator} from "@utils/URLValidator";
import type {Track} from "@api/types/track";
import {lyricsCoverArtService} from '@/features/mediaAssets/service/LyricsCoverArtService';
import {openCoverSearchDialog} from '@ui/modals/CoverSearchDialog';

type LyricsCoverTrack = Track & {
    path?: string;
};

interface LyricsCoverArtElements {
    background: HTMLElement;
    trackCover: HTMLImageElement;
}

class LyricsCoverArtController {
    private readonly elements: LyricsCoverArtElements;
    private backgroundObjectUrl: string | null = null;
    private currentTrack: LyricsCoverTrack | null = null;
    private contextMenuBound = false;

    constructor(elements: LyricsCoverArtElements) {
        this.elements = elements;
    }

    async updateCoverArt(track: LyricsCoverTrack): Promise<void> {
        this.currentTrack = track;
        this.bindCoverContextMenu();

        this.elements.trackCover.src = 'assets/images/default-cover.svg';
        this.elements.trackCover.classList.add('loading');
        await this.setBackgroundImage(null);

        try {
            let finalImageUrl: string | null = null;
            if (track.title && track.artist) {
                const coverResult = await lyricsCoverArtService.loadTrackCover(track);
                if (coverResult.success && coverResult.imageUrl) {
                    finalImageUrl = coverResult.imageUrl;
                } else {
                    console.log('❌ Lyrics: 封面获取失败，使用默认封面', coverResult.error);
                }
            }

            if (finalImageUrl) {
                await this.setCoverAndBackground(finalImageUrl);
            }
        } catch (error) {
            console.error('❌ Lyrics: 封面更新失败:', error);
        } finally {
            this.elements.trackCover.classList.remove('loading');
        }
    }

    /**
     * 右键歌词页的大封面 → 打开「更换封面」搜索框。
     * 选好后直接刷新当前封面，不用等下一次切歌。
     */
    private bindCoverContextMenu(): void {
        if (this.contextMenuBound) return;
        this.contextMenuBound = true;

        this.elements.trackCover.addEventListener('contextmenu', (event) => {
            event.preventDefault();
            const track = this.currentTrack;
            if (!track) return;
            void openCoverSearchDialog(track as Track).then((savedPath) => {
                if (savedPath && this.currentTrack) {
                    void this.updateCoverArt(this.currentTrack);
                }
            });
        });
        // 图片默认拖拽会干扰右键菜单
        this.elements.trackCover.addEventListener('dragstart', (event) => event.preventDefault());
    }

    destroy(): void {
        this.setBackgroundImageUrl(null);
        this.elements.trackCover.src = 'assets/images/default-cover.svg';
        this.elements.trackCover.classList.remove('loading');
    }

    private async setBackgroundImage(imageUrl: string | null): Promise<void> {
        if (imageUrl) {
            try {
                const processedUrl = await lyricsCoverArtService.normalizeImageUrl(imageUrl);
                this.setBackgroundImageUrl(processedUrl, this.shouldOwnProcessedUrl(imageUrl, processedUrl));
            } catch (error) {
                console.error('❌ Lyrics: 背景图片设置失败:', error);
                this.setBackgroundImageUrl(null);
            }
        } else {
            this.setBackgroundImageUrl(null);
        }
    }

    private setBackgroundImageUrl(imageUrl: string | null, ownsObjectUrl = false): void {
        if (this.backgroundObjectUrl) {
            URL.revokeObjectURL(this.backgroundObjectUrl);
            this.backgroundObjectUrl = null;
        }

        if (!imageUrl) {
            this.elements.background.style.backgroundImage = 'none';
            return;
        }

        if (ownsObjectUrl && imageUrl.startsWith('blob:')) {
            this.backgroundObjectUrl = imageUrl;
        }
        this.elements.background.style.backgroundImage = `url("${imageUrl}")`;
    }

    private shouldOwnProcessedUrl(originalUrl: string, processedUrl: string | null): boolean {
        return Boolean(processedUrl?.startsWith('blob:') && !originalUrl.startsWith('blob:'));
    }

    private async setCoverAndBackground(imageUrl: string): Promise<void> {
        try {
            const success = await urlValidator.safeSetImageSrc(this.elements.trackCover, imageUrl);
            if (!success) {
                this.elements.trackCover.src = 'assets/images/default-cover.svg';
            }

            await this.setBackgroundImage(imageUrl);
        } catch (error) {
            console.error('❌ Lyrics: 封面和背景设置失败:', error);
            this.elements.trackCover.src = 'assets/images/default-cover.svg';
            await this.setBackgroundImage(null);
        }
    }
}

export {LyricsCoverArtController};
