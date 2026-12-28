/**
 * 顶部搜索栏的「在线下载」区块。
 *
 * 本地搜索结果照常显示；这里在列表下方追加一块「在线结果」，
 * 直接列出下载源搜到的歌曲并带「下载」按钮 —— 搜索与下载一步到位，
 * 不用再进设置页。
 *
 * 说明：
 * - 关键词由 Search 组件传入，已经过 200ms 防抖；这里再做 400ms 防抖 + 代次校验；
 * - 只取第一个「已启用」的下载源（与设置页保持一致），失败静默隐藏，不打扰本地搜索；
 * - 区块插在 #content-area 里，下一次列表重渲染会连同它一起清掉。
 */

import {showToast} from '@utils/index.js';
import {
    describeError,
    getDownloadsBridge,
    probeMediaWithQualityFallback,
    resolveWithQualityFallback
} from './downloadBridge';
import type {
    DownloadMediaItem,
    DownloadProbeResult,
    DownloadResolveResult,
    DownloadSourceInfo
} from './types';

const BLOCK_ID = 'online-search-block';
const STYLE_ID = 'online-search-block-styles';
const DEBOUNCE_MS = 400;

interface OnlineBridge {
    list(): Promise<{success: boolean; sources?: DownloadSourceInfo[]; error?: string}>;
    probe(payload: {url: string; headers?: Record<string, string>}): Promise<{
        success: boolean;
        size?: number;
        contentType?: string;
        error?: string;
    }>;
    probeMedia?(payload: {sourceId: string; mediaItem: DownloadMediaItem; quality?: string}): Promise<DownloadProbeResult>;
    search(payload: {sourceId: string; keyword: string; page?: number}): Promise<{
        success: boolean;
        isEnd?: boolean;
        data?: DownloadMediaItem[];
        error?: string;
    }>;
    resolve(payload: {sourceId: string; mediaItem: DownloadMediaItem; quality?: string}): Promise<DownloadResolveResult>;
    save(payload: {url: string; headers?: Record<string, string>; targetDir: string; fileName: string}): Promise<{
        success: boolean;
        filePath?: string;
        error?: string;
    }>;
    getDefaultDir(): Promise<{success: boolean; dir?: string}>;
}

let bridge: OnlineBridge | null = null;
let cachedSources: DownloadSourceInfo[] | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;
/** 用户在搜索区块里手动选过的源；没有则用第一个启用的源 */
let selectedSourceId = '';



function getBridge(): OnlineBridge | null {
    if (!bridge) {
        bridge = getDownloadsBridge() as unknown as OnlineBridge | null;
    }
    return bridge;
}

function ensureStyles(): void {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
        #${BLOCK_ID} { margin: 18px 0 8px; }
        #${BLOCK_ID} .online-block-header {
            display: flex; align-items: center; gap: 10px; padding: 0 12px 8px;
            font-size: 12px; opacity: .6;
        }
        #${BLOCK_ID} .online-block-title { font-size: 14px; font-weight: 600; opacity: .85; }
        #${BLOCK_ID} .online-block-hint { font-size: 12px; opacity: .55; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        #${BLOCK_ID} .online-block-row {
            display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr) 104px 56px 68px;
            gap: 12px; align-items: center; padding: 9px 12px; border-radius: 8px;
        }
        #${BLOCK_ID} .online-block-row:hover { background: var(--color-hover); }
        #${BLOCK_ID} .online-block-main { min-width: 0; }
        #${BLOCK_ID} .online-block-title-cell { font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        #${BLOCK_ID} .online-block-sub { font-size: 12px; opacity: .6; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        #${BLOCK_ID} .online-block-file {
            font-size: 12px; opacity: .8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
            font-variant-numeric: tabular-nums;
        }
        #${BLOCK_ID} .online-block-file[data-state="pending"] { opacity: .35; }
        #${BLOCK_ID} .online-block-file[data-state="empty"] { opacity: .3; }
        #${BLOCK_ID} .online-block-btn {
            padding: 5px 14px; border-radius: 999px; cursor: pointer; font-size: 12px;
            border: 1px solid var(--color-border); background: var(--color-secondary-bg); color: var(--color-text);
        }
        #${BLOCK_ID} .online-block-btn:disabled { opacity: .55; cursor: default; }
        #${BLOCK_ID} .online-block-empty { padding: 12px; font-size: 12px; opacity: .55; }
        #${BLOCK_ID} .online-block-source {
            padding: 3px 8px; border-radius: 6px; font-size: 12px;
            border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text);
        }
    `;
    document.head.appendChild(style);
}

async function resolveSources(): Promise<DownloadSourceInfo[]> {
    const activeBridge = getBridge();
    if (!activeBridge) return [];
    // 不做长缓存：用户刚在设置里导入/启用/停用后，搜索栏应立刻看到变化
    try {
        const result = await activeBridge.list();
        cachedSources = (result?.sources ?? []).filter((source) => source.enabled);
        return cachedSources;
    } catch {
        return cachedSources ?? [];
    }
}

/** 清掉在线区块（搜索被清空或切换视图时调用） */
export function removeOnlineSearchBlock(): void {
    generation += 1;
    if (timer !== null) {
        clearTimeout(timer);
        timer = null;
    }
    document.getElementById(BLOCK_ID)?.remove();
}

/** 顶部搜索栏触发：先本地结果，随后异步补一块在线结果 */
export function renderOnlineSearchBlock(keyword: string): void {
    const query = keyword.trim();
    console.log('[online] 触发在线搜索:', query);
    if (query.length < 2) {
        removeOnlineSearchBlock();
        return;
    }

    ensureStyles();
    // 立即给一个占位块：即使后面的插件搜索慢或失败，用户也能看到这块存在
    renderMessageBlock(query, '搜索中…');
    const currentGeneration = ++generation;
    if (timer !== null) clearTimeout(timer);

    timer = setTimeout(() => {
        timer = null;
        void fillOnlineBlock(query, currentGeneration);
    }, DEBOUNCE_MS);
}

async function fillOnlineBlock(keyword: string, expectedGeneration: number): Promise<void> {
    const activeBridge = getBridge();
    if (!activeBridge) {
        renderMessageBlock(keyword, '下载源接口不可用（preload 里没有 downloads 命名空间）');
        return;
    }

    const sources = await resolveSources();
    if (expectedGeneration !== generation) return;
    if (sources.length === 0) {
        renderMessageBlock(keyword, '还没有可用的下载源：到 设置 → 下载源 里安装插件（从文件安装或粘贴代码），并确保已启用');
        return;
    }

    const source = sources.find((item) => item.id === selectedSourceId) ?? sources[0];
    let result;
    try {
        result = await activeBridge.search({sourceId: source.id, keyword, page: 1});
    } catch (error) {
        if (expectedGeneration !== generation) return;
        renderMessageBlock(keyword, `在线搜索失败：${describeError(error)}`, source.id, sources);
        return;
    }
    if (expectedGeneration !== generation) return;
    if (!result?.success) {
        renderMessageBlock(keyword, `在线搜索失败：${result?.error || '未知错误'}`, source.id, sources);
        return;
    }

    const items = (result.data ?? []).slice(0, 8);
    if (items.length === 0) {
        renderMessageBlock(keyword, `「${keyword}」在 ${source.name || source.id} 没有搜到结果`, source.id, sources);
        return;
    }

    const container = document.getElementById('content-area');
    if (!container) return;
    document.getElementById(BLOCK_ID)?.remove();

    const block = document.createElement('div');
    block.id = BLOCK_ID;
    const sourceOptions = sources.map((item) =>
        `<option value="${escapeHtml(item.id)}"${item.id === source.id ? ' selected' : ''}>` +
        `${escapeHtml(item.name || item.platform || item.id)}</option>`
    ).join('');
    block.innerHTML = `
        <div class="online-block-header">
            <span class="online-block-title">在线结果</span>
            <select class="online-block-source" data-role="source">${sourceOptions}</select>
            <span>共 ${result.data?.length ?? items.length} 条 · 下载目录见 设置 → 下载源</span>
            <span class="online-block-hint" data-role="probe-hint"></span>
        </div>
        ${items.map((item, index) => `
            <div class="online-block-row" data-index="${index}">
                <div class="online-block-main">
                    <div class="online-block-title-cell" title="${escapeHtml(String(item.title || ''))}">${escapeHtml(String(item.title || `未命名曲目 ${index + 1}`))}</div>
                    <div class="online-block-sub">${escapeHtml(item.artist ? String(item.artist) : '未知歌手')}</div>
                </div>
                <div class="online-block-sub" data-role="album" title="${escapeHtml(String(item.album || ''))}">${escapeHtml(item.album ? String(item.album) : '未知专辑')}</div>
                <div class="online-block-file" data-role="file" data-state="pending" title="正在读取文件大小">读取中…</div>
                <div class="online-block-sub" style="text-align:right;">${formatDuration(item.duration)}</div>
                <div style="text-align:right;"><button class="online-block-btn" data-role="download">下载</button></div>
            </div>
        `).join('')}
    `;
    container.appendChild(block);

    bindSourceSelect(block, keyword);
    block.querySelectorAll<HTMLElement>('[data-role="download"]').forEach((button) => {
        const row = button.closest('.online-block-row') as HTMLElement | null;
        const index = Number.parseInt(row?.dataset.index ?? '-1', 10);
        button.addEventListener('click', () => {
            const item = items[index];
            if (item) void downloadItem(source.id, item, button);
        });
    });

    // 异步补「格式 · 文件大小」：解析直链后只读响应头，不改动下载行为
    void enrichRows(block, items, source.id);
}

/** 「读取中 / 不可用」这类占位要能区分，避免用户以为是空数据 */
function markFileCell(row: HTMLElement, text: string, state: 'empty' | 'pending' | 'ok', title?: string): void {
    const cell = row.querySelector<HTMLElement>('[data-role="file"]');
    if (!cell) return;
    cell.dataset.state = state;
    cell.textContent = text;
    cell.title = title ?? text;
}

/** 判断失败原因像不像「整个源都不可用」，而不是个别曲目没有直链 */
function isSourceWideError(message: string): boolean {
    return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|getaddrinfo|域名|network|未返回有效的 url|401|403/i.test(message);
}

/**
 * 给结果行补上实际文件的格式和大小（并发 3，失败保持原样、不弹错）。
 *
 * 失败处理：
 * - 单行失败只把该行标成「—」，不打扰用户；
 * - 连续 3 行失败且原因是网络/鉴权类（域名已失效、403 等），认为该源直链整体
 *   不可用，直接跳过剩余行，避免每行都去撞一次 DNS 超时。
 */
async function enrichRows(
    block: HTMLElement,
    items: DownloadMediaItem[],
    sourceId: string
): Promise<{total: number; failed: number; aborted: boolean}> {
    const activeBridge = getBridge();
    if (!activeBridge) return {total: 0, failed: 0, aborted: false};
    const probeMedia = activeBridge.probeMedia;
    const canProbe = typeof probeMedia === 'function';
    if (!canProbe && !activeBridge.probe) return {total: 0, failed: 0, aborted: false};

    const rows = Array.from(block.querySelectorAll<HTMLElement>('.online-block-row'));
    const entries = rows.map((row, index) => ({row, index})).filter((entry) => entry.index < items.length);
    const hint = block.querySelector<HTMLElement>('[data-role="probe-hint"]');

    let cursor = 0;
    let failed = 0;
    let aborted = false;
    let consecutiveFailures = 0;
    /** 记下第一条失败原因，显示在区块头部，方便判断是「源挂了」还是「个别曲目无直链」 */
    let firstError = '';

    const worker = async (): Promise<void> => {
        while (cursor < entries.length) {
            const {row, index} = entries[cursor++];
            const item = items[index];

            if (aborted) {
                markFileCell(row, '—', 'empty', '该源直链解析失败，无法读取文件信息');
                continue;
            }

            try {
                let ok = false;
                let size: number | undefined;
                let contentType: string | undefined;
                let url = '';
                let reason = '';

                if (canProbe) {
                    const probed = await probeMediaWithQualityFallback(probeMedia!, {sourceId, mediaItem: item});
                    ok = !!probed?.success;
                    size = probed?.size;
                    contentType = probed?.contentType;
                    url = typeof probed?.url === 'string' ? probed.url : '';
                    reason = probed?.error ?? '';
                } else {
                    const resolved = await resolveWithQualityFallback(activeBridge, {sourceId, mediaItem: item});
                    if (resolved?.success && resolved.url) {
                        url = resolved.url;
                        const probed = await activeBridge.probe({url: resolved.url, headers: resolved.headers});
                        ok = !!probed?.success;
                        size = probed?.size;
                        contentType = probed?.contentType;
                        reason = probed?.error ?? '';
                    } else {
                        reason = resolved?.error ?? '插件没有返回可用直链';
                    }
                }

                if (!ok) {
                    failed += 1;
                    consecutiveFailures += 1;
                    if (!firstError) firstError = reason || '直链解析失败';
                    console.warn(`[在线搜索] 直链解析失败：${item.title || '(未知曲目)'}（源=${sourceId}）：${reason || '未知原因'}`);
                    if (consecutiveFailures >= 3 && isSourceWideError(firstError)) aborted = true;
                    markFileCell(row, '—', 'empty', `直链解析失败：${reason || '未知原因'}`);
                    continue;
                }

                consecutiveFailures = 0;
                const format = formatFromMime(contentType) || formatFromUrl(url);
                const sizeText = formatSize(size);
                const meta = [format, sizeText].filter(Boolean).join(' · ');
                if (!meta) {
                    markFileCell(row, '—', 'empty', '响应头里没有大小信息');
                    continue;
                }
                markFileCell(row, meta, 'ok');
            } catch (error) {
                failed += 1;
                consecutiveFailures += 1;
                const message = describeError(error, '直链解析失败');
                if (!firstError) firstError = message;
                if (consecutiveFailures >= 3 && isSourceWideError(firstError)) aborted = true;
                markFileCell(row, '—', 'empty', `直链解析失败：${message}`);
            }
        }
    };

    await Promise.all([worker(), worker(), worker()]);

    if (hint && failed > 0) {
        const reason = firstError ? `：${firstError}` : '';
        hint.textContent = aborted
            ? `该源直链不可用${reason}`
            : `${failed} 条未能读取大小${reason}`;
        hint.title = hint.textContent;
        if (aborted) {
            // 保留已经探测成功的行，其余行的提示统一换成「源整体不可用」
            block.querySelectorAll<HTMLElement>('[data-role="file"][data-state="empty"]').forEach((cell) => {
                cell.title = `该源直链不可用${reason}`;
            });
        }
    }

    return {total: entries.length, failed, aborted};
}

function formatFromMime(contentType?: string): string {
    if (!contentType) return '';
    const type = contentType.toLowerCase();
    if (type.includes('flac')) return 'FLAC';
    if (type.includes('mpeg') || type.includes('mp3')) return 'MP3';
    if (type.includes('mp4') || type.includes('m4a')) return 'M4A';
    if (type.includes('aac')) return 'AAC';
    if (type.includes('ogg')) return 'OGG';
    if (type.includes('wav')) return 'WAV';
    return '';
}

function formatFromUrl(url: string): string {
    const match = /\.(flac|mp3|m4a|aac|wav|ogg|ape|wma)(\?|$)/i.exec(url);
    return match ? match[1].toUpperCase() : '';
}

function formatSize(bytes?: number): string {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** 搜索失败 / 没有结果 / 没有源时，也要给用户一块可见的提示（不要静默消失） */
function renderMessageBlock(
    keyword: string,
    message: string,
    activeSourceId?: string,
    sources?: DownloadSourceInfo[]
): void {
    const container = document.getElementById('content-area');
    if (!container) return;
    document.getElementById(BLOCK_ID)?.remove();

    const block = document.createElement('div');
    block.id = BLOCK_ID;
    const sourceOptions = (sources ?? []).map((item) =>
        `<option value="${escapeHtml(item.id)}"${item.id === activeSourceId ? ' selected' : ''}>` +
        `${escapeHtml(item.name || item.platform || item.id)}</option>`
    ).join('');

    block.innerHTML = `
        <div class="online-block-header">
            <span class="online-block-title">在线结果</span>
            ${sourceOptions ? `<select class="online-block-source" data-role="source">${sourceOptions}</select>` : ''}
            <span>${escapeHtml(message)}</span>
        </div>
    `;
    container.appendChild(block);
    bindSourceSelect(block, keyword);
}

/** 源下拉：切换后重新搜索同一个关键词 */
function bindSourceSelect(block: HTMLElement, keyword: string): void {
    block.querySelector('[data-role="source"]')?.addEventListener('change', (event) => {
        selectedSourceId = (event.target as HTMLSelectElement).value;
        removeOnlineSearchBlock();
        renderOnlineSearchBlock(keyword);
    });
}

async function downloadItem(
    sourceId: string,
    item: DownloadMediaItem,
    button: HTMLElement
): Promise<void> {
    const activeBridge = getBridge();
    if (!activeBridge) return;

    const original = button.textContent;
    button.textContent = '下载中…';
    button.style.pointerEvents = 'none';

    try {
        const dir = await activeBridge.getDefaultDir();
        if (!dir?.dir) {
            showToast('请先在 设置 → 下载源 里选择下载目录', 'error', 3500);
            return;
        }
        const resolved = await resolveWithQualityFallback(activeBridge, {sourceId, mediaItem: item});
        if (!resolved?.success || !resolved.url) {
            throw new Error(resolved?.error || '插件没有返回可用直链');
        }
        const saved = await activeBridge.save({
            url: resolved.url,
            headers: resolved.headers,
            targetDir: dir.dir,
            fileName: buildFileName(item, resolved.url)
        });
        if (!saved?.success) throw new Error(saved?.error || '下载失败');
        console.info(`[下载] 完成：${saved.filePath || ''}（源=${sourceId}）`);
        showToast(`已保存：${saved.filePath || ''}`, 'success', 3000);
    } catch (error) {
        const reason = describeError(error);
        console.error(`[下载] 下载失败：${item.title || '(未知曲目)'}（源=${sourceId}）：${reason}`, error);
        showToast(`下载失败：${reason}`, 'error', 4000);
    } finally {
        button.textContent = original || '下载';
        button.style.pointerEvents = '';
    }
}

function buildFileName(item: DownloadMediaItem, url: string): string {
    const sanitize = (value: string): string =>
        value.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120);
    const title = sanitize(String(item.title || '未知曲目'));
    const artist = sanitize(String(item.artist || ''));
    const base = artist ? `${artist} - ${title}` : title;
    const match = /\.(flac|mp3|m4a|aac|wav|ogg|ape|wma)(\?|$)/i.exec(url);
    const ext = match ? match[1].toLowerCase() : 'mp3';
    return `${base || 'download'}.${ext}`;
}

function formatDuration(seconds?: number): string {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '';
    const total = Math.round(seconds);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function escapeHtml(text: string): string {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}




