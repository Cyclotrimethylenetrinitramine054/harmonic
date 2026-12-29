/**
 * 搜索组件
 */

import {showToast} from "@utils/index.js";
import {Component} from "@ui/base/Component";
import {libraryDataService} from "@/features/library/service/LibraryDataService";
import {removeOnlineSearchBlock, renderOnlineSearchBlock} from "@/features/downloads/OnlineSearchBlock";

/** 搜索历史在 localStorage 中的键名 */
const HISTORY_STORAGE_KEY = 'harmonic-search-history';
/** 搜索历史最多保留条数 */
const HISTORY_LIMIT = 12;

type DebouncedSearch = ((query: string) => void) & {
    cancel: () => void;
};

interface FocusInputOptions {
    /** 聚焦后是否选中已有文本（默认选中，方便直接覆盖重输） */
    selectText?: boolean;
}

/**
 * 元素是否真的能接收焦点：已挂载、可见、未禁用。
 * 迷你模式下 #navbar 是 display:none，此时强制 focus 只会静默失败。
 */
function isInputFocusable(input: HTMLInputElement | null): input is HTMLInputElement {
    if (!input || !input.isConnected || input.disabled) {
        return false;
    }

    // display:none 的祖先会让 getClientRects() 返回空
    if (input.getClientRects().length === 0) {
        return false;
    }

    const styles = window.getComputedStyle(input);
    return styles.visibility !== 'hidden' && styles.visibility !== 'collapse';
}

/**
 * 创建可取消的防抖函数。
 * 通用 debounce 没有 cancel：Enter 立即搜索、Esc 清空时若不取消，
 * 200ms 后旧的防抖任务还会再搜一次，所以这里用独立定时器实现。
 */
function createDebouncedSearch(task: (query: string) => void, wait: number): DebouncedSearch {
    let timer: ReturnType<typeof setTimeout> | null = null;

    const debounced = ((query: string) => {
        if (timer !== null) {
            clearTimeout(timer);
        }
        timer = setTimeout(() => {
            timer = null;
            task(query);
        }, wait);
    }) as DebouncedSearch;

    debounced.cancel = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    };

    return debounced;
}

class Search extends Component {
    private debouncedSearch: DebouncedSearch | null;
    /** 窗口没有系统焦点时登记的补聚焦只挂一次，避免重复监听 */
    private pendingWindowRefocus: boolean;
    /** 搜索历史上限与当前内容（最新在前） */
    private historyElement: HTMLElement | null;
    private historyListenersBound: boolean;
    private searchHistory: string[];
    /** 键盘上下键当前高亮的历史项下标，-1 表示未高亮 */
    private activeHistoryIndex: number;
    /** 搜索请求序号：只接受最后一次请求的结果，避免慢请求覆盖新结果 */
    private searchRequestId: number;
    /** 最近一次写入历史的查询与时间：用于连续输入时用完整查询替换前缀记录 */
    private lastRecordedHistoryQuery: string;
    private lastRecordedHistoryAt: number;
    declare element: HTMLInputElement | null;

    constructor() {
        super('#search-input');
        this.debouncedSearch = null;
        this.pendingWindowRefocus = false;
        this.historyElement = null;
        this.historyListenersBound = false;
        this.searchHistory = this.loadSearchHistory();
        this.activeHistoryIndex = -1;
        this.searchRequestId = 0;
        this.lastRecordedHistoryQuery = '';
        this.lastRecordedHistoryAt = 0;
        this.setupEventListeners();
    }

    setupEventListeners(): void {
        this.debouncedSearch = createDebouncedSearch((query) => {
            void this.performSearch(query);
        }, 200);

        if (!this.element || !this.debouncedSearch) {
            return;
        }

        this.prepareHistoryAria(this.element);
        this.bindHistoryElement();

        this.addEventListenerManaged(this.element, 'input', (e: Event) => {
            // 输入法组字中：input.value 里是未确认的拼音，等 compositionend 再按最终文本搜索
            if ((e as InputEvent).isComposing) {
                return;
            }
            const target = e.target as HTMLInputElement;
            const query = target.value.trim();
            this.activeHistoryIndex = -1;
            if (query.length > 0) {
                this.debouncedSearch?.(query);
            } else {
                this.debouncedSearch?.cancel();
                this.clearSearch();
            }
            // 输入时继续展示历史下拉；防抖搜索成功后会自动关闭
            this.openHistoryDropdown();
        });

        // 中文/日文等输入法选词完成：compositionend 之后不会再补一个 input 事件（部分平台会），主动触发一次
        this.addEventListenerManaged(this.element, 'compositionend', () => {
            const input = this.resolveInput();
            if (!input) {
                return;
            }
            const query = input.value.trim();
            this.activeHistoryIndex = -1;
            if (query.length > 0) {
                this.debouncedSearch?.(query);
            } else {
                this.debouncedSearch?.cancel();
                this.clearSearch();
            }
            this.openHistoryDropdown();
        });

        this.addEventListenerManaged(this.element, 'focus', () => {
            this.openHistoryDropdown();
        });

        // 聚焦状态下（例如刚刚回车搜索完）再次点击搜索框，也应重新给出历史入口
        this.addEventListenerManaged(this.element, 'click', () => {
            if (!this.isHistoryOpen()) {
                this.openHistoryDropdown();
            }
        });

        this.addEventListenerManaged(this.element, 'blur', (e: Event) => {
            const event = e as FocusEvent;
            const container = this.element?.closest('.search-container');
            const nextTarget = event.relatedTarget;
            if (nextTarget instanceof Node && container?.contains(nextTarget)) {
                return;
            }
            this.closeHistoryDropdown();
        });

        this.addEventListenerManaged(this.element, 'keydown', (e: Event) => {
            const event = e as KeyboardEvent;
            // 输入法组字过程中的 Enter/Esc 交给输入法处理，避免半截拼音被当成搜索
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.key === 'Enter' || event.keyCode === 13) {
                this.handleEnterKey(event);
                return;
            }
            if (event.key === 'Escape' || event.key === 'Esc') {
                this.handleEscapeKey(event);
                return;
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                this.handleHistoryArrowKey(event, event.key === 'ArrowDown' ? 1 : -1);
            }
        });

        this.setupFocusGuards(this.element);
        this.addHistoryOutsideClickGuard();
    }

    /**
     * 聚焦兜底：导航栏整条是窗口拖拽区（-webkit-app-region: drag），
     * 双击冒泡到 .navbar-content 会触发「双击最大化」并打断输入。
     * 这里只处理搜索框自己范围内的事件，不碰其它控件的焦点。
     */
    setupFocusGuards(input: HTMLInputElement): void {
        const container = input.closest('.search-container');
        if (!container) {
            return;
        }

        this.addEventListenerManaged(container, 'dblclick', (e: Event) => {
            e.stopPropagation();
        });

        // 点击落在容器空白处（图标区已 pointer-events: none）时手动聚焦；
        // 点中输入框本身走浏览器原生聚焦，不干预，避免打断光标定位。
        this.addEventListenerManaged(container, 'mousedown', (e: Event) => {
            const event = e as MouseEvent;
            if (event.button !== 0 || event.target === input) {
                return;
            }
            event.preventDefault();
            this.focusInput({selectText: false});
        });
    }

    /**
     * 历史下拉只绑定一次委托事件。
     * 每次重绘都会替换 #search-history 的子节点，若在子节点上直接挂监听会重复叠加。
     */
    bindHistoryElement(): HTMLElement | null {
        const container = this.resolveHistoryElement();
        if (!container) {
            return null;
        }
        if (!this.historyListenersBound) {
            this.addEventListenerManaged(container, 'click', (e: Event) => {
                this.handleHistoryClick(e as MouseEvent);
            });
            // 阻止 mousedown 默认行为，避免点击历史项/删除按钮时输入框先失焦导致下拉被关掉
            this.addEventListenerManaged(container, 'mousedown', (e: Event) => {
                const event = e as MouseEvent;
                if (event.button === 0) {
                    event.preventDefault();
                }
            });
            this.historyListenersBound = true;
        }
        return container;
    }

    /** 处理历史下拉里的点击（选择、删除单条、清空全部） */
    handleHistoryClick(event: MouseEvent): void {
        const target = event.target;
        if (!(target instanceof Element)) {
            return;
        }
        const actionElement = target.closest<HTMLElement>('[data-history-action]');
        if (!actionElement) {
            return;
        }
        const action = actionElement.dataset.historyAction;
        if (action === 'select') {
            this.selectHistoryEntry(actionElement.dataset.query ?? '');
        } else if (action === 'remove') {
            event.stopPropagation();
            this.removeHistoryEntry(actionElement.dataset.query ?? '');
        } else if (action === 'clear') {
            event.stopPropagation();
            this.clearHistoryEntries();
        }
    }

    /**
     * 回车：取消待执行的防抖，立即用当前输入搜索（内容未变时也能重新触发搜索）。
     * 若先用上下键高亮了某条历史，回车则采用该历史项。
     */
    handleEnterKey(event: KeyboardEvent): void {
        const input = this.resolveInput();
        if (!input) {
            return;
        }

        if (this.isHistoryOpen() && this.activeHistoryIndex >= 0 && this.activeHistoryIndex < this.searchHistory.length) {
            event.preventDefault();
            this.selectHistoryEntry(this.searchHistory[this.activeHistoryIndex]);
            return;
        }

        const query = input.value.trim();
        event.preventDefault();
        this.debouncedSearch?.cancel();
        this.closeHistoryDropdown();
        if (query.length === 0) {
            // 空输入直接忽略，避免误把用户带到搜索页
            return;
        }
        void this.performSearch(query);
    }

    /** Esc：保持原有清空搜索行为，并关闭下拉、取消未执行的防抖搜索 */
    handleEscapeKey(event: KeyboardEvent): void {
        event.preventDefault();
        this.debouncedSearch?.cancel();
        this.closeHistoryDropdown();
        const input = this.resolveInput();
        if (input) {
            input.value = '';
        }
        this.clearSearch();
    }

    /** 上下键在历史项之间循环移动高亮，Enter 采用高亮项 */
    handleHistoryArrowKey(event: KeyboardEvent, step: number): void {
        if (!this.isHistoryOpen() || this.searchHistory.length === 0) {
            return;
        }
        event.preventDefault();
        const count = this.searchHistory.length;
        if (this.activeHistoryIndex < 0) {
            this.activeHistoryIndex = step > 0 ? 0 : count - 1;
        } else {
            this.activeHistoryIndex = (this.activeHistoryIndex + step + count) % count;
        }
        this.showHistoryDropdown();
        const activeItem = this.resolveHistoryElement()?.querySelector<HTMLElement>('.search-history-item.is-active');
        activeItem?.scrollIntoView({block: 'nearest'});
    }

    /** 点击某条历史：填入输入框并立即执行搜索（不等防抖） */
    selectHistoryEntry(rawQuery: string): void {
        const query = rawQuery.trim();
        const input = this.resolveInput();
        if (!input || query.length === 0) {
            return;
        }
        input.value = query;
        this.activeHistoryIndex = -1;
        this.closeHistoryDropdown();
        this.debouncedSearch?.cancel();
        void this.performSearch(query);
    }

    /** 点击下拉外部时关闭历史下拉（点击容器内部由容器自己处理） */
    addHistoryOutsideClickGuard(): void {
        this.addEventListenerManaged(document, 'mousedown', (e: Event) => {
            if (!this.isHistoryOpen()) {
                return;
            }
            const target = e.target;
            const container = this.resolveInput()?.closest('.search-container');
            if (target instanceof Node && container?.contains(target)) {
                return;
            }
            this.closeHistoryDropdown();
        });
    }

    async performSearch(query: string): Promise<void> {
        const normalizedQuery = query.trim();
        if (normalizedQuery.length === 0) {
            return;
        }

        // 防抖实时搜索与 Enter 立即搜索可能并发，只采用最后一次请求的结果
        const requestId = ++this.searchRequestId;
        try {
            const results = await libraryDataService.searchLibrary(normalizedQuery);
            if (requestId !== this.searchRequestId || this.isDestroyed) {
                return;
            }
            // 搜索成功才记录历史，并关闭历史下拉
            this.recordSearchHistory(normalizedQuery);
            this.closeHistoryDropdown();
            this.emit('searchResults', results);
            // 本地结果渲染完之后，追加一块「在线结果」：搜索即可直接下载
            renderOnlineSearchBlock(normalizedQuery);
        } catch (error) {
            if (requestId !== this.searchRequestId || this.isDestroyed) {
                return;
            }
            console.error('Search failed:', error);
            showToast('搜索失败', 'error');
        }
    }

    clearSearch(): void {
        // 取消待执行的防抖并让在途请求失效，防止清空后旧结果又切回搜索页
        this.debouncedSearch?.cancel();
        this.searchRequestId += 1;
        this.closeHistoryDropdown();
        removeOnlineSearchBlock();
        this.emit('searchCleared');
    }

    /** 从 localStorage 读取历史：过滤非法项、去重并限制上限 */
    loadSearchHistory(): string[] {
        try {
            const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
            if (!raw) {
                return [];
            }
            const parsed: unknown = JSON.parse(raw);
            if (!Array.isArray(parsed)) {
                return [];
            }
            const history: string[] = [];
            for (const item of parsed) {
                if (typeof item !== 'string') {
                    continue;
                }
                const query = item.trim();
                if (query.length === 0 || history.includes(query)) {
                    continue;
                }
                history.push(query);
                if (history.length >= HISTORY_LIMIT) {
                    break;
                }
            }
            return history;
        } catch (error) {
            console.warn('⚠️ Search: 读取搜索历史失败', error);
            return [];
        }
    }

    saveSearchHistory(): void {
        try {
            window.localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(this.searchHistory));
        } catch (error) {
            console.warn('⚠️ Search: 保存搜索历史失败', error);
        }
    }

    /**
     * 记录一次成功搜索：去重、最新在前、最多保留 HISTORY_LIMIT 条。
     *
     * 实时搜索下连续输入会依次搜出「周」「周杰」「周杰伦」：短时间内如果新查询
     * 是刚记录查询的前缀扩展（或删减），直接替换那条记录，避免历史被中间态刷屏。
     */
    recordSearchHistory(rawQuery: string): void {
        const query = rawQuery.trim();
        if (query.length === 0) {
            return;
        }
        const now = Date.now();
        let history = [...this.searchHistory];
        const expandsLast = this.lastRecordedHistoryQuery.length > 0
            && now - this.lastRecordedHistoryAt < 5000
            && history[0] === this.lastRecordedHistoryQuery
            && (query.startsWith(this.lastRecordedHistoryQuery) || this.lastRecordedHistoryQuery.startsWith(query));
        if (expandsLast) {
            history.shift();
        }
        const next = [query, ...history.filter((item) => item !== query)];
        this.searchHistory = next.slice(0, HISTORY_LIMIT);
        this.lastRecordedHistoryQuery = query;
        this.lastRecordedHistoryAt = now;
        this.saveSearchHistory();
    }

    /** 删除单条历史；删空时自动收起下拉 */
    removeHistoryEntry(query: string): void {
        const next = this.searchHistory.filter((item) => item !== query);
        if (next.length === this.searchHistory.length) {
            return;
        }
        this.searchHistory = next;
        this.saveSearchHistory();
        this.activeHistoryIndex = -1;
        this.renderHistoryItems();
        const container = this.resolveHistoryElement();
        if (container) {
            container.hidden = this.searchHistory.length === 0;
        }
        this.updateHistoryAria();
    }

    /** 清空全部历史并关闭下拉 */
    clearHistoryEntries(): void {
        this.searchHistory = [];
        this.lastRecordedHistoryQuery = '';
        this.lastRecordedHistoryAt = 0;
        this.saveSearchHistory();
        this.activeHistoryIndex = -1;
        this.closeHistoryDropdown();
        this.resolveHistoryElement()?.replaceChildren();
    }

    /** 打开历史下拉并清空键盘高亮；没有历史时保持收起 */
    openHistoryDropdown(): void {
        if (this.searchHistory.length === 0) {
            this.closeHistoryDropdown();
            return;
        }
        this.activeHistoryIndex = -1;
        this.showHistoryDropdown();
    }

    /** 按当前 activeHistoryIndex 重绘并显示下拉（不清空高亮） */
    showHistoryDropdown(): void {
        const container = this.bindHistoryElement();
        if (!container || this.searchHistory.length === 0) {
            this.closeHistoryDropdown();
            return;
        }
        this.renderHistoryItems();
        container.hidden = false;
        this.updateHistoryAria();
    }

    /** 关闭历史下拉并重置高亮与 ARIA 状态 */
    closeHistoryDropdown(): void {
        const container = this.resolveHistoryElement();
        if (container) {
            container.hidden = true;
        }
        this.activeHistoryIndex = -1;
        this.updateHistoryAria();
    }

    isHistoryOpen(): boolean {
        const container = this.resolveHistoryElement();
        return !!container && !container.hidden && this.searchHistory.length > 0;
    }

    /** 重绘下拉 DOM：全部使用 createElement/textContent，不拼接用户输入到 HTML */
    renderHistoryItems(): void {
        const container = this.bindHistoryElement();
        if (!container) {
            return;
        }

        container.replaceChildren();
        if (this.searchHistory.length === 0) {
            this.activeHistoryIndex = -1;
            container.hidden = true;
            this.updateHistoryAria();
            return;
        }

        const header = document.createElement('div');
        header.className = 'search-history-header';
        header.textContent = '搜索历史';
        container.appendChild(header);

        const list = document.createElement('div');
        list.className = 'search-history-list';
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-label', '搜索历史');
        container.appendChild(list);

        this.searchHistory.forEach((query, index) => {
            const isActive = index === this.activeHistoryIndex;
            const item = document.createElement('div');
            item.id = `search-history-item-${index}`;
            item.className = isActive ? 'search-history-item is-active' : 'search-history-item';
            item.setAttribute('role', 'option');
            item.setAttribute('aria-selected', isActive ? 'true' : 'false');
            item.dataset.historyAction = 'select';
            item.dataset.query = query;
            item.title = query;

            const text = document.createElement('span');
            text.className = 'search-history-text';
            text.textContent = query;
            item.appendChild(text);

            const removeButton = document.createElement('button');
            removeButton.type = 'button';
            removeButton.className = 'search-history-remove';
            removeButton.dataset.historyAction = 'remove';
            removeButton.dataset.query = query;
            removeButton.title = '删除这条搜索历史';
            removeButton.setAttribute('aria-label', `删除搜索历史：${query}`);
            removeButton.textContent = '×';
            item.appendChild(removeButton);

            list.appendChild(item);
        });

        const footer = document.createElement('div');
        footer.className = 'search-history-footer';

        const clearButton = document.createElement('button');
        clearButton.type = 'button';
        clearButton.className = 'search-history-clear';
        clearButton.dataset.historyAction = 'clear';
        clearButton.textContent = '清空历史';
        footer.appendChild(clearButton);
        container.appendChild(footer);
    }

    /** 给输入框补上 combobox 相关的 ARIA 属性 */
    prepareHistoryAria(input: HTMLInputElement): void {
        input.setAttribute('aria-autocomplete', 'list');
        input.setAttribute('aria-controls', 'search-history');
        input.setAttribute('aria-expanded', 'false');
    }

    /** 同步输入框的展开状态与当前高亮项 */
    updateHistoryAria(): void {
        const input = this.resolveInput();
        if (!input) {
            return;
        }
        const isOpen = this.isHistoryOpen();
        input.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        if (isOpen && this.activeHistoryIndex >= 0 && this.activeHistoryIndex < this.searchHistory.length) {
            input.setAttribute('aria-activedescendant', `search-history-item-${this.activeHistoryIndex}`);
        } else {
            input.removeAttribute('aria-activedescendant');
        }
    }

    /** 解析 #search-history 容器，兼容 DOM 被重建的情况 */
    resolveHistoryElement(): HTMLElement | null {
        if (this.historyElement?.isConnected) {
            return this.historyElement;
        }
        const found = document.getElementById('search-history');
        if (found instanceof HTMLElement) {
            this.historyElement = found;
            return found;
        }
        return null;
    }

    /**
     * 把焦点交给搜索框。
     *
     * 只在明确的「聚焦搜索」动作里调用（Ctrl+F / 扩展命令 / 点击搜索框区域），
     * 不要在全局 click/mousedown 里调用，否则会把焦点从其它输入框抢走。
     */
    focusInput(options: FocusInputOptions = {}): void {
        const {selectText = true} = options;
        const input = this.resolveInput();

        if (!isInputFocusable(input)) {
            console.warn('⚠️ 搜索框当前不可见或不可聚焦，跳过聚焦');
            return;
        }

        const activeElement = document.activeElement;
        if (activeElement instanceof HTMLElement && activeElement !== input && activeElement !== document.body) {
            // 先把稳定焦点让出来：某些场景下直接 focus 会被忽略
            activeElement.blur();
        }

        if (document.activeElement !== input) {
            input.focus({preventScroll: true});
        }

        if (document.activeElement !== input) {
            return;
        }

        if (!document.hasFocus()) {
            // 窗口没有系统焦点：DOM 焦点已经给到输入框，但光标与输入法要等窗口被激活
            this.scheduleWindowRefocus();
        }

        if (selectText) {
            input.select();
        }
    }

    /** 窗口重新获得系统焦点后补一次聚焦（只挂一次） */
    scheduleWindowRefocus(): void {
        if (this.pendingWindowRefocus) {
            return;
        }

        this.pendingWindowRefocus = true;
        this.addEventListenerManaged(window, 'focus', () => {
            this.pendingWindowRefocus = false;
            this.focusInput();
        }, {once: true});
    }

    /** 解析当前真实可用的输入框：DOM 被重建后缓存的节点会失效 */
    resolveInput(): HTMLInputElement | null {
        if (this.element?.isConnected) {
            return this.element;
        }

        const found = document.getElementById('search-input');
        if (found instanceof HTMLInputElement) {
            console.warn('⚠️ Search: 缓存节点已失效，改用 DOM 中当前的 #search-input');
            this.element = found;
            return found;
        }

        return null;
    }

    destroy(): void {
        // 清理防抖、让在途搜索失效
        this.debouncedSearch?.cancel();
        this.debouncedSearch = null;
        this.pendingWindowRefocus = false;
        this.searchRequestId += 1;

        // 关闭并清理历史下拉，避免残留节点与 ARIA 状态
        this.closeHistoryDropdown();
        const historyElement = this.resolveHistoryElement();
        if (historyElement) {
            historyElement.hidden = true;
            historyElement.replaceChildren();
        }

        // 清空搜索框
        if (this.element && !this.isDestroyed) {
            this.element.value = '';
            this.element.removeAttribute('aria-autocomplete');
            this.element.removeAttribute('aria-controls');
            this.element.removeAttribute('aria-expanded');
            this.element.removeAttribute('aria-activedescendant');
        }

        super.destroy();
    }
}

export { Search };
