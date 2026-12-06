/**
 * 右键封面换图：在文档级用捕获阶段统一接管，不依赖各页面组件的生命周期。
 *
 * 为什么不用组件里的监听：歌词页的封面控制器只在「有歌且封面更新时」才会绑，
 * 页面首次打开、歌词还在加载时右键是没反应的；而底栏封面又是另一个控制器。
 * 文档级捕获可以保证两个入口（歌词页大封面、底栏小封面）任何时刻都生效。
 *
 * 保存后刷新：既通知 coverUpdateManager（触发各组件的正式刷新流程），
 * 也直接把新图打到 DOM 上（列表缩略图用 data-file-path 精确定位，不依赖事件链）。
 */

import {playbackStoreProvider} from '@/features/playback/service/PlaybackStoreProvider';
import {mediaAssetsService} from '@/features/mediaAssets/service/MediaAssetsService';
import {coverUpdateManager} from '@/features/mediaAssets/service/CoverUpdateManager';
import {openCoverSearchDialog} from '@ui/modals/CoverSearchDialog';
import type {Track} from '@api/types/track';

// 除了图片本身，还要匹配它们的容器：歌词页封面上面盖着一层 .lyrics-cover-shadow，
// 右键命中的往往是那层阴影而不是 <img>。
const COVER_SELECTORS = [
    '#lyrics-cover-container',
    '.lyrics-cover-container',
    '#lyrics-cover-image',
    '.track-cover-container',
    '#track-cover'
];

let bound = false;

/** 把本地封面文件读成 blob URL（file:// 在部分场景下会被拦，blob 更稳） */
async function toBlobUrl(filePath: string): Promise<string | null> {
    try {
        const result = await mediaAssetsService.readCoverImage(filePath);
        if (!result.success || !result.data?.length) return null;
        const blob = new Blob([new Uint8Array(result.data)], {type: result.mimeType || 'image/jpeg'});
        return URL.createObjectURL(blob);
    } catch (error) {
        console.warn('⚠️ 读取封面失败:', error);
        return null;
    }
}

/** Windows 路径等价比较：忽略分隔符与大小写 */
function sameTrackPath(a?: string, b?: string): boolean {
    const normalize = (value?: string): string => String(value || '').replace(/\//g, '\\').toLowerCase();
    const left = normalize(a);
    return Boolean(left) && left === normalize(b);
}

/** 直接把新封面写进 DOM：底栏大图、歌词页大图、曲库列表所有匹配行 */
function patchCoverElements(track: Track, blobUrl: string): number {
    let patched = 0;

    // 底栏与歌词页展示的是「当前播放」这首歌：只有当被改的正是它时才能替换，
    // 否则给任何一首歌换封面都会把播放栏的图改成别人的。
    const currentTrack = playbackStoreProvider.getState().currentTrack as Track | null;
    if (currentTrack && sameTrackPath(currentTrack.filePath, track.filePath)) {
        for (const selector of ['#track-cover', '#lyrics-cover-image']) {
            const image = document.querySelector(selector) as HTMLImageElement | null;
            if (image) {
                image.src = blobUrl;
                patched++;
            }
        }
    }

    const filePath = String(track.filePath || '');
    if (filePath) {
        // 曲库列表、歌单详情、最近播放的缩略图都带 data-file-path，
        // 用属性精确匹配，不依赖各页面的类名或重渲染时机
        document.querySelectorAll<HTMLImageElement>('img[data-file-path]').forEach((image) => {
            if (image.dataset.filePath === filePath) {
                image.src = blobUrl;
                patched++;
            }
        });
    }

    return patched;
}

/** 保存封面后统一刷新：DOM 直改 + 通知正式刷新流程。曲库右键和封面右键都走这里。 */
export async function applyCoverUpdate(track: Track, savedPath: string): Promise<void> {
    const blobUrl = await toBlobUrl(savedPath);
    if (blobUrl) {
        const patched = patchCoverElements(track, blobUrl);
        console.log(`🖼 封面已更新，直接刷新了 ${patched} 处图片`);
    }

    // 同时走正式刷新流程：更新组件内部缓存的 track.cover
    void coverUpdateManager.refreshCover(
        String(track.filePath || ''),
        track.title || '',
        track.artist || '',
        track.album || ''
    );
}

export function bindCoverContextMenu(): void {
    if (bound) return;
    bound = true;

    document.addEventListener(
        'contextmenu',
        (event) => {
            const target = event.target as HTMLElement | null;
            if (!target) return;
            const matched = COVER_SELECTORS.find((selector) => target.closest(selector));
            if (!matched) return;

            // 曲目列表里的缩略图不归这里管：每个列表行有自己的右键菜单（含「更换封面」），
            // 而这里取的是「当前播放」的 track，会串成别的歌（典型症状：右击列表第二首，
            // 弹出的是正在播放那首的封面框，且列表菜单不出现）。
            if (target.closest('.track-item, .track-row, .trackx, .track-list')) return;

            const track = playbackStoreProvider.getState().currentTrack as Track | null;
            if (!track) return;

            // 再兜一层：被点封面自带 data-file-path 且与当前播放不一致时，说明不是它的封面
            const coverImage = target.closest('img[data-file-path]') as HTMLImageElement | null;
            const clickedPath = coverImage?.dataset.filePath;
            if (clickedPath && track.filePath && clickedPath !== String(track.filePath)) return;

            // 捕获阶段接管，避免和曲目列表的右键菜单重复弹出
            event.preventDefault();
            event.stopPropagation();

            void openCoverSearchDialog(track).then((savedPath) => {
                if (!savedPath) return;
                void applyCoverUpdate(track, savedPath);
            });
        },
        true
    );
}
