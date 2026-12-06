/**
 * 「更换封面」对话框：关键词搜索 → 候选图网格 → 点选保存。
 *
 * 为什么需要它：自动获取的封面是靠「歌名+歌手」文本猜的，经常张冠李戴；
 * 内嵌标签也常常是错的。这里让用户自己挑，选中的封面存进
 * `<封面缓存目录>/manual/`，检索优先级高于内嵌封面。
 */

import {showToast} from '@utils/index.js';
import type {Track} from '@api/types/track';
import {mediaAssetsService} from '@/features/mediaAssets/service/MediaAssetsService';
import {localCoverManager} from '@/features/mediaAssets/service/LocalCoverManager';
import {getCoverSourceSettings} from '@/features/radio/coverSourceStore';

interface CoverCandidate {
    source: string;
    imageUrl: string;
    thumbnailUrl: string;
    title: string;
    artist: string;
    album: string;
}

const STYLE_ID = 'cover-search-dialog-styles';

function ensureStyles(): void {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
        #cover-search-dialog .cover-search-body { display: flex; flex-direction: column; gap: 12px; }
        #cover-search-dialog .cover-search-row { display: flex; gap: 8px; }
        #cover-search-dialog .cover-search-row input { flex: 1; }
        #cover-search-dialog .cover-search-grid {
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
            gap: 12px;
            max-height: 52vh;
            overflow-y: auto;
            padding: 4px;
        }
        #cover-search-dialog .cover-candidate {
            cursor: pointer;
            border: 2px solid transparent;
            border-radius: 8px;
            padding: 6px;
            transition: border-color .15s ease, transform .15s ease;
            background: var(--color-secondary-bg, rgba(127,127,127,.08));
        }
        #cover-search-dialog .cover-candidate:hover {
            border-color: var(--color-primary);
            transform: translateY(-2px);
        }
        #cover-search-dialog .cover-candidate img {
            width: 100%;
            aspect-ratio: 1 / 1;
            object-fit: cover;
            border-radius: 6px;
            display: block;
            background: rgba(127,127,127,.15);
        }
        #cover-search-dialog .cover-candidate-title {
            font-size: 12px;
            margin-top: 6px;
            line-height: 1.3;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        #cover-search-dialog .cover-candidate-artist {
            font-size: 11px;
            opacity: .6;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        #cover-search-dialog .cover-candidate-source {
            font-size: 10px;
            opacity: .45;
            margin-top: 2px;
        }
        #cover-search-dialog .cover-search-hint {
            font-size: 12px;
            opacity: .6;
        }
    `;
    document.head.appendChild(style);
}

export interface CoverSearchDialogOptions {
    /** 搜索框默认关键词（缺省用 歌名 + 歌手） */
    keyword?: string;
    /** 保存后登记到 manual 索引的键，例如 artist|xxx / album|artist::album */
    indexKey?: string;
    /** 搜索类型：artist = 只搜歌手头像（走歌手接口，不会返回唱片封面） */
    kind?: 'cover' | 'artist';
}

export function openCoverSearchDialog(track: Track, options: CoverSearchDialogOptions = {}): Promise<string | null> {
    ensureStyles();

    return new Promise<string | null>((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'modal-overlay';
        overlay.id = 'cover-search-dialog';
        const defaultKeyword = options.keyword || [track.title, track.artist].filter(Boolean).join(' ');
        const isArtist = options.kind === 'artist';
        overlay.innerHTML = `
            <div class="modal-dialog modal-dialog-large">
                <div class="modal-header">
                    <h3 class="modal-title">${isArtist ? '更换艺术家头像' : '更换封面'}</h3>
                    <button class="modal-close-btn" data-role="close">
                        <svg class="icon" viewBox="0 0 24 24"><path d="M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12Z"/></svg>
                    </button>
                </div>
                <div class="modal-body cover-search-body">
                    <div class="cover-search-row">
                        <input class="form-input" data-role="keyword" value="${escapeHtml(defaultKeyword)}"
                               placeholder="${isArtist ? '输入艺术家名' : '输入歌名 / 歌手 / 专辑关键词'}">
                        <button class="btn btn-primary" data-role="search">搜索</button>
                    </div>
                    <div class="cover-search-hint" data-role="hint">${isArtist ? '来源：自定义封面源 · 歌手头像。点选一张即保存。' : '来源：iTunes + 自定义源。点选一张即保存，手动封面优先于内嵌封面。'}</div>
                    <div class="cover-search-grid" data-role="grid"></div>
                </div>
                <div class="modal-footer">
                    <button class="btn btn-secondary" data-role="close">取消</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);

        const keywordInput = overlay.querySelector('[data-role="keyword"]') as HTMLInputElement;
        const grid = overlay.querySelector('[data-role="grid"]') as HTMLElement;
        const hint = overlay.querySelector('[data-role="hint"]') as HTMLElement;

        const close = (savedPath: string | null): void => {
            overlay.remove();
            resolve(savedPath);
        };

        overlay.querySelectorAll('[data-role="close"]').forEach((element) => {
            element.addEventListener('click', () => close(null));
        });
        overlay.addEventListener('click', (event) => {
            if (event.target === overlay) close(null);
        });

        const runSearch = async (): Promise<void> => {
            const keyword = keywordInput.value.trim();
            if (!keyword) return;
            grid.innerHTML = '<div class="cover-search-hint">搜索中…（最多 6 秒）</div>';
            hint.textContent = isArtist
                ? '来源：自定义封面源（歌手头像）。点选一张即保存。'
                : '来源：iTunes + 自定义源。点选一张即保存，手动封面优先于内嵌封面。';
            const response = isArtist
                ? await mediaAssetsService.searchArtistImages({
                    keyword,
                    limit: 12,
                    custom: getCoverSourceSettings().custom
                })
                : await mediaAssetsService.searchOnlineCovers({
                    title: keyword,
                    limit: 12,
                    sources: getCoverSourceSettings()
                });
            if (!response.success || !response.candidates?.length) {
                grid.innerHTML = '';
                hint.textContent = `没有搜到结果${response.error ? `（${response.error}）` : ''}`;
                return;
            }
            const sources = Array.isArray(response.sources) && response.sources.length
                ? response.sources.join(' + ')
                : (isArtist ? '自定义源' : 'iTunes + 自定义源');
            hint.textContent = isArtist
                ? `来源：${sources}。点选一张即保存。`
                : `来源：${sources}。点选一张即保存，手动封面优先于内嵌封面。`;
            grid.innerHTML = '';
            for (const candidate of response.candidates as CoverCandidate[]) {
                grid.appendChild(renderCandidate(candidate));
            }
        };

        const renderCandidate = (candidate: CoverCandidate): HTMLElement => {
            const item = document.createElement('div');
            item.className = 'cover-candidate';
            item.title = `${candidate.title} · ${candidate.artist}${candidate.album ? ` · ${candidate.album}` : ''}`;
            item.innerHTML = `
                <img src="${escapeHtml(candidate.thumbnailUrl)}" alt="封面候选" loading="lazy" referrerpolicy="no-referrer">
                <div class="cover-candidate-title">${escapeHtml(candidate.title || '未知曲目')}</div>
                <div class="cover-candidate-artist">${escapeHtml(candidate.artist || '')}</div>
                <div class="cover-candidate-source">${escapeHtml(candidate.source || '')}</div>
            `;
            item.addEventListener('click', async () => {
                const savedPath = await saveCandidate(candidate);
                if (savedPath) close(savedPath);
            });
            return item;
        };

        const saveCandidate = async (candidate: CoverCandidate): Promise<string | null> => {
            const result = await localCoverManager.saveManualCover(
                track.title || '',
                track.artist || '',
                track.album || '',
                candidate.imageUrl,
                options.indexKey
            );
            if (result.success) {
                showToast('封面已更新', 'success', 2000);
                return result.filePath || '';
            }
            showToast(`封面保存失败：${result.error || '未知错误'}`, 'error', 3000);
            return null;
        };

        overlay.querySelector('[data-role="search"]')?.addEventListener('click', () => {
            void runSearch();
        });
        keywordInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') void runSearch();
        });

        void runSearch();
    });
}

function escapeHtml(text: string): string {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}


