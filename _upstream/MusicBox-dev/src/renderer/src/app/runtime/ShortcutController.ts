import {shortcutRecorder} from "@utils/shortcuts/ShortcutRecorder";
import {
    canonicalizeShortcutKey,
    MEDIA_KEY_TO_ACTION_ID,
    shortcutConfig
} from "@utils/shortcuts/ShortcutConfig";
import type {Track} from "@api/types/track";
import type {AppDOMEventPort} from './AppRuntimePorts';
import type {PlayerLike} from './components/ComponentTypes';

/** 文本输入类控件的 input 类型，这些元素里不应该抢键 */
const TEXT_INPUT_TYPES = new Set([
    'text',
    'search',
    'password',
    'email',
    'url',
    'tel',
    'number',
    'date',
    'datetime-local',
    'month',
    'time',
    'week'
]);

/** 空格会用于自身激活的控件，收到操作时让给控件 */
const TOGGLE_CONTROL_TYPES = new Set(['checkbox', 'radio']);

interface ShortcutControllerOptions {
    app: ShortcutHost;
    integrations: ShortcutIntegrations;
    ui: ShortcutUI;
}

interface ShortcutDefinition {
    id: string;
    name: string;
    key: string;
    enabled?: boolean;
}

type ShortcutMap = Record<string, ShortcutDefinition>;

export interface ShortcutHost extends AppDOMEventPort {
    openDirectoryDialog(): Promise<void>;
    addMusicFiles(): Promise<void>;
}

interface ShortcutUI {
    getActivePlayer(): PlayerLike | null;
    focusSearchInput(): void;
    toggleLyricsPanel(track: Track | null): Promise<void>;
    exitLyricsPanel(): void;
    toggleLyricsFullscreen(): void;
}

interface ShortcutIntegrations {
    toggleCurrentPlayback(): Promise<boolean>;
    previousTrack(): Promise<boolean>;
    nextTrack(): Promise<boolean>;
    adjustVolume(delta: number): Promise<boolean>;
    seekForward(seconds: number): Promise<boolean>;
    seekBackward(seconds: number): Promise<boolean>;
    getCurrentTrackSnapshot(): Track | null;
}

export class ShortcutController {
    private readonly app: ShortcutHost;
    private readonly integrations: ShortcutIntegrations;
    private readonly ui: ShortcutUI;

    constructor({app, integrations, ui}: ShortcutControllerOptions) {
        this.app = app;
        this.integrations = integrations;
        this.ui = ui;
    }

    initKeyboardShortcuts(): void {
        let lastKeyTime = 0;
        const debounceDelay = 200;

        // 用捕获阶段绑定：即使别的模块在冒泡阶段 stopPropagation，
        // 播放/暂停、上一首、下一首也不会被吃掉
        this.app.addManagedEventListener(document, 'keydown', async (event) => {
            const e = event as KeyboardEvent;
            const target = e.target instanceof HTMLElement ? e.target : null;

            if (shortcutRecorder && shortcutRecorder.isRecording) {
                return;
            }

            if (this.isTextEditingTarget(target)) {
                return;
            }

            // 焦点在滑块/数值框上时，方向键要留给控件本身（调音量、拖进度），
            // 否则会被 seekForward/seekBackward 抢走并 preventDefault，键盘没法调。
            if (this.isRangeControlTarget(target)) {
                return;
            }

            const pressedKey = this.generateKeyString(e);
            if (!pressedKey) {
                return;
            }

            const shortcuts = this.getEnabledShortcuts();
            // 媒体键只在「全局快捷键关闭」时由这里兜底处理。
            // 全局注册成功时，Windows 会把媒体键交给 globalShortcut 回调（并且不再下发给窗口），
            // 两边都处理会导致一次按键触发两次（播放→暂停→等于没播）。
            const mediaHandledGlobally = shortcutConfig.getConfig().enableGlobalShortcuts;
            const matchedShortcut = this.findMatchingShortcut(pressedKey, shortcuts)
                ?? (mediaHandledGlobally ? null : this.findMediaKeyShortcut(pressedKey, shortcuts));

            if (!matchedShortcut) {
                await this.handleSystemShortcuts(e);
                return;
            }

            // 焦点在复选框/单选框上时，空格应当交给控件自己用
            if (matchedShortcut.id === 'playPause' && pressedKey === 'Space' && this.isToggleControlTarget(target)) {
                return;
            }

            // 长按产生的自动重复只处理一次（但仍然阻止默认的滚动等行为）
            if (e.repeat) {
                if (this.shouldConsumeEvent(matchedShortcut.id)) {
                    e.preventDefault();
                }
                return;
            }

            if (matchedShortcut.id === 'playPause') {
                const currentTime = Date.now();
                if (currentTime - lastKeyTime < debounceDelay) {
                    console.log('🚫 快捷键防抖：忽略重复的播放/暂停快捷键');
                    return;
                }
                lastKeyTime = currentTime;
            }

            // Escape 不能吃掉：弹窗（确认框/歌单弹窗等）也要靠它关闭
            if (this.shouldConsumeEvent(matchedShortcut.id)) {
                e.preventDefault();
                e.stopPropagation();
            }
            console.log(`⌨️ 统一快捷键管理器：处理快捷键 ${matchedShortcut.name} (${pressedKey})`);

            await this.executeShortcutAction(matchedShortcut.id);
        }, {capture: true});
    }

    /** 该快捷键动作是否需要在捕获阶段独占这次按键 */
    shouldConsumeEvent(shortcutId: string): boolean {
        return shortcutId !== 'exitLyrics';
    }

    /** 是否是可编辑文本控件（搜索框、输入框、文本域、contenteditable） */
    /** 焦点是否在「方向键有原生含义」的控件上（range / number） */
    isRangeControlTarget(target: HTMLElement | null): boolean {
        if (!target || target.tagName !== 'INPUT') {
            return false;
        }
        const type = (target as HTMLInputElement).type;
        return type === 'range' || type === 'number';
    }

    isTextEditingTarget(target: HTMLElement | null): boolean {
        if (!target) {
            return false;
        }

        if (target.isContentEditable) {
            return true;
        }

        const tagName = target.tagName;
        if (tagName === 'TEXTAREA' || tagName === 'SELECT') {
            return true;
        }

        if (tagName !== 'INPUT') {
            return false;
        }

        const inputType = (target as HTMLInputElement).type?.toLowerCase?.() ?? 'text';
        return TEXT_INPUT_TYPES.has(inputType);
    }

    /** 是否需要让出空格键（复选框/单选框） */
    isToggleControlTarget(target: HTMLElement | null): boolean {
        if (!target || target.tagName !== 'INPUT') {
            return false;
        }

        const inputType = (target as HTMLInputElement).type?.toLowerCase?.() ?? '';
        return TOGGLE_CONTROL_TYPES.has(inputType);
    }

    generateKeyString(event: KeyboardEvent): string {
        const keys: string[] = [];

        if (event.ctrlKey) keys.push('Ctrl');
        if (event.altKey) keys.push('Alt');
        if (event.shiftKey) keys.push('Shift');
        if (event.metaKey) keys.push('Cmd');

        const mainKey = this.normalizeKey(event);
        if (mainKey) keys.push(mainKey);
        return canonicalizeShortcutKey(keys.join('+'));
    }

    normalizeKey(event: KeyboardEvent): string | null {
        const key = event.key;
        const code = event.code;

        // 空格：兼容 IME 参与时的 Unidentified
        if (key === ' ' || key === 'Spacebar' || (key === 'Unidentified' && code === 'Space')) return 'Space';
        if (key === 'Escape') return 'Escape';
        if (key === 'Enter') return 'Enter';
        if (key === 'Tab') return 'Tab';
        if (key === 'Backspace') return 'Backspace';
        if (key === 'Delete') return 'Delete';

        if (key === 'ArrowUp') return 'ArrowUp';
        if (key === 'ArrowDown') return 'ArrowDown';
        if (key === 'ArrowLeft') return 'ArrowLeft';
        if (key === 'ArrowRight') return 'ArrowRight';

        // 媒体键：Chromium 上报的 key 名就是这些
        if (MEDIA_KEY_TO_ACTION_ID[key]) return key;

        if (key.startsWith('F') && key.length <= 3) return key;

        if (key.length === 1 && /[a-zA-Z0-9]/.test(key)) {
            return key.toUpperCase();
        }

        return null;
    }

    getEnabledShortcuts(): ShortcutMap {
        return shortcutConfig.getEnabledLocalShortcuts() as ShortcutMap;
    }

    findMatchingShortcut(pressedKey: string, shortcuts: ShortcutMap): ShortcutDefinition | null {
        // 两侧都做规范化，避免历史配置里 "control+arrowleft"/"CommandOrControl+Left" 这类写法永远匹配不上
        for (const [_id, shortcut] of Object.entries(shortcuts)) {
            if (canonicalizeShortcutKey(shortcut.key) === pressedKey) {
                return shortcut;
            }
        }
        return null;
    }

    /** 媒体键落到对应的播放动作上（配置里没单独配置媒体键时也能生效） */
    findMediaKeyShortcut(pressedKey: string, shortcuts: ShortcutMap): ShortcutDefinition | null {
        const actionId = MEDIA_KEY_TO_ACTION_ID[pressedKey];
        if (!actionId) {
            return null;
        }

        return shortcuts[actionId] ?? null;
    }

    getActivePlayer(): PlayerLike | null {
        return this.ui.getActivePlayer();
    }

    async executeShortcutAction(shortcutId: string): Promise<void> {
        switch (shortcutId) {
            case 'playPause':
            case 'mediaPlayPause': {
                await this.integrations.toggleCurrentPlayback();
                break;
            }

            case 'previousTrack':
            case 'mediaPreviousTrack':
                await this.integrations.previousTrack();
                break;

            case 'nextTrack':
            case 'mediaNextTrack':
                await this.integrations.nextTrack();
                break;

            case 'volumeUp': {
                await this.integrations.adjustVolume(0.01);
                break;
            }

            case 'volumeDown': {
                await this.integrations.adjustVolume(-0.01);
                break;
            }

            case 'search':
                this.ui.focusSearchInput();
                break;

            case 'seekForward':
                await this.integrations.seekForward(3);
                break;

            case 'seekBackward':
                await this.integrations.seekBackward(3);
                break;

            case 'toggleLyrics':
                await this.ui.toggleLyricsPanel(this.integrations.getCurrentTrackSnapshot());
                break;

            case 'exitLyrics':
                this.ui.exitLyricsPanel();
                break;

            case 'toggleFullscreen':
                this.ui.toggleLyricsFullscreen();
                break;

            default:
                console.warn(`未知的快捷键操作: ${shortcutId}`);
        }
    }

    async handleSystemShortcuts(e: KeyboardEvent): Promise<void> {
        if (e.ctrlKey || e.metaKey) {
            if (e.key.toLowerCase() === 'o') {
                e.preventDefault();
                if (e.shiftKey) {
                    await this.app.openDirectoryDialog();
                } else {
                    await this.app.addMusicFiles();
                }
            }
        }
    }

    async initGlobalShortcuts(): Promise<void> {
        await shortcutConfig.initializeGlobalShortcuts();

        this.app.addManagedEventListener(window, 'globalShortcutTriggered', (event) => {
            const {shortcutId} = (event as CustomEvent<{shortcutId: string}>).detail;
            this.executeShortcutAction(shortcutId);
        });
    }
}
