/**
 * 设置组件
 */

import {showToast, theme} from '@utils/index.js';
import type {ThemeMode} from '@utils/index.js';
import {
    agentApiSettingsController,
    type AgentApiSettingsElements
} from "@/features/settings/service";
import {appInfoSettingsService} from "@/features/settings/service";
import {
    audioEngineSettingsController,
    type AudioEngineSettingsElements
} from "@/features/settings/service";
import {displayModeSettingsController} from "@/features/settings/service";
import {
    displayModeSettingsRenderer,
    type DesktopLyricsSettingsElements,
    type MiniModeSettingsElements
} from "@/features/settings/service";
import {
    generalSettingsController,
    type GeneralSettingsElements
} from "@/features/settings/service";
import {hardwareAccelerationSettingsController} from "@/features/settings/service";
import {musicFolderListRenderer} from "@/features/settings/service";
import {musicFolderSettingsController} from "@/features/settings/service";
import {musicFolderSettingsService} from "@/features/settings/service";
import {shortcutSettingsService} from "@/features/settings/service";
import {fontSettingsService} from "@/features/settings/service";
import {gpuAccelerationService, type GpuAccelStatus} from "@/features/settings/service/GpuAccelerationService";
import {appModalService} from "@/features/appShell/service";
import {ManagedSettingsListenerScope} from "@/features/settings/service";
import {settingsPanelVisibilityService} from "@/features/settings/service";
import {settingsPageVisibilityService} from "@/features/settings/service";
import {settingsSectionNavigationService} from "@/features/settings/service";
import {settingsStore, type SettingValue} from "@/features/settings/service";
import {
    settingsToolsController,
    type SettingsToolsElements
} from "@/features/settings/service";
import {
    shortcutSettingsController,
    type ShortcutSettingsElements
} from "@/features/settings/service";
import {
    traySettingsController,
    type TraySettingsElements
} from "@/features/settings/service";
import {Component} from "@ui/base/Component";
import {debugLogService} from "@/features/settings/service/DebugLogService";
import type {MusicBoxSettings} from "@api/types/settings";
import type {Track} from "@api/types/library";
import {libraryDataService} from "@/features/library/service/LibraryDataService";
import {requestAutoAnalysisAfterLibraryChange} from "@/features/radio/autoAnalysis";

const getInputTarget = (event: Event): HTMLInputElement => event.target as HTMLInputElement;
const getSelectTarget = (event: Event): HTMLSelectElement => event.target as HTMLSelectElement;

/** 分区键 → 页头右侧的小号大写 Latin 标签（desktop-lyrics → DESKTOP LYRICS） */
const toSectionCode = (sectionName: string): string => sectionName.replace(/-/g, ' ').toUpperCase();

class Settings extends Component {
    [key: string]: any;

    declare element: HTMLElement;
    isVisible: boolean;
    settings: MusicBoxSettings;
    currentSection: string = 'appearance';
    page!: HTMLElement;
    private readonly settingsListenerScope = new ManagedSettingsListenerScope();
    private settingsEventsBound = false;
    private pageHeaderTitle: HTMLElement | null = null;
    private pageHeaderCode: HTMLElement | null = null;
    /** GPU 加速（CUDA）一行：状态文本 / 安装按钮 / 安装期轮询定时器 */
    private gpuAccelStatus: HTMLElement | null = null;
    private gpuAccelButton: HTMLButtonElement | null = null;
    private gpuAccelPollTimer: ReturnType<typeof setInterval> | null = null;
    /** 界面字体输入框（留空 = 跟随系统） */
    private fontFamilyInput: HTMLInputElement | null = null;
    /** 最近一次渲染的状态：按钮点下去时要据此判断是「安装」还是「取消」 */
    private gpuAccelState: GpuAccelStatus | null = null;
    /** 取消请求在途：防连点（重复点取消本身是幂等的，这里只是少发一次 IPC） */
    private gpuAccelCancelPending = false;

    /** 顶部栏或其它入口触发主题变更时，同步设置页下拉框 */
    private readonly handleThemeChange = (): void => {
        this.syncThemeModeSelect();
    };

    constructor(element: HTMLElement | null) {
        super(element);
        if (!this.element) {
            throw new Error('Settings element not found');
        }

        this.element = this.element as HTMLElement;
        this.isVisible = false;
        this.settings = this.loadSettings();

        // 启动即应用界面字体：留空时回落到 _tokens.scss 的系统字体栈
        fontSettingsService.apply(this.settings.uiFontFamily as string | undefined);

        this.setupElements();
        this.initializePageHeader();
        this.setupEventListeners();
        this.initializeSettings();
        this.initializeSectionDisplay();
        this.updateVersionInfo();
        theme.on('change', this.handleThemeChange);
    }

    async show(): Promise<void> {
        this.isVisible = true;
        this.syncThemeModeSelect();
        this.syncPageHeader(this.currentSection);
        settingsPageVisibilityService.show(this.page);
        // 首次进入设置页时，先让页面完成首帧渲染，再把非关键刷新（曲库目录、GPU 状态、
        // 缓存统计）延后到空闲时段执行，避免打开设置页卡顿。
        const scheduleIdle = (task: () => void): void => {
            const idle = (window as unknown as {requestIdleCallback?: (cb: () => void, opts?: {timeout: number}) => number}).requestIdleCallback;
            if (typeof idle === 'function') {
                idle(task, {timeout: 600});
            } else {
                setTimeout(task, 0);
            }
        };
        // 曲库目录的真相在主进程（music-folders-settings.json），主页扫描、插件、
        // 自动扫描调度都可能改它。本组件的列表只在构造时渲染过一次，故每次进入都重拉。
        scheduleIdle(() => { void this.refreshMusicFolders(); });
        scheduleIdle(() => { void this.refreshGpuAcceleration(); });
        scheduleIdle(() => { void agentApiSettingsController.refresh(); });
        // 缓存统计只是展示信息，不阻塞设置页打开：进页面先渲染，统计回来再填。
        scheduleIdle(() => {
            void settingsToolsController.showCacheStatistics(this.getSettingsToolsElements(), {silent: true});
        });
    }

    hide(): void {
        this.isVisible = false;
        // 关掉设置页时收尾：录制中的快捷键要结束（否则捕获阶段的监听会吞掉全应用按键），
        // GPU 安装轮询也要停（否则每 1.5s 一次空转 IPC）
        shortcutSettingsService.stopRecording();
        this.stopGpuAccelPolling();
        settingsPageVisibilityService.hide(this.page, () => this.isVisible);
    }

    destroy(): void {
        // 重置状态
        this.isVisible = false;
        this.settings = {};
        // 组件销毁时别把安装轮询定时器留在后台
        this.stopGpuAccelPolling();
        this.gpuAccelState = null;
        theme.off('change', this.handleThemeChange);
        this.settingsListenerScope.dispose();
        this.settingsEventsBound = false;
        displayModeSettingsController.dispose();
        super.destroy();
    }

    setupElements(): void {
        this.page = this.element as HTMLElement;

        // 关闭按钮
        this.closeBtn = this.element.querySelector('#settings-close-btn');

        // 侧边栏导航元素
        this.navButtons = this.element.querySelectorAll('.settings-nav-btn');
        this.currentSection = 'appearance'; // 默认显示外观设置

        // 设置控件元素
        this.languageSelect = this.element.querySelector('#language-select');
        this.autoplayToggle = this.element.querySelector('#autoplay-toggle');
        this.rememberPositionToggle = this.element.querySelector('#remember-position-toggle');
        this.desktopLyricsToggle = this.element.querySelector('#desktop-lyrics-toggle');
        this.statisticsToggle = this.element.querySelector('#statistics-toggle');
        this.recentPlayToggle = this.element.querySelector('#recent-play-toggle');
        this.artistsPageToggle = this.element.querySelector('#artists-page-toggle');
        this.albumsPageToggle = this.element.querySelector('#albums-page-toggle');
        this.showTrackCoversToggle = this.element.querySelector('#show-track-covers-toggle');
        this.gaplessPlaybackToggle = this.element.querySelector('#gapless-playback-toggle');
        this.exclusiveModeToggle = this.element.querySelector('#exclusive-mode-toggle');
        this.exclusiveModeItem = this.element.querySelector('#exclusive-mode-item');
        this.wasapiShareModeSelect = this.element.querySelector('#wasapi-share-mode-select');
        this.wasapiShareModeItem = this.element.querySelector('#wasapi-share-mode-item');

        // 系统托盘相关元素
        this.systemTrayToggle = this.element.querySelector('#system-tray-toggle');
        this.trayCloseBehaviorSelect = this.element.querySelector('#tray-close-behavior-select');
        this.trayStartMinimizedToggle = this.element.querySelector('#tray-start-minimized-toggle');
        this.trayCloseBehaviorItem = this.element.querySelector('#tray-close-behavior-item');
        this.trayStartMinimizedItem = this.element.querySelector('#tray-start-minimized-item');
        this.autoScanToggle = this.element.querySelector('#auto-scan-toggle');
        this.autoAnalyzeToggle = this.element.querySelector('#auto-analyze-toggle');
        this.selectFolderBtn = this.element.querySelector('#select-folder-btn');
        this.musicFoldersContainer = this.element.querySelector('#music-folders-container');
        this.musicFoldersList = this.element.querySelector('#music-folders-list');
        this.scanFrequencyContainer = this.element.querySelector('#scan-frequency-container');
        this.scanFrequencySelect = this.element.querySelector('#scan-frequency-select');
        this.gpuAccelStatus = this.element.querySelector('#gpu-accel-status');
        this.gpuAccelButton = this.element.querySelector('#gpu-accel-btn');
        this.fontFamilyInput = this.element.querySelector('#ui-font-family-input');
        this.selectLyricsFolderBtn = this.element.querySelector('#select-lyrics-folder-btn');
        this.lyricsFolderPath = this.element.querySelector('#lyrics-folder-path');
        this.selectCoverCacheFolderBtn = this.element.querySelector('#select-cover-cache-folder-btn');
        this.coverCacheFolderPath = this.element.querySelector('#cover-cache-folder-path');
        this.checkUpdatesBtn = this.element.querySelector('#check-updates-btn');
        this.goToRepositoryBtn = this.element.querySelector('#MADE-BY');
        this.openThirdPartyNoticesBtn = this.element.querySelector('#open-third-party-notices-btn');

        // 缓存管理元素
        this.viewCacheStatsBtn = this.element.querySelector('#view-cache-stats-btn');
        this.validateCacheBtn = this.element.querySelector('#validate-cache-btn');
        this.clearCacheBtn = this.element.querySelector('#clear-cache-btn');
        this.clearIgnoreListBtn = this.element.querySelector('#clear-ignore-list-btn');
        this.cacheStatsDescription = this.element.querySelector('#cache-stats-description');

        // 内嵌歌词测试元素
        this.testEmbeddedLyricsBtn = this.element.querySelector('#test-embedded-lyrics-btn');

        // 快捷键配置元素
        this.globalShortcutsToggle = this.element.querySelector('#global-shortcuts-toggle');
        this.shortcutsContainer = this.element.querySelector('#shortcuts-container');
        this.localShortcutsList = this.element.querySelector('#local-shortcuts-list');
        this.globalShortcutsList = this.element.querySelector('#global-shortcuts-list');
        this.globalShortcutsGroup = this.element.querySelector('#global-shortcuts-group');
        this.resetShortcutsBtn = this.element.querySelector('#reset-shortcuts-btn');

        // 网络磁盘配置元素
        this.networkDriveToggle = this.element.querySelector('#network-drive-toggle');
        this.networkDriveConfig = this.element.querySelector('#network-drive-config');
        this.addNetworkDriveBtn = this.element.querySelector('#add-network-drive-btn');

        // 硬件加速配置元素
        this.hardwareAccelerationToggle = this.element.querySelector('#hardware-acceleration-toggle');

        // 打开应用数据文件夹按钮
        this.openSoftDirBtn = this.element.querySelector('#open-soft-dir');

        // 调试日志开关与打开日志目录
        this.debugLogToggle = this.element.querySelector('#debug-log-toggle');
        this.openDebugLogDirBtn = this.element.querySelector('#open-debug-log-dir');

        // Agent / MCP 接口设置元素
        this.agentApiToggle = this.element.querySelector('#agent-api-toggle');
        this.agentApiPortInput = this.element.querySelector('#agent-api-port-input');
        this.agentApiStatus = this.element.querySelector('#agent-api-status');
        this.agentApiTokenInput = this.element.querySelector('#agent-api-token');
        this.agentApiCopyTokenBtn = this.element.querySelector('#agent-api-copy-token');
        this.agentApiRotateTokenBtn = this.element.querySelector('#agent-api-rotate-token');
        this.agentApiAdminTokenInput = this.element.querySelector('#agent-api-admin-token');
        this.agentApiCopyAdminTokenBtn = this.element.querySelector('#agent-api-copy-admin-token');
        this.agentApiRotateAdminTokenBtn = this.element.querySelector('#agent-api-rotate-admin-token');
        this.agentApiCopyMcpBtn = this.element.querySelector('#agent-api-copy-mcp');
        this.agentApiCopyRestBtn = this.element.querySelector('#agent-api-copy-rest');
        this.agentApiCopyConfigBtn = this.element.querySelector('#agent-api-copy-config');
        this.agentApiCopyDshBtn = this.element.querySelector('#agent-api-copy-dsh');
        this.agentApiCopyDshAdminBtn = this.element.querySelector('#agent-api-copy-dsh-admin');
        this.agentApiRotateGraceSelect = this.element.querySelector('#agent-api-rotate-grace');
        this.agentApiGraceStatus = this.element.querySelector('#agent-api-grace-status');
        this.agentApiAuditRefreshBtn = this.element.querySelector('#agent-api-audit-refresh');
        this.agentApiAuditList = this.element.querySelector('#agent-api-audit-list');
        this.agentApiAuditPath = this.element.querySelector('#agent-api-audit-path');

        // 开发者工具按钮
        this.developerToolsBtn = this.element.querySelector('#developer-tools');

        // 歌词高亮透明度设置
        this.lyricsHighlightOpacitySlider = this.element.querySelector('#lyrics-highlight-opacity-slider');
        this.lyricsHighlightOpacityValue = this.element.querySelector('#lyrics-highlight-opacity-value');

        // 歌词高亮颜色设置
        this.lyricsHighlightColor = this.element.querySelector('#lyrics-highlight-color');
        this.lyricsHighlightColorValue = this.element.querySelector('#lyrics-highlight-color-value');

        // 桌面歌词设置元素
        this.dlDisplayModeSelect = this.element.querySelector('#dl-display-mode-select');
        this.dlLayoutModeSelect = this.element.querySelector('#dl-layout-mode-select');
        this.dlThemeColor = this.element.querySelector('#dl-theme-color');
        this.dlThemeColorValue = this.element.querySelector('#dl-theme-color-value');
        this.dlFontColor = this.element.querySelector('#dl-font-color');
        this.dlFontColorValue = this.element.querySelector('#dl-font-color-value');
        this.dlOpacitySlider = this.element.querySelector('#dl-opacity-slider');
        this.dlOpacityValue = this.element.querySelector('#dl-opacity-value');
        this.dlFontSizeSlider = this.element.querySelector('#dl-font-size-slider');
        this.dlFontSizeValue = this.element.querySelector('#dl-font-size-value');

        // 迷你模式设置元素
        this.miniModeFontColor = this.element.querySelector('#mini-mode-font-color');
        this.miniModeFontColorValue = this.element.querySelector('#mini-mode-font-color-value');
        this.miniModeHighlightColor = this.element.querySelector('#mini-mode-highlight-color');
        this.miniModeHighlightColorValue = this.element.querySelector('#mini-mode-highlight-color-value');
        this.miniModeFontSizeSlider = this.element.querySelector('#mini-mode-font-size-slider');
        this.miniModeFontSizeValue = this.element.querySelector('#mini-mode-font-size-value');

        // 插件管理元素
        this.openPluginManagerBtn = this.element.querySelector('#open-plugin-manager-btn');

        // 主题模式控件（外观分区内动态注入）
        this.initializeThemeModeSetting();
    }

    /**
     * 在「外观与显示」分区注入「主题」三态选择控件。
     * 复用设置页现有的 settings-item / settings-select 结构，不新增样式。
     */
    initializeThemeModeSetting(): void {
        const appearanceSection = this.element.querySelector<HTMLElement>('.settings-section[data-section="appearance"]');
        if (!appearanceSection || appearanceSection.querySelector('#theme-mode-select')) {
            return;
        }

        const item = document.createElement('div');
        item.className = 'settings-item';
        item.id = 'theme-mode-item';
        item.innerHTML = `
            <div class="item-info">
                <label class="item-label" for="theme-mode-select">主题</label>

            </div>
            <div class="item-control">
                <select class="settings-select" id="theme-mode-select">
                    <option value="system">跟随系统</option>
                    <option value="light">浅色</option>
                    <option value="dark">深色</option>
                </select>
            </div>
        `;

        const sectionTitle = appearanceSection.querySelector('.section-title');
        if (sectionTitle) {
            sectionTitle.after(item);
        } else {
            appearanceSection.prepend(item);
        }

        this.themeModeSelect = item.querySelector('#theme-mode-select');
        this.syncThemeModeSelect();
    }

    /** 让设置页下拉框反映当前 theme.mode */
    syncThemeModeSelect(): void {
        if (!this.themeModeSelect) {
            return;
        }
        this.themeModeSelect.value = theme.mode;
    }

    /**
     * 注入统一页头：左侧 20px 中文标题，右侧小号大写 Latin 分组标签。
     * 结构与全局 `.page-header` 一致，分区内部不再重复中文标题。
     */
    initializePageHeader(): void {
        const container = this.element.querySelector<HTMLElement>('.settings-sections-container');
        if (!container) {
            return;
        }

        let header = container.querySelector<HTMLElement>('.settings-page-header');
        if (!header) {
            header = document.createElement('div');
            header.className = 'page-header settings-page-header';
            header.innerHTML = `
                <h1 class="page-title"></h1>
                <span class="settings-page-code"></span>
            `;
            container.prepend(header);
        }

        this.pageHeaderTitle = header.querySelector('.page-title');
        this.pageHeaderCode = header.querySelector('.settings-page-code');
        this.syncPageHeader(this.currentSection);
    }

    /** 同步页头标题与右侧分组标签（分区切换、页面显示时调用） */
    syncPageHeader(sectionName: string): void {
        const section = this.element.querySelector<HTMLElement>(`.settings-section[data-section="${sectionName}"]`);
        if (!section || !this.pageHeaderTitle) {
            return;
        }

        this.pageHeaderTitle.textContent = this.getSectionLabel(sectionName, section);

        if (!this.pageHeaderCode) {
            return;
        }

        const sections = Array.from(this.element.querySelectorAll<HTMLElement>('.settings-section'));
        const position = String(sections.indexOf(section) + 1).padStart(2, '0');
        this.pageHeaderCode.textContent = `${position} / ${toSectionCode(sectionName)}`;
    }

    /** 分区中文名：优先取侧边导航文案，其次取分区标题 */
    private getSectionLabel(sectionName: string, section: HTMLElement): string {
        const navText = this.element.querySelector<HTMLElement>(`.settings-nav-btn[data-section="${sectionName}"] .nav-text`);
        const sectionTitle = section.querySelector<HTMLElement>('.section-title');
        return navText?.textContent?.trim() || sectionTitle?.textContent?.trim() || '设置';
    }

    setupEventListeners(): void {
        if (this.settingsEventsBound) {
            return;
        }

        generalSettingsController.initialize(this.getGeneralSettingsElements(), {
            hide: () => this.hide(),
            switchToSection: (sectionName) => this.switchToSection(sectionName),
            updateSetting: (key, value) => this.updateSetting(key, value),
            emit: (eventName, ...args) => this.emit(eventName, ...args)
        }, this.settingsListenerScope);

        audioEngineSettingsController.initialize(this.getAudioEngineSettingsElements(), {
            updateSetting: (key, value) => this.updateSetting(key, value)
        }, this.settingsListenerScope);

        // 分区导航点击后同步页头（下载源等动态注入的导航自带切换逻辑）
        this.addEventListenerManaged(this.element, 'click', (e: Event) => {
            const navButton = (e.target as Element | null)?.closest?.('.settings-nav-btn') as HTMLElement | null;
            const sectionName = navButton?.dataset.section;
            if (sectionName) {
                this.currentSection = sectionName;
                this.syncPageHeader(sectionName);
            }
        });

        this.addEventListenerManaged(this.autoScanToggle, 'change', async (e: Event) => {
            await this.handleAutoScanToggle(getInputTarget(e).checked);
        });

        // 添加新歌后自动分析：纯渲染端设置，触发逻辑在 features/radio/autoAnalysis.ts
        if (this.autoAnalyzeToggle) {
            this.addEventListenerManaged(this.autoAnalyzeToggle, 'change', (e: Event) => {
                this.updateSetting('autoAnalyzeNewTracks', getInputTarget(e).checked);
            });
        }

        // 按钮事件
        this.addEventListenerManaged(this.selectFolderBtn, 'click', async () => {
            await this.handleAddMusicFolder();
        });

        // 扫描频率更改
        this.addEventListenerManaged(this.scanFrequencySelect, 'change', async (e: Event) => {
            await this.handleScanFrequencyChange(getSelectTarget(e).value);
        });

        this.addEventListenerManaged(this.musicFoldersList, 'click', async (e: Event) => {
            const folderPath = musicFolderListRenderer.resolveRemoveFolder(e.target);
            if (folderPath) {
                await this.handleRemoveMusicFolder(folderPath);
            }
        });

        // 界面字体：留空跟随系统；只写字体族名，不打包字体文件（商业字体引用系统已装的不构成再分发）
        if (this.fontFamilyInput) {
            this.fontFamilyInput.value = String(this.settings.uiFontFamily ?? '');
            this.addEventListenerManaged(this.fontFamilyInput, 'change', async () => {
                const value = this.fontFamilyInput?.value.trim() ?? '';
                fontSettingsService.apply(value);
                this.updateSetting('uiFontFamily', value);
                showToast(value ? `已切换界面字体：${value}` : '已恢复系统字体', 'success', 2200);
            });
        }

        // GPU 加速：点按钮 → 主进程后台下载安装 CUDA 版 torch，这里只轮询状态；
        // 安装中同一个按钮变成「取消」，走 analysis:cancelCuda
        if (this.gpuAccelButton) {
            this.addEventListenerManaged(this.gpuAccelButton, 'click', async () => {
                // 安装中（含取消后的回滚）一律走取消：回滚那一段主进程会拒绝再次取消，不会误杀回滚 pip
                if (this.gpuAccelState?.installing) {
                    await this.handleCancelGpu();
                } else {
                    await this.handleInstallGpu();
                }
            });
        }

        traySettingsController.initialize(this.getTraySettingsElements(), {
            updateSetting: (key, value) => this.updateSetting(key, value)
        }, this.settingsListenerScope);

        settingsToolsController.initialize(this.getSettingsToolsElements(), {
            updateSetting: (key, value) => this.updateSetting(key, value),
            emit: (eventName, ...args) => this.emit(eventName, ...args)
        }, this.settingsListenerScope);

        // 前往仓库按钮事件
        this.addEventListenerManaged(this.goToRepositoryBtn, 'click', async () => {
            await this.openRepository();
        });

        // 查看开源许可按钮事件
        this.addEventListenerManaged(this.openThirdPartyNoticesBtn, 'click', async () => {
            await this.openThirdPartyNotices();
        });

        this.addEventListenerManaged(this.clearIgnoreListBtn, 'click', async () => {
            await this.handleClearIgnoreList();
        });

        // 快捷键配置事件监听器
        shortcutSettingsController.initialize(
            this.getShortcutSettingsElements(),
            () => this.emit('shortcutsUpdated'),
            this.settingsListenerScope
        );

        // 硬件加速功能开关
        this.addEventListenerManaged(this.hardwareAccelerationToggle, 'change', async (e: Event) => {
            const result = await hardwareAccelerationSettingsController.handleChange(getInputTarget(e).checked);
            this.hardwareAccelerationToggle.checked = result.checked;
        });

        // 打开应用数据文件夹按钮
        if (this.openSoftDirBtn) {
            this.addEventListenerManaged(this.openSoftDirBtn, 'click', async () => {
                await hardwareAccelerationSettingsController.openUserDataFolder();
            });
        }

        // 调试日志开关（默认关闭，开启即时生效）
        if (this.debugLogToggle) {
            this.addEventListenerManaged(this.debugLogToggle, 'change', (e: Event) => {
                const enabled = getInputTarget(e).checked;
                this.updateSetting('debugLogEnabled', enabled);
                void debugLogService.setEnabled(enabled);
                showToast(enabled ? '调试日志已开启' : '调试日志已关闭', 'info', 2200);
            });
        }

        // Agent / MCP 接口设置（开关、端口、令牌与复制）
        agentApiSettingsController.initialize(this.getAgentApiSettingsElements(), this.settingsListenerScope);

        // 打开调试日志目录
        if (this.openDebugLogDirBtn) {
            this.addEventListenerManaged(this.openDebugLogDirBtn, 'click', async () => {
                const dir = await debugLogService.getLogDir();
                if (dir) await window.electronAPI.openPath(dir);
            });
        }

        // 开发者工具按钮
        if (this.developerToolsBtn) {
            this.addEventListenerManaged(this.developerToolsBtn, 'click', async () => {
                await hardwareAccelerationSettingsController.openDevTools();
            });
        }

        // 插件管理事件监听器
        if (this.openPluginManagerBtn) {
            this.addEventListenerManaged(this.openPluginManagerBtn, 'click', async () => {
                await this.openPluginManager();
            });
        }

        // 主题模式（跟随系统 / 浅色 / 深色）
        if (this.themeModeSelect) {
            this.addEventListenerManaged(this.themeModeSelect, 'change', (e: Event) => {
                const mode = getSelectTarget(e).value as ThemeMode;
                theme.setMode(mode);
            });
        }

        // 桌面歌词设置事件监听器
        if (this.dlDisplayModeSelect) {
            this.addEventListenerManaged(this.dlDisplayModeSelect, 'change', (e: Event) => {
                this.updateDesktopLyricsSetting('displayMode', getSelectTarget(e).value);
            });
        }

        if (this.dlLayoutModeSelect) {
            this.addEventListenerManaged(this.dlLayoutModeSelect, 'change', (e: Event) => {
                this.updateDesktopLyricsSetting('layoutMode', getSelectTarget(e).value);
            });
        }

        if (this.dlThemeColor) {
            this.addEventListenerManaged(this.dlThemeColor, 'input', (e: Event) => {
                const color = getInputTarget(e).value;
                displayModeSettingsRenderer.updateDesktopLyricsValue(this.getDesktopLyricsElements(), 'themeColor', color);
                this.updateDesktopLyricsSetting('themeColor', color);
            });
        }

        if (this.dlFontColor) {
            this.addEventListenerManaged(this.dlFontColor, 'input', (e: Event) => {
                const color = getInputTarget(e).value;
                displayModeSettingsRenderer.updateDesktopLyricsValue(this.getDesktopLyricsElements(), 'fontColor', color);
                this.updateDesktopLyricsSetting('fontColor', color);
            });
        }

        if (this.dlOpacitySlider) {
            this.addEventListenerManaged(this.dlOpacitySlider, 'input', (e: Event) => {
                const opacity = parseFloat(getInputTarget(e).value);
                displayModeSettingsRenderer.updateDesktopLyricsValue(this.getDesktopLyricsElements(), 'opacity', opacity);
                this.updateDesktopLyricsSetting('opacity', opacity);
            });
        }

        if (this.dlFontSizeSlider) {
            this.addEventListenerManaged(this.dlFontSizeSlider, 'input', (e: Event) => {
                const fontSize = parseInt(getInputTarget(e).value);
                displayModeSettingsRenderer.updateDesktopLyricsValue(this.getDesktopLyricsElements(), 'fontSize', fontSize);
                this.updateDesktopLyricsSetting('fontSize', fontSize);
            });
        }

        // 迷你模式设置事件监听器
        if (this.miniModeFontColor) {
            this.addEventListenerManaged(this.miniModeFontColor, 'input', (e: Event) => {
                const color = getInputTarget(e).value;
                displayModeSettingsRenderer.updateMiniModeValue(this.getMiniModeElements(), 'fontColor', color);
                this.updateMiniModeSetting('fontColor', color);
            });
        }

        if (this.miniModeHighlightColor) {
            this.addEventListenerManaged(this.miniModeHighlightColor, 'input', (e: Event) => {
                const color = getInputTarget(e).value;
                displayModeSettingsRenderer.updateMiniModeValue(this.getMiniModeElements(), 'highlightColor', color);
                this.updateMiniModeSetting('highlightColor', color);
            });
        }

        if (this.miniModeFontSizeSlider) {
            this.addEventListenerManaged(this.miniModeFontSizeSlider, 'input', (e: Event) => {
                const fontSize = parseInt(getInputTarget(e).value);
                displayModeSettingsRenderer.updateMiniModeValue(this.getMiniModeElements(), 'fontSize', fontSize);
                this.updateMiniModeSetting('fontSize', fontSize);
            });
        }

        this.addEventListenerManaged(document, 'keydown', (e: Event) => {
            if ((e as KeyboardEvent).key === 'Escape' && this.isVisible) {
                this.hide();
            }
        });

        this.settingsEventsBound = true;
    }

    async toggle(): Promise<void> {
        if (this.isVisible) {
            this.hide();
        } else {
            await this.show();
        }
    }

    // 初始化设置值
    initializeSettings(): void {
        const initialValues = settingsStore.getInitialValues(this.settings);

        // 调试日志：未设置过按关闭处理，并把当前状态同步给主进程
        const debugLogEnabled = (this.settings as unknown as Record<string, unknown>).debugLogEnabled === true;
        if (this.debugLogToggle) this.debugLogToggle.checked = debugLogEnabled;
        void debugLogService.setEnabled(debugLogEnabled);

        // Agent / MCP 接口：以主进程当前状态回填（旧版 preload 无该命名空间时显示不可用）
        void agentApiSettingsController.refresh();

        this.languageSelect.value = initialValues.language;
        this.autoplayToggle.checked = initialValues.autoplay;
        this.rememberPositionToggle.checked = initialValues.rememberPosition;
        this.desktopLyricsToggle.checked = initialValues.desktopLyrics;
        this.statisticsToggle.checked = initialValues.statistics;
        this.recentPlayToggle.checked = initialValues.recentPlay;
        this.artistsPageToggle.checked = initialValues.artistsPage;
        this.albumsPageToggle.checked = initialValues.albumsPage;
        this.showTrackCoversToggle.checked = initialValues.showTrackCovers;
        this.gaplessPlaybackToggle.checked = initialValues.gaplessPlayback;
        if (this.autoAnalyzeToggle) {
            this.autoAnalyzeToggle.checked = initialValues.autoAnalyzeNewTracks;
        }

        // 初始化音乐文件夹和自动扫描设置
        this.initializeMusicFoldersAndAutoScan();

        // 初始化 WASAPI 音频引擎设置（仅Windows平台）
        this.initializeExclusiveModeSettings();

        // 初始化系统托盘设置
        this.systemTrayToggle.checked = initialValues.systemTray;
        this.trayCloseBehaviorSelect.value = initialValues.trayCloseBehavior;
        this.trayStartMinimizedToggle.checked = initialValues.trayStartMinimized;
        traySettingsController.toggleSettings(this.getTraySettingsElements(), this.systemTrayToggle.checked);

        // 初始化媒体目录
        settingsToolsController.initializeLyricsDirectory(this.settings, this.getSettingsToolsElements());
        void settingsToolsController.initializeCoverCacheDirectory(
            this.settings,
            this.getSettingsToolsElements(),
            {
                updateSetting: (key, value) => this.updateSetting(key, value),
                emit: (eventName, ...args) => this.emit(eventName, ...args)
            }
        );

        // 初始化网络磁盘设置
        this.networkDriveToggle.checked = initialValues.networkDriveEnabled;
        this.toggleNetworkDriveConfig(this.networkDriveToggle.checked);

        // 初始化硬件加速设置
        this.initializeHardwareAccelerationSettings();

        // 初始化歌词高亮透明度设置
        settingsToolsController.initializeLyricsAppearance(
            this.settings,
            this.getSettingsToolsElements(),
            {
                updateSetting: (key, value) => this.updateSetting(key, value),
                emit: (eventName, ...args) => this.emit(eventName, ...args)
            }
        );

        // 初始化桌面歌词设置
        this.initializeDesktopLyricsSettings();

        // 初始化迷你模式设置
        this.initializeMiniModeSettings();

        console.log('🎵 Settings: 设置值初始化完成', this.settings);

        // 初始化完成后，发出设置状态事件，确保相关组件同步
        this.emitInitialSettingEvents(initialValues);
    }

    private emitInitialSettingEvents(initialValues: ReturnType<typeof settingsStore.getInitialValues>): void {
        const events = settingsStore.getSyncEvents(initialValues);

        setTimeout(() => {
            Object.entries(events).forEach(([eventName, enabled]) => {
                this.emit(eventName, enabled);
            });
        }, 100);
    }

    // 加载设置
    loadSettings(): MusicBoxSettings {
        return settingsStore.load();
    }

    // 更新设置
    updateSetting(key: string, value: SettingValue): void {
        this.settings = settingsStore.update(this.settings, key, value);
    }

    // 获取设置值
    getSetting<T = unknown>(key: string, defaultValue: T | null = null): T | null {
        return settingsStore.get(this.settings, key, defaultValue);
    }

    // 初始化 WASAPI 音频引擎设置
    initializeExclusiveModeSettings(): void {
        audioEngineSettingsController.initializeExclusiveModeSettings(this.settings, this.getAudioEngineSettingsElements());
    }

    // 初始化硬件加速设置
    async initializeHardwareAccelerationSettings(): Promise<void> {
        this.hardwareAccelerationToggle.checked = await hardwareAccelerationSettingsController.getInitialEnabled();
    }

    // 网络磁盘相关方法

    // 切换网络磁盘配置区域显示
    toggleNetworkDriveConfig(enabled: boolean): void {
        settingsPanelVisibilityService.toggleNetworkDriveConfig(this.networkDriveConfig, enabled);
    }

    // 显示网络磁盘配置模态框
    showNetworkDriveModal(): void {
        if (!appModalService.showNetworkDriveModal()) {
            this.showNotification('网络磁盘功能不可用', 'error');
        }
    }

    // 显示通知消息
    showNotification(message: string, type: 'success' | 'error' | 'info' | 'warning' | string = 'info'): void {
        showToast(message, type as any);
    }

    // 切换到指定的设置区域
    switchToSection(sectionName: string): void {
        this.currentSection = sectionName;
        settingsSectionNavigationService.switchToSection(sectionName);
        this.syncPageHeader(sectionName);
    }

    // 初始化设置区域显示
    initializeSectionDisplay(): void {
        // 默认显示第一个区域（外观设置）
        this.switchToSection(this.currentSection);
    }

    // 更新版本信息显示
    async updateVersionInfo(): Promise<void> {
        try {
            await appInfoSettingsService.updateVersionInfo();
        } catch (error) {
            console.error('❌ Settings: 更新版本信息失败:', error);
        }
    }

    async openRepository(): Promise<void> {
        const result = await appInfoSettingsService.openRepository();
        if (!result.success) {
            this.showNotification(result.error || '打开仓库失败', 'error');
        }
    }

    /** 打开随包的第三方开源许可声明；缺失或打不开时给中文提示 */
    async openThirdPartyNotices(): Promise<void> {
        try {
            const result = await appInfoSettingsService.openThirdPartyNotices();
            if (result.success) {
                return;
            }

            if (result.error === 'not-found') {
                this.showNotification('未找到随包的开源许可文件 THIRD-PARTY-NOTICES.txt', 'error');
                return;
            }

            this.showNotification(result.error || '打开开源许可文件失败', 'error');
        } catch (error) {
            console.error('❌ Settings: 打开开源许可失败:', error);
            this.showNotification('打开开源许可文件失败', 'error');
        }
    }

    async openPluginManager(): Promise<void> {
        const opened = await appModalService.showPluginManager();
        if (!opened) {
            this.showNotification('插件管理器不可用', 'error');
        }
    }

    // ---------------- GPU 加速（CUDA）----------------

    /** 重拉 GPU 加速状态并更新这一行 */
    async refreshGpuAcceleration(): Promise<void> {
        const status = await gpuAccelerationService.status();
        this.renderGpuAcceleration(status);
    }

    private renderGpuAcceleration(status: GpuAccelStatus): void {
        this.gpuAccelState = status;
        // 三种安装态要分开：下载中（可取消）/ 正在停止（已受理取消）/ 回滚中（不可中断）
        const rollingBack = status.installing && status.phase === 'rolling-back';
        const stopping = status.installing && !rollingBack && Boolean(status.cancelling);
        if (this.gpuAccelStatus) {
            const free = status.diskFreeGb;
            const hint = status.installing
                ? `（${status.stage || (rollingBack ? '正在回滚到 CPU 版 torch…' : stopping ? '正在停止下载…' : '安装中…')}，可继续使用其它功能）`
                : (free !== null ? `　·　磁盘剩余 ${free.toFixed(1)} GB` : '');
            this.gpuAccelStatus.textContent = `${status.message}${hint}`;
        }
        if (this.gpuAccelButton) {
            const button = this.gpuAccelButton;
            if (status.installing) {
                // 回滚中不可再点：杀掉回滚 pip 会把 torch 留在半装状态；
                // 下载中/刚点取消时按钮变成「取消」
                button.disabled = rollingBack || stopping;
                button.classList.toggle('busy', !button.disabled);
                button.textContent = rollingBack ? '正在回滚…' : stopping ? '正在停止…' : '取消';
                button.title = rollingBack
                    ? '正在回滚到 CPU 版 torch，无法中断'
                    : stopping
                        ? '正在停止 pip 进程'
                        : (status.phase === 'downloading'
                            ? '取消下载：不会改动现有分析环境，立即生效'
                            : '取消安装：会回滚到 CPU 版 torch，可能需要几分钟');
            } else {
                button.disabled = status.state === 'no-gpu' || status.state === 'ready';
                button.classList.toggle('busy', false);
                button.textContent = status.state === 'ready'
                    ? '已启用'
                    : status.state === 'no-gpu'
                        ? '不可用'
                        : status.state === 'error'
                            ? '重试安装'
                            : '安装 GPU 加速';
            }
        }
        // 安装中（含取消后的回滚）：1.5 秒轮询一次；装完自动停
        if (status.installing) {
            this.startGpuAccelPolling();
        } else {
            this.stopGpuAccelPolling();
        }
    }

    private startGpuAccelPolling(): void {
        if (this.gpuAccelPollTimer !== null) return;
        this.gpuAccelPollTimer = setInterval(() => {
            void this.refreshGpuAcceleration();
        }, 1500);
    }

    private stopGpuAccelPolling(): void {
        if (this.gpuAccelPollTimer === null) return;
        clearInterval(this.gpuAccelPollTimer);
        this.gpuAccelPollTimer = null;
    }

    async handleInstallGpu(): Promise<void> {
        const result = await gpuAccelerationService.install();
        this.renderGpuAcceleration(result.status);
        if (result.started) {
            showToast('已开始后台下载并安装 CUDA 版 torch（约 2.4 GB），下载中可随时点「取消」', 'info', 6000);
        } else if (result.status.state === 'error' || result.status.state === 'no-gpu') {
            showToast(result.status.message, 'error', 5000);
        } else if (result.status.state === 'ready') {
            showToast(result.status.message, 'success', 4000);
        }
    }

    /**
     * 点「取消」：主进程杀掉 pip 进程树并用随包 wheel 回滚到 CPU 版 torch。
     * 回滚可能要几十秒，这里不阻塞等待——轮询会继续把阶段文案（正在回滚…）刷到界面上。
     */
    async handleCancelGpu(): Promise<void> {
        if (this.gpuAccelCancelPending) return;
        this.gpuAccelCancelPending = true;
        if (this.gpuAccelButton) {
            this.gpuAccelButton.disabled = true;
            this.gpuAccelButton.textContent = '正在停止…';
        }
        try {
            const result = await gpuAccelerationService.cancel();
            this.renderGpuAcceleration(result.status);
            if (result.cancelled) {
                showToast('正在停止下载，随后会回滚到 CPU 版 torch（可能要几分钟）…', 'info', 5000);
            } else if (result.status.installing && result.status.phase === 'rolling-back') {
                // 安装失败后的自动回滚 / 取消后的回滚：那一步不能中断，不然 torch 会停在半装状态
                showToast('正在回滚到 CPU 版 torch，无法中断，请稍候…', 'info', 5000);
            } else if (result.status.message) {
                showToast(result.status.message, 'info', 5000);
            } else {
                showToast('当前没有正在进行的安装', 'info', 4000);
            }
        } finally {
            this.gpuAccelCancelPending = false;
        }
    }

    // 音乐文件夹和自动扫描相关方法
    /** 从主进程重拉曲库目录并重绘列表（唯一真相：主进程 music-folders-settings.json） */
    async refreshMusicFolders(): Promise<void> {
        try {
            const folders = await musicFolderSettingsService.getMusicFolders();
            this.renderMusicFolders(folders);
        } catch (error) {
            console.error('❌ Settings: 刷新音乐文件夹列表失败:', error);
        }
    }

    async initializeMusicFoldersAndAutoScan(): Promise<void> {
        try {
            // 加载音乐文件夹列表
            await this.refreshMusicFolders();

            // 加载自动扫描设置
            const autoScanSettings = await musicFolderSettingsService.getAutoScanSettings();
            this.autoScanToggle.checked = autoScanSettings.enabled || false;
            this.scanFrequencySelect.value = autoScanSettings.frequency || 'on_startup';

            // 根据自动扫描状态显示/隐藏扫描频率设置
            this.toggleScanFrequencyVisibility(autoScanSettings.enabled);
        } catch (error) {
            console.error('❌ Settings: 初始化音乐文件夹和自动扫描设置失败:', error);
        }
    }

    /** 读取曲库快照；失败返回 null（拿不到操作前基线时不触发自动分析） */
    private async readTracksSnapshot(): Promise<Track[] | null> {
        try {
            return await libraryDataService.getTracks();
        } catch (error) {
            console.warn('⚠️ Settings: 读取曲库曲目快照失败:', error);
            return null;
        }
    }

    async handleAddMusicFolder(): Promise<void> {
        const beforeTracks = await this.readTracksSnapshot();
        const folders = await musicFolderSettingsController.addMusicFolder();
        if (folders) {
            this.renderMusicFolders(folders);
            // 添加文件夹时若确认并扫描入库，按实际新增曲目触发自动分析（取消扫描则无新增，不会触发）
            const afterTracks = await this.readTracksSnapshot();
            if (beforeTracks && afterTracks) {
                requestAutoAnalysisAfterLibraryChange(beforeTracks, afterTracks);
            }
        }
    }

    async handleRemoveMusicFolder(folderPath: string): Promise<void> {
        const folders = await musicFolderSettingsController.removeMusicFolder(folderPath);
        if (folders) {
            this.renderMusicFolders(folders);
        }
    }

    renderMusicFolders(folders: string[] | null | undefined): void {
        musicFolderListRenderer.render({
            container: this.musicFoldersContainer,
            list: this.musicFoldersList,
            folders
        });
    }

    async handleAutoScanToggle(enabled: boolean): Promise<void> {
        const result = await musicFolderSettingsController.toggleAutoScan(enabled);
        this.autoScanToggle.checked = result.checked;
        this.toggleScanFrequencyVisibility(result.checked);
    }

    async handleScanFrequencyChange(frequency: string): Promise<void> {
        await musicFolderSettingsController.updateScanFrequency(frequency);
    }

    toggleScanFrequencyVisibility(visible: boolean): void {
        settingsPanelVisibilityService.toggleScanFrequency(this.scanFrequencyContainer, visible);
    }

    async handleClearIgnoreList(): Promise<void> {
        await musicFolderSettingsController.clearIgnoreList();
    }

    // 桌面歌词设置相关方法
    async updateDesktopLyricsSetting(key: string, value: string | number): Promise<void> {
        // 更新本地设置缓存
        const desktopLyricsSettings = displayModeSettingsController.updateDesktopLyricsSetting(this.settings, key, value);
        this.updateSetting('desktopLyricsSettings', desktopLyricsSettings);
    }

    initializeDesktopLyricsSettings(): void {
        const dlSettings = displayModeSettingsController.getDesktopLyricsSettings(this.settings);
        displayModeSettingsRenderer.initializeDesktopLyricsSettings(this.getDesktopLyricsElements(), dlSettings);
        displayModeSettingsController.scheduleDesktopLyricsSync(dlSettings);
    }

    // 迷你模式设置相关方法
    async updateMiniModeSetting(key: string, value: string | number): Promise<void> {
        // 更新本地设置缓存
        const miniModeSettings = displayModeSettingsController.updateMiniModeSetting(this.settings, key, value);
        this.updateSetting('miniModeSettings', miniModeSettings);
        this.emit('miniModeSettingsChanged', {key, value});
    }

    applyMiniModeSetting(key: string, value: string | number): void {
        displayModeSettingsController.applyMiniModeSetting(key, value);

        // 通知Player组件设置已更新
        this.emit('miniModeSettingsChanged', {key, value});
    }

    initializeMiniModeSettings(): void {
        const mmSettings = displayModeSettingsController.getMiniModeSettings(this.settings);
        displayModeSettingsRenderer.initializeMiniModeSettings(this.getMiniModeElements(), mmSettings);

        this.applyMiniModeSetting('fontColor', mmSettings.fontColor);
        this.applyMiniModeSetting('highlightColor', mmSettings.highlightColor);
        this.applyMiniModeSetting('fontSize', mmSettings.fontSize);
    }

    private getDesktopLyricsElements(): DesktopLyricsSettingsElements {
        return {
            displayModeSelect: this.dlDisplayModeSelect,
            layoutModeSelect: this.dlLayoutModeSelect,
            themeColorInput: this.dlThemeColor,
            themeColorValue: this.dlThemeColorValue,
            opacitySlider: this.dlOpacitySlider,
            opacityValue: this.dlOpacityValue,
            fontSizeSlider: this.dlFontSizeSlider,
            fontSizeValue: this.dlFontSizeValue,
            fontColorInput: this.dlFontColor,
            fontColorValue: this.dlFontColorValue
        };
    }

    private getMiniModeElements(): MiniModeSettingsElements {
        return {
            fontColorInput: this.miniModeFontColor,
            fontColorValue: this.miniModeFontColorValue,
            highlightColorInput: this.miniModeHighlightColor,
            highlightColorValue: this.miniModeHighlightColorValue,
            fontSizeSlider: this.miniModeFontSizeSlider,
            fontSizeValue: this.miniModeFontSizeValue
        };
    }

    private getShortcutSettingsElements(): ShortcutSettingsElements {
        return {
            globalShortcutsToggle: this.globalShortcutsToggle,
            resetShortcutsButton: this.resetShortcutsBtn,
            localShortcutsList: this.localShortcutsList,
            globalShortcutsList: this.globalShortcutsList,
            globalShortcutsGroup: this.globalShortcutsGroup
        };
    }

    private getGeneralSettingsElements(): GeneralSettingsElements {
        return {
            navButtons: this.navButtons,
            closeButton: this.closeBtn,
            languageSelect: this.languageSelect,
            autoplayToggle: this.autoplayToggle,
            rememberPositionToggle: this.rememberPositionToggle,
            desktopLyricsToggle: this.desktopLyricsToggle,
            statisticsToggle: this.statisticsToggle,
            recentPlayToggle: this.recentPlayToggle,
            artistsPageToggle: this.artistsPageToggle,
            albumsPageToggle: this.albumsPageToggle,
            showTrackCoversToggle: this.showTrackCoversToggle,
            gaplessPlaybackToggle: this.gaplessPlaybackToggle,
            networkDriveToggle: this.networkDriveToggle,
            networkDriveConfig: this.networkDriveConfig,
            checkUpdatesButton: this.checkUpdatesBtn,
            addNetworkDriveButton: this.addNetworkDriveBtn
        };
    }

    private getSettingsToolsElements(): SettingsToolsElements {
        return {
            selectLyricsFolderButton: this.selectLyricsFolderBtn,
            lyricsFolderPath: this.lyricsFolderPath,
            selectCoverCacheFolderButton: this.selectCoverCacheFolderBtn,
            coverCacheFolderPath: this.coverCacheFolderPath,
            viewCacheStatsButton: this.viewCacheStatsBtn,
            validateCacheButton: this.validateCacheBtn,
            clearCacheButton: this.clearCacheBtn,
            cacheStatsDescription: this.cacheStatsDescription,
            testEmbeddedLyricsButton: this.testEmbeddedLyricsBtn,
            lyricsHighlightOpacitySlider: this.lyricsHighlightOpacitySlider,
            lyricsHighlightOpacityValue: this.lyricsHighlightOpacityValue,
            lyricsHighlightColorInput: this.lyricsHighlightColor,
            lyricsHighlightColorValue: this.lyricsHighlightColorValue
        };
    }

    private getAudioEngineSettingsElements(): AudioEngineSettingsElements {
        return {
            exclusiveModeToggle: this.exclusiveModeToggle,
            exclusiveModeItem: this.exclusiveModeItem,
            wasapiShareModeSelect: this.wasapiShareModeSelect,
            wasapiShareModeItem: this.wasapiShareModeItem
        };
    }

    private getAgentApiSettingsElements(): AgentApiSettingsElements {
        return {
            toggle: this.agentApiToggle,
            portInput: this.agentApiPortInput,
            status: this.agentApiStatus,
            tokenInput: this.agentApiTokenInput,
            copyTokenButton: this.agentApiCopyTokenBtn,
            rotateTokenButton: this.agentApiRotateTokenBtn,
            adminTokenInput: this.agentApiAdminTokenInput,
            copyAdminTokenButton: this.agentApiCopyAdminTokenBtn,
            rotateAdminTokenButton: this.agentApiRotateAdminTokenBtn,
            copyMcpButton: this.agentApiCopyMcpBtn,
            copyRestButton: this.agentApiCopyRestBtn,
            copyConfigButton: this.agentApiCopyConfigBtn,
            copyDshButton: this.agentApiCopyDshBtn,
            copyDshAdminButton: this.agentApiCopyDshAdminBtn,
            rotateGraceSelect: this.agentApiRotateGraceSelect,
            graceStatus: this.agentApiGraceStatus,
            auditRefreshButton: this.agentApiAuditRefreshBtn,
            auditList: this.agentApiAuditList,
            auditPath: this.agentApiAuditPath
        };
    }

    private getTraySettingsElements(): TraySettingsElements {
        return {
            systemTrayToggle: this.systemTrayToggle,
            trayCloseBehaviorSelect: this.trayCloseBehaviorSelect,
            trayStartMinimizedToggle: this.trayStartMinimizedToggle,
            trayCloseBehaviorItem: this.trayCloseBehaviorItem,
            trayStartMinimizedItem: this.trayStartMinimizedItem
        };
    }
}

export {Settings};
