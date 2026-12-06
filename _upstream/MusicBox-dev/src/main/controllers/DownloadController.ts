// 下载源（MusicFree 插件）IPC 控制器：把 DownloadSourceManager 暴露给渲染进程
//
// 约定：所有 handler 都包 try/catch，失败统一返回 {success:false, error}，
// 渲染端不需要再 try 一次；成功时数据放在 data 字段（save 额外给出 filePath / bytes）。

import * as http from 'http';
import * as https from 'https';
import {BaseController, Controller, IpcHandle} from '../decorators/IpcHandler';
import {describeError} from '../services/downloads/MusicFreePluginHost';
import type {DownloadSourceInfo} from '../services/downloads/MusicFreePluginHost';
import type {DownloadSourceManager} from '../services/downloads/DownloadSourceManager';

interface InstallPayload {
    code: string;
    fileName?: string;
}

interface RemovePayload {
    id: string;
}

interface SetEnabledPayload {
    id: string;
    enabled: boolean;
}

interface SearchPayload {
    sourceId: string;
    keyword: string;
    page?: number;
    type?: string;
}

interface ResolvePayload {
    sourceId: string;
    mediaItem: unknown;
    quality?: string;
}

interface SavePayload {
    url: string;
    headers?: Record<string, string>;
    targetDir?: string;
    fileName: string;
}

/** IPC 统一返回形态 */
export interface DownloadIpcResult<T = unknown> {
    success: boolean;
    data?: T;
    error?: string;
    filePath?: string;
    bytes?: number;
}

@Controller('downloads')
export class DownloadController extends BaseController {
    private readonly manager: DownloadSourceManager;

    constructor(manager: DownloadSourceManager) {
        super();
        this.manager = manager;
    }

    /** 已安装下载源列表（含装载状态与错误） */
    @IpcHandle('downloads:list')
    async list(): Promise<DownloadIpcResult<DownloadSourceInfo[]>> {
        try {
            return {success: true, data: await this.manager.list()};
        } catch (error) {
            return this.fail(error);
        }
    }

    /** 安装插件：payload.code 是插件源码文本，fileName 仅用于 id 兜底 */
    @IpcHandle('downloads:install')
    async install(payload: InstallPayload): Promise<DownloadIpcResult<DownloadSourceInfo>> {
        try {
            if (!payload || typeof payload.code !== 'string' || !payload.code.trim()) {
                return {success: false, error: '插件代码为空'};
            }
            const fileName = typeof payload.fileName === 'string' ? payload.fileName : undefined;
            return {success: true, data: await this.manager.install({code: payload.code, fileName})};
        } catch (error) {
            return this.fail(error);
        }
    }

    /** 卸载插件 */
    @IpcHandle('downloads:remove')
    async remove(payload: RemovePayload): Promise<DownloadIpcResult<{removed: boolean; id: string}>> {
        try {
            if (!payload || typeof payload.id !== 'string' || !payload.id.trim()) {
                return {success: false, error: '缺少下载源 id'};
            }
            return {success: true, data: await this.manager.remove(payload.id)};
        } catch (error) {
            return this.fail(error);
        }
    }

    /** 启用 / 禁用 */
    @IpcHandle('downloads:setEnabled')
    async setEnabled(payload: SetEnabledPayload): Promise<DownloadIpcResult<DownloadSourceInfo>> {
        try {
            if (!payload || typeof payload.id !== 'string' || !payload.id.trim()) {
                return {success: false, error: '缺少下载源 id'};
            }
            if (typeof payload.enabled !== 'boolean') {
                return {success: false, error: 'enabled 必须是布尔值'};
            }
            return {success: true, data: await this.manager.setEnabled(payload.id, payload.enabled)};
        } catch (error) {
            return this.fail(error);
        }
    }

    /** 搜索：原样透传插件的 {isEnd, data:[...]} */
    @IpcHandle('downloads:search')
    async search(payload: SearchPayload): Promise<DownloadIpcResult<unknown>> {
        try {
            if (!payload || typeof payload.sourceId !== 'string' || !payload.sourceId.trim()) {
                return {success: false, error: '缺少下载源 id'};
            }
            if (typeof payload.keyword !== 'string' || !payload.keyword.trim()) {
                return {success: false, error: '搜索关键词为空'};
            }
            const page = typeof payload.page === 'number' && payload.page > 0 ? payload.page : 1;
            const type = typeof payload.type === 'string' && payload.type ? payload.type : undefined;
            return {success: true, data: await this.manager.search(payload.sourceId, payload.keyword, page, type)};
        } catch (error) {
            return this.fail(error);
        }
    }

    /** 解析直链：原样透传 {url, headers?, quality?} */
    @IpcHandle('downloads:resolve')
    async resolve(payload: ResolvePayload): Promise<DownloadIpcResult<unknown>> {
        try {
            if (!payload || typeof payload.sourceId !== 'string' || !payload.sourceId.trim()) {
                return {success: false, error: '缺少下载源 id'};
            }
            if (!payload.mediaItem || typeof payload.mediaItem !== 'object') {
                return {success: false, error: 'mediaItem 必须是对象'};
            }
            const quality = typeof payload.quality === 'string' && payload.quality ? payload.quality : undefined;
            return {success: true, data: await this.manager.resolve(payload.sourceId, payload.mediaItem, quality)};
        } catch (error) {
            return this.fail(error);
        }
    }

    /** 保存文件：流式写盘，失败时 manager 已清理半截文件 */
    @IpcHandle('downloads:save')
    async save(payload: SavePayload): Promise<DownloadIpcResult> {
        try {
            if (!payload || typeof payload.url !== 'string' || !payload.url.trim()) {
                return {success: false, error: '下载地址为空'};
            }
            if (typeof payload.fileName !== 'string' || !payload.fileName.trim()) {
                return {success: false, error: '缺少文件名'};
            }
            const result = await this.manager.save({
                url: payload.url,
                headers: payload.headers,
                targetDir: payload.targetDir,
                fileName: payload.fileName
            });
            if (!result.success) return {success: false, error: result.error ?? '下载失败'};
            return {success: true, filePath: result.filePath, bytes: result.bytes};
        } catch (error) {
            return this.fail(error);
        }
    }

    /** 读取插件源码（供「从文件安装」用；不走 preload 的 legacy fs API） */
    @IpcHandle('downloads:readPluginFile')
    async readPluginFile(payload: {filePath: string}): Promise<{success: boolean; code?: string; error?: string}> {
        try {
            const filePath = typeof payload?.filePath === 'string' ? payload.filePath.trim() : '';
            if (!filePath) return {success: false, error: '缺少文件路径'};
            const {promises: fsp} = await import('fs');
            const code = await fsp.readFile(filePath, 'utf-8');
            return {success: true, code};
        } catch (error) {
            return {success: false, error: error instanceof Error ? error.message : String(error)};
        }
    }

    /**
     * 探测直链的元信息（文件大小 / MIME）：先 HEAD，拿不到 Content-Length 再用
     * Range: bytes=0-0 的 GET 读 Content-Range。只拿响应头就断开，不下载内容。
     */
    @IpcHandle('downloads:probe')
    async probe(payload: {url: string; headers?: Record<string, string>}): Promise<{
        success: boolean;
        size?: number;
        contentType?: string;
        error?: string;
    }> {
        const url = typeof payload?.url === 'string' ? payload.url.trim() : '';
        if (!/^https?:\/\//i.test(url)) return {success: false, error: '无效的下载地址'};

        const request = async (method: 'HEAD' | 'GET', target: string): Promise<{
            status: number;
            headers: Record<string, string | string[] | undefined>;
        }> => new Promise((resolve, reject) => {
            const client = target.startsWith('https') ? https : http;
            const req = client.request(target, {method, headers: {
                'User-Agent': 'MusicBox/0.2',
                ...(method === 'GET' ? {Range: 'bytes=0-0'} : {}),
                ...(payload.headers ?? {})
            }}, (res) => {
                res.resume();  // 丢掉 body，只保留响应头
                resolve({status: res.statusCode ?? 0, headers: res.headers as Record<string, string | string[] | undefined>});
            });
            req.on('error', reject);
            req.setTimeout(8000, () => {
                req.destroy();
                reject(new Error('探测超时'));
            });
            req.end();
        });

        try {
            let current = url;
            for (let hop = 0; hop < 5; hop++) {
                const response = await request('HEAD', current);
                if (response.status >= 300 && response.status < 400) {
                    const location = response.headers.location;
                    const next = Array.isArray(location) ? location[0] : location;
                    if (!next) break;
                    current = new URL(next, current).toString();
                    continue;
                }
                const lengthHeader = response.headers['content-length'];
                const size = Number.parseInt(String(Array.isArray(lengthHeader) ? lengthHeader[0] : lengthHeader ?? ''), 10);
                if (Number.isFinite(size) && size > 0) {
                    const type = String(response.headers['content-type'] ?? '');
                    return {success: true, size, contentType: type};
                }
                break;
            }

            // HEAD 拿不到长度：用 Range 请求读 Content-Range 的总长度
            const ranged = await request('GET', current);
            const rangeHeader = ranged.headers['content-range'];
            const rangeText = String(Array.isArray(rangeHeader) ? rangeHeader[0] : rangeHeader ?? '');
            const match = /\/(\d+)\s*$/.exec(rangeText);
            if (match) {
                return {success: true, size: Number.parseInt(match[1], 10), contentType: String(ranged.headers['content-type'] ?? '')};
            }
            const lengthHeader = ranged.headers['content-length'];
            const size = Number.parseInt(String(Array.isArray(lengthHeader) ? lengthHeader[0] : lengthHeader ?? ''), 10);
            if (Number.isFinite(size) && size > 0) {
                return {success: true, size, contentType: String(ranged.headers['content-type'] ?? '')};
            }
            return {success: false, error: '响应头里没有文件大小信息'};
        } catch (error) {
            return {success: false, error: error instanceof Error ? error.message : String(error)};
        }
    }

    /**
     * 一次性拿到「直链 + 文件大小 / MIME」：解析直链（插件）后立刻探测响应头。
     *
     * 与 resolve + probe 两个 IPC 相比：
     * - 少一次跨进程往返；
     * - 直链解析失败时**不写错误日志**（搜索结果里逐行探测属于「尽力而为」，
     *   源不可用不应该刷屏），失败原因放在返回值的 error 里由渲染端决定怎么显示。
     */
    @IpcHandle('downloads:probeMedia')
    async probeMedia(payload: {
        sourceId: string;
        mediaItem: unknown;
        quality?: string;
        headers?: Record<string, string>;
    }): Promise<{
        success: boolean;
        url?: string;
        headers?: Record<string, string>;
        size?: number;
        contentType?: string;
        error?: string;
    }> {
        const sourceId = typeof payload?.sourceId === 'string' ? payload.sourceId.trim() : '';
        if (!sourceId) return {success: false, error: '缺少下载源 id'};
        if (!payload?.mediaItem || typeof payload.mediaItem !== 'object') {
            return {success: false, error: 'mediaItem 必须是对象'};
        }

        let resolved: {url?: string; headers?: Record<string, string>};
        try {
            resolved = await this.manager.resolve(
                sourceId,
                payload.mediaItem,
                typeof payload.quality === 'string' && payload.quality ? payload.quality : undefined
            );
        } catch (error) {
            // 期望内的失败：不刷日志，只把原因带回渲染端
            return {success: false, error: describeError(error)};
        }

        const url = typeof resolved?.url === 'string' ? resolved.url.trim() : '';
        if (!url) return {success: false, error: '插件没有返回可用直链'};

        const probed = await this.probe({url, headers: {...(resolved.headers ?? {}), ...(payload.headers ?? {})}});
        return {...probed, url, headers: resolved.headers};
    }

    /** 读取默认下载目录 */
    @IpcHandle('downloads:getDefaultDir')
    async getDefaultDir(): Promise<DownloadIpcResult<string>> {
        try {
            return {success: true, data: await this.manager.getDefaultDir()};
        } catch (error) {
            return this.fail(error);
        }
    }

    /** 设置默认下载目录 */
    @IpcHandle('downloads:setDefaultDir')
    async setDefaultDir(payload: {dir: string}): Promise<DownloadIpcResult<string>> {
        try {
            if (!payload || typeof payload.dir !== 'string' || !payload.dir.trim()) {
                return {success: false, error: '目录不能为空'};
            }
            return {success: true, data: await this.manager.setDefaultDir(payload.dir)};
        } catch (error) {
            return this.fail(error);
        }
    }

    /** 同一条错误只完整打一次，避免逐行探测失败时刷屏 */
    private readonly reportedErrors = new Set<string>();

    private fail(error: unknown): DownloadIpcResult<never> {
        const message = describeError(error);
        if (!this.reportedErrors.has(message)) {
            this.reportedErrors.add(message);
            console.error(`❌ [下载源] IPC 处理失败：${message}`);
        }
        return {success: false, error: message};
    }
}
