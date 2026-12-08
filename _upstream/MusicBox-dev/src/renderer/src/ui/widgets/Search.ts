/**
 * 搜索组件
 */

import {debounce, showToast} from "@utils/index.js";
import {Component} from "@ui/base/Component";
import {libraryDataService} from "@/features/library/service/LibraryDataService";
import {removeOnlineSearchBlock, renderOnlineSearchBlock} from "@/features/downloads/OnlineSearchBlock";

type DebouncedSearch = ((query: string) => void) & {
    cancel?: () => void;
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

class Search extends Component {
    private debouncedSearch: DebouncedSearch | null;
    /** 窗口没有系统焦点时登记的补聚焦只挂一次，避免重复监听 */
    private pendingWindowRefocus: boolean;
    declare element: HTMLInputElement | null;

    constructor() {
        super('#search-input');
        this.debouncedSearch = null;
        this.pendingWindowRefocus = false;
        this.setupEventListeners();
    }

    setupEventListeners(): void {
        this.debouncedSearch = debounce(async (query) => {
            await this.performSearch(query);
        }, 200) as DebouncedSearch;

        if (!this.element || !this.debouncedSearch) {
            return;
        }

        this.addEventListenerManaged(this.element, 'input', (e: Event) => {
            const target = e.target as HTMLInputElement;
            const query = target.value.trim();
            if (query.length > 0) {
                this.debouncedSearch?.(query);
            } else if (query.length === 0) {
                this.clearSearch();
            }
        });
        this.addEventListenerManaged(this.element, 'keydown', (e: Event) => {
            const event = e as KeyboardEvent;
            if (event.key === 'Escape' && this.element) {
                this.element.value = '';
                this.clearSearch();
            }
        });

        this.setupFocusGuards(this.element);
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

    async performSearch(query: string): Promise<void> {
        try {
            const results = await libraryDataService.searchLibrary(query);
            this.emit('searchResults', results);
            // 本地结果渲染完之后，追加一块「在线结果」：搜索即可直接下载
            renderOnlineSearchBlock(query);
        } catch (error) {
            console.error('Search failed:', error);
            showToast('搜索失败', 'error');
        }
    }

    clearSearch(): void {
        removeOnlineSearchBlock();
        this.emit('searchCleared');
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
        // 清理防抖函数
        if (this.debouncedSearch && typeof this.debouncedSearch.cancel === 'function') {
            this.debouncedSearch.cancel();
        }
        this.debouncedSearch = null;
        this.pendingWindowRefocus = false;

        // 清空搜索框
        if (this.element && !this.isDestroyed) {
            this.element.value = '';
        }

        super.destroy();
    }
}

export { Search };
