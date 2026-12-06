// 全局快捷键控制器

import {app, globalShortcut} from 'electron';
import {BaseController, Controller, IpcHandle} from '../decorators/IpcHandler';
import {WindowManager} from '../core/WindowManager';

interface ShortcutConfig {
    name: string;
    key: string;
    enabled: boolean;
}

/** 修饰键写法 -> Electron 加速器写法 */
const ELECTRON_MODIFIER_ALIASES: Record<string, string> = {
    ctrl: 'CommandOrControl',
    control: 'CommandOrControl',
    commandorcontrol: 'CommandOrControl',
    cmdorctrl: 'CommandOrControl',
    alt: 'Alt',
    option: 'Alt',
    shift: 'Shift',
    cmd: 'Command',
    command: 'Command',
    meta: 'Super',
    win: 'Super',
    super: 'Super'
};

/** 主键写法 -> Electron 加速器写法（含 Windows 媒体键/音量键） */
const ELECTRON_MAIN_KEY_ALIASES: Record<string, string> = {
    up: 'Up',
    down: 'Down',
    left: 'Left',
    right: 'Right',
    arrowup: 'Up',
    arrowdown: 'Down',
    arrowleft: 'Left',
    arrowright: 'Right',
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
    // 媒体键：Electron 的 globalShortcut 原生支持这些名称
    mediaplaypause: 'MediaPlayPause',
    mediatrackplaypause: 'MediaPlayPause',
    medianexttrack: 'MediaNextTrack',
    mediatracknext: 'MediaNextTrack',
    mediaprevioustrack: 'MediaPreviousTrack',
    mediatrackprevious: 'MediaPreviousTrack',
    mediastop: 'MediaStop',
    mediatrackstop: 'MediaStop',
    volumeup: 'VolumeUp',
    volumedown: 'VolumeDown',
    volumemute: 'VolumeMute'
};

/**
 * 把渲染端的快捷键写法转换成 Electron 加速器写法
 * 逐个 token 转换，避免旧实现里连续字符串替换带来的误替换
 */
function convertToElectronShortcut(key: string): string {
    const modifiers: string[] = [];
    const mainKeys: string[] = [];

    key.split('+').forEach((rawPart) => {
        const part = rawPart.trim();
        if (!part) {
            return;
        }

        const lower = part.toLowerCase();
        const modifier = ELECTRON_MODIFIER_ALIASES[lower];
        if (modifier) {
            if (!modifiers.includes(modifier)) {
                modifiers.push(modifier);
            }
            return;
        }

        const mainKey = ELECTRON_MAIN_KEY_ALIASES[lower];
        if (mainKey) {
            mainKeys.push(mainKey);
        } else if (part.length === 1) {
            mainKeys.push(part.toUpperCase());
        } else {
            mainKeys.push(part.charAt(0).toUpperCase() + part.slice(1));
        }
    });

    return [...modifiers, ...mainKeys].join('+');
}

@Controller('globalShortcuts')
export class GlobalShortcutsController extends BaseController {
    private enabled = false;
    private registered = new Map<string, string>(); // id -> electronKey
    private willQuitBound = false;

    constructor(private windowManager: WindowManager) {
        super();
    }

    override register(): void {
        super.register();
        if (!this.willQuitBound) {
            this.willQuitBound = true;
            app.on('will-quit', () => this.unregisterAll());
        }
    }

    private unregisterAll(quiet = false): void {
        if (!quiet) console.log('🎹 取消注册所有全局快捷键');
        globalShortcut.unregisterAll();
        this.registered.clear();
    }

    @IpcHandle('globalShortcuts:register')
    registerShortcuts(shortcuts: Record<string, ShortcutConfig>): boolean {
        try {
            this.unregisterAll(true);
            if (!shortcuts || typeof shortcuts !== 'object') return false;

            const failed: string[] = [];

            for (const [id, shortcut] of Object.entries(shortcuts)) {
                if (!shortcut.enabled || !shortcut.key) continue;
                const electronKey = convertToElectronShortcut(shortcut.key);
                try {
                    globalShortcut.register(electronKey, () => {
                        console.log(`🎹 全局快捷键触发: ${shortcut.name} (${electronKey})`);
                        this.windowManager.sendToMainWindow('global-shortcut-triggered', id);
                    });
                    // register() 返回 false 或 isRegistered() 为 false 都算失败（多半被其它程序占用）
                    const registered = globalShortcut.isRegistered(electronKey);
                    if (registered) {
                        this.registered.set(id, electronKey);
                    } else {
                        failed.push(`${shortcut.name}(${electronKey})`);
                    }
                } catch (error) {
                    failed.push(`${shortcut.name}(${electronKey})`);
                    console.error(`❌ 注册快捷键失败: ${shortcut.name} (${electronKey})`, error);
                }
            }

            if (failed.length > 0) {
                console.warn(`⚠️ 以下全局快捷键注册失败（可能被系统或其它程序占用）: ${failed.join('、')}`);
            } else {
                console.log(`✅ 全局快捷键注册完成，共 ${this.registered.size} 个`);
            }

            return failed.length === 0;
        } catch (error) {
            console.error('❌ 注册全局快捷键失败:', error);
            return false;
        }
    }

    @IpcHandle('globalShortcuts:unregister')
    unregisterAll2(): boolean {
        try {
            this.unregisterAll();
            return true;
        } catch (error) {
            console.error('❌ 取消注册全局快捷键失败:', error);
            return false;
        }
    }

    @IpcHandle('globalShortcuts:setEnabled')
    setEnabled(enabled: boolean): boolean {
        try {
            this.enabled = enabled;
            if (!enabled) this.unregisterAll();
            return true;
        } catch (error) {
            console.error('❌ 设置全局快捷键状态失败:', error);
            return false;
        }
    }

    @IpcHandle('globalShortcuts:isEnabled')
    isEnabled(): boolean {
        return this.enabled;
    }
}
