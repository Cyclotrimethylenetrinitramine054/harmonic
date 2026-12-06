import {getElectronAPI} from './ElectronBridge';

class SystemGateway {
    getVersion(): Promise<string> {
        return getElectronAPI().getVersion();
    }

    getPlatform(): Promise<string> {
        return getElectronAPI().getPlatform();
    }

    getAppPath(): Promise<string> {
        return getElectronAPI().getAppPath();
    }

    getUserDataPath(): Promise<string> {
        return getElectronAPI().getUserDataPath();
    }

    getTempPath(): Promise<string> {
        return getElectronAPI().getTempPath();
    }

    openPath(path: string): Promise<{success: boolean; error?: string}> {
        return getElectronAPI().openPath(path);
    }

    openExternal(url: string): Promise<{success: boolean; error?: string}> {
        return getElectronAPI().openExternal(url);
    }

    /** 打开随包的第三方开源许可声明；文件名由主进程固定，这里不传路径 */
    openThirdPartyNotices(): Promise<{success: boolean; error?: string; path?: string}> {
        return getElectronAPI().app.openThirdPartyNotices();
    }
}

export const systemGateway = new SystemGateway();
