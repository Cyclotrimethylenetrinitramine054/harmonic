/**
 * 「下载源」音质常量。
 *
 * MusicFree 插件协议的 `getMediaSource(mediaItem, quality?)` 接受标准档位
 * low / standard / high / super，其中 super 为最高档；不传 quality 时插件会用
 * 自己的默认档（通常不是最高档）。因此下载链路统一显式请求 super，仅在失败时逐级降档。
 */

/** 解析直链首选档位（MusicFree 协议内最高档） */
export const PLUGIN_PREFERRED_QUALITY = 'super';

/** 首选档位失败后的降级档位 */
export const PLUGIN_FALLBACK_QUALITY = 'high';

/**
 * 解析直链的档位尝试顺序：super → high → 不带 quality（插件默认档）。
 * undefined 表示请求里不放 quality 字段，交给插件自己决定。
 */
export const PLUGIN_QUALITY_ATTEMPTS: ReadonlyArray<string | undefined> = [
    PLUGIN_PREFERRED_QUALITY,
    PLUGIN_FALLBACK_QUALITY,
    undefined
];
