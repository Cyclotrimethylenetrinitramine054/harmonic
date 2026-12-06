/**
 * MusicFree 插件宿主（主进程侧）
 *
 * 职责：把用户提供的 MusicFree 插件（一个 .js 文本）在 vm 沙箱里按 CommonJS 执行，
 * 拿到插件导出的 search / getMediaSource 等能力，并维护 <userDataPath>/download-plugins
 * 目录下的插件文件与 sources.json 清单。
 *
 * 设计约束：
 * - 插件代码是「外来不可信代码」：只能用白名单里的 require（axios / cheerio / crypto-js …），
 *   拿不到 fs、child_process 等危险模块；
 * - 单个插件加载或执行失败只影响它自己：错误被捕获后记录在运行时状态里，绝不向主进程抛；
 * - userDataPath 由构造参数注入，不依赖 electron 的 app 对象，便于用纯 node 跑自测。
 */

import * as fs from 'fs';
import * as path from 'path';
import * as util from 'util';
import * as vm from 'vm';
import {createRequire} from 'module';

/** 用宿主自己的解析上下文加载插件依赖，避免插件自行拼接路径 */
const hostRequire = createRequire(__filename);

/** 允许插件 require 的模块白名单：MusicFree 插件生态最常用的几个 + Node 基础模块 */
const MODULE_WHITELIST: ReadonlySet<string> = new Set([
    // MusicFree 插件模板里最常见的三方依赖
    'axios',
    'cheerio',
    'crypto-js',
    'dayjs',
    'qs',
    'big-integer',
    // 官方 bilibili 等插件会 require('he') 做 HTML 实体解码
    'he',
    'html-entities',
    // Node 内置的基础模块（node: 前缀与旧写法都放行）
    'crypto',
    'node:crypto',
    'url',
    'node:url',
    'querystring',
    'node:querystring'
]);

const DEFAULT_EVAL_TIMEOUT_MS = 15_000;
const DEFAULT_INVOKE_TIMEOUT_MS = 30_000;
const MAX_PLUGIN_CODE_BYTES = 8 * 1024 * 1024;

export type PluginLogLevel = 'info' | 'warn' | 'error';
export type PluginLogger = (level: PluginLogLevel, message: string) => void;

/** 默认日志走主进程控制台，保留项目「emoji 前缀」的写法 */
const defaultLogger: PluginLogger = (level, message) => {
    if (level === 'error') console.error(message);
    else if (level === 'warn') console.warn(message);
    else console.log(message);
};

/**
 * 统一把任意 catch 到的值转成可读文本。
 *
 * 注意：插件代码跑在 vm 沙箱里，沙箱里 new 出来的 Error 不是宿主 realm 的
 * `instanceof Error`，直接 JSON.stringify 只会得到 `{}`（message 是不可枚举属性）。
 * 所以这里按「鸭子类型」先读 message，再退回 JSON / String。
 */
export function describeError(error: unknown): string {
    if (error === null || error === undefined) return '未知错误';
    if (typeof error === 'string') return error;
    if (error instanceof Error) return error.message || error.name;

    if (typeof error === 'object') {
        const candidate = error as {message?: unknown; name?: unknown; code?: unknown; reason?: unknown};
        if (typeof candidate.message === 'string' && candidate.message.trim()) return candidate.message;
        if (typeof candidate.reason === 'string' && candidate.reason.trim()) return candidate.reason;
        if (typeof candidate.code === 'string' && candidate.code.trim()) return candidate.code;
        try {
            const json = JSON.stringify(error);
            if (json && json !== '{}') return json;
        } catch {
            // 循环引用等序列化失败，走下面的兜底
        }
        return '未知错误（插件抛出了无法序列化的对象）';
    }

    return String(error);
}

/**
 * MusicFree 插件导出形态
 *
 * 协议参考 MusicFree 官方插件模板：platform / version 是元数据，
 * search / getMediaSource 是播放链路必需的，其余是可选的增强能力。
 */
export interface MusicFreePluginModule {
    platform?: string;
    version?: string;
    name?: string;
    srcUrl?: string;
    primaryKey?: string[];
    supportedSearchType?: string[];
    search?: (query: string, page: number, type?: string) => unknown;
    getMediaSource?: (mediaItem: any, quality?: string) => unknown;
    getLyric?: (mediaItem: any) => unknown;
    getMusicInfo?: (mediaItem: any) => unknown;
    getAlbumInfo?: (...args: any[]) => unknown;
    getMusicSheetInfo?: (...args: any[]) => unknown;
    getArtistWorks?: (...args: any[]) => unknown;
}

/** search() 的返回：{isEnd, data:[...]}，宿主原样透传，不重排字段 */
export interface MusicFreeSearchResult {
    isEnd?: boolean;
    data?: any[];
    [key: string]: any;
}

/** getMediaSource() 的返回：url 必需，headers / quality 等附加字段原样保留 */
export interface MusicFreeMediaSource {
    url: string;
    headers?: Record<string, string>;
    quality?: string;
    [key: string]: any;
}

/** 清单条目（sources.json 的每一项） */
export interface DownloadSourceRecord {
    id: string;
    name: string;
    platform: string;
    version: string;
    enabled: boolean;
    installedAt: string;
    /** 插件文件名（插件目录下），便于重装时定位与卸载 */
    file: string;
}

/** 返回给渲染端的条目：清单字段 + 运行期状态 */
export interface DownloadSourceInfo extends DownloadSourceRecord {
    /** 是否已在本次进程内成功装载过 */
    loaded: boolean;
    /** 装载失败原因（装载成功后清空） */
    error?: string;
    /** 插件实际实现了哪些方法 */
    methods: string[];
}

export interface MusicFreePluginHostOptions {
    /** Electron 的 app.getPath('userData') */
    userDataPath: string;
    /** 插件脚本求值超时（毫秒） */
    evalTimeoutMs?: number;
    /** 单次插件方法调用超时（毫秒） */
    invokeTimeoutMs?: number;
    logger?: PluginLogger;
}

export interface LoadPluginOptions {
    label: string;
    evalTimeoutMs: number;
    logger: PluginLogger;
}

/** 插件 id 归一化：只保留小写字母、数字、下划线、连字符 */
export function sanitizePluginId(text: string): string {
    return String(text ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64);
}

/** 带超时的 Promise 包装：插件里的网络请求可能永远不返回 */
function withTimeout<T>(task: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} 超时（${timeoutMs}ms）`)), timeoutMs);
        task.then(
            value => {
                clearTimeout(timer);
                resolve(value);
            },
            error => {
                clearTimeout(timer);
                reject(error);
            }
        );
    });
}

/** 沙箱里的定时器：统一托管，dispose 时全部清掉，避免插件留下悬挂计时器 */
interface TimerHost {
    setTimeout: (handler: (...args: any[]) => void, timeout?: number, ...args: any[]) => NodeJS.Timeout;
    clearTimeout: (handle: NodeJS.Timeout) => void;
    setInterval: (handler: (...args: any[]) => void, timeout?: number, ...args: any[]) => NodeJS.Timeout;
    clearInterval: (handle: NodeJS.Timeout) => void;
    clearAll: () => void;
}

function createTimerHost(): TimerHost {
    const timeoutHandles = new Set<NodeJS.Timeout>();
    const intervalHandles = new Set<NodeJS.Timeout>();
    return {
        setTimeout(handler, timeout, ...args) {
            const handle = globalThis.setTimeout(handler, timeout, ...args);
            timeoutHandles.add(handle);
            return handle;
        },
        clearTimeout(handle) {
            if (!handle) return;
            timeoutHandles.delete(handle);
            globalThis.clearTimeout(handle);
        },
        setInterval(handler, timeout, ...args) {
            const handle = globalThis.setInterval(handler, timeout, ...args);
            intervalHandles.add(handle);
            return handle;
        },
        clearInterval(handle) {
            if (!handle) return;
            intervalHandles.delete(handle);
            globalThis.clearInterval(handle);
        },
        clearAll() {
            for (const handle of timeoutHandles) globalThis.clearTimeout(handle);
            for (const handle of intervalHandles) globalThis.clearInterval(handle);
            timeoutHandles.clear();
            intervalHandles.clear();
        }
    };
}

/** 执行完成后的插件模块 + 元数据 */
export interface LoadedPluginModule {
    module: MusicFreePluginModule;
    platform: string;
    name: string;
    version: string;
    methods: string[];
    dispose: () => void;
}

/**
 * 在独立 vm 上下文里按 CommonJS 执行插件源码。
 *
 * @throws 脚本语法错误、运行期异常、未实现 search() 时抛出
 */
export function loadPluginModule(code: string, options: LoadPluginOptions): LoadedPluginModule {
    const {label, evalTimeoutMs, logger} = options;
    const timers = createTimerHost();
    const moduleObject: {exports: any} = {exports: {}};

    /** 插件侧 console：带插件名转发到宿主日志，避免污染输出格式 */
    const forwardedConsole = {
        log: (...args: any[]) => logger('info', `📥 [下载源 ${label}] ${util.format(...args)}`),
        info: (...args: any[]) => logger('info', `📥 [下载源 ${label}] ${util.format(...args)}`),
        warn: (...args: any[]) => logger('warn', `⚠️ [下载源 ${label}] ${util.format(...args)}`),
        error: (...args: any[]) => logger('error', `❌ [下载源 ${label}] ${util.format(...args)}`),
        debug: (...args: any[]) => logger('info', `🐞 [下载源 ${label}] ${util.format(...args)}`),
        trace: (...args: any[]) => logger('info', `🐞 [下载源 ${label}] ${util.format(...args)}`)
    };

    const sandboxRequire = (specifier: string): unknown => {
        if (typeof specifier !== 'string' || !specifier) {
            throw new TypeError('require() 只接受非空字符串');
        }
        if (!MODULE_WHITELIST.has(specifier)) {
            throw new Error(`插件不允许 require 模块「${specifier}」`);
        }
        return hostRequire(specifier);
    };

    const sandbox: Record<string, any> = {
        module: moduleObject,
        exports: moduleObject.exports,
        require: sandboxRequire,
        console: forwardedConsole,
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
        setInterval: timers.setInterval,
        clearInterval: timers.clearInterval,
        Buffer,
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        // 只给最小可用的 process 视图，避免插件摸到宿主环境
        process: {
            env: {},
            platform: process.platform,
            arch: process.arch,
            version: process.version,
            versions: process.versions
        }
    };
    sandbox.global = sandbox;

    const context = vm.createContext(sandbox, {name: `musicfree-plugin:${label}`});
    try {
        const script = new vm.Script(code, {filename: `${label}.js`});
        script.runInContext(context, {timeout: evalTimeoutMs});
    } catch (error) {
        timers.clearAll();
        throw new Error(`插件脚本执行失败：${describeError(error)}`);
    }

    // CommonJS：优先 module.exports；同时兼容 Babel/ESM 转译出来的 {default: ...}
    let exported: any = moduleObject.exports;
    if (exported && typeof exported === 'object' && exported.__esModule && exported.default) {
        exported = exported.default;
    }
    if (!exported || (typeof exported !== 'object' && typeof exported !== 'function')) {
        timers.clearAll();
        throw new Error('插件没有导出对象（module.exports 为空）');
    }

    const plugin = exported as MusicFreePluginModule;
    const methods = Object.keys(plugin).filter(key => typeof (plugin as any)[key] === 'function');
    if (!methods.includes('search')) {
        timers.clearAll();
        throw new Error('插件未导出 search()，不符合 MusicFree 插件协议');
    }

    const platform = typeof plugin.platform === 'string' && plugin.platform.trim() ? plugin.platform.trim() : label;
    if (!(typeof plugin.platform === 'string' && plugin.platform.trim())) {
        logger('warn', `⚠️ [下载源 ${label}] 未声明 platform，回退为「${platform}」`);
    }
    if (!methods.includes('getMediaSource')) {
        logger('warn', `⚠️ [下载源 ${label}] 未实现 getMediaSource()，只能搜索不能下载`);
    }

    return {
        module: plugin,
        platform,
        name: typeof plugin.name === 'string' && plugin.name.trim() ? plugin.name.trim() : platform,
        version: typeof plugin.version === 'string' && plugin.version.trim() ? plugin.version.trim() : '0.0.0',
        methods,
        dispose: () => {
            timers.clearAll();
            moduleObject.exports = {};
        }
    };
}

/** 单个插件实例：包住模块，负责超时、错误上下文与卸载 */
export class MusicFreePluginRuntime {
    readonly id: string;
    readonly platform: string;
    readonly name: string;
    readonly version: string;
    readonly methods: string[];

    private readonly plugin: MusicFreePluginModule;
    private readonly invokeTimeoutMs: number;
    private readonly disposeModule: () => void;
    private disposed = false;

    constructor(id: string, loaded: LoadedPluginModule, invokeTimeoutMs: number) {
        this.id = id;
        this.platform = loaded.platform;
        this.name = loaded.name;
        this.version = loaded.version;
        this.methods = loaded.methods;
        this.plugin = loaded.module;
        this.invokeTimeoutMs = invokeTimeoutMs;
        this.disposeModule = loaded.dispose;
    }

    has(method: string): boolean {
        return this.methods.includes(method);
    }

    /** 调用插件方法，统一加超时与错误上下文 */
    async call<T = any>(method: string, args: any[] = []): Promise<T> {
        if (this.disposed) throw new Error(`下载源 ${this.id} 已卸载`);
        const fn = (this.plugin as any)[method];
        if (typeof fn !== 'function') {
            throw new Error(`下载源 ${this.id} 未实现 ${method}()`);
        }
        let result: unknown;
        try {
            result = fn.apply(this.plugin, args);
        } catch (error) {
            throw new Error(`下载源 ${this.id} 的 ${method}() 执行失败：${describeError(error)}`);
        }
        try {
            return await withTimeout(Promise.resolve(result) as Promise<T>, this.invokeTimeoutMs, `下载源 ${this.id} 的 ${method}()`);
        } catch (error) {
            throw new Error(describeError(error));
        }
    }

    /**
     * search(query, page, type)：返回 {isEnd, data:[...]}，原样透传。
     *
     * 兼容性补丁：不少官方插件只在自己声明的 `supportedSearchType` 上返回结果
     * （例如 bilibili 只支持 'music'），type 传 undefined 时插件直接 return undefined。
     * 所以调用方没指定类型时，优先用插件声明的第一个支持类型。
     */
    async search(query: string, page = 1, type?: string): Promise<MusicFreeSearchResult> {
        const supported = (this.plugin as {supportedSearchType?: unknown})?.supportedSearchType;
        const fallbackType = Array.isArray(supported)
            ? (supported.find((item) => typeof item === 'string') as string | undefined)
            : undefined;
        const effectiveType = type ?? fallbackType;

        const result = await this.call<MusicFreeSearchResult>('search', [query, page, effectiveType]);
        if (!result || typeof result !== 'object') {
            // 插件在该类型下没有结果时会返回空，统一补成空结构，避免渲染端拿到 undefined
            return {isEnd: true, data: []};
        }
        return {
            ...result,
            data: Array.isArray(result.data) ? result.data : []
        };
    }

    /** getMediaSource(mediaItem, quality)：校验 url 后原样返回（headers / quality 保留） */
    async resolve(mediaItem: any, quality?: string): Promise<MusicFreeMediaSource> {
        const source = await this.call<MusicFreeMediaSource>('getMediaSource', [mediaItem, quality]);
        if (!source || typeof source !== 'object' || typeof source.url !== 'string' || !source.url.trim()) {
            throw new Error(`下载源 ${this.id} 的 getMediaSource() 未返回有效的 url`);
        }
        return source;
    }

    /** getLyric(mediaItem)：可选能力，插件未实现时抛错由调用方兜底 */
    async lyric(mediaItem: any): Promise<unknown> {
        return this.call('getLyric', [mediaItem]);
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.disposeModule();
    }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/** 把磁盘上读到的条目补全成合法记录，顺手丢掉坏数据 */
function normalizeRecord(raw: unknown): DownloadSourceRecord | null {
    if (!isPlainRecord(raw)) return null;
    const id = typeof raw.id === 'string' ? sanitizePluginId(raw.id) : '';
    if (!id) return null;
    const file = typeof raw.file === 'string' && raw.file ? path.basename(raw.file) : `${id}.js`;
    return {
        id,
        name: typeof raw.name === 'string' && raw.name ? raw.name : id,
        platform: typeof raw.platform === 'string' && raw.platform ? raw.platform : id,
        version: typeof raw.version === 'string' && raw.version ? raw.version : '0.0.0',
        enabled: raw.enabled !== false,
        installedAt: typeof raw.installedAt === 'string' && raw.installedAt ? raw.installedAt : new Date().toISOString(),
        file
    };
}

/**
 * 下载源（MusicFree 插件）宿主
 *
 * 目录布局：`<userDataPath>/download-plugins/<id>.js` + `<userDataPath>/download-plugins/sources.json`
 */
export class MusicFreePluginHost {
    readonly pluginDir: string;
    readonly sourcesFile: string;

    private readonly evalTimeoutMs: number;
    private readonly invokeTimeoutMs: number;
    private readonly logger: PluginLogger;

    private records: DownloadSourceRecord[] | null = null;
    private readonly runtimes = new Map<string, MusicFreePluginRuntime>();
    private readonly errors = new Map<string, string>();
    private persistChain: Promise<void> = Promise.resolve();

    constructor(options: MusicFreePluginHostOptions) {
        if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
            throw new Error('MusicFreePluginHost 需要有效的 userDataPath');
        }
        this.pluginDir = path.join(path.resolve(options.userDataPath), 'download-plugins');
        this.sourcesFile = path.join(this.pluginDir, 'sources.json');
        this.evalTimeoutMs = typeof options.evalTimeoutMs === 'number' && options.evalTimeoutMs > 0
            ? options.evalTimeoutMs
            : DEFAULT_EVAL_TIMEOUT_MS;
        this.invokeTimeoutMs = typeof options.invokeTimeoutMs === 'number' && options.invokeTimeoutMs > 0
            ? options.invokeTimeoutMs
            : DEFAULT_INVOKE_TIMEOUT_MS;
        this.logger = options.logger ?? defaultLogger;
    }

    /** 读取清单（带缓存）；文件缺失或损坏时按空清单兜底，不抛错 */
    async list(): Promise<DownloadSourceInfo[]> {
        const records = await this.loadRegistry();
        return records.map(record => {
            const runtime = this.runtimes.get(record.id);
            const error = this.errors.get(record.id);
            return {
                ...record,
                loaded: Boolean(runtime),
                ...(error ? {error} : {}),
                methods: runtime ? runtime.methods : []
            };
        });
    }

    /** 只做一次装载探测，用来在落盘前读出 platform / version */
    async probe(code: string, fileName?: string): Promise<{platform: string; name: string; version: string; methods: string[]}> {
        this.assertCode(code);
        const label = this.hintFromFileName(fileName);
        const loaded = loadPluginModule(code, {label, evalTimeoutMs: this.evalTimeoutMs, logger: this.logger});
        try {
            return {platform: loaded.platform, name: loaded.name, version: loaded.version, methods: loaded.methods};
        } finally {
            loaded.dispose();
        }
    }

    /**
     * 安装 / 更新插件：先在沙箱里完整装载一次，成功后才写文件与清单。
     * 同 platform 的插件视为同一来源，重复安装即覆盖更新。
     */
    async install(payload: {code: string; fileName?: string}): Promise<DownloadSourceInfo> {
        const code = payload?.code;
        this.assertCode(code);
        const hint = this.hintFromFileName(payload?.fileName);
        const loaded = loadPluginModule(code, {label: hint, evalTimeoutMs: this.evalTimeoutMs, logger: this.logger});

        const id = sanitizePluginId(loaded.platform) || hint;
        const fileName = `${id}.js`;
        try {
            await this.ensureDir();
            const targetPath = path.join(this.pluginDir, fileName);
            const tempPath = path.join(this.pluginDir, `.${id}.js.tmp`);
            await fs.promises.writeFile(tempPath, code, 'utf8');
            await fs.promises.rename(tempPath, targetPath);

            const records = await this.loadRegistry();
            const previous = records.find(item => item.id === id);
            const record: DownloadSourceRecord = {
                id,
                name: loaded.name,
                platform: loaded.platform,
                version: loaded.version,
                enabled: true,
                installedAt: new Date().toISOString(),
                file: fileName
            };
            this.records = [record, ...records.filter(item => item.id !== id)];

            // 用刚装载好的沙箱直接当运行时，避免二次求值产生副作用
            this.runtimes.get(id)?.dispose();
            this.runtimes.set(id, new MusicFreePluginRuntime(id, loaded, this.invokeTimeoutMs));
            this.errors.delete(id);
            try {
                await this.persist();
            } catch (error) {
                this.runtimes.get(id)?.dispose();
                this.runtimes.delete(id);
                throw error;
            }
            this.logger('info', `✅ [下载源] 已安装 ${record.name} v${record.version}（${id}${previous ? '，覆盖旧版本' : ''}）`);
            return {
                ...record,
                loaded: true,
                methods: this.runtimes.get(id)?.methods ?? []
            };
        } catch (error) {
            loaded.dispose();
            throw new Error(`安装下载源失败：${describeError(error)}`);
        }
    }

    /** 卸载插件：删清单条目 + 删 .js 文件；条目不存在时静默返回 */
    async remove(id: string): Promise<{removed: boolean; id: string}> {
        const recordId = sanitizePluginId(id);
        if (!recordId) throw new Error('下载源 id 无效');
        const records = await this.loadRegistry();
        const target = records.find(item => item.id === recordId);
        if (!target) return {removed: false, id: recordId};

        this.runtimes.get(recordId)?.dispose();
        this.runtimes.delete(recordId);
        this.errors.delete(recordId);
        this.records = records.filter(item => item.id !== recordId);
        await this.persist();

        try {
            await fs.promises.unlink(path.join(this.pluginDir, target.file));
        } catch (error) {
            // 文件可能已被用户手动删除，不视为失败
            this.logger('warn', `⚠️ [下载源] 删除 ${target.file} 失败：${describeError(error)}`);
        }
        this.logger('info', `🗑️ [下载源] 已卸载 ${target.name}（${recordId}）`);
        return {removed: true, id: recordId};
    }

    /** 启用 / 禁用；启用时立刻尝试装载，失败只记录不抛 */
    async setEnabled(id: string, enabled: boolean): Promise<DownloadSourceInfo> {
        const recordId = sanitizePluginId(id);
        if (!recordId) throw new Error('下载源 id 无效');
        if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
        const records = await this.loadRegistry();
        const target = records.find(item => item.id === recordId);
        if (!target) throw new Error(`下载源 ${recordId} 不存在`);

        target.enabled = enabled;
        await this.persist();

        if (enabled) {
            this.errors.delete(recordId);
            try {
                await this.getRuntime(target);
            } catch {
                // 装载失败已在 getRuntime 内记录到 errors，这里保持接口可用
            }
        } else {
            this.runtimes.get(recordId)?.dispose();
            this.runtimes.delete(recordId);
            this.errors.delete(recordId);
        }

        const runtime = this.runtimes.get(recordId);
        const error = this.errors.get(recordId);
        return {
            ...target,
            loaded: Boolean(runtime),
            ...(error ? {error} : {}),
            methods: runtime ? runtime.methods : []
        };
    }

    /** 搜索：返回插件原始结构 {isEnd, data:[...]} */
    async search(sourceId: string, keyword: string, page = 1, type?: string): Promise<MusicFreeSearchResult> {
        if (typeof keyword !== 'string' || !keyword.trim()) throw new Error('搜索关键词不能为空');
        const runtime = await this.requireRuntime(sourceId);
        return runtime.search(keyword.trim(), Number.isFinite(page) && page > 0 ? page : 1, type);
    }

    /** 解析媒体直链：返回 {url, headers?, quality?} */
    async resolve(sourceId: string, mediaItem: any, quality?: string): Promise<MusicFreeMediaSource> {
        if (!mediaItem || typeof mediaItem !== 'object') throw new Error('mediaItem 必须是对象');
        const runtime = await this.requireRuntime(sourceId);
        return runtime.resolve(mediaItem, quality);
    }

    /** 可选能力：歌词 */
    async lyric(sourceId: string, mediaItem: any): Promise<unknown> {
        const runtime = await this.requireRuntime(sourceId);
        return runtime.lyric(mediaItem);
    }

    /** 卸载全部运行时（进程退出或热重载时调用） */
    dispose(): void {
        for (const runtime of this.runtimes.values()) runtime.dispose();
        this.runtimes.clear();
        this.errors.clear();
        this.records = null;
    }

    /** 校验 sourceId → 记录 → 启用状态 → 已装载运行时 */
    private async requireRuntime(sourceId: string): Promise<MusicFreePluginRuntime> {
        const recordId = sanitizePluginId(sourceId);
        if (!recordId) throw new Error('下载源 id 无效');
        const records = await this.loadRegistry();
        const record = records.find(item => item.id === recordId);
        if (!record) throw new Error(`下载源 ${recordId} 不存在`);
        if (!record.enabled) throw new Error(`下载源 ${record.name} 已禁用`);
        return this.getRuntime(record);
    }

    /** 懒加载插件；失败写入 errors 并抛出带上下文的错误 */
    private async getRuntime(record: DownloadSourceRecord): Promise<MusicFreePluginRuntime> {
        const cached = this.runtimes.get(record.id);
        if (cached) return cached;
        try {
            const filePath = path.join(this.pluginDir, record.file);
            const code = await fs.promises.readFile(filePath, 'utf8');
            const loaded = loadPluginModule(code, {label: record.id, evalTimeoutMs: this.evalTimeoutMs, logger: this.logger});
            const runtime = new MusicFreePluginRuntime(record.id, loaded, this.invokeTimeoutMs);
            this.runtimes.set(record.id, runtime);
            this.errors.delete(record.id);
            this.logger('info', `📥 [下载源] 已装载 ${record.name} v${record.version}（${record.id}）`);
            return runtime;
        } catch (error) {
            const message = describeError(error);
            this.errors.set(record.id, message);
            this.logger('error', `❌ [下载源] ${record.id} 装载失败：${message}`);
            throw new Error(`下载源 ${record.name || record.id} 装载失败：${message}`);
        }
    }

    private async ensureDir(): Promise<void> {
        await fs.promises.mkdir(this.pluginDir, {recursive: true});
    }

    /** 读清单：缺失/损坏都按空清单兜底，损坏文件另存 .bak */
    private async loadRegistry(): Promise<DownloadSourceRecord[]> {
        if (this.records) return this.records;
        await this.ensureDir();
        try {
            const text = await fs.promises.readFile(this.sourcesFile, 'utf8');
            const parsed: unknown = JSON.parse(text);
            const rawList = Array.isArray(parsed)
                ? parsed
                : isPlainRecord(parsed) && Array.isArray(parsed.sources)
                    ? parsed.sources
                    : [];
            this.records = rawList
                .map(normalizeRecord)
                .filter((item): item is DownloadSourceRecord => item !== null);
        } catch (error) {
            const code = isPlainRecord(error) && typeof error.code === 'string' ? error.code : '';
            if (code !== 'ENOENT') {
                this.logger('warn', `⚠️ [下载源] sources.json 读取失败，按空清单处理：${describeError(error)}`);
                try {
                    await fs.promises.rename(this.sourcesFile, `${this.sourcesFile}.bak`);
                } catch {
                    // 备份失败不影响主流程
                }
            }
            this.records = [];
        }
        return this.records;
    }

    /** 原子写清单：串行化，避免并发安装互相覆盖 */
    private persist(): Promise<void> {
        const payload = JSON.stringify(this.records ?? [], null, 4);
        this.persistChain = this.persistChain
            .catch(() => undefined)
            .then(async () => {
                await this.ensureDir();
                const tempPath = `${this.sourcesFile}.tmp`;
                await fs.promises.writeFile(tempPath, payload, 'utf8');
                await fs.promises.rename(tempPath, this.sourcesFile);
            });
        return this.persistChain;
    }

    private assertCode(code: unknown): asserts code is string {
        if (typeof code !== 'string' || !code.trim()) throw new Error('插件代码不能为空');
        const bytes = Buffer.byteLength(code, 'utf8');
        if (bytes > MAX_PLUGIN_CODE_BYTES) {
            throw new Error(`插件代码过大（${bytes} 字节），上限 ${MAX_PLUGIN_CODE_BYTES} 字节`);
        }
    }

    private hintFromFileName(fileName?: string): string {
        const base = typeof fileName === 'string' && fileName ? path.basename(fileName, path.extname(fileName)) : '';
        return sanitizePluginId(base) || 'plugin';
    }
}
