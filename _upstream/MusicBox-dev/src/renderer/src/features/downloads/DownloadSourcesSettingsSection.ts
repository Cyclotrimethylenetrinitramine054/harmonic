/**
 * 设置页「下载源」分区（搜索 + 下载 + 插件安装/管理）。
 *
 * 设计取舍：
 * - `index.html` 属于禁改清单，因此分区与左侧导航按钮都在运行时注入；
 *   类名刻意复用 `.settings-item / .item-info / .item-label / .item-description /
 *   .item-control / .settings-button / .toggle-switch`，天然跟随现有设置项样式。
 * - 样式只在本文件里注入一段 `<style>`（参考 CoverSearchDialog 的做法），
 *   不碰任何全局 scss。
 * - 注入逻辑幂等：分区、导航按钮都按 id/`data-section` 查重，重复调用只刷新数据。
 * - 下载链路是「搜索 → 解析直链 → 落盘」三步，每步失败都有 toast + 分区内小字提示，
 *   请求期间对应按钮置灰，避免重复点击。
 */

import {showToast} from '@utils/index.js';
import {
    baseName,
    describeError,
    getDownloadsBridge,
    pickDirectory,
    pickPluginFile,
    readTextFile,
    resolveWithQualityFallback
} from './downloadBridge';
import type {DownloadMediaItem, DownloadSourceInfo} from './types';

const SECTION_ID = 'downloads-settings-section';
const SECTION_KEY = 'downloads';
const NAV_ID = 'downloads-nav-btn';
const STYLE_ID = 'downloads-settings-styles';
/** 下载源测试统一使用的搜索关键词 */
const TEST_KEYWORD = '周杰伦';
/** 单个下载源测试的超时时间（毫秒） */
const TEST_TIMEOUT_MS = 15000;
/** 行内报错文案的最大长度，超出部分截断（完整信息写入 console.error 与 title） */
const TEST_ERROR_MAX_LENGTH = 200;

/** 下载源测试的三类结果：正常 / 无结果 / 报错 */
type SourceTestCategory = 'ok' | 'empty' | 'error';

/** 单次下载源测试的结果摘要（用于行内展示、状态栏与批量汇总） */
interface SourceTestOutcome {
    category: SourceTestCategory;
    keyword: string;
    elapsedMs: number;
    count: number;
    /** 仅 category === 'error' 时有值，保留完整错误信息 */
    error?: string;
}

/** 非空下载桥类型（requireBridge 通过后使用） */
type DownloadsBridge = NonNullable<ReturnType<typeof getDownloadsBridge>>;

/** 分区内的运行期状态（不持久化，重开设置页重新拉取） */
interface SectionState {
    /** 已安装插件 */
    sources: DownloadSourceInfo[];
    /** 当前下载目录（空串表示未取得） */
    targetDir: string;
    /** 当前搜索结果 */
    results: DownloadMediaItem[];
    /** 下一次「加载更多」要请求的页码 */
    page: number;
    /** 是否已到最后一页 */
    isEnd: boolean;
    /** 用户是否已经搜过（决定空态文案） */
    hasSearched: boolean;
    /** 当前搜索用的下载源 id */
    selectedSourceId: string;
}

const state: SectionState = {
    sources: [],
    targetDir: '',
    results: [],
    page: 0,
    isEnd: true,
    hasSearched: false,
    selectedSourceId: ''
};

/** 搜索请求是否在途（用于结果区空态文案） */
let searchPending = false;

/* ------------------------------------------------------------------ */
/* 样式                                                                */
/* ------------------------------------------------------------------ */

function ensureStyles(): void {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
        #${SECTION_ID} .downloads-source-list,
        #${SECTION_ID} .downloads-result-list {
            display: flex;
            flex-direction: column;
        }
        #${SECTION_ID} .downloads-result-row .item-info {
            min-width: 0;
        }
        #${SECTION_ID} .downloads-result-row .item-label,
        #${SECTION_ID} .downloads-result-row .item-description,
        #${SECTION_ID} .downloads-source-row .item-label {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        #${SECTION_ID} .downloads-source-controls {
            display: flex;
            align-items: center;
            gap: var(--spacing-md);
        }
        #${SECTION_ID} .downloads-source-row .item-info {
            row-gap: 2px;
        }
        #${SECTION_ID} .downloads-source-test-result {
            grid-column: 2;
            min-width: 0;
            font-size: 12px;
            line-height: 1.5;
            color: var(--color-text-secondary);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        #${SECTION_ID} .downloads-source-test-result:empty {
            display: none;
        }
        #${SECTION_ID} .downloads-source-test-result.is-ok {
            color: var(--color-success);
        }
        #${SECTION_ID} .downloads-source-test-result.is-empty {
            color: var(--color-warning);
        }
        #${SECTION_ID} .downloads-source-test-result.is-error {
            color: var(--color-danger);
        }
        #${SECTION_ID} .downloads-block {
            display: flex;
            flex-direction: column;
            gap: var(--spacing-sm);
            margin: var(--spacing-sm) 0 var(--spacing-lg);
        }
        #${SECTION_ID} .downloads-code-input {
            width: 100%;
            min-height: 120px;
            resize: vertical;
            font-family: Consolas, 'Courier New', monospace;
            font-size: 12px;
            line-height: 1.5;
            box-sizing: border-box;
        }
        #${SECTION_ID} .downloads-inline-actions {
            display: flex;
            align-items: center;
            gap: var(--spacing-md);
            justify-content: flex-end;
        }
        #${SECTION_ID} .downloads-hint {
            flex: 1;
            min-width: 0;
            font-size: var(--font-size-sm);
            opacity: .7;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        #${SECTION_ID} .downloads-search-controls {
            display: flex;
            align-items: center;
            gap: var(--spacing-sm);
            flex-wrap: wrap;
            justify-content: flex-end;
        }
        #${SECTION_ID} .downloads-search-controls .settings-select {
            min-width: 130px;
            max-width: 200px;
        }
        #${SECTION_ID} .downloads-search-input {
            min-width: 160px;
            flex: 1 1 160px;
        }
        #${SECTION_ID} .downloads-empty {
            padding: var(--spacing-lg);
            font-size: var(--font-size-sm);
            opacity: .65;
            text-align: center;
        }
        #${SECTION_ID} .downloads-more-row {
            display: flex;
            justify-content: center;
            padding: var(--spacing-md) 0;
        }
        #${SECTION_ID} .downloads-status {
            min-height: 18px;
            margin-top: var(--spacing-sm);
            font-size: var(--font-size-sm);
            opacity: .7;
            word-break: break-all;
        }
        #${SECTION_ID} .downloads-dir-path {
            word-break: break-all;
        }
        #${SECTION_ID} .settings-button:disabled {
            opacity: .55;
            cursor: not-allowed;
        }
    `;
    document.head.appendChild(style);
}

/* ------------------------------------------------------------------ */
/* DOM 注入                                                            */
/* ------------------------------------------------------------------ */

/** 分区骨架（全部静态文案，用户数据一律走 textContent 写入） */
function buildSectionMarkup(): string {
    return `
        <h2 class="section-title">下载源</h2>

        <!-- 已安装插件 -->
        <div class="settings-item">
            <div class="item-info">
                <label class="item-label">已安装插件</label>
                <p class="item-description">启用或删除下载源插件；停用后不会出现在下方搜索源里</p>
            </div>
            <div class="item-control">
                <button class="settings-button secondary" data-role="test-all">测试全部</button>
                <button class="settings-button secondary" data-role="refresh-sources">刷新列表</button>
            </div>
        </div>
        <div class="downloads-source-list" data-role="source-list"></div>

        <!-- 安装：文件 / 粘贴代码 -->
        <div class="settings-item">
            <div class="item-info">
                <label class="item-label">安装插件</label>
                <p class="item-description">从 .js 文件安装，或把插件代码粘贴到下方文本框</p>
            </div>
            <div class="item-control">
                <button class="settings-button secondary" data-role="pick-file">从文件安装</button>
            </div>
        </div>
        <div class="downloads-block">
            <textarea class="form-textarea downloads-code-input" data-role="code-input"
                      spellcheck="false" placeholder="粘贴下载源插件代码（JavaScript）…"></textarea>
            <div class="downloads-inline-actions">
                <span class="downloads-hint" data-role="install-hint"></span>
                <button class="settings-button" data-role="install">安装</button>
            </div>
        </div>

        <!-- 搜索 -->
        <div class="settings-item">
            <div class="item-info">
                <label class="item-label">搜索与下载</label>
                <p class="item-description">按关键词搜索，逐首下载到下方下载目录</p>
            </div>
            <div class="item-control downloads-search-controls">
                <select class="settings-select" data-role="search-source"></select>
                <input type="text" class="form-input downloads-search-input" data-role="keyword"
                       placeholder="关键词：歌名 / 歌手" maxlength="120">
                <button class="settings-button" data-role="search">搜索</button>
            </div>
        </div>
        <div class="downloads-result-list" data-role="result-list"></div>

        <!-- 下载目录 -->
        <div class="settings-item">
            <div class="item-info">
                <label class="item-label">下载目录</label>
                <p class="item-description downloads-dir-path" data-role="target-dir">读取中…</p>
            </div>
            <div class="item-control">
                <button class="settings-button secondary" data-role="pick-dir">选择目录</button>
            </div>
        </div>

        <div class="downloads-status" data-role="status"></div>
    `;
}

/** 注入分区，已存在则直接复用 */
function ensureSection(): HTMLElement | null {
    const existed = document.getElementById(SECTION_ID);
    if (existed) return existed;

    const container = document.querySelector('.settings-sections-container');
    if (!container) return null;

    const section = document.createElement('div');
    section.className = 'settings-section';
    section.id = SECTION_ID;
    section.dataset.section = SECTION_KEY;
    section.innerHTML = buildSectionMarkup();

    // 放在「插件管理」之前，与导航顺序保持一致；找不到就追加到末尾
    const pluginSection = container.querySelector('[data-section="plugins"]');
    if (pluginSection?.parentElement === container) {
        container.insertBefore(section, pluginSection);
    } else {
        container.appendChild(section);
    }
    return section;
}

/** 注入左侧导航按钮，已存在则直接复用 */
function ensureNavButton(): void {
    if (document.getElementById(NAV_ID)) return;

    const navList = document.querySelector('.settings-nav-list');
    if (!navList) return;

    const item = document.createElement('li');
    item.className = 'settings-nav-item';

    const button = document.createElement('button');
    button.className = 'settings-nav-btn';
    button.id = NAV_ID;
    button.dataset.section = SECTION_KEY;
    const text = document.createElement('span');
    text.className = 'nav-text';
    text.textContent = '下载源';
    button.appendChild(text);

    item.appendChild(button);

    // 与「插件管理」相邻，视觉上归到扩展那一片
    const pluginSection = navList.querySelector('[data-section="plugins"]');
    const pluginItem = pluginSection?.closest('li');
    if (pluginItem?.parentElement === navList) {
        navList.insertBefore(item, pluginItem);
    } else {
        navList.appendChild(item);
    }
    bindNavButton(button);
}

/** 切换分区；Settings 页面初始化时已抓取过 navButtons 静态列表，这里自己兜一份 */
function switchToDownloadsSection(): void {
    document.querySelectorAll<HTMLElement>('.settings-nav-btn').forEach((button) => {
        button.classList.toggle('active', button.dataset.section === SECTION_KEY);
    });
    document.querySelectorAll<HTMLElement>('.settings-section').forEach((section) => {
        section.classList.toggle('active', section.dataset.section === SECTION_KEY);
    });
}

function bindNavButton(button: HTMLElement): void {
    if (button.dataset.bound === '1') return;
    button.dataset.bound = '1';
    button.addEventListener('click', () => switchToDownloadsSection());
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function mustQuery<T extends HTMLElement>(root: ParentNode, role: string): T {
    const element = root.querySelector<T>(`[data-role="${role}"]`);
    if (!element) throw new Error(`下载源设置缺少元素：${role}`);
    return element;
}

/** 请求期间置灰 + 改文案 */
function setButtonBusy(
    button: HTMLButtonElement | null,
    busy: boolean,
    busyText: string,
    idleText: string
): void {
    if (!button) return;
    button.disabled = busy;
    button.textContent = busy ? busyText : idleText;
}

/** 秒 → mm:ss / h:mm:ss */
function formatDuration(value: number | undefined): string {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '';
    const total = Math.floor(value);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const pad = (input: number): string => String(input).padStart(2, '0');
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

/** 行内报错文案过长时截断并加省略号（完整信息仍保留在 console.error 与 title） */
function truncateTestError(message: string): string {
    return message.length > TEST_ERROR_MAX_LENGTH
        ? `${message.slice(0, TEST_ERROR_MAX_LENGTH)}…`
        : message;
}

/** 去掉文件名里的非法字符 */
function sanitizeFileName(name: string): string {
    const cleaned = name
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^\.+/, '');
    return cleaned.slice(0, 120);
}

/** 从直链里猜音频扩展名，猜不到给 .mp3 */
function extensionFromUrl(url: string): string {
    const match = /\.(flac|mp3|m4a|aac|wav|ogg|ape|wma)(?:[?#]|$)/i.exec(url);
    return match ? `.${match[1].toLowerCase()}` : '.mp3';
}

/** 组装落盘文件名 */
function buildFileName(item: DownloadMediaItem, url: string): string {
    const title = typeof item.title === 'string' ? item.title : '';
    const artist = typeof item.artist === 'string' ? item.artist : '';
    const base = sanitizeFileName([artist, title].filter(Boolean).join(' - ')) || `下载_${Date.now()}`;
    return `${base}${extensionFromUrl(url)}`;
}

/* ------------------------------------------------------------------ */
/* 视图                                                                */
/* ------------------------------------------------------------------ */

class DownloadsSettingsView {
    private readonly section: HTMLElement;
    private readonly sourceList: HTMLElement;
    private readonly refreshButton: HTMLButtonElement | null;
    private readonly testAllButton: HTMLButtonElement | null;
    private readonly pickFileButton: HTMLButtonElement | null;
    private readonly codeInput: HTMLTextAreaElement;
    private readonly installButton: HTMLButtonElement | null;
    private readonly installHint: HTMLElement;
    private readonly searchSourceSelect: HTMLSelectElement;
    private readonly keywordInput: HTMLInputElement;
    private readonly searchButton: HTMLButtonElement | null;
    private readonly resultList: HTMLElement;
    private readonly targetDirLabel: HTMLElement;
    private readonly pickDirButton: HTMLButtonElement | null;
    private readonly statusLine: HTMLElement;
    /** 各下载源行内的测试结果元素（随列表重建刷新） */
    private readonly testResultElements = new Map<string, HTMLElement>();
    /** 「测试全部」是否正在执行（防止重复触发） */
    private testingAll = false;

    constructor(section: HTMLElement) {
        this.section = section;
        this.sourceList = mustQuery<HTMLElement>(section, 'source-list');
        this.refreshButton = section.querySelector<HTMLButtonElement>('[data-role="refresh-sources"]');
        this.testAllButton = section.querySelector<HTMLButtonElement>('[data-role="test-all"]');
        this.pickFileButton = section.querySelector<HTMLButtonElement>('[data-role="pick-file"]');
        this.codeInput = mustQuery<HTMLTextAreaElement>(section, 'code-input');
        this.installButton = section.querySelector<HTMLButtonElement>('[data-role="install"]');
        this.installHint = mustQuery<HTMLElement>(section, 'install-hint');
        this.searchSourceSelect = mustQuery<HTMLSelectElement>(section, 'search-source');
        this.keywordInput = mustQuery<HTMLInputElement>(section, 'keyword');
        this.searchButton = section.querySelector<HTMLButtonElement>('[data-role="search"]');
        this.resultList = mustQuery<HTMLElement>(section, 'result-list');
        this.targetDirLabel = mustQuery<HTMLElement>(section, 'target-dir');
        this.pickDirButton = section.querySelector<HTMLButtonElement>('[data-role="pick-dir"]');
        this.statusLine = mustQuery<HTMLElement>(section, 'status');
    }

    /** 绑定事件（同一分区 DOM 只绑定一次）并拉一次初始数据 */
    bind(): void {
        if (this.section.dataset.downloadsBound !== '1') {
            this.section.dataset.downloadsBound = '1';

            this.refreshButton?.addEventListener('click', () => void this.refreshSources(true));
            this.testAllButton?.addEventListener('click', () => void this.testAllSources());
            this.pickFileButton?.addEventListener('click', () => void this.installFromFile());
            this.installButton?.addEventListener('click', () => void this.installFromTextarea());
            this.searchButton?.addEventListener('click', () => void this.runSearch(true));
            this.pickDirButton?.addEventListener('click', () => void this.chooseDirectory());
            this.searchSourceSelect.addEventListener('change', () => {
                state.selectedSourceId = this.searchSourceSelect.value;
            });
            this.keywordInput.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    void this.runSearch(true);
                }
            });
        }

        this.renderSearchSources();
        this.renderResults();
        void this.bootstrap();
    }

    private async bootstrap(): Promise<void> {
        await Promise.all([this.refreshSources(false), this.loadDirectory()]);
    }

    /* ------------------------- 分区内提示 ------------------------- */

    private setStatus(text: string): void {
        this.statusLine.textContent = text;
    }

    private setInstallHint(text: string): void {
        this.installHint.textContent = text;
        this.installHint.title = text;
    }

    /** 取桥；不可用时统一提示 */
    private requireBridge(): ReturnType<typeof getDownloadsBridge> {
        const bridge = getDownloadsBridge();
        if (!bridge) {
            const message = '下载源接口不可用，请确认主进程已注册 downloads:* 通道';
            this.setStatus(`⚠️ ${message}`);
            return null;
        }
        return bridge;
    }

    /* ------------------------- 已安装插件 ------------------------- */

    private async refreshSources(notify: boolean): Promise<void> {
        const bridge = getDownloadsBridge();
        if (!bridge) {
            state.sources = [];
            this.sourceList.innerHTML = '';
            this.testResultElements.clear();
            this.appendEmpty(this.sourceList, '无法读取插件列表：下载源接口不可用');
            this.renderSearchSources();
            this.setStatus('⚠️ 下载源接口不可用，请确认主进程已注册 downloads:* 通道');
            return;
        }

        setButtonBusy(this.refreshButton, true, '读取中…', '刷新列表');
        try {
            const result = await bridge.list();
            if (!result?.success) {
                const reason = result?.error || '未知错误';
                this.renderSourcesError(reason);
                this.setStatus(`❌ 读取插件列表失败：${reason}`);
                if (notify) showToast(`读取插件列表失败：${reason}`, 'error', 3000);
                return;
            }
            const sources = Array.isArray(result.sources) ? result.sources : [];
            this.renderSources(sources);
            this.setStatus(sources.length
                ? `✅ 已加载 ${sources.length} 个下载源插件`
                : '📦 还没有安装下载源插件');
            if (notify) {
                showToast(`已刷新：${sources.length} 个下载源插件`, 'success', 1800);
            }
        } catch (error) {
            const reason = describeError(error);
            this.renderSourcesError(reason);
            this.setStatus(`❌ 读取插件列表失败：${reason}`);
            if (notify) showToast(`读取插件列表失败：${reason}`, 'error', 3000);
        } finally {
            setButtonBusy(this.refreshButton, false, '读取中…', '刷新列表');
        }
    }

    /** 列表拉取失败时的空态（与「真的没有插件」区分开） */
    private renderSourcesError(reason: string): void {
        state.sources = [];
        this.sourceList.innerHTML = '';
        this.testResultElements.clear();
        this.appendEmpty(this.sourceList, `读取插件列表失败：${reason}`);
        this.renderSearchSources();
    }

    private renderSources(sources: DownloadSourceInfo[]): void {
        state.sources = sources;
        this.sourceList.innerHTML = '';
        this.testResultElements.clear();

        if (!sources.length) {
            this.appendEmpty(
                this.sourceList,
                '暂无已安装的下载源插件，可以从下方「从文件安装」或粘贴代码安装'
            );
            this.renderSearchSources();
            return;
        }

        const fragment = document.createDocumentFragment();
        sources.forEach((source, index) => {
            fragment.appendChild(this.createSourceRow(source, index));
        });
        this.sourceList.appendChild(fragment);
        this.renderSearchSources();
    }

    private createSourceRow(source: DownloadSourceInfo, index: number): HTMLElement {
        const row = document.createElement('div');
        row.className = 'settings-item downloads-source-row';
        row.dataset.sourceId = source.id;

        const info = document.createElement('div');
        info.className = 'item-info';

        const label = document.createElement('label');
        label.className = 'item-label';
        label.textContent = source.name || source.id;
        info.appendChild(label);

        const description = document.createElement('p');
        description.className = 'item-description';
        const platform = source.platform ? `平台：${source.platform}` : '平台：未知';
        const version = source.version ? `v${source.version}` : '版本未知';
        const idText = `id：${source.id}`;
        description.textContent = `${platform} · ${version} · ${idText}`;
        info.appendChild(description);

        // 测试结果：位于源描述下方（grid 第二列），首次测试后才有内容
        const testResult = document.createElement('span');
        testResult.className = 'downloads-source-test-result';
        testResult.dataset.role = 'test-result';
        info.appendChild(testResult);
        this.testResultElements.set(source.id, testResult);
        row.appendChild(info);

        const controls = document.createElement('div');
        controls.className = 'item-control downloads-source-controls';

        // 启用开关
        const toggleWrap = document.createElement('div');
        toggleWrap.className = 'toggle-switch';
        const toggleId = `downloads-enabled-${index}`;
        const toggleInput = document.createElement('input');
        toggleInput.type = 'checkbox';
        toggleInput.id = toggleId;
        toggleInput.className = 'toggle-input';
        toggleInput.checked = Boolean(source.enabled);
        const toggleLabel = document.createElement('label');
        toggleLabel.className = 'toggle-label';
        toggleLabel.htmlFor = toggleId;
        toggleWrap.appendChild(toggleInput);
        toggleWrap.appendChild(toggleLabel);
        controls.appendChild(toggleWrap);

        // 测试按钮
        const testButton = document.createElement('button');
        testButton.className = 'settings-button secondary';
        testButton.textContent = '测试';
        testButton.dataset.role = 'test';
        controls.appendChild(testButton);

        // 删除按钮
        const removeButton = document.createElement('button');
        removeButton.className = 'settings-button secondary';
        removeButton.textContent = '删除';
        removeButton.dataset.role = 'remove';
        controls.appendChild(removeButton);

        row.appendChild(controls);

        toggleInput.addEventListener('change', () => {
            void this.toggleSource(source, toggleInput, toggleLabel);
        });
        testButton.addEventListener('click', () => {
            void this.testSource(source, testButton);
        });
        removeButton.addEventListener('click', () => {
            void this.removeSource(source, removeButton);
        });

        return row;
    }

    /** 测试单个下载源：固定关键词搜索一次，按三类结果更新行内与底部状态栏 */
    private async testSource(source: DownloadSourceInfo, button: HTMLButtonElement): Promise<void> {
        // 批量测试进行中时忽略单源测试，避免两处同时改写同一行结果与状态栏
        if (this.testingAll) return;
        const bridge = this.requireBridge();
        if (!bridge) return;

        const name = source.name || source.id;
        if (!source.enabled) {
            this.clearTestResult(source.id);
            const message = `下载源「${name}」已停用，请先启用再测试`;
            console.info(`[下载源测试] 跳过「${name}」（${source.id}）：源已停用`);
            this.setStatus(`⚠️ ${message}`);
            showToast(message, 'info', 2600);
            return;
        }

        const original = button.textContent || '测试';
        button.disabled = true;
        button.textContent = '测试中…';
        try {
            const outcome = await this.executeSourceTest(bridge, source);
            this.reportSingleTestResult(name, outcome);
        } finally {
            button.disabled = false;
            button.textContent = original;
        }
    }

    /** 顺序测试全部已启用的下载源（停用的不计入统计），逐个把结果写到对应行 */
    private async testAllSources(): Promise<void> {
        if (this.testingAll) return;
        const bridge = this.requireBridge();
        if (!bridge) return;

        const targets = state.sources.filter((source) => source.enabled);
        if (!targets.length) {
            const message = '没有已启用的下载源可测试';
            this.setStatus(`⚠️ ${message}`);
            showToast(message, 'info', 2600);
            return;
        }

        this.testingAll = true;
        targets.forEach((source) => this.clearTestResult(source.id));

        const total = targets.length;
        let okCount = 0;
        let emptyCount = 0;
        let errorCount = 0;

        try {
            for (let index = 0; index < total; index += 1) {
                const source = targets[index];
                const name = source.name || source.id;
                setButtonBusy(this.testAllButton, true, `测试中…（${index + 1}/${total}）`, '测试全部');
                this.setStatus(`🔄 正在测试下载源（${index + 1}/${total}）：「${name}」…`);

                const outcome = await this.executeSourceTest(bridge, source);
                if (outcome.category === 'ok') okCount += 1;
                else if (outcome.category === 'empty') emptyCount += 1;
                else errorCount += 1;
            }

            const summary = `测试完成：正常 ${okCount} · 无结果 ${emptyCount} · 报错 ${errorCount}`;
            this.setStatus(summary);
            showToast(summary, errorCount > 0 ? 'warning' : (emptyCount > 0 ? 'info' : 'success'), 4000);
        } finally {
            this.testingAll = false;
            setButtonBusy(this.testAllButton, false, '测试中…', '测试全部');
        }
    }

    /** 执行一次单源测试：先清旧结果，搜索后按正常 / 无结果 / 报错分类写回行内 */
    private async executeSourceTest(
        bridge: DownloadsBridge,
        source: DownloadSourceInfo
    ): Promise<SourceTestOutcome> {
        this.clearTestResult(source.id);

        const name = source.name || source.id;
        const started = Date.now();
        let timeoutId: ReturnType<typeof setTimeout> | undefined;

        try {
            const result = await Promise.race([
                bridge.search({sourceId: source.id, keyword: TEST_KEYWORD, page: 1}),
                new Promise<never>((_, reject) => {
                    timeoutId = setTimeout(
                        () => reject(new Error(`请求超时（${TEST_TIMEOUT_MS / 1000} 秒）`)),
                        TEST_TIMEOUT_MS
                    );
                })
            ]);
            const elapsedMs = Date.now() - started;

            if (!result?.success) {
                const reason = result?.error || '未知错误';
                console.warn(
                    `[下载源测试] 报错（失败）「${name}」（${source.id}）：${truncateTestError(reason)}（耗时 ${elapsedMs}ms）`
                );
                // 行内只展示截断后的报错，完整信息写入 console.error
                console.error(`[下载源测试] 报错详情「${name}」（${source.id}）：${reason}`, result);
                return this.applyTestOutcome(source, {
                    category: 'error',
                    keyword: TEST_KEYWORD,
                    elapsedMs,
                    count: 0,
                    error: reason
                });
            }

            const count = Array.isArray(result.data) ? result.data.length : 0;
            const category: SourceTestCategory = count > 0 ? 'ok' : 'empty';
            const label = category === 'ok' ? '正常' : '无结果';
            console.info(
                `[下载源测试] ${label}「${name}」（${source.id}）：关键词="${TEST_KEYWORD}" 返回 ${count} 条，耗时 ${elapsedMs}ms`
            );
            return this.applyTestOutcome(source, {
                category,
                keyword: TEST_KEYWORD,
                elapsedMs,
                count
            });
        } catch (error) {
            const elapsedMs = Date.now() - started;
            const reason = describeError(error);
            console.error(
                `[下载源测试] 报错（异常）「${name}」（${source.id}）：${reason}（耗时 ${elapsedMs}ms）`,
                error
            );
            return this.applyTestOutcome(source, {
                category: 'error',
                keyword: TEST_KEYWORD,
                elapsedMs,
                count: 0,
                error: reason
            });
        } finally {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
        }
    }

    /** 把测试结果写入对应源行（分类、文案、颜色类与 tooltip） */
    private applyTestOutcome(source: DownloadSourceInfo, outcome: SourceTestOutcome): SourceTestOutcome {
        const element = this.testResultElements.get(source.id);
        if (element) {
            element.classList.remove('is-ok', 'is-empty', 'is-error');
            element.dataset.result = outcome.category;
            if (outcome.category === 'ok') {
                element.textContent = '正常';
                element.classList.add('is-ok');
                element.title = `测试关键词“${outcome.keyword}” · 返回 ${outcome.count} 条 · 耗时 ${outcome.elapsedMs}ms`;
            } else if (outcome.category === 'empty') {
                element.textContent = '无结果';
                element.classList.add('is-empty');
                element.title = `测试关键词“${outcome.keyword}” · 返回 0 条 · 耗时 ${outcome.elapsedMs}ms`;
            } else {
                const reason = outcome.error || '未知错误';
                element.textContent = `报错：${truncateTestError(reason)}`;
                element.classList.add('is-error');
                element.title = `测试关键词“${outcome.keyword}” · 耗时 ${outcome.elapsedMs}ms\n${reason}`;
            }
        }
        return outcome;
    }

    /** 清空某个源行上一次的测试结果 */
    private clearTestResult(sourceId: string): void {
        const element = this.testResultElements.get(sourceId);
        if (!element) return;
        element.textContent = '';
        element.title = '';
        element.classList.remove('is-ok', 'is-empty', 'is-error');
        delete element.dataset.result;
    }

    /** 单源测试的底部状态栏与 toast（批量测试只写行内结果和最终汇总） */
    private reportSingleTestResult(name: string, outcome: SourceTestOutcome): void {
        if (outcome.category === 'ok') {
            const message = `「${name}」正常：搜索“${outcome.keyword}”返回 ${outcome.count} 条（${outcome.elapsedMs}ms）`;
            this.setStatus(`✅ ${message}`);
            showToast(`测试正常：返回 ${outcome.count} 条`, 'success', 3200);
            return;
        }
        if (outcome.category === 'empty') {
            const message = `「${name}」无结果：搜索“${outcome.keyword}”返回 0 条（${outcome.elapsedMs}ms）`;
            this.setStatus(`⚠️ ${message}`);
            showToast('测试无结果：未返回任何内容', 'info', 3200);
            return;
        }
        const reason = truncateTestError(outcome.error || '未知错误');
        this.setStatus(`❌ 「${name}」报错（${outcome.elapsedMs}ms）：${reason}`);
        showToast(`测试报错：${reason}`, 'error', 3200);
    }

    private async toggleSource(
        source: DownloadSourceInfo,
        toggle: HTMLInputElement,
        toggleLabel: HTMLLabelElement
    ): Promise<void> {
        const bridge = this.requireBridge();
        if (!bridge) {
            toggle.checked = !toggle.checked;
            return;
        }

        const enabled = toggle.checked;
        toggle.disabled = true;
        toggleLabel.style.pointerEvents = 'none';
        try {
            const result = await bridge.setEnabled({id: source.id, enabled});
            if (!result?.success) {
                const reason = result?.error || '未知错误';
                toggle.checked = !enabled;
                this.setStatus(`❌ ${enabled ? '启用' : '停用'}插件失败：${reason}`);
                showToast(`${enabled ? '启用' : '停用'}插件失败：${reason}`, 'error', 3000);
                return;
            }
            source.enabled = enabled;
            this.setStatus(`✅ 已${enabled ? '启用' : '停用'}：${source.name || source.id}`);
            showToast(`已${enabled ? '启用' : '停用'} ${source.name || source.id}`, 'success', 1800);
            this.renderSearchSources();
        } catch (error) {
            const reason = describeError(error);
            toggle.checked = !enabled;
            this.setStatus(`❌ ${enabled ? '启用' : '停用'}插件失败：${reason}`);
            showToast(`${enabled ? '启用' : '停用'}插件失败：${reason}`, 'error', 3000);
        } finally {
            toggle.disabled = false;
            toggleLabel.style.pointerEvents = '';
        }
    }

    private async removeSource(source: DownloadSourceInfo, button: HTMLButtonElement): Promise<void> {
        const bridge = this.requireBridge();
        if (!bridge) return;

        const name = source.name || source.id;
        if (!window.confirm(`确定删除下载源插件「${name}」吗？删除后需要重新安装。`)) return;

        setButtonBusy(button, true, '删除中…', '删除');
        try {
            const result = await bridge.remove({id: source.id});
            if (!result?.success) {
                const reason = result?.error || '未知错误';
                this.setStatus(`❌ 删除插件失败：${reason}`);
                showToast(`删除插件失败：${reason}`, 'error', 3000);
                return;
            }
            this.setStatus(`✅ 已删除：${name}`);
            showToast(`已删除 ${name}`, 'success', 1800);
            await this.refreshSources(false);
        } catch (error) {
            const reason = describeError(error);
            this.setStatus(`❌ 删除插件失败：${reason}`);
            showToast(`删除插件失败：${reason}`, 'error', 3000);
        } finally {
            setButtonBusy(button, false, '删除中…', '删除');
        }
    }

    /* ------------------------- 安装 ------------------------- */

    private async installFromFile(): Promise<void> {
        const bridge = this.requireBridge();
        if (!bridge) return;

        this.setInstallHint('正在选择插件文件…');
        const filePath = await pickPluginFile();
        if (!filePath) {
            this.setInstallHint('');
            return;
        }
        if (!filePath.toLowerCase().endsWith('.js')) {
            this.setInstallHint('❌ 只支持 .js 插件文件');
            showToast('只支持 .js 插件文件', 'error', 3000);
            return;
        }

        const code = await readTextFile(filePath);
        if (!code || !code.trim()) {
            this.setInstallHint('❌ 读取插件文件失败，请改用粘贴代码安装');
            showToast('读取插件文件失败，请改用粘贴代码安装', 'error', 3000);
            return;
        }

        // 回填到文本框，方便用户核对/微调后再装
        this.codeInput.value = code;
        await this.install(code, baseName(filePath));
    }

    private async installFromTextarea(): Promise<void> {
        const code = this.codeInput.value.trim();
        if (!code) {
            this.setInstallHint('❌ 请先粘贴插件代码，或从文件安装');
            showToast('请先粘贴插件代码', 'error', 2500);
            this.codeInput.focus();
            return;
        }
        await this.install(code, undefined);
    }

    private async install(code: string, fileName: string | undefined): Promise<void> {
        const bridge = this.requireBridge();
        if (!bridge) return;

        setButtonBusy(this.installButton, true, '安装中…', '安装');
        setButtonBusy(this.pickFileButton, true, '安装中…', '从文件安装');
        this.setInstallHint('正在安装插件…');
        try {
            const result = await bridge.install(fileName ? {code, fileName} : {code});
            if (!result?.success) {
                const reason = result?.error || '未知错误';
                this.setInstallHint(`❌ 安装失败：${reason}`);
                this.setStatus(`❌ 安装下载源插件失败：${reason}`);
                showToast(`安装插件失败：${reason}`, 'error', 3500);
                return;
            }
            this.codeInput.value = '';
            this.setInstallHint('✅ 安装成功');
            this.setStatus('✅ 插件安装成功，已刷新列表');
            showToast('下载源插件安装成功', 'success', 2000);
            await this.refreshSources(false);
        } catch (error) {
            const reason = describeError(error);
            this.setInstallHint(`❌ 安装失败：${reason}`);
            this.setStatus(`❌ 安装下载源插件失败：${reason}`);
            showToast(`安装插件失败：${reason}`, 'error', 3500);
        } finally {
            setButtonBusy(this.installButton, false, '安装中…', '安装');
            setButtonBusy(this.pickFileButton, false, '安装中…', '从文件安装');
        }
    }

    /* ------------------------- 搜索 ------------------------- */

    private renderSearchSources(): void {
        const enabledSources = state.sources.filter((source) => source.enabled);
        const previous = this.searchSourceSelect.value || state.selectedSourceId;

        this.searchSourceSelect.innerHTML = '';
        if (!enabledSources.length) {
            const option = new Option('无可用下载源', '');
            option.disabled = true;
            option.selected = true;
            this.searchSourceSelect.appendChild(option);
            this.searchSourceSelect.disabled = true;
            if (this.searchButton) this.searchButton.disabled = true;
            state.selectedSourceId = '';
            return;
        }

        for (const source of enabledSources) {
            const text = source.platform ? `${source.name || source.id}（${source.platform}）` : (source.name || source.id);
            this.searchSourceSelect.appendChild(new Option(text, source.id));
        }
        this.searchSourceSelect.disabled = false;
        if (this.searchButton) this.searchButton.disabled = false;

        const matched = enabledSources.find((source) => source.id === previous);
        this.searchSourceSelect.value = matched ? matched.id : enabledSources[0].id;
        state.selectedSourceId = this.searchSourceSelect.value;
    }

    private async runSearch(reset: boolean): Promise<void> {
        const bridge = this.requireBridge();
        if (!bridge) return;

        const sourceId = this.searchSourceSelect.value || state.selectedSourceId;
        const keyword = this.keywordInput.value.trim();

        if (!sourceId) {
            this.setStatus('❌ 请先安装并启用一个下载源插件');
            showToast('没有可用的下载源插件', 'error', 3000);
            return;
        }
        if (!keyword) {
            this.setStatus('❌ 请输入搜索关键词');
            this.keywordInput.focus();
            return;
        }

        state.selectedSourceId = sourceId;
        const nextPage = reset ? 1 : state.page + 1;

        // 新一轮搜索先清空旧结果，避免失败时还留着上一个关键词的列表
        searchPending = true;
        if (reset) {
            state.results = [];
            state.page = 1;
            state.isEnd = true;
            state.hasSearched = true;
            this.renderResults();
        }

        setButtonBusy(this.searchButton, true, '搜索中…', '搜索');
        this.setStatus(`🔄 正在搜索「${keyword}」第 ${nextPage} 页…`);
        try {
            const result = await bridge.search({sourceId, keyword, page: nextPage});
            if (!result?.success) {
                const reason = result?.error || '未知错误';
                state.hasSearched = false;
                this.renderResults();
                this.setStatus(`❌ 搜索失败：${reason}`);
                showToast(`搜索失败：${reason}`, 'error', 3000);
                return;
            }
            const data = Array.isArray(result.data) ? result.data : [];
            if (reset) {
                state.results = data;
                state.hasSearched = true;
                state.page = 1;
            } else {
                state.results = state.results.concat(data);
                state.page = nextPage;
            }
            state.isEnd = result.isEnd !== false;
            this.renderResults();
            this.setStatus(data.length
                ? `✅ 第 ${state.page} 页返回 ${data.length} 条，累计 ${state.results.length} 条`
                : (state.isEnd && reset ? '没有搜到结果，换个关键词或下载源试试' : '这一页没有更多结果了'));
        } catch (error) {
            const reason = describeError(error);
            state.hasSearched = false;
            this.renderResults();
            this.setStatus(`❌ 搜索失败：${reason}`);
            showToast(`搜索失败：${reason}`, 'error', 3000);
        } finally {
            searchPending = false;
            // 结果为空时补一次渲染，把「搜索中…」换成真正的空态
            if (!state.results.length) this.renderResults();
            setButtonBusy(this.searchButton, false, '搜索中…', '搜索');
        }
    }

    private renderResults(): void {
        this.resultList.innerHTML = '';

        if (!state.results.length) {
            let emptyText = '搜索结果会显示在这里';
            if (searchPending) {
                emptyText = '搜索中…';
            } else if (state.hasSearched) {
                emptyText = '没有搜到结果，换个关键词或下载源试试';
            }
            this.appendEmpty(this.resultList, emptyText);
            return;
        }

        const fragment = document.createDocumentFragment();
        state.results.forEach((item, index) => {
            fragment.appendChild(this.createResultRow(item, index));
        });
        this.resultList.appendChild(fragment);

        if (!state.isEnd) {
            const row = document.createElement('div');
            row.className = 'downloads-more-row';
            const moreButton = document.createElement('button');
            moreButton.className = 'settings-button secondary';
            moreButton.textContent = '加载更多';
            moreButton.addEventListener('click', () => {
                setButtonBusy(moreButton, true, '加载中…', '加载更多');
                void this.runSearch(false).finally(() => {
                    setButtonBusy(moreButton, false, '加载中…', '加载更多');
                });
            });
            row.appendChild(moreButton);
            this.resultList.appendChild(row);
        }
    }

    private createResultRow(item: DownloadMediaItem, index: number): HTMLElement {
        const row = document.createElement('div');
        row.className = 'settings-item downloads-result-row';
        row.dataset.index = String(index);

        const info = document.createElement('div');
        info.className = 'item-info';

        const title = document.createElement('label');
        title.className = 'item-label';
        title.textContent = (typeof item.title === 'string' && item.title.trim()) || `未命名曲目 ${index + 1}`;
        info.appendChild(title);

        const description = document.createElement('p');
        description.className = 'item-description';
        const parts: string[] = [];
        if (typeof item.artist === 'string' && item.artist.trim()) parts.push(item.artist.trim());
        if (typeof item.album === 'string' && item.album.trim()) parts.push(item.album.trim());
        const duration = formatDuration(typeof item.duration === 'number' ? item.duration : undefined);
        if (duration) parts.push(duration);
        description.textContent = parts.join(' · ') || '歌手 / 专辑信息缺失';
        info.appendChild(description);
        row.appendChild(info);

        const control = document.createElement('div');
        control.className = 'item-control';
        const downloadButton = document.createElement('button');
        downloadButton.className = 'settings-button';
        downloadButton.textContent = '下载';
        control.appendChild(downloadButton);
        row.appendChild(control);

        downloadButton.addEventListener('click', () => void this.downloadItem(item, downloadButton));

        return row;
    }

    /* ------------------------- 下载 ------------------------- */

    private async downloadItem(item: DownloadMediaItem, button: HTMLButtonElement): Promise<void> {
        const bridge = this.requireBridge();
        if (!bridge) return;

        const sourceId = this.searchSourceSelect.value || state.selectedSourceId;
        if (!sourceId) {
            this.setStatus('❌ 请先选择下载源');
            return;
        }

        setButtonBusy(button, true, '下载中…', '下载');
        this.setStatus('🔄 正在解析直链…');
        try {
            const resolved = await resolveWithQualityFallback(bridge, {sourceId, mediaItem: item});
            if (!resolved?.success || !resolved.url) {
                const reason = resolved?.error || '插件没有返回可用直链';
                console.warn(`[下载] 解析直链失败：${item.title || '(未知曲目)'}（源=${sourceId}）：${reason}`);
                this.setStatus(`❌ 解析失败：${reason}`);
                showToast(`解析失败：${reason}`, 'error', 3500);
                return;
            }

            const targetDir = await this.ensureTargetDir();
            if (!targetDir) {
                console.warn(`[下载] 未选择下载目录，已取消：${item.title || '(未知曲目)'}（源=${sourceId}）`);
                this.setStatus('❌ 请先选择下载目录');
                showToast('请先选择下载目录', 'error', 3000);
                return;
            }

            const fileName = buildFileName(item, resolved.url);
            this.setStatus(`🔄 正在下载「${fileName || '音频文件'}」…`);

            const saved = await bridge.save({
                url: resolved.url,
                headers: resolved.headers,
                targetDir,
                fileName
            });
            if (!saved?.success) {
                const reason = saved?.error || '未知错误';
                console.error(`[下载] 保存失败：${fileName || item.title || '(未知曲目)'}（源=${sourceId}）：${reason}`);
                this.setStatus(`❌ 下载失败：${reason}`);
                showToast(`下载失败：${reason}`, 'error', 3500);
                return;
            }
            const savedPath = saved.filePath || fileName;
            console.info(`[下载] 完成：${savedPath || item.title || ''}（源=${sourceId}）`);
            this.setStatus(`✅ 已保存：${savedPath}`);
            showToast(`下载完成：${savedPath}`, 'success', 2500);
        } catch (error) {
            const reason = describeError(error);
            console.error(`[下载] 下载异常：${item.title || '(未知曲目)'}（源=${sourceId}）：${reason}`, error);
            this.setStatus(`❌ 下载失败：${reason}`);
            showToast(`下载失败：${reason}`, 'error', 3500);
        } finally {
            setButtonBusy(button, false, '下载中…', '下载');
        }
    }

    /* ------------------------- 下载目录 ------------------------- */

    private async loadDirectory(): Promise<void> {
        const bridge = getDownloadsBridge();
        if (!bridge) {
            this.renderDirectory('');
            return;
        }
        try {
            const result = await bridge.getDefaultDir();
            const dir = result?.success && typeof result.dir === 'string' ? result.dir : '';
            this.renderDirectory(dir);
        } catch (error) {
            console.warn('⚠️ 读取下载目录失败:', error);
            this.renderDirectory('');
        }
    }

    private renderDirectory(dir: string): void {
        state.targetDir = dir;
        this.targetDirLabel.textContent = dir || '未设置下载目录（下载前请先选择）';
        this.targetDirLabel.title = dir;
    }

    /** 拿当前下载目录；没有就现取一次 */
    private async ensureTargetDir(): Promise<string> {
        if (state.targetDir) return state.targetDir;
        const bridge = getDownloadsBridge();
        if (!bridge) return '';
        try {
            const result = await bridge.getDefaultDir();
            const dir = result?.success && typeof result.dir === 'string' ? result.dir : '';
            if (dir) this.renderDirectory(dir);
            return dir;
        } catch (error) {
            console.warn('⚠️ 读取下载目录失败:', error);
            return '';
        }
    }

    private async chooseDirectory(): Promise<void> {
        const bridge = this.requireBridge();
        if (!bridge) return;

        setButtonBusy(this.pickDirButton, true, '选择中…', '选择目录');
        try {
            const dir = await pickDirectory();
            if (!dir) {
                this.setStatus('已取消选择下载目录');
                return;
            }
            const result = await bridge.setDefaultDir({dir});
            if (!result?.success) {
                const reason = result?.error || '未知错误';
                this.setStatus(`❌ 保存下载目录失败：${reason}`);
                showToast(`保存下载目录失败：${reason}`, 'error', 3000);
                return;
            }
            this.renderDirectory(typeof result.dir === 'string' && result.dir ? result.dir : dir);
            this.setStatus(`✅ 下载目录已更新：${state.targetDir}`);
            showToast('下载目录已更新', 'success', 1800);
        } catch (error) {
            const reason = describeError(error);
            this.setStatus(`❌ 设置下载目录失败：${reason}`);
            showToast(`设置下载目录失败：${reason}`, 'error', 3000);
        } finally {
            setButtonBusy(this.pickDirButton, false, '选择中…', '选择目录');
        }
    }

    /* ------------------------- 通用 ------------------------- */

    private appendEmpty(container: HTMLElement, text: string): void {
        const empty = document.createElement('div');
        empty.className = 'empty-state downloads-empty';
        empty.textContent = text;
        container.appendChild(empty);
    }
}

/**
 * 在设置页注入「下载源」分区与导航按钮，并接上 IPC。
 *
 * 幂等：重复调用只会复用已有 DOM、刷新一次列表数据。
 * DOM 未就绪时挂到 DOMContentLoaded 上兜底。
 */
export function bindDownloadSourcesSettings(): void {
    // 设置页 DOM 尚未就绪时最多重试 40 次（约 20 秒），之后放弃并留一条日志
    let attempts = 0;

    const start = (): void => {
        attempts += 1;
        try {
            ensureStyles();
            const section = ensureSection();
            if (!section) {
                if (document.readyState === 'loading') {
                    document.addEventListener('DOMContentLoaded', start, {once: true});
                    return;
                }
                if (attempts <= 40) {
                    window.setTimeout(start, 500);
                } else {
                    console.warn('⚠️ 下载源设置分区注入失败：找不到 .settings-sections-container');
                }
                return;
            }
            ensureNavButton();
            new DownloadsSettingsView(section).bind();
        } catch (error) {
            console.warn('⚠️ 下载源设置分区初始化失败:', error);
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start, {once: true});
    } else {
        start();
    }
}
