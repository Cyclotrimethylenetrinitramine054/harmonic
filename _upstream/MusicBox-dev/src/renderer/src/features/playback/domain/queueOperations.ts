/**
 * 队列精细操作的纯计算函数（无副作用，便于单测）。
 *
 * 约定：
 * - 队列元素为 Track，路径匹配使用与主进程/电台一致的 normalize（`/` → `\`、小写）。
 * - 这些函数只计算新队列与新索引；引擎同步、事件 emit、持久化由 MusicBoxAPI 负责。
 */

import type {Track} from '@api/types/track';

type TrackWithExtras = Track & {path?: unknown; fileId?: unknown; contentId?: unknown};

/** 与 MusicBoxAPI.normalizeRadioPath 相同：忽略分隔符方向与大小写 */
export function normalizeQueuePath(filePath: string): string {
    return filePath.replace(/\//g, '\\').toLowerCase();
}

/** 取曲目路径：优先 filePath，其次兼容旧字段 path */
export function getQueueTrackPath(track: Track | null | undefined): string {
    if (!track || typeof track !== 'object') return '';
    const raw = track as TrackWithExtras;
    if (typeof raw.filePath === 'string' && raw.filePath) return raw.filePath;
    if (typeof raw.path === 'string' && raw.path) return raw.path;
    return '';
}

/**
 * 在队列中按「曲目引用字符串」查找下标：fileId 精确优先，其次 contentId（sha256 内容哈希），
 * 最后 normalize(filePath) 精确匹配。
 * 找不到返回 -1。
 */
export function findQueueIndexByReference(playlist: Track[], target: string): number {
    if (!Array.isArray(playlist) || typeof target !== 'string' || target.length === 0) return -1;

    for (let index = 0; index < playlist.length; index += 1) {
        const raw = playlist[index] as TrackWithExtras | null | undefined;
        if (raw && typeof raw.fileId === 'string' && raw.fileId === target) {
            return index;
        }
    }

    const targetContent = target.trim().toLowerCase();
    if (targetContent) {
        for (let index = 0; index < playlist.length; index += 1) {
            const raw = playlist[index] as TrackWithExtras | null | undefined;
            if (raw && typeof raw.contentId === 'string' && raw.contentId.trim().toLowerCase() === targetContent) {
                return index;
            }
        }
    }

    const normalized = normalizeQueuePath(target);
    for (let index = 0; index < playlist.length; index += 1) {
        const trackPath = getQueueTrackPath(playlist[index]);
        if (trackPath && normalizeQueuePath(trackPath) === normalized) {
            return index;
        }
    }
    return -1;
}

/**
 * 在队列中查找「已存在的同一首曲目」：传入曲目有 fileId 时先按 fileId 精确匹配，
 * 再按 contentId 匹配，最后按 normalize(filePath) 匹配。找不到返回 -1。
 */
export function findQueueIndexByTrack(
    playlist: Track[],
    track: {fileId?: unknown; contentId?: unknown; filePath?: unknown; path?: unknown}
): number {
    if (!Array.isArray(playlist) || !track || typeof track !== 'object') return -1;

    if (typeof track.fileId === 'string' && track.fileId) {
        for (let index = 0; index < playlist.length; index += 1) {
            const raw = playlist[index] as TrackWithExtras | null | undefined;
            if (raw && typeof raw.fileId === 'string' && raw.fileId === track.fileId) {
                return index;
            }
        }
    }

    if (typeof track.contentId === 'string' && track.contentId) {
        const wantedContentId = track.contentId.trim().toLowerCase();
        for (let index = 0; index < playlist.length; index += 1) {
            const raw = playlist[index] as TrackWithExtras | null | undefined;
            if (raw && typeof raw.contentId === 'string' && raw.contentId.trim().toLowerCase() === wantedContentId) {
                return index;
            }
        }
    }

    const rawPath = typeof track.filePath === 'string' && track.filePath
        ? track.filePath
        : (typeof track.path === 'string' ? track.path : '');
    if (!rawPath) return -1;

    const normalized = normalizeQueuePath(rawPath);
    for (let index = 0; index < playlist.length; index += 1) {
        const trackPath = getQueueTrackPath(playlist[index]);
        if (trackPath && normalizeQueuePath(trackPath) === normalized) {
            return index;
        }
    }
    return -1;
}

export interface QueueAppendResult {
    playlist: Track[];
    currentIndex: number;
    indexChanged: boolean;
}

/** 追加到队尾：非空队列保持 currentIndex；空队列 currentIndex=-1 */
export function computeAppendedQueue(
    playlist: Track[],
    currentIndex: number,
    tracks: Track[]
): QueueAppendResult {
    const current = Array.isArray(playlist) ? playlist : [];
    const nextPlaylist = [...current, ...tracks];
    const nextIndex = current.length === 0 ? -1 : currentIndex;
    return {playlist: nextPlaylist, currentIndex: nextIndex, indexChanged: nextIndex !== currentIndex};
}

export interface QueueInsertAfterCurrentResult {
    playlist: Track[];
    currentIndex: number;
    indexChanged: boolean;
    /** 插入的第一首曲目在 nextPlaylist 中的下标 */
    insertedIndex: number;
}

/**
 * 插到 currentIndex 之后：currentIndex>=0 → splice(currentIndex+1)；
 * currentIndex==-1（且队列非空）→ splice(0)；空队列 → 队列即 tracks、currentIndex=-1。
 */
export function computeInsertTracksAfterCurrent(
    playlist: Track[],
    currentIndex: number,
    tracks: Track[]
): QueueInsertAfterCurrentResult {
    const current = Array.isArray(playlist) ? playlist : [];
    if (current.length === 0) {
        return {playlist: [...tracks], currentIndex: -1, indexChanged: currentIndex !== -1, insertedIndex: 0};
    }
    const insertIndex = currentIndex >= 0 ? Math.min(currentIndex + 1, current.length) : 0;
    const nextPlaylist = [
        ...current.slice(0, insertIndex),
        ...tracks,
        ...current.slice(insertIndex)
    ];
    return {playlist: nextPlaylist, currentIndex, indexChanged: false, insertedIndex: insertIndex};
}

export interface QueueRemovalResult {
    nextPlaylist: Track[];
    nextIndex: number;
    removedCurrent: boolean;
}

/**
 * 删除某个下标：
 * - 非当前项：删除位置 < currentIndex 时 currentIndex-1，否则不变。
 * - 当前项：replacementIndex = min(index, newLength-1)；newLength=0 时 nextIndex=-1。
 */
export function computeQueueAfterRemoval(
    playlist: Track[],
    currentIndex: number,
    index: number
): QueueRemovalResult {
    const removedCurrent = index === currentIndex;
    const nextPlaylist = [...playlist.slice(0, index), ...playlist.slice(index + 1)];
    if (!removedCurrent) {
        const nextIndex = index < currentIndex ? currentIndex - 1 : currentIndex;
        return {nextPlaylist, nextIndex, removedCurrent: false};
    }
    if (nextPlaylist.length === 0) {
        return {nextPlaylist, nextIndex: -1, removedCurrent: true};
    }
    return {nextPlaylist, nextIndex: Math.min(index, nextPlaylist.length - 1), removedCurrent: true};
}
