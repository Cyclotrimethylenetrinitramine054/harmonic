/**
 * 可开关的调试日志。
 *
 * - 默认关闭：不创建文件、不产生额外开销；
 * - 开启后把主进程 console.*（以及渲染进程通过 debugLog:write 转发来的 console/错误）
 *   按天追加到 <logsDir>/harmonic-YYYY-MM-DD.log；
 * - 单文件超过 10MB 自动滚动为 .1；只保留最近 7 天的 harmonic-*.log*；
 * - 全部写盘失败只静默忽略，绝不能反过来影响应用本身。
 */

import * as fs from 'fs';
import * as path from 'path';
import {app, ipcMain} from 'electron';
import {getPortableLayout} from '../core/PortablePaths';

type LogLevel = 'log' | 'info' | 'warn' | 'error' | 'debug';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_KEEP_DAYS = 7;

let enabled = false;
let installed = false;
let logDirCache: string | null = null;
let currentDateKey = '';
let currentFile = '';
let writeChain: Promise<void> = Promise.resolve();

export function resolveLogDir(): string {
    if (logDirCache) return logDirCache;
    try {
        const layout = getPortableLayout();
        if (layout && layout.logsDir) {
            logDirCache = layout.logsDir;
            return logDirCache;
        }
    } catch {
        /* 开发模式或尚未初始化便携路径时回退 app.getPath('logs') */
    }
    try {
        logDirCache = app.getPath('logs');
    } catch {
        logDirCache = path.join(app.getPath('userData'), 'logs');
    }
    return logDirCache;
}

function pad(value: number, length = 2): string {
    return String(value).padStart(length, '0');
}

function dateKey(date: Date): string {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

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

function ensureLogDir(): void {
    try {
        fs.mkdirSync(resolveLogDir(), {recursive: true});
    } catch {
        /* ignore */
    }
}

function cleanupOldLogs(): void {
    try {
        const dir = resolveLogDir();
        const cutoff = Date.now() - MAX_KEEP_DAYS * 24 * 60 * 60 * 1000;
        for (const name of fs.readdirSync(dir)) {
            if (!/^harmonic-\d{4}-\d{2}-\d{2}\.log(\.\d+)?$/.test(name)) continue;
            const full = path.join(dir, name);
            try {
                if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
            } catch {
                /* ignore */
            }
        }
    } catch {
        /* ignore */
    }
}

function rotateIfNeeded(file: string): void {
    try {
        if (fs.existsSync(file) && fs.statSync(file).size >= MAX_FILE_BYTES) {
            const backup = `${file}.1`;
            try {
                if (fs.existsSync(backup)) fs.unlinkSync(backup);
            } catch {
                /* ignore */
            }
            fs.renameSync(file, backup);
        }
    } catch {
        /* ignore */
    }
}

function appendLine(source: 'main' | 'renderer', level: string, message: string): void {
    if (!enabled) return;
    const now = new Date();
    const key = dateKey(now);
    const line = `[${key} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}] [${source}] [${level}] ${message}\n`;
    writeChain = writeChain.then(() => {
        try {
            ensureLogDir();
            if (key !== currentDateKey || !currentFile) {
                currentDateKey = key;
                currentFile = path.join(resolveLogDir(), `harmonic-${key}.log`);
                rotateIfNeeded(currentFile);
                cleanupOldLogs();
            }
            fs.appendFileSync(currentFile, line, 'utf8');
        } catch {
            /* 写日志失败不影响主流程 */
        }
    }).catch(() => {
        /* ignore */
    });
}

export function setFileLoggingEnabled(value: boolean): {enabled: boolean; dir: string} {
    const next = Boolean(value);
    const was = enabled;
    enabled = next;
    if (next && !was) {
        appendLine('main', 'info', '=== 调试日志已开启 ===');
    }
    return {enabled, dir: resolveLogDir()};
}

export function isFileLoggingEnabled(): boolean {
    return enabled;
}

/** 在 main.ts 启动早期调用一次：接管主进程 console 并注册日志相关 IPC */
export function installAppLogger(): void {
    if (installed) return;
    installed = true;

    const levels: LogLevel[] = ['log', 'info', 'warn', 'error', 'debug'];
    for (const level of levels) {
        const original = console[level].bind(console);
        console[level] = (...args: unknown[]) => {
            original(...args);
            if (!enabled) return;
            appendLine('main', level, args.map(formatValue).join(' '));
        };
    }

    ipcMain.handle('debugLog:setEnabled', (_event, value: boolean) => {
        const result = setFileLoggingEnabled(Boolean(value));
        return {success: true, ...result};
    });
    ipcMain.handle('debugLog:write', (_event, payload: {level?: string; message?: string} | undefined) => {
        if (enabled && payload && typeof payload.message === 'string') {
            appendLine('renderer', String(payload.level || 'log'), payload.message);
        }
        return true;
    });
    ipcMain.handle('debugLog:getDir', () => ({success: true, dir: resolveLogDir()}));
}
