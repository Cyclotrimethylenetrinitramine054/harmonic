import {systemShellService, updateService} from "@/features/appShell/service";

class AppInfoSettingsService {
    private readonly repositoryUrl = 'https://github.com/Cyclotrimethylenetrinitramine054/harmonic';

    async updateVersionInfo(versionElementId = 'app-version-info'): Promise<void> {
        const versionElement = document.getElementById(versionElementId);
        if (!versionElement) {
            return;
        }

        const version = await updateService.getCurrentVersion();
        versionElement.textContent = `HARMONIC v${version || 'unknown'}`;
    }

    async openRepository(): Promise<{success: boolean; error?: string}> {
        return await systemShellService.openExternal(this.repositoryUrl);
    }

    /**
     * 打开随包的第三方开源许可声明（resources/THIRD-PARTY-NOTICES.txt）。
     * 文件名与查找顺序都在主进程里固定，渲染端不传任何路径。
     * error 为 'not-found' 表示随包文件缺失；其余 error 为系统打开失败的描述。
     */
    async openThirdPartyNotices(): Promise<{success: boolean; error?: string; path?: string}> {
        return await systemShellService.openThirdPartyNotices();
    }
}

export const appInfoSettingsService = new AppInfoSettingsService();
