/**
 * Format time in seconds to MM:SS or HH:MM:SS format
 */
function formatTime(seconds: number): string {
    if (isNaN(seconds) || seconds < 0) return '0:00';

    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);

    if (hours > 0) {
        return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    } else {
        return `${minutes}:${secs.toString().padStart(2, '0')}`;
    }
}

/**
 * Debounce function to limit the rate of function calls
 */
function debounce<T extends (...args: any[]) => void>(func: T, wait: number): (...args: Parameters<T>) => void {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    return function executedFunction(...args: Parameters<T>): void {
        const later = () => {
            clearTimeout(timeout);
            func(...args);
        };
        clearTimeout(timeout);
        timeout = setTimeout(later, wait);
    };
}

/**
 * Sanitize string for use in HTML
 */
function sanitizeHTML(str: string): string {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

/**
 * Show toast notification
 */
type ToastType = 'success' | 'error' | 'info' | 'warning';

function showToast(message: string, type: ToastType = 'info', duration = 1500): void {
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;

    // Add toast styles if not already added
    if (!document.querySelector('#toast-styles')) {
        const styles = document.createElement('style');
        styles.id = 'toast-styles';
        styles.textContent = `
            .toast {
                position: fixed;
                top: 20px;
                right: 20px;
                padding: 12px 20px;
                border-radius: 8px;
                color: white;
                font-size: 14px;
                z-index: 10000;
                animation: slideInRight 0.3s ease;
            }
            .toast-success { background: #10b981; }
            .toast-error { background: #ef4444; }
            .toast-warning { background: #f59e0b; }
            .toast-info { background: #3b82f6; }
            @keyframes slideInRight {
                from { transform: translateX(100%); opacity: 0; }
                to { transform: translateX(0); opacity: 1; }
            }
        `;
        document.head.appendChild(styles);
    }

    document.body.appendChild(toast);

    setTimeout(() => {
        toast.style.animation = 'slideInRight 0.3s ease reverse';
        setTimeout(() => {
            if (toast.parentNode) {
                toast.parentNode.removeChild(toast);
            }
        }, 300);
    }, duration);
}

// 自定义事件
type EventCallback = (...args: any[]) => void;

class EventEmitter {
    private readonly events: Record<string, EventCallback[]>;

    constructor() {
        this.events = {};
    }

    on(event: string, callback: EventCallback): void {
        if (!this.events[event]) {
            this.events[event] = [];
        }
        this.events[event].push(callback);
    }

    off(event: string, callback: EventCallback): void {
        if (!this.events[event]) return;

        const index = this.events[event].indexOf(callback);
        if (index > -1) {
            this.events[event].splice(index, 1);
        }
    }

    emit(event: string, ...args: any[]): void {
        if (!this.events[event]) return;

        this.events[event].forEach((callback) => {
            try {
                callback(...args);
            } catch (error) {
                console.error('Error in event callback:', error);
            }
        });
    }

    removeAllListeners(eventName?: string): void {
        if (!eventName) {
            Object.keys(this.events).forEach((event) => {
                delete this.events[event];
            });
            return;
        }

        if (this.events[eventName]) {
            delete this.events[eventName];
        }
    }
}

const themeEvents = new EventEmitter();

/** 主题模式：跟随系统 / 显式浅色 / 显式深色 */
type ThemeMode = 'light' | 'dark' | 'system';
/** 实际生效的主题，只会是浅色或深色 */
type ResolvedTheme = 'light' | 'dark';

const THEME_MODE_KEY = 'theme-mode';
const LEGACY_THEME_KEY = 'theme';
const SYSTEM_THEME_QUERY = '(prefers-color-scheme: dark)';
const THEME_ATTR = 'data-theme';

interface ThemeController {
    /** 用户选择的模式（light/dark/system） */
    readonly mode: ThemeMode;
    /** 实际生效的主题（light/dark） */
    readonly current: ResolvedTheme;
    set(themeName: string | null): void;
    setMode(mode: string | null): void;
    toggle(): void;
    init(): void;
    on(event: string, callback: EventCallback): void;
    off(event: string, callback: EventCallback): void;
    emit(event: string, ...args: any[]): void;
}

function isResolvedTheme(value: unknown): value is ResolvedTheme {
    return value === 'light' || value === 'dark';
}

function isThemeMode(value: unknown): value is ThemeMode {
    return value === 'light' || value === 'dark' || value === 'system';
}

const darkSchemeQuery: MediaQueryList | null =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia(SYSTEM_THEME_QUERY)
        : null;

function getSystemTheme(): ResolvedTheme {
    return darkSchemeQuery?.matches ? 'dark' : 'light';
}

function resolveTheme(mode: ThemeMode): ResolvedTheme {
    return mode === 'system' ? getSystemTheme() : mode;
}

/**
 * 读取用户选择的模式。
 * 优先读取新键 `theme-mode`；老版本只写过 `theme`（'light'/'dark'），
 * 因此旧值视为显式选择；两者都不存在时默认「跟随系统」。
 */
function readStoredMode(): ThemeMode {
    try {
        const storedMode = localStorage.getItem(THEME_MODE_KEY);
        if (isThemeMode(storedMode)) {
            return storedMode;
        }

        const legacyTheme = localStorage.getItem(LEGACY_THEME_KEY);
        if (isResolvedTheme(legacyTheme)) {
            return legacyTheme;
        }
    } catch (error) {
        console.error('❌ 主题：读取本地存储失败', error);
    }

    return 'system';
}

function persistMode(mode: ThemeMode): void {
    try {
        localStorage.setItem(THEME_MODE_KEY, mode);
        if (mode === 'system') {
            // 跟随系统时移除旧键，避免旧版本或其它读取方拿到过期的显式主题
            localStorage.removeItem(LEGACY_THEME_KEY);
        } else {
            // 兼容仍在读取旧键的代码
            localStorage.setItem(LEGACY_THEME_KEY, mode);
        }
    } catch (error) {
        console.error('❌ 主题：写入本地存储失败', error);
    }
}

let activeMode: ThemeMode = readStoredMode();

function applyResolvedTheme(resolved: ResolvedTheme): void {
    document.documentElement.setAttribute(THEME_ATTR, resolved);
}

function onDOMReady(callback: () => void): void {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', callback, {once: true});
        return;
    }

    callback();
}

const theme: ThemeController = {
    get mode(): ThemeMode {
        return activeMode;
    },

    get current(): ResolvedTheme {
        const applied = document.documentElement.getAttribute(THEME_ATTR);
        return isResolvedTheme(applied) ? applied : resolveTheme(activeMode);
    },

    // 兼容旧 API：显式固定为 light/dark（'system' 也允许传入）
    set(themeName: string | null): void {
        this.setMode(isThemeMode(themeName) ? themeName : 'light');
    },

    // 三态模式切换：写入 localStorage、立即应用、广播实际生效值
    setMode(mode: string | null): void {
        activeMode = isThemeMode(mode) ? mode : 'system';
        const resolved = resolveTheme(activeMode);

        applyResolvedTheme(resolved);
        persistMode(activeMode);
        this.emit('change', resolved);
    },

    // 在当前生效值基础上显式切到相反色（即退出 system 模式）
    toggle(): void {
        this.set(this.current === 'light' ? 'dark' : 'light');
    },

    init(): void {
        activeMode = readStoredMode();
        const resolved = resolveTheme(activeMode);

        applyResolvedTheme(resolved);
        persistMode(activeMode);
        this.emit('change', resolved);
        console.log('☁️ 主题初始化：', activeMode, '→', resolved);
    },

    on: themeEvents.on.bind(themeEvents),
    off: themeEvents.off.bind(themeEvents),
    emit: themeEvents.emit.bind(themeEvents)
};

// system 模式下跟随系统日间/夜间切换；其它模式下忽略
function handleSystemThemeChange(): void {
    if (activeMode !== 'system') {
        return;
    }

    const resolved = resolveTheme('system');
    applyResolvedTheme(resolved);
    theme.emit('change', resolved);
}

darkSchemeQuery?.addEventListener('change', handleSystemThemeChange);

// 模块加载时先同步一次 data-theme（早于 DOMContentLoaded，尽量缩短首屏闪白窗口）
applyResolvedTheme(resolveTheme(activeMode));

onDOMReady(() => {
    theme.init();
});


export {
    EventEmitter,
    showToast,
    debounce,
    theme,
    onDOMReady,
    formatTime,
    sanitizeHTML,
};

export type {ThemeMode, ResolvedTheme};
