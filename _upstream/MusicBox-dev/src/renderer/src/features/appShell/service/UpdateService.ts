import {systemGateway} from '@/infrastructure/electron/SystemGateway';

export interface GitHubReleaseAsset {
    name: string;
    browser_download_url: string;
    size: number;
}

export interface GitHubRelease {
    tag_name: string;
    name?: string;
    body?: string;
    published_at?: string;
    html_url?: string;
    assets?: GitHubReleaseAsset[];
    [key: string]: unknown;
}

export interface UpdateCheckResult {
    currentVersion: string;
    latestVersion: string;
    releaseInfo: GitHubRelease;
    hasUpdate: boolean;
}

interface PackageInfo {
    version?: string;
}

/**
 * 更新检查失败的原因。
 * - repository-missing：GitHub 仓库或 Release 还不存在（仓库还没上传时就是这种）
 * - network：请求根本没发出去（断网/代理/Hosts）
 * - unknown：其它 HTTP 错误
 */
export type UpdateCheckFailure = 'repository-missing' | 'network' | 'unknown';

export class UpdateCheckError extends Error {
    readonly reason: UpdateCheckFailure;

    constructor(reason: UpdateCheckFailure, message: string) {
        super(message);
        this.name = 'UpdateCheckError';
        this.reason = reason;
    }
}

class UpdateService {
    private readonly githubRepo = 'Cyclotrimethylenetrinitramine054/harmonic';
    private readonly githubApiUrl = `https://api.github.com/repos/${this.githubRepo}/releases/latest`;
    private readonly releasesUrl = `https://github.com/${this.githubRepo}/releases`;

    async checkForUpdates(options: {fallbackCurrentVersion?: boolean} = {}): Promise<UpdateCheckResult> {
        const currentVersion = options.fallbackCurrentVersion
            ? await this.getCurrentVersionOrEmpty()
            : await this.getCurrentVersion();
        const releaseInfo = await this.getLatestRelease();
        const latestVersion = releaseInfo.tag_name.replace(/^v/, '');

        return {
            currentVersion,
            latestVersion,
            releaseInfo,
            hasUpdate: this.isNewerVersion(latestVersion, currentVersion)
        };
    }

    async getCurrentVersion(): Promise<string> {
        // 优先问主进程：app.getVersion() 读的是打包进 asar 的真实版本，不受页面相对路径影响
        try {
            const version = await systemGateway.getVersion();
            if (version) return version;
        } catch (_error) {
            // 老主进程没有这个通道时退回读 package.json
        }

        const response = await fetch('../../../package.json');
        if (!response.ok) {
            throw new Error(`读取版本信息失败: ${response.status} ${response.statusText}`);
        }
        const packageInfo = await response.json() as PackageInfo;
        return packageInfo.version || '';
    }

    async getCurrentVersionOrEmpty(): Promise<string> {
        try {
            return await this.getCurrentVersion();
        } catch (_error) {
            return '';
        }
    }

    async getLatestRelease(): Promise<GitHubRelease> {
        let response: Response;
        try {
            response = await fetch(this.githubApiUrl);
        } catch (_error) {
            throw new UpdateCheckError('network', '无法连接 GitHub API（网络不可用或被拦截）');
        }

        if (response.status === 404) {
            throw new UpdateCheckError(
                'repository-missing',
                `GitHub 仓库 ${this.githubRepo} 或它的 Release 还不存在`
            );
        }
        if (!response.ok) {
            throw new UpdateCheckError('unknown', `GitHub API 请求失败: ${response.status} ${response.statusText}`);
        }
        return await response.json() as GitHubRelease;
    }

    isNewerVersion(latest: string, current: string): boolean {
        const parseVersion = (version: string): number[] => {
            const parts = version.replace(/-(alpha|beta|rc).*$/, '').split('.');
            return parts.map(part => parseInt(part, 10));
        };

        const latestParts = parseVersion(latest);
        const currentParts = parseVersion(current);

        for (let i = 0; i < Math.max(latestParts.length, currentParts.length); i++) {
            const latestPart = latestParts[i] || 0;
            const currentPart = currentParts[i] || 0;

            if (latestPart > currentPart) return true;
            if (latestPart < currentPart) return false;
        }

        return false;
    }

    async openReleasePage(url = this.releasesUrl): Promise<{success: boolean; error?: string}> {
        return await systemGateway.openExternal(url);
    }

    getFallbackReleaseUrl(): string {
        return this.releasesUrl;
    }
}

export const updateService = new UpdateService();
