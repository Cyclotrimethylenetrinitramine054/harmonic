/**
 * 主进程 ↔ 主窗口渲染进程的请求/响应桥。
 *
 * 通道约定（不得更改）：
 * - 主 → 渲染：`agent:request`  { id, method, params }
 * - 渲染 → 主：`agent:response` { id, ok, result | error }
 * - 渲染 → 主：`agent:ready`    （AppLifecycleController 完成播放状态恢复之后发送）
 *
 * 设计要点：
 * - 只向 `windowManager.getMainWindow()` 的主窗口发送；桌面歌词窗口共用同一 preload，
 *   但其 sender 会被拒绝（ready / response 都必须来自当前主窗口的 webContents）。
 * - `agent:ready` 是唯一把 ready 置真的信号；页面加载完成（did-finish-load）不会自动 ready。
 * - 页面刷新（did-start-loading）会复位 ready 并拒绝在途请求；窗口关闭/销毁、渲染进程崩溃
 *   会拒绝全部 pending 与等待者并清空状态。
 * - 超时、迟到的响应均被安全忽略；unregister() 会撤掉全部 ipcMain/app/窗口监听并拒绝 pending。
 */

import {app, ipcMain} from 'electron';
import type {BrowserWindow, IpcMainEvent, WebContents} from 'electron';
import {randomUUID} from 'node:crypto';
import type {WindowManager} from '../core/WindowManager';
import type {AgentBridgeRequestOptions, AgentBridgeResponse} from './contracts';
import {ToolError} from './ToolRegistry';

const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const READY_WAIT_MS = 3000;

interface PendingRequest {
    readonly method: string;
    readonly resolve: (value: unknown) => void;
    readonly reject: (error: Error) => void;
    readonly timer: NodeJS.Timeout;
}

interface ReadyWaiter {
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
    readonly timer: NodeJS.Timeout;
}

export class AgentBridge {
    private registered = false;
    private ready = false;
    private readonly pending = new Map<string, PendingRequest>();
    private readonly readyWaiters = new Set<ReadyWaiter>();
    private attachedWindow: BrowserWindow | null = null;
    private attachedWebContents: WebContents | null = null;

    constructor(readonly windowManager: WindowManager) {}

    /** 注册 ipcMain 监听（agent:response / agent:ready）与窗口生命周期处理 */
    register(): void {
        if (this.registered) return;
        this.registered = true;
        this.ready = false;
        ipcMain.on('agent:response', this.handleResponse);
        ipcMain.on('agent:ready', this.handleReady);
        app.on('browser-window-created', this.handleBrowserWindowCreated);
        this.attachCurrentWindow();
    }

    /** 移除监听、拒绝全部 pending */
    unregister(): void {
        if (!this.registered) return;
        this.registered = false;
        this.ready = false;
        ipcMain.removeListener('agent:response', this.handleResponse);
        ipcMain.removeListener('agent:ready', this.handleReady);
        app.removeListener('browser-window-created', this.handleBrowserWindowCreated);
        this.detachWindow();
        const error = new ToolError('RENDERER_UNAVAILABLE', 'AgentBridge 已注销');
        this.rejectAllPending(error);
        this.rejectAllWaiters(error);
    }

    isReady(): boolean {
        if (!this.registered || !this.ready) return false;
        const win = this.windowManager.getMainWindow();
        if (!win || win.isDestroyed()) return false;
        const webContents = win.webContents;
        return !!webContents && !webContents.isDestroyed();
    }

    /** 等待主窗口渲染端 ready；超时抛 ToolError('RENDERER_NOT_READY') */
    async waitReady(timeoutMs = READY_WAIT_MS): Promise<void> {
        if (!this.registered) {
            throw new ToolError('INTERNAL', 'AgentBridge 尚未注册');
        }
        this.attachCurrentWindow();
        const window = this.windowManager.getMainWindow();
        if (!window || window.isDestroyed() || !window.webContents || window.webContents.isDestroyed()) {
            throw new ToolError('RENDERER_UNAVAILABLE', '主窗口不存在或已销毁');
        }
        if (this.ready) return;

        const waitMs = Number.isFinite(timeoutMs) ? Math.max(0, Math.floor(timeoutMs)) : READY_WAIT_MS;
        if (waitMs === 0) {
            throw new ToolError('RENDERER_NOT_READY', '渲染进程尚未就绪');
        }

        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.readyWaiters.delete(entry);
                reject(new ToolError('RENDERER_NOT_READY', `渲染进程未在 ${waitMs}ms 内就绪`));
            }, waitMs);
            const entry: ReadyWaiter = {
                timer,
                resolve: () => {
                    clearTimeout(timer);
                    this.readyWaiters.delete(entry);
                    resolve();
                },
                reject: (error: Error) => {
                    clearTimeout(timer);
                    this.readyWaiters.delete(entry);
                    reject(error);
                }
            };
            this.readyWaiters.add(entry);
        });
    }

    /** 向主窗口发送请求并等待响应；失败时抛出 ToolError（带 code） */
    async request<T = unknown>(
        method: string,
        params?: unknown,
        options: AgentBridgeRequestOptions = {}
    ): Promise<T> {
        if (!this.registered) {
            throw new ToolError('INTERNAL', 'AgentBridge 尚未注册');
        }
        if (typeof method !== 'string' || !method) {
            throw new ToolError('INTERNAL', 'AgentBridge.request 需要非空的 method');
        }

        this.attachCurrentWindow();
        const timeoutMs = this.normalizeTimeout(options?.timeoutMs);
        let target = this.ensureMainWebContents();

        if (!this.ready || target.webContents.isLoading()) {
            await this.waitReady(Math.min(READY_WAIT_MS, timeoutMs));
            target = this.ensureMainWebContents();
            if (!this.ready || target.webContents.isLoading()) {
                throw new ToolError('RENDERER_NOT_READY', '渲染进程尚未就绪');
            }
        }

        const id = randomUUID();
        return await new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                if (!this.pending.has(id)) return;
                this.pending.delete(id);
                reject(new ToolError(
                    'TIMEOUT',
                    `渲染进程执行 ${method} 超时（${timeoutMs}ms）`,
                    {method, timeoutMs}
                ));
            }, timeoutMs);

            this.pending.set(id, {
                method,
                timer,
                resolve: (value) => resolve(value as T),
                reject: (error) => reject(error)
            });

            try {
                target.webContents.send('agent:request', {
                    id,
                    method,
                    params: params === undefined ? null : params
                });
            } catch (error) {
                this.pending.delete(id);
                clearTimeout(timer);
                reject(new ToolError(
                    'RENDERER_UNAVAILABLE',
                    `发送请求到主窗口失败：${error instanceof Error ? error.message : String(error)}`
                ));
            }
        });
    }

    // ---------------------------------------------------------------------
    // IPC handlers
    // ---------------------------------------------------------------------

    private readonly handleReady = (event: IpcMainEvent): void => {
        if (!this.registered) return;
        if (!this.isMainWindowSender(event.sender)) return;
        this.markReady();
    };

    private readonly handleResponse = (event: IpcMainEvent, response: unknown): void => {
        if (!this.registered) return;
        if (!this.isMainWindowSender(event.sender)) return;
        if (!response || typeof response !== 'object') return;

        const payload = response as Partial<AgentBridgeResponse> & {id?: unknown};
        if (typeof payload.id !== 'string') return;
        const pending = this.pending.get(payload.id);
        if (!pending) return; // 迟到 / 未知 requestId：直接忽略

        this.pending.delete(payload.id);
        clearTimeout(pending.timer);

        if (payload.ok === true) {
            pending.resolve((payload as {ok: true; result: unknown}).result);
            return;
        }
        if (payload.ok === false) {
            const error = (payload as {ok: false; error?: {code?: unknown; message?: unknown; details?: unknown}}).error;
            if (error && typeof error.code === 'string') {
                const message = typeof error.message === 'string' && error.message
                    ? error.message
                    : '渲染进程执行失败';
                pending.reject(new ToolError(error.code, message, error.details));
                return;
            }
        }
        pending.reject(new ToolError('INTERNAL', '渲染进程返回了无效的响应'));
    };

    // ---------------------------------------------------------------------
    // Window lifecycle
    // ---------------------------------------------------------------------

    private readonly handleBrowserWindowCreated = (_event: Electron.Event, window: BrowserWindow): void => {
        // BrowserWindow 构造期间 windowManager.mainWindow 还没赋值，等当前栈跑完再确认。
        setImmediate(() => {
            if (!this.registered) return;
            if (window.isDestroyed()) return;
            if (this.windowManager.getMainWindow() === window) {
                this.attachWindow(window);
            }
        });
    };

    private readonly handleWindowClosed = (): void => {
        this.handleRendererUnavailable('主窗口已关闭');
        this.detachWindow();
    };

    private readonly handleWebContentsDestroyed = (): void => {
        this.handleRendererUnavailable('主窗口渲染进程已销毁');
        this.detachWindow();
    };

    private readonly handleRenderProcessGone = (): void => {
        this.handleRendererUnavailable('主窗口渲染进程已退出');
    };

    private readonly handleDidStartLoading = (): void => {
        if (!this.registered) return;
        this.ready = false;
        this.rejectAllPending(new ToolError('RENDERER_NOT_READY', '主窗口正在重新加载，请求已取消'));
        // ready 等待者继续等新页面的 agent:ready，或按各自超时失败
    };

    private readonly handleDidFinishLoad = (): void => {
        // 不在这里置 ready：必须等渲染端启动恢复完成后主动发 agent:ready。
    };

    private attachCurrentWindow(): void {
        const window = this.windowManager.getMainWindow();
        if (window && !window.isDestroyed()) {
            this.attachWindow(window);
        }
    }

    private attachWindow(window: BrowserWindow): void {
        if (this.attachedWindow === window) return;

        if (this.attachedWindow) {
            this.detachWindow();
            this.ready = false;
            const error = new ToolError('RENDERER_UNAVAILABLE', '主窗口已更换');
            this.rejectAllPending(error);
            this.rejectAllWaiters(error);
        }

        const webContents = window.webContents;
        if (!webContents || webContents.isDestroyed()) {
            this.attachedWindow = null;
            this.attachedWebContents = null;
            this.ready = false;
            return;
        }

        this.attachedWindow = window;
        this.attachedWebContents = webContents;
        this.ready = false;
        window.on('closed', this.handleWindowClosed);
        webContents.on('did-start-loading', this.handleDidStartLoading);
        webContents.on('did-finish-load', this.handleDidFinishLoad);
        webContents.on('render-process-gone', this.handleRenderProcessGone);
        webContents.on('destroyed', this.handleWebContentsDestroyed);
    }

    private detachWindow(): void {
        const window = this.attachedWindow;
        const webContents = this.attachedWebContents;
        if (webContents) {
            try {
                webContents.removeListener('did-start-loading', this.handleDidStartLoading);
                webContents.removeListener('did-finish-load', this.handleDidFinishLoad);
                webContents.removeListener('render-process-gone', this.handleRenderProcessGone);
                webContents.removeListener('destroyed', this.handleWebContentsDestroyed);
            } catch {
                // 对象可能已随窗口销毁，忽略解绑异常
            }
        }
        if (window) {
            try {
                window.removeListener('closed', this.handleWindowClosed);
            } catch {
                // 同上
            }
        }
        this.attachedWindow = null;
        this.attachedWebContents = null;
    }

    // ---------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------

    private isMainWindowSender(sender: WebContents | null | undefined): boolean {
        if (!sender) return false;
        const window = this.windowManager.getMainWindow();
        if (!window || window.isDestroyed()) return false;
        const webContents = window.webContents;
        if (!webContents || webContents.isDestroyed()) return false;
        return webContents === sender;
    }

    private ensureMainWebContents(): {window: BrowserWindow; webContents: WebContents} {
        const window = this.windowManager.getMainWindow();
        if (!window || window.isDestroyed()) {
            throw new ToolError('RENDERER_UNAVAILABLE', '主窗口不存在或已关闭');
        }
        const webContents = window.webContents;
        if (!webContents || webContents.isDestroyed()) {
            throw new ToolError('RENDERER_UNAVAILABLE', '主窗口渲染进程不可用');
        }
        return {window, webContents};
    }

    private normalizeTimeout(value: unknown): number {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
            return Math.floor(value);
        }
        return DEFAULT_REQUEST_TIMEOUT_MS;
    }

    private markReady(): void {
        this.ready = true;
        for (const waiter of Array.from(this.readyWaiters)) {
            waiter.resolve();
        }
    }

    private rejectAllPending(error: ToolError): void {
        if (this.pending.size === 0) return;
        const entries = Array.from(this.pending.values());
        this.pending.clear();
        for (const pending of entries) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
    }

    private rejectAllWaiters(error: ToolError): void {
        for (const waiter of Array.from(this.readyWaiters)) {
            waiter.reject(error);
        }
    }

    private handleRendererUnavailable(message: string): void {
        this.ready = false;
        const error = new ToolError('RENDERER_UNAVAILABLE', message);
        this.rejectAllPending(error);
        this.rejectAllWaiters(error);
    }
}
