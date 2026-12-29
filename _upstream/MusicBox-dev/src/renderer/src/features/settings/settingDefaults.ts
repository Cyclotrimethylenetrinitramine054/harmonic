/**
 * 设置项的默认值（单一来源）。
 *
 * 为什么单独拿出来：设置值只有在用户手动改过之后才会写进 localStorage，
 * 没改过的时候 `settings.rememberPosition` 是 `undefined`。各处如果直接
 * `!!settings.rememberPosition` 判断，就会把「默认开启」当成「关闭」——
 * 启动续播曾经就是这样失效的。
 */

import type {MusicBoxSettings} from '@api/types/settings';

export const DEFAULT_AUTOPLAY = false;
export const DEFAULT_REMEMBER_POSITION = true;
export const DEFAULT_AUTO_ANALYZE_NEW_TRACKS = true;

function readBoolean(
    settings: MusicBoxSettings | null | undefined,
    key: keyof MusicBoxSettings,
    fallback: boolean
): boolean {
    const value = settings?.[key];
    return typeof value === 'boolean' ? value : fallback;
}

/**
 * 恢复上次记录后是否立即开始播放（未设置过时按默认 false）。
 *
 * 只决定「恢复上次对话后要不要 play()」，不决定「要不要从曲库第一首开始播」：
 * 没有上次记录时启动流程保持空队列，不会自行加载歌曲。
 */
export function resolveAutoplay(settings: MusicBoxSettings | null | undefined): boolean {
    return readBoolean(settings, 'autoplay', DEFAULT_AUTOPLAY);
}

/** 是否记住队列与播放位置（未设置过时按默认 true） */
export function resolveRememberPosition(settings: MusicBoxSettings | null | undefined): boolean {
    return readBoolean(settings, 'rememberPosition', DEFAULT_REMEMBER_POSITION);
}

/**
 * 添加新歌后是否自动开始分析（未设置过时按默认 true）。
 *
 * 读取入口在 features/radio/autoAnalysis.ts，使用 localStorage 里的 musicbox-settings；
 * 只有用户手动关闭过才会是 false。
 */
export function resolveAutoAnalyzeNewTracks(settings: MusicBoxSettings | null | undefined): boolean {
    return readBoolean(settings, 'autoAnalyzeNewTracks', DEFAULT_AUTO_ANALYZE_NEW_TRACKS);
}
