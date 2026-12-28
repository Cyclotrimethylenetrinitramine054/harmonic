// App 基础信息控制器

import {app, shell} from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import {BaseController, Controller, IpcHandle} from '../decorators/IpcHandler';
import {WindowManager} from '../core/WindowManager';

@Controller('app')
export class AppController extends BaseController {
    constructor(private windowManager: WindowManager) {
        super();
    }

    @IpcHandle('app:getVersion')
    getVersion(): string {
        return app.getVersion();
    }

    @IpcHandle('app:getPlatform')
    getPlatform(): string {
        return process.platform;
    }

    @IpcHandle('app:restart')
    async restart(): Promise<{ success: boolean }> {
        app.relaunch();
        app.exit(0);
        return {success: true};
    }

    @IpcHandle('app:getUserDataPath')
    getUserDataPath(): string {
        return app.getPath('userData');
    }

    @IpcHandle('app:getAppPath')
    getAppPath(): string {
        return app.getAppPath();
    }

    @IpcHandle('app:getTempPath')
    getTempPath(): string {
        return app.getPath('temp');
    }

    @IpcHandle('app:openUserDataFolder')
    async openUserDataFolder(): Promise<{ success: boolean; error?: string }> {
        try {
            await shell.openPath(app.getPath('userData'));
            return {success: true};
        } catch (error: any) {
            console.error('❌ 打开应用数据文件夹失败:', error);
            return {success: false, error: error.message};
        }
    }

    @IpcHandle('app:openPath')
    async openPath(filePath: string): Promise<{ success: boolean; error?: string }> {
        try {
            await shell.openPath(filePath);
            return {success: true};
        } catch (error: any) {
            console.error('❌ 打开文件夹失败:', error);
            return {success: false, error: error.message};
        }
    }

    /** 在资源管理器中定位并选中文件（右键菜单「打开文件位置」） */
    @IpcHandle('app:showItemInFolder')
    async showItemInFolder(filePath: string): Promise<{ success: boolean; error?: string }> {
        try {
            if (!filePath || typeof filePath !== 'string') {
                return {success: false, error: '无效的文件路径'};
            }
            shell.showItemInFolder(filePath);
            return {success: true};
        } catch (error: any) {
            console.error('❌ 在文件夹中定位文件失败:', error);
            return {success: false, error: error.message};
        }
    }

    @IpcHandle('app:openExternal')
    async openExternal(url: string): Promise<{ success: boolean; error?: string }> {
        try {
            const parsedUrl = new URL(url);
            if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
                return {success: false, error: '不支持的外部链接协议'};
            }

            await shell.openExternal(parsedUrl.toString());
            return {success: true};
        } catch (error: any) {
            console.error('❌ 打开外部链接失败:', error);
            return {success: false, error: error.message};
        }
    }

    /**
     * 打开随包的第三方开源许可声明（THIRD-PARTY-NOTICES.txt）。
     *
     * 安全说明：文件名在这里固定写死，不接受渲染端传入任何路径参数，
     * 因此渲染端无法借这个通道打开任意文件。
     * 打包后文件由 electron-builder.yml 的 extraResources 放到 resources/ 下；
     * 未打包的开发环境回退到应用根目录（app.getAppPath()）下的同名文件。
     */
    @IpcHandle('app:openThirdPartyNotices')
    async openThirdPartyNotices(): Promise<{ success: boolean; error?: string; path: string }> {
        const noticesFileName = 'THIRD-PARTY-NOTICES.txt';
        const packagedPath = path.join(process.resourcesPath, noticesFileName);
        const appRootPath = path.join(app.getAppPath(), noticesFileName);
        // 开发模式下 app.getAppPath() 返回的是 dist\main（不是工程根），必须再按 __dirname 回溯三级；
        // 本文件编译后位于 dist\main\controllers，../../.. 即工程根。
        const repoRootPath = path.join(__dirname, '..', '..', '..', noticesFileName);
        // 首选路径按打包状态决定，其余作为兜底
        const primaryPath = app.isPackaged ? packagedPath : appRootPath;
        const candidates = app.isPackaged
            ? [packagedPath, appRootPath, repoRootPath]
            : [appRootPath, repoRootPath, packagedPath];
        const filePath = candidates.find((candidate) => fs.existsSync(candidate));

        if (!filePath) {
            console.warn('⚠️ 未找到第三方许可文件:', candidates);
            return {success: false, error: 'not-found', path: primaryPath};
        }

        try {
            // shell.openPath 成功时返回空字符串，失败时返回错误描述
            const openError = await shell.openPath(filePath);
            if (!openError) {
                return {success: true, path: filePath};
            }

            // 系统没有可关联 .txt 的程序时兜底：在资源管理器里定位到该文件，保证用户能看到它
            console.warn('⚠️ 打开第三方许可文件失败，改为在文件夹中定位:', openError);
            this.showInFolderSafely(filePath);
            return {success: true, path: filePath};
        } catch (error: any) {
            console.error('❌ 打开第三方许可文件异常:', error);
            // 同样的兜底：抛出异常也至少让用户能在文件夹里看到文件
            this.showInFolderSafely(filePath);
            return {success: true, path: filePath};
        }
    }

    /** 在资源管理器中定位文件；本身失败时只记日志，不再向上抛，避免兜底路径反向失败 */
    private showInFolderSafely(filePath: string): void {
        try {
            shell.showItemInFolder(filePath);
        } catch (error: any) {
            console.error('❌ 在文件夹中定位文件失败:', error);
        }
    }

    @IpcHandle('app:getDefaultCoverCachePath')
    getDefaultCoverCachePath(): { success: boolean; path?: string; error?: string } {
        try {
            return {success: true, path: path.join(app.getPath('userData'), 'CoverCache')};
        } catch (error: any) {
            return {success: false, error: error.message};
        }
    }

    @IpcHandle('app:ensureDirectoryExists')
    async ensureDirectoryExists(dirPath: string): Promise<{ success: boolean; path?: string; error?: string }> {
        try {
            await fs.promises.mkdir(dirPath, {recursive: true});
            return {success: true, path: dirPath};
        } catch (error: any) {
            console.error('❌ 创建目录失败:', error);
            return {success: false, error: error.message};
        }
    }

    @IpcHandle('app:openDevTools')
    async openDevTools(): Promise<{ success: boolean; error?: string }> {
        try {
            const win = this.windowManager.getMainWindow();
            if (win && !win.isDestroyed()) {
                win.webContents.openDevTools({mode: 'detach'});
                return {success: true};
            }
            return {success: false, error: '主窗口不可用'};
        } catch (error: any) {
            console.error('❌ 打开开发者工具失败:', error);
            return {success: false, error: error.message};
        }
    }
}
