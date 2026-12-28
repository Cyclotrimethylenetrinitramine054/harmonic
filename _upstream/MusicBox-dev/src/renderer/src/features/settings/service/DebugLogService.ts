/**
 * 渲染进程侧的调试日志转发。
 *
 * 设置页「调试日志」开关打开时：
 * - 接管 console.log/info/warn/error/debug，原样输出到 DevTools，同时把内容转发给主进程写文件；
 * - 捕获 window error 与 unhandledrejection。
 * 关闭时不发任何 IPC；启动时读取已保存的设置并把开关同步给主进程。
 */

import {cacheManager} from '@/shared/cache';

const SETTINGS_KEY = 'musicbox-settings';

function formatValue(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.stack || value.message;
    try {
        const seen = new WeakSet<object>();
        return JSON.stringify(value, (_key, val) => {
            if (val && typeof val === 'object') {
                if (seen.has(val)) return '[Circular]';
                seen.add(val);
            }
            return val;
        });
    } catch {
        return String(value);
    }
}

class DebugLogService {
    private installed = false;
    private enabled = false;

    /** 在应用启动时调用一次 */
    init(): void {
        if (this.installed) return;
        this.installed = true;

        this.hookConsole();

        window.addEventListener('error', (event) => {
            this.forward('error', [`[window.error] ${event.message} @ ${event.filename}:${event.lineno}:${event.colno}`]);
        });
        window.addEventListener('unhandledrejection', (event) => {
            this.forward('error', [`[unhandledrejection] ${formatValue(event.reason)}`]);
        });

        const settings = (cacheManager.getLocalCache(SETTINGS_KEY) || {}) as Record<string, unknown>;
        this.enabled = settings.debugLogEnabled === true;
        if (this.enabled) {
            void window.electronAPI?.debugLog?.setEnabled(true).catch(() => undefined);
        }
    }

    private hookConsole(): void {
        const levels: Array<'log' | 'info' | 'warn' | 'error' | 'debug'> = ['log', 'info', 'warn', 'error', 'debug'];
        for (const level of levels) {
            const original = console[level].bind(console);
            console[level] = (...args: unknown[]) => {
                original(...args);
                if (this.enabled) this.forward(level, args);
            };
        }
    }

    private forward(level: string, args: unknown[]): void {
        if (!this.enabled) return;
        try {
            const message = args.map(formatValue).join(' ');
            void window.electronAPI?.debugLog?.write({level, message});
        } catch {
            /* 日志转发失败不得影响主流程 */
        }
    }

    /** 切换开关并同步给主进程（即时生效，无需重启） */
    async setEnabled(enabled: boolean): Promise<void> {
        this.enabled = Boolean(enabled);
        try {
            await window.electronAPI?.debugLog?.setEnabled(this.enabled);
        } catch (error) {
            console.warn('⚠️ DebugLog: 切换日志开关失败:', error);
        }
    }

    isEnabled(): boolean {
        return this.enabled;
    }

    async getLogDir(): Promise<string> {
        try {
            const result = await window.electronAPI?.debugLog?.getDir();
            return result?.dir || '';
        } catch {
            return '';
        }
    }
}

export const debugLogService = new DebugLogService();
