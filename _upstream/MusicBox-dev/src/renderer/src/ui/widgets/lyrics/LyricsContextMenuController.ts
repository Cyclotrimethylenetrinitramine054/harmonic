/**
 * 歌词页右键菜单
 * 在歌词显示容器（#lyrics-display，普通与全屏是同一个元素）上右键，
 * 于鼠标位置弹出一个「指定歌词文件…」的轻量菜单；菜单挂到 document.body，
 * 避免被歌词容器的 overflow 裁掉。点击菜单外区域或 ESC 关闭。
 */

import {importLyricsForTrack} from "@/features/mediaAssets/service/LyricsFileImportService";
import {playbackStoreProvider} from "@/features/playback/service/PlaybackStoreProvider";
import type {AddLyricsDomListener} from "@ui/widgets/lyrics/LyricsDomEvents";

/** 菜单根节点：复用全局 .context-menu 样式，.lyrics-context-menu 只负责层级 */
const ROOT_CLASS = 'context-menu lyrics-context-menu';
/** 菜单项：复用全局 .context-menu-item 样式 */
const ITEM_CLASS = 'context-menu-item';

interface LyricsContextMenuControllerOptions {
    lyricsDisplay: HTMLElement;
    addDomListener: AddLyricsDomListener;
}

class LyricsContextMenuController {
    private readonly lyricsDisplay: HTMLElement;
    private readonly addDomListener: AddLyricsDomListener;
    private menu: HTMLElement | null = null;
    private bound = false;

    constructor(options: LyricsContextMenuControllerOptions) {
        this.lyricsDisplay = options.lyricsDisplay;
        this.addDomListener = options.addDomListener;
    }

    bind(): void {
        if (this.bound) {
            return;
        }

        this.addDomListener(this.lyricsDisplay, 'contextmenu', (event) => {
            this.handleContextMenu(event as MouseEvent);
        });

        // 点击菜单外任意位置关闭
        this.addDomListener(document, 'click', (event) => {
            this.handleDocumentClick(event);
        });

        // ESC 关闭
        this.addDomListener(document, 'keydown', (event) => {
            this.handleDocumentKeyDown(event as KeyboardEvent);
        });

        this.bound = true;
    }

    hide(): void {
        if (!this.menu) {
            return;
        }

        this.menu.remove();
        this.menu = null;
    }

    destroy(): void {
        this.hide();
        this.bound = false;
    }

    private handleContextMenu(event: MouseEvent): void {
        if (event.button !== 2) {
            return;
        }

        // 迷你模式不处理（迷你窗有自己的歌词条）
        if (document.body.classList.contains('mini-mode')) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();

        const track = playbackStoreProvider.getState().currentTrack;
        if (!track) {
            console.log('ℹ️ LyricsContextMenu: 当前无播放曲目，忽略右键');
            this.hide();
            return;
        }

        this.show(event.clientX, event.clientY);
    }

    private show(x: number, y: number): void {
        // 重复右键只保留一个菜单实例
        this.hide();

        const menu = document.createElement('div');
        menu.className = ROOT_CLASS;
        menu.setAttribute('role', 'menu');
        menu.innerHTML = `
            <div class="${ITEM_CLASS}" role="menuitem">
                <svg class="icon" viewBox="0 0 24 24">
                    <path d="M3,5H21V7H3V5M3,9H21V11H3V9M3,13H15V15H3V13M3,17H15V19H3V17Z"/>
                </svg>
                <span>指定歌词文件…</span>
            </div>
        `;

        menu.style.position = 'fixed';
        menu.style.left = `${x}px`;
        menu.style.top = `${y}px`;

        // 菜单项点击在菜单自身处理，避免与全局点击关闭逻辑抢事件
        menu.addEventListener('click', (event) => {
            const item = event.target instanceof Element
                ? event.target.closest<HTMLElement>(`.${ITEM_CLASS}`)
                : null;
            if (!item) {
                return;
            }

            event.stopPropagation();
            void this.applySetLyrics();
        });

        document.body.appendChild(menu);
        this.menu = menu;

        // 贴边时往里收，避免菜单出屏
        const rect = menu.getBoundingClientRect();
        if (rect.right > window.innerWidth) {
            menu.style.left = `${Math.max(0, window.innerWidth - rect.width - 8)}px`;
        }
        if (rect.bottom > window.innerHeight) {
            menu.style.top = `${Math.max(0, window.innerHeight - rect.height - 8)}px`;
        }
    }

    private handleDocumentClick(event: Event): void {
        if (!this.menu) {
            return;
        }

        const target = event.target instanceof Node ? event.target : null;
        if (target && this.menu.contains(target)) {
            return;
        }

        this.hide();
    }

    private handleDocumentKeyDown(event: KeyboardEvent): void {
        if (event.key !== 'Escape' || !this.menu) {
            return;
        }

        this.hide();
    }

    private async applySetLyrics(): Promise<void> {
        const track = playbackStoreProvider.getState().currentTrack;
        this.hide();

        if (!track) {
            console.log('ℹ️ LyricsContextMenu: 当前无播放曲目，跳过指定歌词');
            return;
        }

        console.log(`📝 LyricsContextMenu: 指定歌词 ${track.title} - ${track.artist || '未知艺术家'}`);
        await importLyricsForTrack(track);
    }
}

export {LyricsContextMenuController};
