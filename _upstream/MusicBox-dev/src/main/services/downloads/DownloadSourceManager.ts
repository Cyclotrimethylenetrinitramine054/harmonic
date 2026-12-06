/**
 * 下载源管理器（主进程侧）
 *
 * 把「MusicFree 插件宿主」与「文件下载落盘」拼成一个对 IPC 友好的门面：
 * - 插件侧：list / install / remove / setEnabled / search / resolve（转发给 MusicFreePluginHost）
 * - 下载侧：save（流式写盘、断点续传、超时、中断后保留半截文件供下次续传）
 * - 设置侧：getDefaultDir / setDefaultDir（<userDataPath>/download-settings.json）
 *
 * userDataPath 由构造参数注入，不依赖 electron，可直接用 node 跑自测。
 */

import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import {pipeline} from 'stream/promises';
import {
    describeError,
    MusicFreeMediaSource,
    MusicFreePluginHost,
    MusicFreeSearchResult,
    PluginLogger,
    type DownloadSourceInfo
} from './MusicFreePluginHost';

/** 跟随重定向的最大跳数 */
const MAX_REDIRECTS = 5;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_FILE_NAME = 'download';

export interface DownloadSourceManagerOptions {
    /** Electron 的 app.getPath('userData') */
    userDataPath: string;
    /** 插件脚本求值超时（毫秒） */
    evalTimeoutMs?: number;
    /** 单次插件方法调用超时（毫秒） */
    invokeTimeoutMs?: number;
    /** 下载时两次收到数据之间的最大间隔（毫秒） */
    downloadIdleTimeoutMs?: number;
    /** 单次下载的总时长上限（毫秒） */
    downloadTotalTimeoutMs?: number;
    logger?: PluginLogger;
}

export interface SaveDownloadRequest {
    url: string;
    headers?: Record<string, string>;
    /** 目标目录；缺省时用 getDefaultDir() */
    targetDir?: string;
    fileName: string;
}

export interface SaveDownloadResult {
    success: boolean;
    filePath?: string;
    bytes?: number;
    error?: string;
}

export interface DownloadSettings {
    defaultDir?: string;
}

/** 文件名清洗：只保留 basename，并去掉 Windows 非法字符 */
export function sanitizeDownloadFileName(fileName: string): string {
    const raw = String(fileName ?? '').replace(/\\/g, '/');
    const base = path.basename(raw);
    let cleaned = base
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
        .replace(/^\.+/, '')
        .replace(/[. ]+$/g, '')
        .trim();
    if (!cleaned) cleaned = DEFAULT_FILE_NAME;

    // Windows 保留设备名：加前缀绕开
    const stem = cleaned.split('.')[0].toUpperCase();
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) {
        cleaned = `_${cleaned}`;
    }

    // 限制长度，但保留扩展名
    const ext = path.extname(cleaned);
    const stemLength = 120;
    if (cleaned.length > stemLength + ext.length) {
        cleaned = cleaned.slice(0, stemLength) + ext;
    }
    return cleaned;
}

/** 头信息归一化：丢掉空值，补一个默认 UA */
function normalizeHeaders(headers?: Record<string, string>): Record<string, string> {
    const result: Record<string, string> = {};
    if (headers && typeof headers === 'object') {
        for (const [key, value] of Object.entries(headers)) {
            if (typeof key !== 'string' || !key) continue;
            if (value === undefined || value === null || value === '') continue;
            result[key] = String(value);
        }
    }
    const hasUserAgent = Object.keys(result).some(key => key.toLowerCase() === 'user-agent');
    if (!hasUserAgent) result['User-Agent'] = 'MusicBox/0.2.6 (+download-source)';
    return result;
}

/** 从 URL 猜一个文件名（下载源常常不给建议文件名） */
function fileNameFromUrl(url: string): string {
    try {
        const parsed = new URL(url);
        const last = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() ?? '');
        if (last && last !== '/') return last;
    } catch {
        // URL 非法时走兜底
    }
    return DEFAULT_FILE_NAME;
}

/** 主动打断进行中的下载（响应与请求都要 destroy，否则 socket 会挂着） */
function abortDownload(request: http.ClientRequest | null, response: http.IncomingMessage | null, reason?: Error): void {
    if (reason) {
        response?.destroy(reason);
        request?.destroy(reason);
        return;
    }
    response?.destroy();
    request?.destroy();
}

/** 把底层 socket 的通用错误翻译成人话，便于渲染端直接展示 */
function describeTransferError(error: unknown): string {
    const message = describeError(error);
    if (/aborted|premature close|ECONNRESET|socket hang up|EPIPE/i.test(message)) {
        return '连接被中断（下载不完整）';
    }
    return message;
}

/** `.part` 半截文件后缀：固定命名，上一次中断留下的文件下次才能被找到并接着下 */
const PART_SUFFIX = '.part';
/** 并发下载用的序号（同一目标被同时下载两次时用于生成唯一半截文件名） */
let partSerial = 0;
/** 进程内正在被写入的 `.part` 路径（同一路径不允许两份数据交错追加） */
const activePartPaths = new Set<string>();

/** 去掉调用方给的 Range 头（大小写不敏感），续传与否完全由本地半截文件长度决定 */
function stripRangeHeader(headers: Record<string, string>): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === 'range') continue;
        result[key] = value;
    }
    return result;
}

/**
 * 续传用的 Range 头：`bytes=<size>-` 表示从本地已有长度一直取到文件末尾。
 * 本地长度为 0（没有半截文件）时不带 Range，返回 null。
 */
export function buildRangeHeader(localSize: number): string | null {
    if (!Number.isFinite(localSize) || localSize <= 0) return null;
    return `bytes=${Math.floor(localSize)}-`;
}

export interface ContentRangeInfo {
    // 响应体在完整文件中的起始偏移；416 越界形态（前缀 bytes 星号）拿不到，为 null
    start: number | null;
    end: number | null;
    // 完整文件总长；未知（星号）或缺失时为 null
    total: number | null;
}

/**
 * 解析 Content-Range，支持三种形态：
 * - 完整区间 `bytes 100-199/200`；
 * - 总长未知 `bytes 100-199/星号`；
 * - 416 越界 `bytes 星号/200`。
 */
export function parseContentRange(value: unknown): ContentRangeInfo | null {
    const text = Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '');
    const matched = /^\s*bytes\s+(?:(\d+)-(\d+)|\*)\s*\/\s*(\d+|\*)\s*$/i.exec(text);
    if (!matched) return null;
    const toNumber = (raw: string | undefined): number | null => {
        if (raw === undefined || raw === '*') return null;
        const parsed = Number.parseInt(raw, 10);
        return Number.isFinite(parsed) ? parsed : null;
    };
    return {
        start: toNumber(matched[1]),
        end: toNumber(matched[2]),
        total: toNumber(matched[3])
    };
}

/** 响应头里的数字解析（Node 的 header 值可能是数组），拿不到返回 null */
function parseHeaderNumber(value: unknown): number | null {
    const text = Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '');
    const parsed = Number.parseInt(text, 10);
    return Number.isFinite(parsed) ? parsed : null;
}

export type DownloadWriteMode = 'append' | 'overwrite';

/** 一次响应该怎么落盘（纯逻辑，便于单测） */
export interface DownloadResponsePlan {
    /** append 追加写（续传）；overwrite 覆盖写（从头下载） */
    mode: DownloadWriteMode;
    /** 本次响应体在完整文件里的起始偏移（overwrite 恒为 0） */
    offset: number;
    /** 完整文件应有的大小；无法确定时为 null（跳过最终大小校验，不硬失败） */
    totalBytes: number | null;
    /** 本次是否真的在续传 */
    resumed: boolean;
    /** 不能安全拼接、需要换一次不带 Range 的请求从头下载 */
    restart: boolean;
    /** 需要打 warn 的中文原因 */
    warn?: string;
}

/**
 * 根据「响应状态 + 响应头 + 本地已有长度」决定写盘方式与最终总大小。
 *
 * 三个分支：
 * - 206 Partial Content：Content-Range 起点必须等于本地长度 → 追加写；
 *   续传时 content-length 只是剩余字节数，总大小优先取 Content-Range 的 total，
 *   其次取「本地已有 + content-length」，都没有就不校验（不硬失败）。
 * - 200 OK：服务端不支持 / 忽略了 Range，响应体是完整文件 → 覆盖写，已下载部分作废。
 * - 206 缺 Content-Range / 起点与本地不一致：不能安全拼接 → restart，退回从头下载
 *   （HTTP 416 由调用方的状态码分支直接重试，不会进到这里）。
 */
export function planDownloadResponse(
    status: number,
    contentRangeHeader: unknown,
    contentLengthHeader: unknown,
    localSize: number
): DownloadResponsePlan {
    const local = Number.isFinite(localSize) && localSize > 0 ? Math.floor(localSize) : 0;
    const range = parseContentRange(contentRangeHeader);
    const contentLength = parseHeaderNumber(contentLengthHeader);

    if (status === 206) {
        if (range === null || range.start === null) {
            // 206 却不给 Content-Range：无法确认追加点，硬拼只会得到错位文件
            return {
                mode: 'overwrite',
                offset: 0,
                totalBytes: contentLength,
                resumed: false,
                restart: true,
                warn: '服务端返回 206 但缺少 Content-Range，已退回从头下载'
            };
        }
        if (range.start !== local) {
            // 起点与本地不一致：半截文件可能来自别的版本 / 别的下载任务，追加会拼出坏文件
            return {
                mode: 'overwrite',
                offset: 0,
                totalBytes: range.total,
                resumed: false,
                restart: true,
                warn: `续传偏移不匹配（本地 ${local} 字节，服务端从 ${range.start} 字节返回），已退回从头下载`
            };
        }
        const totalBytes = range.total ?? (contentLength !== null ? local + contentLength : null);
        return {
            mode: local > 0 ? 'append' : 'overwrite',
            offset: local,
            totalBytes,
            resumed: local > 0,
            restart: false
        };
    }

    if (status === 200) {
        // 服务端忽略了 Range（或本来就没带）：响应体是完整文件，只能覆盖写
        return {
            mode: 'overwrite',
            offset: 0,
            totalBytes: contentLength,
            resumed: false,
            restart: false,
            warn: local > 0 ? `服务端不支持断点续传（HTTP 200），已丢弃已有的 ${local} 字节并从头下载` : undefined
        };
    }

    // 其它状态码由调用方按既有错误路径处理，这里只给一个中性结果
    return {
        mode: 'overwrite',
        offset: 0,
        totalBytes: contentLength,
        resumed: false,
        restart: false
    };
}

/** 读取 `.part` 现有大小：不存在 / 不是普通文件 / 读失败都按 0 处理 */
async function readPartSize(partPath: string): Promise<number> {
    try {
        const stat = await fs.promises.stat(partPath);
        return stat.isFile() && stat.size > 0 ? stat.size : 0;
    } catch {
        return 0;
    }
}

/** 选定 `.part` 路径：默认固定命名以便续传；同一目标已在下载时退回唯一名，避免两份数据交错 */
function acquirePartPath(filePath: string): string {
    const preferred = `${filePath}${PART_SUFFIX}`;
    if (!activePartPaths.has(preferred)) {
        activePartPaths.add(preferred);
        return preferred;
    }
    partSerial += 1;
    const unique = `${filePath}.${process.pid}-${Date.now()}-${partSerial}${PART_SUFFIX}`;
    activePartPaths.add(unique);
    return unique;
}

interface DownloadOperationOptions {
    headers: Record<string, string>;
    idleTimeoutMs: number;
    totalTimeoutMs: number;
    onProgress?: (bytes: number) => void;
    /** 续传 / 保留半截文件这类决策需要打到日志里 */
    logger?: PluginLogger;
}

/**
 * 流式下载到文件（支持断点续传）。
 *
 * 续传规则：
 * - `.part` 已存在且长度 > 0 → 请求带 `Range: bytes=<size>-`；
 * - 206 → `{flags:"a"}` 追加写，并校验 Content-Range 起点与本地长度一致；
 * - 200 → `{flags:"w"}` 覆盖写（服务端不支持 Range）；
 * - 416 / 起点不一致 / 206 缺 Content-Range → 丢掉续传状态，换一次不带 Range 的请求从头下载。
 *
 * 失败路径：destroy 请求/响应 → **保留**已有内容的 `.part`（供下次续传）→ reject，
 * 只有 `.part` 为空时才删掉。重定向沿用同一份请求头，Range 因此会跟到最终 URL。
 *
 * 返回写入的总字节数（续传时含本地已有部分）。
 */
async function downloadToFile(url: string, filePath: string, options: DownloadOperationOptions): Promise<number> {
    const partPath = acquirePartPath(filePath);
    let activeRequest: http.ClientRequest | null = null;
    let activeResponse: http.IncomingMessage | null = null;
    /** 主动打断时记录原因，避免上层只看到 socket 的 "aborted" */
    let abortReason: string | null = null;

    /** 失败收尾：有内容的半截文件保留（下次续传），空的删掉，避免留垃圾 */
    const cleanupPartFile = async (): Promise<void> => {
        const size = await readPartSize(partPath);
        if (size > 0) {
            options.logger?.('warn', `⚠️ [下载源] 下载中断，已保留 ${size} 字节半截文件供下次续传：${path.basename(partPath)}`);
            return;
        }
        try {
            await fs.promises.unlink(partPath);
        } catch {
            // 半截文件可能还没创建，忽略
        }
    };

    const work = (async (): Promise<number> => {
        // 已有半截文件 → 记下长度，本轮请求带上 Range
        let localSize = await readPartSize(partPath);
        if (localSize > 0) {
            options.logger?.('info', `🔄 [下载源] 发现未完成的下载（${localSize} 字节），尝试断点续传`);
        }

        // 最多两轮：第一轮按续传处理；服务端拒绝或偏移不符时，第二轮丢掉 Range 从头下载
        downloadAttempt: for (let attempt = 0; attempt < 2; attempt++) {
            let currentUrl = url;
            // 每轮重建请求头：Range 只加在当前轮；重定向复用同一个对象，Range 因此会跟到最终 URL
            const requestHeaders = stripRangeHeader(options.headers);
            const rangeHeader = buildRangeHeader(localSize);
            if (rangeHeader) requestHeaders.Range = rangeHeader;

            for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
                let parsed: URL;
                try {
                    parsed = new URL(currentUrl);
                } catch {
                    throw new Error(`无效的下载地址：${currentUrl}`);
                }
                if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                    throw new Error(`仅支持 http/https 下载，收到 ${parsed.protocol}`);
                }

                const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
                    const client = parsed.protocol === 'https:' ? https : http;
                    const request = client.request(
                        parsed,
                        {method: 'GET', headers: requestHeaders},
                        res => resolve(res)
                    );
                    activeRequest = request;
                    request.on('error', error => reject(error));
                    request.setTimeout(options.idleTimeoutMs, () => {
                        abortReason = `下载超时（${options.idleTimeoutMs}ms 无数据）`;
                        request.destroy(new Error(abortReason));
                    });
                    request.end();
                });
                activeResponse = response;

                const status = response.statusCode ?? 0;
                if (REDIRECT_STATUS.has(status)) {
                    const location = response.headers.location;
                    response.resume();
                    activeResponse = null;
                    if (!location) throw new Error(`HTTP ${status} 响应缺少 Location`);
                    currentUrl = new URL(location, parsed).toString();
                    continue;
                }

                if (status === 416) {
                    // Range 越界：半截文件可能已经完整或已损坏，续传没有意义
                    response.resume();
                    activeResponse = null;
                    if (!rangeHeader || attempt > 0) throw new Error('下载失败：HTTP 416（服务端拒绝续传区间）');
                    options.logger?.('warn', '⚠️ [下载源] 续传区间被服务端拒绝（HTTP 416），改为从头下载');
                    localSize = 0;
                    continue downloadAttempt;
                }

                if (status < 200 || status >= 300) {
                    response.resume();
                    activeResponse = null;
                    throw new Error(`下载失败：HTTP ${status}`);
                }

                const plan = planDownloadResponse(
                    status,
                    response.headers['content-range'],
                    response.headers['content-length'],
                    localSize
                );
                if (plan.restart) {
                    // 偏移不一致等：不能拼接，换一次不带 Range 的请求从头来（第二轮还不行就报错）
                    response.resume();
                    activeResponse = null;
                    if (attempt > 0) throw new Error(plan.warn ?? `下载失败：HTTP ${status}`);
                    options.logger?.('warn', `⚠️ [下载源] ${plan.warn ?? '无法续传'}，改为从头下载`);
                    localSize = 0;
                    continue downloadAttempt;
                }
                if (plan.warn) options.logger?.('warn', `⚠️ [下载源] ${plan.warn}`);
                if (plan.resumed) options.logger?.('info', `🔄 [下载源] 从 ${plan.offset} 字节处续传`);

                let received = 0;
                response.on('data', (chunk: Buffer) => {
                    received += chunk.length;
                    // 续传时进度按完整文件算，渲染端才能显示合理的百分比
                    options.onProgress?.(plan.offset + received);
                });
                // 只有 206 且起点对得上才追加；其余一律覆盖，避免把完整文件拼到半截文件后面
                const writer = fs.createWriteStream(partPath, {flags: plan.mode === 'append' ? 'a' : 'w'});
                try {
                    await pipeline(response, writer);
                } catch (error) {
                    // 主动打断时用我们自己的原因；否则把 socket 错误翻译成人话
                    throw new Error(abortReason ?? describeTransferError(error));
                } finally {
                    activeResponse = null;
                }

                const actualBytes = plan.offset + received;
                if (plan.totalBytes !== null && actualBytes !== plan.totalBytes) {
                    // 有确定的总大小就必须校验：连接提前结束 / 拼接错误都会在这里暴露
                    throw new Error(`下载不完整：期望 ${plan.totalBytes} 字节，实际 ${actualBytes} 字节`);
                }
                if (actualBytes === 0) throw new Error('下载内容为空');

                // 落盘大小再核一次，确认写流没有静默丢数据
                const fileSize = await readPartSize(partPath);
                if (plan.totalBytes !== null && fileSize !== plan.totalBytes) {
                    throw new Error(`下载不完整：文件实际 ${fileSize} 字节，期望 ${plan.totalBytes} 字节`);
                }

                await fs.promises.rename(partPath, filePath);
                return actualBytes;
            }

            // 内层循环跑满（既没 return 也没 continue downloadAttempt）→ 跳转次数超限
            throw new Error(`重定向次数超过 ${MAX_REDIRECTS} 次`);
        }
        throw new Error('下载失败：放弃续传后仍未完成');
    })();

    let totalTimer: NodeJS.Timeout | null = null;
    const deadline = new Promise<never>((_resolve, reject) => {
        totalTimer = setTimeout(() => {
            const error = new Error(`下载超时（超过 ${options.totalTimeoutMs}ms）`);
            abortReason = error.message;
            abortDownload(activeRequest, activeResponse, error);
            reject(error);
        }, options.totalTimeoutMs);
    });

    try {
        return await Promise.race([work, deadline]);
    } catch (error) {
        abortDownload(activeRequest, activeResponse);
        // 等 work 收尾（销毁 socket 后它会很快失败），确保写流已关闭再处理半截文件
        await work.catch(() => undefined);
        await cleanupPartFile();
        throw new Error(abortReason ?? describeTransferError(error));
    } finally {
        if (totalTimer) clearTimeout(totalTimer);
        // 释放进程内互斥，让后续（含续传）下载可以复用同一个 `.part`
        activePartPaths.delete(partPath);
        // work 可能晚于 deadline 结束，兜底吞掉它的后续异常
        void work.catch(() => undefined);
    }
}

/**
 * 下载源管理器
 */
export class DownloadSourceManager {
    readonly userDataPath: string;
    readonly host: MusicFreePluginHost;

    private readonly settingsFile: string;
    private readonly idleTimeoutMs: number;
    private readonly totalTimeoutMs: number;
    private readonly logger: PluginLogger;
    private settings: DownloadSettings | null = null;

    constructor(options: DownloadSourceManagerOptions) {
        if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
            throw new Error('DownloadSourceManager 需要有效的 userDataPath');
        }
        this.userDataPath = path.resolve(options.userDataPath);
        this.settingsFile = path.join(this.userDataPath, 'download-settings.json');
        this.host = new MusicFreePluginHost({
            userDataPath: this.userDataPath,
            evalTimeoutMs: options.evalTimeoutMs,
            invokeTimeoutMs: options.invokeTimeoutMs,
            logger: options.logger
        });
        this.idleTimeoutMs = typeof options.downloadIdleTimeoutMs === 'number' && options.downloadIdleTimeoutMs > 0
            ? options.downloadIdleTimeoutMs
            : DEFAULT_IDLE_TIMEOUT_MS;
        this.totalTimeoutMs = typeof options.downloadTotalTimeoutMs === 'number' && options.downloadTotalTimeoutMs > 0
            ? options.downloadTotalTimeoutMs
            : DEFAULT_TOTAL_TIMEOUT_MS;
        const fallbackLogger: PluginLogger = (level, message) => {
            if (level === 'error') console.error(message);
            else if (level === 'warn') console.warn(message);
            else console.log(message);
        };
        this.logger = options.logger ?? fallbackLogger;
    }

    /** 列出已安装下载源（含运行期装载状态） */
    async list(): Promise<DownloadSourceInfo[]> {
        return this.host.list();
    }

    /** 安装 / 更新插件（payload.fileName 只用于生成 id 兜底） */
    async install(payload: {code: string; fileName?: string}): Promise<DownloadSourceInfo> {
        if (!payload || typeof payload !== 'object') throw new Error('缺少安装参数');
        return this.host.install({code: payload.code, fileName: payload.fileName});
    }

    /** 卸载插件 */
    async remove(id: string): Promise<{removed: boolean; id: string}> {
        return this.host.remove(id);
    }

    /** 启用 / 禁用插件 */
    async setEnabled(id: string, enabled: boolean): Promise<DownloadSourceInfo> {
        return this.host.setEnabled(id, enabled);
    }

    /** 搜索：原样返回插件的 {isEnd, data:[...]} */
    async search(sourceId: string, keyword: string, page = 1, type?: string): Promise<MusicFreeSearchResult> {
        return this.host.search(sourceId, keyword, page, type);
    }

    /** 解析媒体直链：原样返回 {url, headers?, quality?} */
    async resolve(sourceId: string, mediaItem: any, quality?: string): Promise<MusicFreeMediaSource> {
        return this.host.resolve(sourceId, mediaItem, quality);
    }

    /** 可选能力：歌词（插件未实现时抛错） */
    async lyric(sourceId: string, mediaItem: any): Promise<unknown> {
        return this.host.lyric(sourceId, mediaItem);
    }

    /** 默认下载目录：设置里的值，缺省 <userDataPath>/downloads */
    async getDefaultDir(): Promise<string> {
        const settings = await this.readSettings();
        const configured = typeof settings.defaultDir === 'string' && settings.defaultDir.trim()
            ? settings.defaultDir.trim()
            : '';
        const fallback = path.join(this.userDataPath, 'downloads');
        const candidate = configured || fallback;
        try {
            await fs.promises.mkdir(candidate, {recursive: true});
            return candidate;
        } catch (error) {
            if (candidate === fallback) throw new Error(`创建默认下载目录失败：${describeError(error)}`);
            this.logger('warn', `⚠️ [下载源] 设置里的下载目录不可用，回退默认目录：${describeError(error)}`);
            await fs.promises.mkdir(fallback, {recursive: true});
            return fallback;
        }
    }

    /** 设置默认下载目录：必须是可写目录，校验通过才落盘 */
    async setDefaultDir(dir: string): Promise<string> {
        if (typeof dir !== 'string' || !dir.trim()) throw new Error('默认下载目录不能为空');
        const raw = dir.trim();
        const resolved = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(this.userDataPath, raw);
        await fs.promises.mkdir(resolved, {recursive: true});
        const stat = await fs.promises.stat(resolved);
        if (!stat.isDirectory()) throw new Error(`路径不是目录：${resolved}`);

        // 写探针比 access(W_OK) 可靠，能真正验证 ACL
        const probeFile = path.join(resolved, `.musicbox-write-test-${process.pid}-${Date.now()}`);
        try {
            await fs.promises.writeFile(probeFile, 'ok', 'utf8');
        } finally {
            try {
                await fs.promises.unlink(probeFile);
            } catch {
                // 探针删除失败不影响结论
            }
        }

        this.settings = {defaultDir: resolved};
        await this.writeSettings();
        this.logger('info', `📁 [下载源] 默认下载目录已设置为 ${resolved}`);
        return resolved;
    }

    /**
     * 保存下载：流式写盘 + 超时 + 失败清理。
     * 失败不抛错，返回 {success:false, error}，方便渲染端直接展示。
     */
    async save(request: SaveDownloadRequest): Promise<SaveDownloadResult> {
        let targetPath = '';
        try {
            if (!request || typeof request !== 'object') throw new Error('缺少下载参数');
            const url = typeof request.url === 'string' ? request.url.trim() : '';
            if (!url) throw new Error('下载地址为空');

            const targetDir = typeof request.targetDir === 'string' && request.targetDir.trim()
                ? path.resolve(request.targetDir.trim())
                : await this.getDefaultDir();
            await fs.promises.mkdir(targetDir, {recursive: true});

            const suggested = typeof request.fileName === 'string' && request.fileName.trim()
                ? request.fileName
                : fileNameFromUrl(url);
            const fileName = sanitizeDownloadFileName(suggested);
            targetPath = await this.pickAvailablePath(targetDir, fileName);

            const bytes = await downloadToFile(url, targetPath, {
                headers: normalizeHeaders(request.headers),
                idleTimeoutMs: this.idleTimeoutMs,
                totalTimeoutMs: this.totalTimeoutMs,
                logger: this.logger
            });
            this.logger('info', `✅ [下载源] 已保存 ${path.basename(targetPath)}（${bytes} 字节）`);
            return {success: true, filePath: targetPath, bytes};
        } catch (error) {
            // 极端情况下 rename 之外还会残留临时文件，这里再兜一层
            if (targetPath) {
                try {
                    await fs.promises.unlink(targetPath);
                } catch {
                    // 目标文件可能根本没生成
                }
            }
            const message = describeError(error);
            this.logger('error', `❌ [下载源] 下载失败：${message}`);
            return {success: false, error: message};
        }
    }

    /** 卸载全部插件运行时 */
    dispose(): void {
        this.host.dispose();
    }

    /** 同名文件不覆盖，自动追加 (1)(2)… */
    private async pickAvailablePath(dir: string, fileName: string): Promise<string> {
        const ext = path.extname(fileName);
        const stem = fileName.slice(0, fileName.length - ext.length) || DEFAULT_FILE_NAME;
        for (let index = 0; index < 1000; index++) {
            const candidate = path.join(dir, index === 0 ? `${stem}${ext}` : `${stem} (${index})${ext}`);
            const relative = path.relative(dir, candidate);
            if (relative.startsWith('..') || path.isAbsolute(relative)) {
                throw new Error('目标文件名非法');
            }
            try {
                await fs.promises.access(candidate);
            } catch {
                return candidate;
            }
        }
        throw new Error('目标目录中同名文件过多');
    }

    private async readSettings(): Promise<DownloadSettings> {
        if (this.settings) return this.settings;
        try {
            const text = await fs.promises.readFile(this.settingsFile, 'utf8');
            const parsed: unknown = JSON.parse(text);
            this.settings = parsed && typeof parsed === 'object' ? (parsed as DownloadSettings) : {};
        } catch {
            this.settings = {};
        }
        return this.settings;
    }

    private async writeSettings(): Promise<void> {
        const payload = JSON.stringify(this.settings ?? {}, null, 4);
        await fs.promises.mkdir(this.userDataPath, {recursive: true});
        const tempPath = `${this.settingsFile}.tmp`;
        await fs.promises.writeFile(tempPath, payload, 'utf8');
        await fs.promises.rename(tempPath, this.settingsFile);
    }
}
