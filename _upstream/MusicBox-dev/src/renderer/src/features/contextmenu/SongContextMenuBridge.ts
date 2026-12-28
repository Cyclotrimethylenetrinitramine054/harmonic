/**
 * 全应用统一的「歌曲条目右键菜单」入口。
 *
 * 任意页面（曲库、搜索、歌单详情、播放队列、风格分类、最近播放、专辑/歌手页…）
 * 右键歌曲条目时调用 requestSongContextMenu，把上下文（来源 + 曲目 + 索引）交给
 * Composition 层注册的唯一处理器；由全局 ContextMenu 组件按 context 决定
 * 通用条目（播放 / 下一首播放 / 添加到歌单 / 编辑信息 / 更换封面 / 指定歌词 /
 * 打开文件位置）与来源特有条目（如播放队列的「移出播放队列」）。
 */

import type {Track} from '@api/types/track';

export interface SongContextMenuRequest {
    x: number;
    y: number;
    track: Track;
    index: number;
    /** 来源上下文：library / search / playlist / queue / style / recent / album / artist / network */
    context?: string;
    selectedTracks?: Set<number>;
}

type SongContextMenuHandler = (request: SongContextMenuRequest) => void;

const handlers = new Set<SongContextMenuHandler>();
const pending: SongContextMenuRequest[] = [];

/** 显示歌曲右键菜单（由各页面条目或场景调用） */
export function requestSongContextMenu(request: SongContextMenuRequest): void {
    if (!request?.track) return;
    if (handlers.size === 0) {
        pending.push(request);
        return;
    }
    handlers.forEach((handler) => {
        try {
            handler(request);
        } catch (error) {
            console.warn('⚠️ SongContextMenu: 处理右键菜单请求失败:', error);
        }
    });
}

/** 由 Composition 层注册唯一处理器；返回取消注册函数 */
export function onSongContextMenuRequest(handler: SongContextMenuHandler): () => void {
    handlers.add(handler);
    if (pending.length > 0) {
        const queued = pending.splice(0, pending.length);
        queued.forEach((request) => {
            try {
                handler(request);
            } catch (error) {
                console.warn('⚠️ SongContextMenu: 回放排队请求失败:', error);
            }
        });
    }
    return () => {
        handlers.delete(handler);
    };
}
