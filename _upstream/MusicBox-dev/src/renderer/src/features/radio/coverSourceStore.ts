/**
 * 封面搜索源的用户配置（设置页「封面搜索源」分组）。
 *
 * - 内置源开关：iTunes（Apple 官方公开接口）
 * - 自定义源：一行一个 URL 模板，`{q}` 会被替换成关键词（`{n}` 替换成数量）。
 *   主进程会把返回 JSON 里所有像图片地址的字符串收集成候选。
 *
 * 设计取舍：不内置任何第三方平台的抓取代码。原因见 docs/28 与 README 免责声明——
 * 未授权调用他人接口、伪造请求头的做法不应随开源项目分发；需要中文/同人曲库时，
 * 由用户自行配置合法可用的接口。
 */

const STORAGE_KEY = 'cover-search-sources';

export interface CoverSourceSettings {
    itunes: boolean;
    custom: string[];
}

interface Listener {
    (value: CoverSourceSettings): void;
}

const DEFAULT_SETTINGS: CoverSourceSettings = {
    itunes: true,
    custom: []
};

let current: CoverSourceSettings = load();
const listeners = new Set<Listener>();

function load(): CoverSourceSettings {
    try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (!raw) return {...DEFAULT_SETTINGS};
        const parsed = JSON.parse(raw) as Partial<CoverSourceSettings>;
        return {
            itunes: parsed.itunes !== false,
            custom: Array.isArray(parsed.custom)
                ? parsed.custom.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
                : []
        };
    } catch {
        return {...DEFAULT_SETTINGS};
    }
}

function persist(value: CoverSourceSettings): void {
    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    } catch {
        /* 写不进去也不影响当前会话 */
    }
}

export function getCoverSourceSettings(): CoverSourceSettings {
    return {
        itunes: current.itunes,
        custom: [...current.custom]
    };
}

export function setCoverSourceSettings(next: CoverSourceSettings): void {
    current = {
        itunes: Boolean(next.itunes),
        custom: next.custom.map((item) => item.trim()).filter(Boolean)
    };
    persist(current);
    for (const listener of listeners) {
        try {
            listener(getCoverSourceSettings());
        } catch (error) {
            console.warn('⚠️ 封面源配置通知失败:', error);
        }
    }
}

export function subscribeCoverSources(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** 把设置页的控件接到配置上（复选框 + 多行 URL 模板） */
export function bindCoverSourceSettings(): void {
    const bind = (): void => {
        const itunesToggle = document.getElementById('cover-src-itunes') as HTMLInputElement | null;
        const customInput = document.getElementById('cover-src-custom') as HTMLTextAreaElement | null;
        if (!itunesToggle && !customInput) return;

        const syncFromStore = (): void => {
            if (itunesToggle) itunesToggle.checked = current.itunes;
            if (customInput) customInput.value = current.custom.join('\n');
        };
        syncFromStore();

        const commit = (): void => {
            setCoverSourceSettings({
                itunes: itunesToggle ? itunesToggle.checked : current.itunes,
                custom: customInput ? customInput.value.split('\n') : current.custom
            });
        };

        itunesToggle?.addEventListener('change', commit);
        customInput?.addEventListener('change', commit);
        // 设置被别处改动时同步回控件
        subscribeCoverSources(syncFromStore);
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bind, {once: true});
    } else {
        bind();
    }
}
