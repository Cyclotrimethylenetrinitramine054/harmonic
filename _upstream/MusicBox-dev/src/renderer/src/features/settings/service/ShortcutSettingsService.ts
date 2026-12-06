import {
    shortcutConfig,
    type ShortcutConflict,
    type ShortcutDefinition,
    type ShortcutMap,
    type ShortcutType
} from "@utils/shortcuts/ShortcutConfig";
import {shortcutRecorder} from "@utils/shortcuts/ShortcutRecorder";

export type {
    ShortcutConflict,
    ShortcutDefinition,
    ShortcutMap,
    ShortcutType
};

class ShortcutSettingsService {
    private cancelRecordingOnOutsidePointer: ((event: Event) => void) | null = null;
    /** 当前录制会话的完成回调：取消录制时必须 off，否则旧闭包会把下一个键写回上一条 */
    private activeRecordedHandler: ((shortcut: string) => void) | null = null;

    getConfig() {
        return shortcutConfig.getConfig();
    }

    initializeCollapsibleShortcuts(delay = 100): void {
        setTimeout(() => {
            shortcutConfig.initializeCollapsibleShortcuts();
        }, delay);
    }

    startRecording(element: HTMLElement, onRecorded: (shortcutString: string) => void | Promise<void>): void {
        // 先清掉上一次可能残留的录制状态，避免捕获阶段监听叠加
        this.stopRecording();

        shortcutRecorder.startRecording(element);

        const handleRecorded = async (shortcutString: string) => {
            this.detachOutsidePointerGuard();
            await onRecorded(shortcutString);
            shortcutRecorder.off('shortcutRecorded', handleRecorded);
        };

        shortcutRecorder.on('shortcutRecorded', handleRecorded);
        this.attachOutsidePointerGuard(element);
    }

    /**
     * 用户点到别处（关闭设置页、点播放按钮、切歌等）就结束录制。
     * 否则录制态会一直保持，ShortcutRecorder 的捕获阶段监听会把应用内
     * 所有快捷键都 preventDefault + stopPropagation 掉。
     */
    private attachOutsidePointerGuard(element: HTMLElement): void {
        this.detachOutsidePointerGuard();

        const guard = (event: Event) => {
            const target = event.target;
            if (target instanceof Node && (target === element || element.contains(target))) {
                return;
            }

            console.log('🎹 检测到录制区域外的点击，结束快捷键录制');
            this.stopRecording();
        };

        this.cancelRecordingOnOutsidePointer = guard;
        // 用捕获阶段，防止被别的模块 stopPropagation 掉
        document.addEventListener('pointerdown', guard, true);
    }

    private detachOutsidePointerGuard(): void {
        if (!this.cancelRecordingOnOutsidePointer) {
            return;
        }

        document.removeEventListener('pointerdown', this.cancelRecordingOnOutsidePointer, true);
        this.cancelRecordingOnOutsidePointer = null;
    }

    stopRecording(): void {
        this.detachOutsidePointerGuard();
        if (this.activeRecordedHandler) {
            shortcutRecorder.off('shortcutRecorded', this.activeRecordedHandler);
            this.activeRecordedHandler = null;
        }
        if (shortcutRecorder.isRecording) {
            shortcutRecorder.stopRecording();
        }
    }

    checkConflicts(type: ShortcutType, id: string, shortcutString: string): ShortcutConflict[] {
        return shortcutConfig.checkConflicts(type, id, shortcutString);
    }

    updateShortcut(type: ShortcutType, id: string, shortcutString: string): Promise<boolean> {
        return shortcutConfig.updateShortcut(type, id, shortcutString);
    }

    setShortcutEnabled(type: ShortcutType, id: string, enabled: boolean): boolean {
        return shortcutConfig.setShortcutEnabled(type, id, enabled);
    }

    async setGlobalShortcutsEnabled(enabled: boolean): Promise<boolean> {
        return shortcutConfig.setGlobalShortcutsEnabled(enabled);
    }

    resetToDefaults(): boolean {
        return shortcutConfig.resetToDefaults();
    }

    refreshSummary(): void {
        shortcutConfig.refreshSummary();
    }
}

export const shortcutSettingsService = new ShortcutSettingsService();
