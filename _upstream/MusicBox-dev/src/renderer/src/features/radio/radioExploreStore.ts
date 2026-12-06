/**
 * 相似电台「探索度」的单一数据源。
 *
 * 需要它的有两处：
 *   - RadioPlanner（生成歌单时用这个值控制候选池大小与 softmax 温度）
 *   - 设置页滑杆（用户拖动后立刻生效并持久化）
 *
 * 放在独立模块里，避免 UI 层和播放层互相引用。
 */

const STORAGE_KEY = 'radio-explore';
const DEFAULT_EXPLORE = 0.35;

type Listener = (value: number) => void;

const listeners = new Set<Listener>();
let current = load();

function clamp(value: number): number {
    if (!Number.isFinite(value)) return DEFAULT_EXPLORE;
    return Math.min(1, Math.max(0, value));
}

function load(): number {
    try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (raw === null) return DEFAULT_EXPLORE;
        return clamp(Number.parseFloat(raw));
    } catch {
        return DEFAULT_EXPLORE;
    }
}

function persist(value: number): void {
    try {
        window.localStorage.setItem(STORAGE_KEY, String(value));
    } catch {
        /* 隐私模式等场景写不进去，内存值仍然生效 */
    }
}

export function getRadioExplore(): number {
    return current;
}

export function setRadioExplore(value: number): void {
    const next = clamp(value);
    if (next === current) return;
    current = next;
    persist(next);
    for (const listener of listeners) {
        try {
            listener(next);
        } catch (error) {
            console.warn('⚠️ 探索度变更通知失败:', error);
        }
    }
}

export function subscribeRadioExplore(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** 把设置页滑杆接到 store 上；DOM 还没就绪时会等 DOMContentLoaded */
export function bindRadioExploreSlider(): void {
    const bind = (): void => {
        const slider = document.getElementById('radio-explore-slider') as HTMLInputElement | null;
        const label = document.getElementById('radio-explore-value');
        if (!slider) return;

        slider.value = current.toFixed(2);
        if (label) label.textContent = current.toFixed(2);

        slider.addEventListener('input', () => {
            const value = clamp(Number.parseFloat(slider.value));
            if (label) label.textContent = value.toFixed(2);
            setRadioExplore(value);
        });
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bind, {once: true});
    } else {
        bind();
    }
}
