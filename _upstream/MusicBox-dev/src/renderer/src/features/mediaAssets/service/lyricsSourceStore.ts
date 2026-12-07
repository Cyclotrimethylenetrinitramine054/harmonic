/**
 * 歌词搜索源的用户配置（设置页「歌词搜索源」分组）。
 *
 * - 内置源开关：TTML（按歌名搜索后精确匹配，逐字时间轴）/ LRC（按歌名模糊搜索，普通时间轴）
 * - 自定义源：一行一个 URL 模板，占位符会替换成 URL 编码后的值：
 *     {t}  歌名      {a}  艺术家      {al} 专辑      {n}  当前模板序号（从 1 开始）
 *   返回内容可以是 JSON（会递归找 lrc / lyrics / lyric / content 字段）或纯文本 LRC / TTML。
 *
 * 设计取舍：不内置任何第三方平台的抓取代码，需要其它曲库时由用户自行填写模板；
 * 内置源默认开启，用户可以关掉不希望联网的源（关掉的源不会发任何请求）。
 */

const STORAGE_KEY = 'lyrics-search-sources';

export interface LyricsSourceSettings {
    ttml: boolean;
    lrc: boolean;
    custom: string[];
}

interface Listener {
    (value: LyricsSourceSettings): void;
}

const DEFAULT_SETTINGS: LyricsSourceSettings = {
    ttml: true,
    lrc: true,
    custom: []
};

let current: LyricsSourceSettings = load();
const listeners = new Set<Listener>();

function load(): LyricsSourceSettings {
    try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (!raw) return {...DEFAULT_SETTINGS, custom: []};
        const parsed = JSON.parse(raw) as Partial<LyricsSourceSettings>;
        return {
            ttml: parsed.ttml !== false,
            lrc: parsed.lrc !== false,
            custom: Array.isArray(parsed.custom)
                ? parsed.custom.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
                : []
        };
    } catch {
        return {...DEFAULT_SETTINGS, custom: []};
    }
}

function persist(value: LyricsSourceSettings): void {
    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    } catch {
        /* 写不进去也不影响当前会话 */
    }
}

export function getLyricsSourceSettings(): LyricsSourceSettings {
    return {
        ttml: current.ttml,
        lrc: current.lrc,
        custom: [...current.custom]
    };
}

export function setLyricsSourceSettings(next: LyricsSourceSettings): void {
    current = {
        ttml: Boolean(next.ttml),
        lrc: Boolean(next.lrc),
        custom: next.custom.map((item) => item.trim()).filter(Boolean)
    };
    persist(current);
    for (const listener of listeners) {
        try {
            listener(getLyricsSourceSettings());
        } catch (error) {
            console.warn('⚠️ 歌词源配置通知失败:', error);
        }
    }
}

export function subscribeLyricsSources(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** 把设置页的控件接到配置上（两个复选框 + 多行 URL 模板） */
export function bindLyricsSourceSettings(): void {
    const bind = (): void => {
        const ttmlToggle = document.getElementById('lyrics-src-ttml') as HTMLInputElement | null;
        const lrcToggle = document.getElementById('lyrics-src-lrc') as HTMLInputElement | null;
        const customInput = document.getElementById('lyrics-src-custom') as HTMLTextAreaElement | null;
        // 控件可能还没插进设置页：静默跳过，等下次调用
        if (!ttmlToggle && !lrcToggle && !customInput) return;

        const syncFromStore = (): void => {
            if (ttmlToggle) ttmlToggle.checked = current.ttml;
            if (lrcToggle) lrcToggle.checked = current.lrc;
            if (customInput) customInput.value = current.custom.join('\n');
        };
        syncFromStore();

        const commit = (): void => {
            setLyricsSourceSettings({
                ttml: ttmlToggle ? ttmlToggle.checked : current.ttml,
                lrc: lrcToggle ? lrcToggle.checked : current.lrc,
                custom: customInput ? customInput.value.split('\n') : current.custom
            });
        };

        ttmlToggle?.addEventListener('change', commit);
        lrcToggle?.addEventListener('change', commit);
        customInput?.addEventListener('change', commit);
        // 设置被别处改动时同步回控件
        subscribeLyricsSources(syncFromStore);
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bind, {once: true});
    } else {
        bind();
    }
}
