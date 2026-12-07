import {type GitHubRelease, UpdateCheckError, updateService} from './UpdateService';
import type {Result, Unsubscribe} from '@api/types/common';

type ShowUpdateDetailsHandler = () => void;

export class UpdateNotificationService {
    private readonly showUpdateDetailsHandlers = new Set<ShowUpdateDetailsHandler>();
    /** 存活 toast 的自动移除定时器；dismissAll 时必须同步清空，避免对已移除节点二次处理 */
    private readonly autoDismissTimers = new Set<ReturnType<typeof setTimeout>>();
    /** 启动期自动检查只跑一次，且全程静默（用户明确要求：失败不弹任何提示） */
    private autoCheckStarted = false;

    async autoCheckForUpdates(): Promise<void> {
        if (this.autoCheckStarted) return;
        this.autoCheckStarted = true;
        try {
            const {currentVersion, latestVersion, releaseInfo, hasUpdate} = await updateService.checkForUpdates();

            if (hasUpdate) {
                this.showUpdateNotification(currentVersion, latestVersion, releaseInfo);
            }
        } catch (error) {
            // 自动检查失败一律静默：不弹 toast、不弹窗、不进控制台错误流。
            // 仓库未发布（404）/ 离线 / 代理拦截都是常态，不该让用户以为软件坏了。
            const reason = error instanceof UpdateCheckError ? error.reason : 'unknown';
            console.debug('ℹ️ 启动期更新检查已跳过:', reason, error instanceof Error ? error.message : String(error));
        }
    }

    onShowUpdateDetails(handler: () => void): Unsubscribe {
        this.showUpdateDetailsHandlers.add(handler);
        return () => {
            this.showUpdateDetailsHandlers.delete(handler);
        };
    }

    async openReleasePage(): Promise<void> {
        try {
            const releaseInfo = await updateService.getLatestRelease();
            await this.openDownloadPage(releaseInfo.html_url || updateService.getFallbackReleaseUrl());
        } catch (error) {
            console.error('❌ UpdateNotificationService: 打开 Release 页面失败', error);
            await updateService.openReleasePage();
        }
    }

    async openDownloadPage(url: string): Promise<Result> {
        return await updateService.openReleasePage(url);
    }

    /**
     * 关闭所有更新提示 toast，并同步清掉各自的自动移除定时器。
     * 迷你模式窗口只有 400×145，而 toast 最小宽度就有 360px，会铺满整个迷你窗口，
     * 所以进入迷你模式前必须先收掉（#update-modal 由 .modal-overlay 另行隐藏，不在此处理）。
     */
    dismissAll(): void {
        this.autoDismissTimers.forEach(timer => {
            clearTimeout(timer);
        });
        this.autoDismissTimers.clear();

        const toasts = document.querySelectorAll<HTMLElement>('.update-notification-toast');
        toasts.forEach(toast => {
            toast.classList.remove('show');
            toast.remove();
        });

        if (toasts.length > 0) {
            console.debug('ℹ️ UpdateNotificationService: 已关闭全部更新提示 toast:', toasts.length);
        }
    }

    private showUpdateNotification(
        currentVersion: string,
        latestVersion: string,
        releaseInfo?: GitHubRelease
    ): void {
        const message = `发现新版本 v${latestVersion}（当前版本：v${currentVersion}）`;
        const toastElement = document.createElement('div');
        toastElement.className = 'update-notification-toast';
        toastElement.innerHTML = `
            <div class="update-toast-content">
                <div class="update-toast-header">
                    <div class="update-toast-icon">
                        <svg viewBox="0 0 24 24">
                            <path d="M12,2A10,10 0 0,1 22,12A10,10 0 0,1 12,22A10,10 0 0,1 2,12A10,10 0 0,1 12,2M11,16.5L18,9.5L16.59,8.09L11,13.67L7.41,10.09L6,11.5L11,16.5Z"/>
                        </svg>
                    </div>
                    <div class="update-toast-text">
                        <div class="update-toast-title">发现新版本</div>
                        <div class="update-toast-message">${message}</div>
                    </div>
                    <button class="update-toast-close">
                        <svg viewBox="0 0 24 24">
                            <path d="M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z"/>
                        </svg>
                    </button>
                </div>
                <div class="update-toast-actions">
                    <button class="update-toast-btn update-toast-btn-primary">查看详情</button>
                    <button class="update-toast-btn update-toast-btn-secondary">稍后提醒</button>
                </div>
            </div>
        `;

        let autoDismissTimer: ReturnType<typeof setTimeout> | null = null;

        const removeToast = () => {
            if (autoDismissTimer !== null) {
                clearTimeout(autoDismissTimer);
                this.autoDismissTimers.delete(autoDismissTimer);
                autoDismissTimer = null;
            }

            if (!toastElement.parentNode) {
                return;
            }

            toastElement.classList.remove('show');
            setTimeout(() => {
                if (toastElement.parentNode) {
                    toastElement.remove();
                }
            }, 300);
        };

        toastElement.querySelector('.update-toast-close')?.addEventListener('click', removeToast);
        toastElement.querySelector('.update-toast-btn-secondary')?.addEventListener('click', removeToast);
        toastElement.querySelector('.update-toast-btn-primary')?.addEventListener('click', () => {
            if (this.showUpdateDetailsHandlers.size > 0) {
                this.showUpdateDetailsHandlers.forEach(handler => handler());
            } else if (releaseInfo) {
                updateService.openReleasePage(releaseInfo.html_url).catch(error => {
                    console.error('❌ UpdateNotificationService: 打开 Release 页面失败', error);
                });
            }
            removeToast();
        });

        document.body.appendChild(toastElement);
        requestAnimationFrame(() => {
            toastElement.classList.add('show');
        });

        autoDismissTimer = setTimeout(removeToast, 8000);
        this.autoDismissTimers.add(autoDismissTimer);
    }
}

export const updateNotificationService = new UpdateNotificationService();
