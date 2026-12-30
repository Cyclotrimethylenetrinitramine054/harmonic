import {showToast} from "@utils/index.js";
import {appConfirmationService} from "@/features/appShell/service";
import {
    agentApiSettingsService,
    type AgentApiSettingsPatch,
    type AgentApiSettingsView,
    type AgentAuditEntry,
    type AgentTokenScope
} from "./AgentApiSettingsService";
import type {SettingsListenerScope} from "./SettingsListenerScope";

/** 高级设置区「Agent / MCP 接口」用到的 DOM 元素 */
export interface AgentApiSettingsElements {
    toggle: HTMLInputElement | null;
    portInput: HTMLInputElement | null;
    status: HTMLElement | null;
    /** 控制令牌（查询 + 播放控制） */
    tokenInput: HTMLInputElement | null;
    copyTokenButton: HTMLButtonElement | null;
    rotateTokenButton: HTMLButtonElement | null;
    /** 管理令牌（添加曲目/目录、触发分析等） */
    adminTokenInput: HTMLInputElement | null;
    copyAdminTokenButton: HTMLButtonElement | null;
    rotateAdminTokenButton: HTMLButtonElement | null;
    copyMcpButton: HTMLButtonElement | null;
    copyRestButton: HTMLButtonElement | null;
    copyConfigButton: HTMLButtonElement | null;
    /** 最近操作审计 */
    auditRefreshButton: HTMLButtonElement | null;
    auditList: HTMLElement | null;
    auditPath: HTMLElement | null;
}

const AGENT_API_MIN_PORT = 1024;
const AGENT_API_MAX_PORT = 65535;
/** 审计区展示的最近条目数（主进程默认上限 100，这里固定 10 条） */
const AGENT_API_AUDIT_LIMIT = 10;
const AUDIT_SUMMARY_MAX_LENGTH = 200;

function getErrorMessage(error: unknown): string {
    if (error instanceof Error && error.message) return error.message;
    if (typeof error === 'string' && error.trim()) return error;
    return '未知错误';
}

/** 校验端口输入：只接受 1024–65535 的十进制整数 */
function parsePort(rawValue: string): number | null {
    const trimmed = rawValue.trim();
    if (!/^\d+$/.test(trimmed)) return null;

    const port = Number(trimmed);
    if (!Number.isInteger(port) || port < AGENT_API_MIN_PORT || port > AGENT_API_MAX_PORT) {
        return null;
    }
    return port;
}

/** 写剪贴板：优先 navigator.clipboard，失败时降级到临时 textarea + execCommand */
async function writeClipboard(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch (error) {
        console.warn('⚠️ Settings: navigator.clipboard 写入失败，尝试降级复制:', error);
    }

    let textarea: HTMLTextAreaElement | null = null;
    try {
        textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.top = '0';
        textarea.style.left = '0';
        textarea.style.width = '1px';
        textarea.style.height = '1px';
        textarea.style.padding = '0';
        textarea.style.border = 'none';
        textarea.style.outline = 'none';
        textarea.style.boxShadow = 'none';
        textarea.style.background = 'transparent';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        textarea.setSelectionRange(0, textarea.value.length);
        return document.execCommand('copy');
    } catch (error) {
        console.warn('⚠️ Settings: 降级复制失败:', error);
        return false;
    } finally {
        textarea?.remove();
    }
}

function formatAuditTime(ts: string): string {
    const date = new Date(ts);
    if (Number.isNaN(date.getTime())) return ts || '—';
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function stringifyAuditValue(value: unknown): string {
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value) ?? String(value);
    } catch {
        return String(value);
    }
}

function truncateAuditText(text: string, maxLength: number): string {
    if (text.length <= maxLength) return text;
    return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

/** 空对象/空数组/空值不展示，避免摘要里只有 `args={}` */
function formatAuditPart(value: unknown): string {
    if (value === undefined || value === null) return '';
    if (Array.isArray(value)) {
        return value.length === 0 ? '' : stringifyAuditValue(value);
    }
    if (typeof value === 'object') {
        const keys = Object.keys(value as Record<string, unknown>);
        return keys.length === 0 ? '' : stringifyAuditValue(value);
    }
    return stringifyAuditValue(value);
}

/** 从 result / args 取紧凑摘要（主进程已脱敏，这里只做截断与转义，最终用 textContent 渲染） */
function summarizeAuditEntry(entry: AgentAuditEntry): string {
    const segments: string[] = [];
    const argsText = formatAuditPart(entry.args);
    if (argsText) segments.push(`args=${argsText}`);
    const resultText = formatAuditPart(entry.result);
    if (resultText) segments.push(`result=${resultText}`);
    if (segments.length === 0) {
        const beforeText = formatAuditPart(entry.before);
        if (beforeText) segments.push(`before=${beforeText}`);
    }
    return truncateAuditText(segments.join(' '), AUDIT_SUMMARY_MAX_LENGTH);
}

class AgentApiSettingsController {
    private elements: AgentApiSettingsElements | null = null;
    private view: AgentApiSettingsView | null = null;
    private busy = false;
    /** 只接受最新一次 getSettings 的响应，避免进入设置页时的刷新覆盖更新后的状态 */
    private loadSeq = 0;
    private auditEntries: AgentAuditEntry[] = [];
    private auditBusy = false;
    private auditSeq = 0;

    initialize(elements: AgentApiSettingsElements, scope: SettingsListenerScope): void {
        this.elements = elements;
        this.view = null;
        this.busy = false;
        this.loadSeq += 1;
        this.auditEntries = [];
        this.auditBusy = false;
        this.auditSeq += 1;

        scope.listen(elements.toggle, 'change', () => {
            const enabled = Boolean(elements.toggle?.checked);
            void this.handleToggleChange(enabled);
        });

        // 端口：失焦（change）或回车应用；回车先触发失焦，统一走 change
        scope.listen(elements.portInput, 'change', () => {
            void this.handlePortChange(elements.portInput?.value ?? '');
        });
        scope.listen(elements.portInput, 'keydown', (event: Event) => {
            if ((event as KeyboardEvent).key !== 'Enter') return;
            event.preventDefault();
            elements.portInput?.blur();
        });

        // 控制令牌（查询 + 播放控制）
        scope.listen(elements.copyTokenButton, 'click', () => {
            void this.handleCopyToken('control');
        });
        scope.listen(elements.rotateTokenButton, 'click', () => {
            void this.handleRotateToken('control');
        });

        // 管理令牌（添加曲目/目录、触发分析）
        scope.listen(elements.copyAdminTokenButton, 'click', () => {
            void this.handleCopyToken('admin');
        });
        scope.listen(elements.rotateAdminTokenButton, 'click', () => {
            void this.handleRotateToken('admin');
        });

        scope.listen(elements.copyMcpButton, 'click', () => {
            void this.handleCopyMcp();
        });
        scope.listen(elements.copyRestButton, 'click', () => {
            void this.handleCopyRest();
        });
        scope.listen(elements.copyConfigButton, 'click', () => {
            void this.handleCopyConfig();
        });

        // 最近操作：刷新按钮只重拉审计列表
        scope.listen(elements.auditRefreshButton, 'click', () => {
            void this.handleAuditRefresh();
        });

        if (elements.auditPath) elements.auditPath.textContent = '读取中…';
        this.renderAuditMessage('暂无操作记录');
        this.updateControlAvailability();
    }

    /** 从主进程读取当前状态并回填，同时刷新最近操作审计；旧版 preload 不可用时显示不可用状态 */
    async refresh(): Promise<void> {
        const elements = this.elements;
        if (!elements) return;

        if (!agentApiSettingsService.isAvailable()) {
            this.renderUnavailable();
            return;
        }

        await Promise.all([this.loadSettings(), this.refreshAudit()]);
    }

    private async loadSettings(): Promise<void> {
        const elements = this.elements;
        if (!elements) return;

        const seq = ++this.loadSeq;
        try {
            const view = await agentApiSettingsService.getSettings();
            if (seq !== this.loadSeq) return;
            if (!view) {
                this.renderUnavailable();
                return;
            }
            this.applyView(view);
        } catch (error) {
            if (seq !== this.loadSeq) return;
            console.error('❌ Settings: 读取 Agent / MCP 接口设置失败:', error);
            if (elements.status) {
                elements.status.textContent = `读取设置失败：${getErrorMessage(error)}`;
            }
            this.updateControlAvailability();
            showToast(`读取 Agent / MCP 接口设置失败：${getErrorMessage(error)}`, 'error', 4000);
        }
    }

    private async refreshAudit(): Promise<void> {
        const elements = this.elements;
        if (!elements) return;

        if (!agentApiSettingsService.isAvailable()) {
            this.renderUnavailable();
            return;
        }

        const seq = ++this.auditSeq;
        this.auditBusy = true;
        this.updateControlAvailability();
        try {
            const entries = await agentApiSettingsService.getAudit(AGENT_API_AUDIT_LIMIT);
            if (seq !== this.auditSeq) return;
            if (entries === null) {
                this.renderUnavailable();
                return;
            }
            this.auditEntries = entries.slice(0, AGENT_API_AUDIT_LIMIT);
            this.renderAuditList();
        } catch (error) {
            if (seq !== this.auditSeq) return;
            console.error('❌ Settings: 读取 Agent / MCP 最近操作失败:', error);
            this.auditEntries = [];
            this.renderAuditMessage(`读取审计记录失败：${getErrorMessage(error)}`);
            showToast(`读取最近操作失败：${getErrorMessage(error)}`, 'error', 4000);
        } finally {
            if (seq === this.auditSeq) {
                this.auditBusy = false;
                this.updateControlAvailability();
            }
        }
    }

    private async handleAuditRefresh(): Promise<void> {
        if (this.busy || this.auditBusy) return;
        if (!this.ensureAvailableForAction()) return;
        await this.refreshAudit();
    }

    private async handleToggleChange(enabled: boolean): Promise<void> {
        if (this.busy) {
            if (this.elements?.toggle) this.elements.toggle.checked = this.view?.enabled === true;
            return;
        }
        if (!this.ensureAvailableForAction()) return;

        await this.updateSettings(
            {enabled},
            enabled ? 'Agent / MCP 接口已启用' : 'Agent / MCP 接口已停用'
        );
    }

    private async handlePortChange(rawValue: string): Promise<void> {
        const elements = this.elements;
        if (!elements) return;
        if (this.busy) {
            if (elements.portInput) elements.portInput.value = this.view ? String(this.view.port) : '';
            return;
        }
        if (!this.ensureAvailableForAction()) return;

        const port = parsePort(rawValue);
        if (port === null) {
            if (elements.portInput) elements.portInput.value = this.view ? String(this.view.port) : '';
            showToast(`端口必须是 ${AGENT_API_MIN_PORT}–${AGENT_API_MAX_PORT} 之间的整数`, 'error', 3000);
            return;
        }

        if (this.view && port === this.view.port) {
            if (elements.portInput) elements.portInput.value = String(port);
            return;
        }

        await this.updateSettings({port}, `监听端口已更新为 ${port}`);
    }

    private async updateSettings(patch: AgentApiSettingsPatch, successMessage: string): Promise<void> {
        const previousView = this.view;
        this.setBusy(true);
        try {
            const view = await agentApiSettingsService.updateSettings(patch);
            if (!view) {
                this.renderUnavailable();
                return;
            }
            this.applyView(view);
            if (view.error) {
                console.error('❌ Settings: Agent / MCP 接口更新后启动失败:', view.error);
                showToast(`Agent / MCP 接口：${view.error}`, 'error', 5000);
                return;
            }
            showToast(successMessage, 'info', 2200);
        } catch (error) {
            console.error('❌ Settings: 更新 Agent / MCP 接口设置失败:', error);
            this.restoreView(previousView);
            showToast(`更新 Agent / MCP 接口设置失败：${getErrorMessage(error)}`, 'error', 4000);
        } finally {
            this.setBusy(false);
        }
    }

    private async handleRotateToken(scope: AgentTokenScope): Promise<void> {
        if (this.busy) return;
        if (!this.ensureAvailableForAction()) return;

        const isAdmin = scope === 'admin';
        const label = isAdmin ? '管理令牌' : '控制令牌';
        let confirmed = false;
        try {
            confirmed = await appConfirmationService.confirm({
                title: `轮换${label}`,
                message: isAdmin
                    ? '轮换后旧的管理令牌立即失效，使用该令牌的客户端需要改用新令牌；控制令牌不受影响。是否继续？'
                    : '轮换后旧的控制令牌立即失效，已配置的 Agent 客户端（含复制的 MCP 配置）需要改用新令牌；管理令牌不受影响。是否继续？',
                confirmText: `轮换${label}`,
                cancelText: '取消',
                type: 'warning'
            });
        } catch (error) {
            console.error(`❌ Settings: 轮换${label}确认弹窗失败:`, error);
            showToast(`无法打开确认弹窗：${getErrorMessage(error)}`, 'error', 4000);
            return;
        }
        if (!confirmed) return;

        const previousView = this.view;
        this.setBusy(true);
        try {
            const view = await agentApiSettingsService.rotateToken(scope);
            if (!view) {
                this.renderUnavailable();
                return;
            }
            this.applyView(view);
            if (view.error) {
                console.error(`❌ Settings: 轮换${label}后 Agent / MCP 接口异常:`, view.error);
                showToast(`Agent / MCP 接口：${view.error}`, 'error', 5000);
                return;
            }
            showToast(`${label}已轮换，旧令牌已失效`, 'success', 3000);
        } catch (error) {
            console.error(`❌ Settings: 轮换 Agent / MCP ${label}失败:`, error);
            this.restoreView(previousView);
            showToast(`轮换${label}失败：${getErrorMessage(error)}`, 'error', 4000);
        } finally {
            this.setBusy(false);
        }
    }

    private async handleCopyToken(scope: AgentTokenScope): Promise<void> {
        const isAdmin = scope === 'admin';
        const label = isAdmin ? '管理令牌' : '控制令牌';
        const token = isAdmin ? (this.view?.adminToken ?? '') : (this.view?.controlToken ?? '');
        if (!token) {
            showToast(`当前没有可复制的${label}`, 'error', 3000);
            return;
        }
        const fallbackInput = isAdmin
            ? (this.elements?.adminTokenInput ?? null)
            : (this.elements?.tokenInput ?? null);
        await this.copyText(token, `已复制${label}`, fallbackInput);
    }

    private async handleCopyMcp(): Promise<void> {
        const view = this.view;
        if (!view?.running || !view.mcpUrl) {
            showToast('服务未运行，暂无 MCP 地址', 'error', 3000);
            return;
        }
        await this.copyText(view.mcpUrl, '已复制 MCP 地址');
    }

    private async handleCopyRest(): Promise<void> {
        const view = this.view;
        if (!view?.running || !view.restBase) {
            showToast('服务未运行，暂无 REST 地址', 'error', 3000);
            return;
        }
        await this.copyText(view.restBase, '已复制 REST 地址');
    }

    private async handleCopyConfig(): Promise<void> {
        const view = this.view;
        if (!view?.running || !view.mcpUrl || !view.controlToken) {
            showToast('服务未运行，暂无 MCP 配置', 'error', 3000);
            return;
        }
        // 默认给 Agent 的配置使用控制令牌（查询 + 播放控制），管理令牌不进入常规配置
        const config = {
            mcpServers: {
                harmonic: {
                    url: view.mcpUrl,
                    headers: {
                        Authorization: `Bearer ${view.controlToken}`
                    }
                }
            }
        };
        await this.copyText(JSON.stringify(config, null, 2), '已复制 MCP 配置 JSON（使用控制令牌）');
    }

    private async copyText(text: string, successMessage: string, fallbackInput: HTMLInputElement | null = null): Promise<void> {
        const copied = await writeClipboard(text);
        if (copied) {
            showToast(successMessage, 'success', 2200);
            return;
        }

        if (fallbackInput) {
            fallbackInput.focus();
            fallbackInput.select();
        }
        showToast('复制失败，请手动选择文本复制', 'error', 3000);
    }

    private ensureAvailableForAction(): boolean {
        if (agentApiSettingsService.isAvailable()) return true;
        this.renderUnavailable();
        return false;
    }

    private setBusy(busy: boolean): void {
        this.busy = busy;
        this.updateControlAvailability();
    }

    private applyView(view: AgentApiSettingsView): void {
        // 让更早发出、尚未返回的 getSettings 响应失效
        this.loadSeq += 1;
        this.view = view;

        const elements = this.elements;
        if (!elements) return;

        if (elements.toggle) elements.toggle.checked = view.enabled;
        if (elements.portInput) elements.portInput.value = String(view.port);
        if (elements.tokenInput) elements.tokenInput.value = view.controlToken;
        if (elements.adminTokenInput) elements.adminTokenInput.value = view.adminToken;
        if (elements.auditPath) elements.auditPath.textContent = view.auditFile || '—';
        this.renderStatus(view);
        this.updateControlAvailability();
    }

    private restoreView(previousView: AgentApiSettingsView | null): void {
        if (previousView) {
            this.applyView(previousView);
            return;
        }

        const elements = this.elements;
        if (elements?.toggle) elements.toggle.checked = false;
        if (elements?.portInput) elements.portInput.value = '';
        if (elements?.status) elements.status.textContent = '读取失败，请重新打开设置页重试';
        this.updateControlAvailability();
    }

    private renderUnavailable(): void {
        this.loadSeq += 1;
        this.auditSeq += 1;
        this.view = null;
        this.auditEntries = [];
        this.auditBusy = false;

        const elements = this.elements;
        if (!elements) return;

        if (elements.toggle) elements.toggle.checked = false;
        if (elements.portInput) elements.portInput.value = '';
        if (elements.tokenInput) elements.tokenInput.value = '';
        if (elements.adminTokenInput) elements.adminTokenInput.value = '';
        if (elements.status) {
            elements.status.textContent = '当前版本不支持 Agent / MCP 接口（主进程未提供）';
        }
        if (elements.auditPath) elements.auditPath.textContent = '不可用';
        this.renderAuditMessage('当前版本不支持 Agent / MCP 接口');
        this.updateControlAvailability();
    }

    private renderStatus(view: AgentApiSettingsView): void {
        const status = this.elements?.status;
        if (!status) return;

        if (!view.enabled) {
            status.textContent = view.error ? `已停用（${view.error}）` : '已停用';
            return;
        }

        if (view.running) {
            const port = view.actualPort !== null ? view.actualPort : view.port;
            status.textContent = `运行中 · 实际端口 ${port} · 仅监听 127.0.0.1`;
            return;
        }

        status.textContent = view.error ? `启动失败：${view.error}` : '已启用，但服务尚未运行';
    }

    private renderAuditMessage(message: string): void {
        const list = this.elements?.auditList;
        if (!list) return;
        const empty = document.createElement('div');
        empty.className = 'agent-api-audit-empty';
        empty.textContent = message;
        list.replaceChildren(empty);
    }

    private renderAuditList(): void {
        const list = this.elements?.auditList;
        if (!list) return;

        if (this.auditEntries.length === 0) {
            this.renderAuditMessage('暂无操作记录');
            return;
        }

        list.replaceChildren();
        for (const entry of this.auditEntries) {
            list.appendChild(this.createAuditItem(entry));
        }
    }

    /** 审计条目全部用 textContent 渲染，绝不拼接 innerHTML */
    private createAuditItem(entry: AgentAuditEntry): HTMLElement {
        const item = document.createElement('div');
        item.className = 'agent-api-audit-entry';
        item.dataset.ok = entry.ok ? 'true' : 'false';
        item.title = `${entry.ts || ''}${entry.readOnly ? ' · 只读' : ' · 写入'}`;

        const main = document.createElement('div');
        main.className = 'agent-api-audit-main';

        const time = document.createElement('span');
        time.className = 'agent-api-audit-time';
        time.textContent = formatAuditTime(entry.ts);
        main.appendChild(time);

        const tool = document.createElement('span');
        tool.className = 'agent-api-audit-tool';
        tool.textContent = entry.tool || '(unknown)';
        main.appendChild(tool);

        const scope = document.createElement('span');
        scope.className = 'agent-api-audit-scope';
        scope.textContent = `[${entry.scope || 'unknown'}]`;
        main.appendChild(scope);

        const status = document.createElement('span');
        status.className = `agent-api-audit-status ${entry.ok ? 'is-ok' : 'is-fail'}`;
        status.textContent = entry.ok ? 'OK' : `FAIL${entry.errorCode ? `(${entry.errorCode})` : ''}`;
        main.appendChild(status);

        const duration = document.createElement('span');
        duration.className = 'agent-api-audit-duration';
        duration.textContent = `${Math.max(0, Math.round(Number(entry.durationMs) || 0))}ms`;
        main.appendChild(duration);

        if (entry.replayed) {
            const replayed = document.createElement('span');
            replayed.className = 'agent-api-audit-replayed';
            replayed.textContent = '重放';
            main.appendChild(replayed);
        }

        item.appendChild(main);

        const summaryText = summarizeAuditEntry(entry);
        if (summaryText) {
            const summary = document.createElement('div');
            summary.className = 'agent-api-audit-summary';
            summary.textContent = summaryText;
            summary.title = summaryText;
            item.appendChild(summary);
        }

        return item;
    }

    private updateControlAvailability(): void {
        const elements = this.elements;
        if (!elements) return;

        const available = agentApiSettingsService.isAvailable();
        const ready = available && this.view !== null;
        const disabled = !ready || this.busy;
        const view = this.view;
        const canCopyAddress = ready && !this.busy && view?.running === true;

        if (elements.toggle) elements.toggle.disabled = disabled;
        if (elements.portInput) elements.portInput.disabled = disabled;
        // 令牌只读：只在旧版 preload 不可用/未就绪时禁用，操作进行中仍可手动选中复制
        if (elements.tokenInput) elements.tokenInput.disabled = !ready;
        if (elements.adminTokenInput) elements.adminTokenInput.disabled = !ready;
        if (elements.copyTokenButton) elements.copyTokenButton.disabled = disabled || !view?.controlToken;
        if (elements.rotateTokenButton) elements.rotateTokenButton.disabled = disabled;
        if (elements.copyAdminTokenButton) elements.copyAdminTokenButton.disabled = disabled || !view?.adminToken;
        if (elements.rotateAdminTokenButton) elements.rotateAdminTokenButton.disabled = disabled;
        if (elements.copyMcpButton) elements.copyMcpButton.disabled = !canCopyAddress || !view?.mcpUrl;
        if (elements.copyRestButton) elements.copyRestButton.disabled = !canCopyAddress || !view?.restBase;
        if (elements.copyConfigButton) {
            elements.copyConfigButton.disabled = !canCopyAddress || !view?.mcpUrl || !view?.controlToken;
        }
        if (elements.auditRefreshButton) {
            elements.auditRefreshButton.disabled = !ready || this.busy || this.auditBusy;
        }
    }
}

export const agentApiSettingsController = new AgentApiSettingsController();
