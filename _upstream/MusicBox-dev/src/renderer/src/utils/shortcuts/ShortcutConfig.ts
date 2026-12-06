/**
 * 快捷键配置管理器
 * 负责管理局内快捷键和全局快捷键的配置
 */

import {globalShortcutsGateway} from "@/infrastructure/electron";
import {cacheManager} from "@/shared/cache";

export interface ShortcutDefinition {
    id: string;
    name: string;
    description: string;
    key: string;
    enabled: boolean;
}

export type ShortcutType = 'local' | 'global';
export type ShortcutMap = Record<string, ShortcutDefinition>;

export interface ShortcutConfigData {
    enableGlobalShortcuts: boolean;
    /** 配置结构版本：用来对老用户的缓存做一次性迁移（见 mergeWithDefaults） */
    configVersion?: number;
    localShortcuts: ShortcutMap;
    globalShortcuts: ShortcutMap;
}

/** 媒体键 -> 快捷键动作 id 的映射（键盘/系统媒体键都可能是这几种写法） */
const CONFIG_VERSION = 2;

const MEDIA_KEY_TO_ACTION_ID: Record<string, string> = {
    MediaPlayPause: 'playPause',
    MediaTrackPlayPause: 'playPause',
    MediaNextTrack: 'nextTrack',
    MediaTrackNext: 'nextTrack',
    MediaPreviousTrack: 'previousTrack',
    MediaTrackPrevious: 'previousTrack'
};

const MODIFIER_ALIASES: Record<string, string> = {
    control: 'Ctrl',
    ctrl: 'Ctrl',
    commandorcontrol: 'Ctrl',
    cmdorctrl: 'Ctrl',
    alt: 'Alt',
    option: 'Alt',
    shift: 'Shift',
    meta: 'Cmd',
    cmd: 'Cmd',
    command: 'Cmd',
    win: 'Cmd',
    super: 'Cmd'
};

const MAIN_KEY_ALIASES: Record<string, string> = {
    up: 'ArrowUp',
    down: 'ArrowDown',
    left: 'ArrowLeft',
    right: 'ArrowRight',
    arrowup: 'ArrowUp',
    arrowdown: 'ArrowDown',
    arrowleft: 'ArrowLeft',
    arrowright: 'ArrowRight',
    ' ': 'Space',
    space: 'Space',
    spacebar: 'Space',
    esc: 'Escape',
    escape: 'Escape',
    return: 'Enter',
    enter: 'Enter',
    del: 'Delete',
    delete: 'Delete',
    backspace: 'Backspace',
    tab: 'Tab',
    mediaplaypause: 'MediaPlayPause',
    mediatrackplaypause: 'MediaPlayPause',
    medianexttrack: 'MediaNextTrack',
    mediatracknext: 'MediaNextTrack',
    mediaprevioustrack: 'MediaPreviousTrack',
    mediatrackprevious: 'MediaPreviousTrack',
    mediastop: 'MediaStop',
    volumeup: 'VolumeUp',
    volumedown: 'VolumeDown',
    volumemute: 'VolumeMute'
};

/**
 * 把任意写法的快捷键字符串规范化成运行时比较用的统一格式
 * 例如 "control+arrowleft" / "CommandOrControl+Left" 都会得到 "Ctrl+ArrowLeft"
 */
function canonicalizeShortcutKey(rawKey: string): string {
    if (!rawKey || typeof rawKey !== 'string') {
        return '';
    }

    // 单独一个空格就直接当作 Space（历史配置里可能存的是原始按键字符）
    if (rawKey.trim() === '') {
        return 'Space';
    }

    const modifiers: string[] = [];
    const mainKeys: string[] = [];

    rawKey.split('+').forEach((rawPart) => {
        const part = rawPart.trim();
        if (!part) {
            return;
        }

        const lower = part.toLowerCase();
        const modifier = MODIFIER_ALIASES[lower];
        if (modifier) {
            if (!modifiers.includes(modifier)) {
                modifiers.push(modifier);
            }
            return;
        }

        const mainKey = MAIN_KEY_ALIASES[lower];
        if (mainKey) {
            mainKeys.push(mainKey);
        } else if (part.length === 1) {
            mainKeys.push(part.toUpperCase());
        } else {
            mainKeys.push(part.charAt(0).toUpperCase() + part.slice(1));
        }
    });

    const orderedModifiers = ['Ctrl', 'Alt', 'Shift', 'Cmd'].filter((name) => modifiers.includes(name));
    return [...orderedModifiers, ...mainKeys].join('+');
}

export interface ShortcutConflict {
    type: ShortcutType;
    id: string;
    name: string;
    key: string;
}

class ShortcutConfig {
    private config: ShortcutConfigData;
    private isCollapsed: boolean;

    constructor() {
        this.config = this.loadConfig();
        this.isCollapsed = true;
        this.loadCollapseState(); // 加载保存的折叠状态
    }

    /**
     * 获取默认快捷键配置
     */
    getDefaultConfig(): ShortcutConfigData {
        return {
            // 是否启用全局快捷键
            // 默认开启：但只使用「媒体键 + Alt/Ctrl 组合键」这类安全键位，
            // 绝不注册裸 Space（那会抢走整个系统的空格键）
            enableGlobalShortcuts: true,

            // 局内快捷键配置
            localShortcuts: {
                playPause: {
                    id: 'playPause',
                    name: '播放/暂停',
                    description: '切换音乐播放状态',
                    key: 'Space',
                    enabled: true
                },
                previousTrack: {
                    id: 'previousTrack',
                    name: '上一首',
                    description: '播放上一首',
                    key: 'Ctrl+ArrowLeft',
                    enabled: true
                },
                nextTrack: {
                    id: 'nextTrack',
                    name: '下一首',
                    description: '播放下一首',
                    key: 'Ctrl+ArrowRight',
                    enabled: true
                },
                volumeUp: {
                    id: 'volumeUp',
                    name: '音量增加',
                    description: '增加音量 1%',
                    key: 'Ctrl+ArrowUp',
                    enabled: true
                },
                volumeDown: {
                    id: 'volumeDown',
                    name: '音量减少',
                    description: '减少音量 1%',
                    key: 'Ctrl+ArrowDown',
                    enabled: true
                },
                search: {
                    id: 'search',
                    name: '搜索',
                    description: '聚焦到搜索框',
                    key: 'Ctrl+F',
                    enabled: true
                },
                toggleLyrics: {
                    id: 'toggleLyrics',
                    name: '显示/隐藏歌词',
                    description: '切换歌词页面显示状态',
                    key: 'Ctrl+L',
                    enabled: true
                },
                toggleFullscreen: {
                    id: 'toggleFullscreen',
                    name: '全屏切换',
                    description: '切换歌词页面全屏状态',
                    key: 'F11',
                    enabled: true
                },
                exitLyrics: {
                    id: 'exitLyrics',
                    name: '退出歌词页面',
                    description: '关闭歌词页面或退出全屏',
                    key: 'Escape',
                    enabled: true
                },
                seekForward: {
                    id: 'seekForward',
                    name: '快进',
                    description: '快进3秒',
                    key: 'ArrowRight',
                    enabled: true
                },
                seekBackward: {
                    id: 'seekBackward',
                    name: '回退',
                    description: '回退3秒',
                    key: 'ArrowLeft',
                    enabled: true
                }
            },

            // 全局快捷键配置（媒体键 + Alt/Ctrl 组合键；不使用裸 Space 等危险键位）
            globalShortcuts: {
                mediaPlayPause: {
                    id: 'mediaPlayPause',
                    name: '播放/暂停（媒体键）',
                    description: '全局-使用键盘媒体键切换播放状态',
                    key: 'MediaPlayPause',
                    enabled: false
                },
                mediaPreviousTrack: {
                    id: 'mediaPreviousTrack',
                    name: '上一首（媒体键）',
                    description: '全局-使用键盘媒体键播放上一首',
                    key: 'MediaPreviousTrack',
                    enabled: false
                },
                mediaNextTrack: {
                    id: 'mediaNextTrack',
                    name: '下一首（媒体键）',
                    description: '全局-使用键盘媒体键播放下一首',
                    key: 'MediaNextTrack',
                    enabled: false
                },
                playPause: {
                    id: 'playPause',
                    name: '播放/暂停',
                    description: '全局-切换音乐播放状态',
                    // 原来是 Alt+Space，会顶掉 Windows 的窗口系统菜单；
                    // 加一个 Ctrl 后是安全且不冲突的组合键
                    key: 'Ctrl+Alt+Space',
                    enabled: true
                },
                previousTrack: {
                    id: 'previousTrack',
                    name: '上一首',
                    description: '全局-播放上一首',
                    key: 'Alt+Ctrl+ArrowLeft',
                    enabled: true
                },
                nextTrack: {
                    id: 'nextTrack',
                    name: '下一首',
                    description: '全局-播放下一首',
                    key: 'Alt+Ctrl+ArrowRight',
                    enabled: true
                },
                volumeUp: {
                    id: 'volumeUp',
                    name: '音量增加',
                    description: '全局-增加音量 1%',
                    key: 'Alt+Ctrl+ArrowUp',
                    enabled: true
                },
                volumeDown: {
                    id: 'volumeDown',
                    name: '音量减少',
                    description: '全局-减少音量 1%',
                    key: 'Alt+Ctrl+ArrowDown',
                    enabled: true
                },
                toggleLyrics: {
                    id: 'toggleLyrics',
                    name: '显示/隐藏歌词',
                    description: '全局-切换歌词页面显示状态',
                    key: 'Alt+Ctrl+L',
                    enabled: true
                },
                seekForward: {
                    id: 'seekForward',
                    name: '快进',
                    description: '全局-快进3秒（默认关闭：Alt+→ 是浏览器/资源管理器的「前进」，全局占用会抢走它）',
                    key: 'Alt+ArrowRight',
                    enabled: false
                },
                seekBackward: {
                    id: 'seekBackward',
                    name: '回退',
                    description: '全局-回退3秒（默认关闭：Alt+← 是浏览器/资源管理器的「后退」，全局占用会抢走它）',
                    key: 'Alt+ArrowLeft',
                    enabled: false
                }
            }
        };
    }

    loadConfig(): ShortcutConfigData {
        try {
            const saved = cacheManager.getLocalCache<Partial<ShortcutConfigData>>('musicbox-shortcuts');
            if (saved && typeof saved === 'object') {
                return this.mergeWithDefaults(saved);
            }
        } catch (error) {
            console.warn('加载快捷键配置失败:', error);
        }
        return this.getDefaultConfig();
    }

    /**
     * 将保存的配置与默认配置合并
     */
    mergeWithDefaults(savedConfig: Partial<ShortcutConfigData>): ShortcutConfigData {
        const defaultConfig = this.getDefaultConfig();

        // 老配置没有 configVersion：说明是旧版本存下来的。旧版本默认
        // enableGlobalShortcuts=false，直接沿用会让「媒体键/全局播放键」在升级后依然不生效，
        // 所以这一档按新默认（开）处理，并做一次键位净化。
        const isLegacyConfig = typeof savedConfig.configVersion !== 'number';

        // 深度合并配置
        const merged: ShortcutConfigData = {
            enableGlobalShortcuts: isLegacyConfig
                ? defaultConfig.enableGlobalShortcuts
                : (savedConfig.enableGlobalShortcuts ?? defaultConfig.enableGlobalShortcuts),
            configVersion: CONFIG_VERSION,
            localShortcuts: {...defaultConfig.localShortcuts},
            globalShortcuts: {...defaultConfig.globalShortcuts}
        };

        // 合并局内快捷键
        if (savedConfig.localShortcuts) {
            Object.keys(defaultConfig.localShortcuts).forEach((key) => {
                const savedShortcut = savedConfig.localShortcuts?.[key];
                if (savedShortcut) {
                    merged.localShortcuts[key] = {
                        ...defaultConfig.localShortcuts[key],
                        ...savedShortcut
                    };
                }
            });
        }

        // 合并全局快捷键
        if (savedConfig.globalShortcuts) {
            Object.keys(defaultConfig.globalShortcuts).forEach((key) => {
                const savedShortcut = savedConfig.globalShortcuts?.[key];
                if (savedShortcut) {
                    merged.globalShortcuts[key] = {
                        ...defaultConfig.globalShortcuts[key],
                        ...savedShortcut
                    };
                }
            });
        }

        // 键位净化：把会「抢系统功能」的老键位纠正掉，老用户也一并生效
        for (const [id, shortcut] of Object.entries(merged.globalShortcuts)) {
            const canonical = canonicalizeShortcutKey(shortcut.key);
            if (canonical === 'Alt+Space') {
                // 旧默认的全局播放键会顶掉 Windows 窗口系统菜单
                merged.globalShortcuts[id] = {...shortcut, key: 'Ctrl+Alt+Space'};
            } else if (canonical === 'Alt+ArrowLeft' || canonical === 'Alt+ArrowRight') {
                // 浏览器/资源管理器的后退/前进，不做全局占用
                merged.globalShortcuts[id] = {...shortcut, enabled: false};
            }
        }

        return merged;
    }

    /**
     * 保存配置到本地存储
     */
    saveConfig(): boolean {
        try {
            cacheManager.setLocalCache('musicbox-shortcuts', this.config);
            return true;
        } catch (error) {
            console.error('保存快捷键配置失败:', error);
            return false;
        }
    }

    /**
     * 获取当前配置
     */
    getConfig(): ShortcutConfigData {
        return this.config;
    }

    reloadConfig(): ShortcutConfigData {
        this.config = this.loadConfig();
        return this.config;
    }

    async initializeGlobalShortcuts(): Promise<void> {
        try {
            await globalShortcutsGateway.setEnabled(this.config.enableGlobalShortcuts);

            if (this.config.enableGlobalShortcuts) {
                const globalShortcuts = this.getEnabledGlobalShortcuts();
                await globalShortcutsGateway.register(globalShortcuts);
            }

            globalShortcutsGateway.onTriggered((_, shortcutId) => {
                if (typeof shortcutId === 'string') {
                    this.handleGlobalShortcutTriggered(shortcutId);
                }
            });
        } catch (error) {
            console.error('初始化全局快捷键失败:', error);
        }
    }

    /**
     * 处理全局快捷键触发
     */
    handleGlobalShortcutTriggered(shortcutId: string): void {
        // 触发自定义事件，让应用处理快捷键操作
        const event = new CustomEvent('globalShortcutTriggered', {
            detail: {shortcutId}
        });
        window.dispatchEvent(event);
    }

    /**
     * 更新快捷键配置
     */
    async updateShortcut(type: ShortcutType, id: string, key: string): Promise<boolean> {
        if (type === 'local' && this.config.localShortcuts[id]) {
            this.config.localShortcuts[id].key = key;
        } else if (type === 'global' && this.config.globalShortcuts[id]) {
            this.config.globalShortcuts[id].key = key;

            if (this.config.enableGlobalShortcuts && globalShortcutsGateway.isAvailable()) {
                try {
                    const globalShortcuts = this.getEnabledGlobalShortcuts();
                    await globalShortcutsGateway.register(globalShortcuts);
                } catch (error) {
                    console.error('更新全局快捷键失败:', error);
                }
            }
        }
        return this.saveConfig();
    }

    /**
     * 启用/禁用全局快捷键
     */
    async setGlobalShortcutsEnabled(enabled: boolean): Promise<boolean> {
        this.config.enableGlobalShortcuts = enabled;

        // 通知主进程更新全局快捷键状态
        try {
            await globalShortcutsGateway.setEnabled(enabled);

            if (enabled) {
                // 如果启用，注册当前的全局快捷键
                const globalShortcuts = this.getEnabledGlobalShortcuts();
                await globalShortcutsGateway.register(globalShortcuts);
            } else {
                // 如果禁用，取消注册所有全局快捷键
                await globalShortcutsGateway.unregister();
            }

        } catch (error) {
            console.error('设置全局快捷键状态失败:', error);
        }

        return this.saveConfig();
    }

    /**
     * 启用/禁用特定快捷键
     */
    setShortcutEnabled(type: ShortcutType, id: string, enabled: boolean): boolean {
        if (type === 'local' && this.config.localShortcuts[id]) {
            this.config.localShortcuts[id].enabled = enabled;
        } else if (type === 'global' && this.config.globalShortcuts[id]) {
            this.config.globalShortcuts[id].enabled = enabled;
        }
        return this.saveConfig();
    }

    /**
     * 重置为默认配置
     */
    resetToDefaults(): boolean {
        this.config = this.getDefaultConfig();
        return this.saveConfig();
    }

    /**
     * 检查快捷键冲突
     */
    checkConflicts(_type: ShortcutType, id: string, newKey: string): ShortcutConflict[] {
        const conflicts: ShortcutConflict[] = [];
        const normalizedNewKey = canonicalizeShortcutKey(newKey);

        // 检查局内快捷键冲突
        Object.entries(this.config.localShortcuts).forEach(([key, shortcut]) => {
            if (key !== id && canonicalizeShortcutKey(shortcut.key) === normalizedNewKey && shortcut.enabled) {
                conflicts.push({
                    type: 'local',
                    id: key,
                    name: shortcut.name,
                    key: shortcut.key
                });
            }
        });

        // 检查全局快捷键冲突
        Object.entries(this.config.globalShortcuts).forEach(([key, shortcut]) => {
            if (key !== id && canonicalizeShortcutKey(shortcut.key) === normalizedNewKey && shortcut.enabled) {
                conflicts.push({
                    type: 'global',
                    id: key,
                    name: shortcut.name,
                    key: shortcut.key
                });
            }
        });

        return conflicts;
    }

    /**
     * 获取所有启用的局内快捷键
     */
    getEnabledLocalShortcuts(): ShortcutMap {
        const enabled: ShortcutMap = {};
        Object.entries(this.config.localShortcuts).forEach(([id, shortcut]) => {
            if (shortcut.enabled) {
                enabled[id] = shortcut;
            }
        });
        return enabled;
    }

    /**
     * 获取所有启用的全局快捷键
     */
    getEnabledGlobalShortcuts(): ShortcutMap {
        if (!this.config.enableGlobalShortcuts) {
            return {};
        }

        const enabled: ShortcutMap = {};
        Object.entries(this.config.globalShortcuts).forEach(([id, shortcut]) => {
            if (shortcut.enabled) {
                enabled[id] = shortcut;
            }
        });
        return enabled;
    }

    /**
     * 初始化快捷键配置折叠功能
     */
    initializeCollapsibleShortcuts(): void {
        const header = document.getElementById('shortcuts-header');
        const container = document.getElementById('shortcuts-container');
        const summary = document.getElementById('shortcuts-summary');
        if (!header || !container || !summary) {
            console.warn('🎹 快捷键折叠元素未找到:', {
                header: !!header,
                container: !!container,
                summary: !!summary
            });
            return;
        }

        // 加载折叠状态
        this.loadCollapseState();

        // 更新快捷键摘要
        this.updateShortcutsSummary();

        // 设置初始状态
        if (this.isCollapsed) {
            container.classList.remove('expanded');
            header.classList.remove('expanded');
        } else {
            container.classList.add('expanded');
            header.classList.add('expanded');
        }

        // 移除之前的事件监听器（如果存在）
        const newHeader = header.cloneNode(true) as HTMLElement;
        header.parentNode?.replaceChild(newHeader, header);

        // 绑定点击事件
        newHeader.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.toggleShortcutsCollapse();
        });

        // 强制应用备用样式
        this.forceApplyCollapseStyles();

        // 延迟验证并应用备用方案
        setTimeout(() => {
            const container = document.getElementById('shortcuts-container');
            if (container) {
                const computedStyle = window.getComputedStyle(container);

                // 如果样式不正确，使用内联样式
                if (this.isCollapsed && computedStyle.maxHeight !== '0px') {
                    console.warn('🎹 检测到样式问题，使用内联样式强制折叠');
                    this.forceToggleWithInlineStyles(true);
                } else if (!this.isCollapsed && computedStyle.maxHeight === '0px') {
                    console.warn('🎹 检测到样式问题，使用内联样式强制展开');
                    this.forceToggleWithInlineStyles(false);
                }
            }
        }, 300);
    }

    /**
     * 切换快捷键配置的折叠状态
     */
    toggleShortcutsCollapse(): void {
        const header = document.getElementById('shortcuts-header');
        const container = document.getElementById('shortcuts-container');
        if (!header || !container) {
            console.warn('🎹 折叠切换失败：元素未找到');
            return;
        }

        this.isCollapsed = !this.isCollapsed;

        // 获取当前计算样式
        const beforeStyle = window.getComputedStyle(container);
        console.log('🎹 切换前计算样式:', {
            maxHeight: beforeStyle.maxHeight,
            opacity: beforeStyle.opacity,
            overflow: beforeStyle.overflow,
            transition: beforeStyle.transition
        });

        // 强制重绘以确保动画正常
        container.style.transition = 'none';
        container.offsetHeight; // 触发重绘
        container.style.transition = '';

        if (this.isCollapsed) {
            // 折叠
            container.classList.remove('expanded');
            header.classList.remove('expanded');

            // 如果CSS类切换不生效，使用内联样式
            setTimeout(() => {
                const afterStyle = window.getComputedStyle(container);
                console.log('🎹 折叠后计算样式:', {
                    maxHeight: afterStyle.maxHeight,
                    opacity: afterStyle.opacity
                });

                if (afterStyle.maxHeight !== '0px') {
                    console.warn('🎹 CSS类切换可能无效，使用内联样式');
                    container.style.maxHeight = '0px';
                    container.style.opacity = '0';
                    container.style.overflow = 'hidden';
                }
            }, 50);
        } else {
            // 展开
            container.classList.add('expanded');
            header.classList.add('expanded');

            // 如果CSS类切换不生效，使用内联样式
            setTimeout(() => {
                const afterStyle = window.getComputedStyle(container);
                console.log('🎹 展开后计算样式:', {
                    maxHeight: afterStyle.maxHeight,
                    opacity: afterStyle.opacity
                });

                if (afterStyle.maxHeight === '0px') {
                    console.warn('🎹 CSS类切换可能无效，使用内联样式');
                    container.style.maxHeight = '3000px';
                    container.style.opacity = '1';
                    container.style.overflow = 'hidden';
                }
            }, 50);
        }
        // 保存折叠状态
        this.saveCollapseState();
    }

    /**
     * 更新快捷键摘要信息
     */
    updateShortcutsSummary(): void {
        const summary = document.getElementById('shortcuts-summary');
        if (!summary) return;

        const localCount = Object.values(this.config.localShortcuts).filter(s => s.enabled).length;
        const globalCount = this.config.enableGlobalShortcuts ?
            Object.values(this.config.globalShortcuts).filter(s => s.enabled).length : 0;
        const totalCount = localCount + globalCount;

        let summaryText = `已配置 ${totalCount} 个快捷键`;
        if (globalCount > 0) {
            summaryText += ` (${localCount} 个应用内，${globalCount} 个全局)`;
        }

        summary.textContent = summaryText;
    }

    /**
     * 保存折叠状态
     */
    saveCollapseState(): void {
        cacheManager.setLocalCache('shortcuts-collapsed', this.isCollapsed);
    }

    /**
     * 加载折叠状态
     */
    loadCollapseState(): void {
        const saved = cacheManager.getLocalCache<boolean>('shortcuts-collapsed');
        if (typeof saved === 'boolean') {
            this.isCollapsed = saved;
        }
    }

    /**
     * 刷新快捷键摘要
     */
    refreshSummary(): void {
        this.updateShortcutsSummary();
    }

    /**
     * 强制应用折叠样式
     */
    forceApplyCollapseStyles(): void {
        // 注入内联样式确保折叠功能工作
        const styleId = 'shortcuts-collapse-fallback-styles';
        let existingStyle = document.getElementById(styleId);

        if (existingStyle) {
            existingStyle.remove();
        }

        const style = document.createElement('style');
        style.id = styleId;
        style.textContent = `
            /* 快捷键折叠功能备用样式 */
            .collapsible-item .collapsible-header {
                cursor: pointer !important;
                transition: all 0.2s ease !important;
                border-radius: 8px !important;
                padding: 12px !important;
                margin: -12px !important;
                user-select: none !important;
            }

            .collapsible-item .collapsible-header:hover {
                background: rgba(51, 94, 234, 0.1) !important;
            }

            .collapsible-item .collapsible-header .collapse-icon {
                transition: transform 0.3s ease !important;
            }

            .collapsible-item .collapsible-header.expanded .collapse-icon {
                transform: rotate(180deg) !important;
            }

            .collapsible-item .collapsible-content {
                max-height: 0 !important;
                overflow: hidden !important;
                transition: max-height 0.4s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.3s ease !important;
                opacity: 0 !important;
                margin-top: 16px !important;
            }

            .collapsible-item .collapsible-content.expanded {
                max-height: 3000px !important;
                opacity: 1 !important;
            }

            #shortcuts-container.collapsible-content {
                background: var(--color-surface, #ffffff) !important;
                border: 1px solid var(--color-border, #e5e5e7) !important;
                border-radius: 12px !important;
                padding: 20px !important;
                box-sizing: border-box !important;
            }

            #shortcuts-container.collapsible-content:not(.expanded) {
                padding: 0 !important;
                border: none !important;
                background: transparent !important;
            }
        `;

        document.head.appendChild(style);
    }

    /**
     * 使用内联样式强制折叠/展开
     */
    forceToggleWithInlineStyles(collapse: boolean): void {
        const container = document.getElementById('shortcuts-container');
        const header = document.getElementById('shortcuts-header');
        if (!container || !header) return;

        if (collapse) {
            // 强制折叠
            container.style.cssText = `
                max-height: 0px !important;
                opacity: 0 !important;
                overflow: hidden !important;
                transition: max-height 0.4s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.3s ease !important;
                margin-top: 16px !important;
                padding: 0 !important;
                border: none !important;
                background: transparent !important;
            `;
            header.classList.remove('expanded');
        } else {
            // 强制展开
            container.style.cssText = `
                max-height: 3000px !important;
                opacity: 1 !important;
                overflow: hidden !important;
                transition: max-height 0.4s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.3s ease !important;
                margin-top: 16px !important;
                background: var(--color-surface, #ffffff) !important;
                border: 1px solid var(--color-border, #e5e5e7) !important;
                border-radius: 12px !important;
                padding: 20px !important;
                box-sizing: border-box !important;
            `;
            header.classList.add('expanded');
        }
    }
}

const shortcutConfig = new ShortcutConfig();
export {shortcutConfig, canonicalizeShortcutKey, MEDIA_KEY_TO_ACTION_ID};
