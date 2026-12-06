import type {AddManagedDomListener, RemoveManagedDomListener} from "@ui/widgets/player/PlayerDomEvents";

interface MiniModeExitButtonControllerOptions {
    addDomListener: AddManagedDomListener;
    removeDomListener: RemoveManagedDomListener;
    onExitRequested: () => Promise<void> | void;
}

const EXIT_BUTTON_ID = 'mini-mode-exit-btn';
const EXIT_BUTTON_LABEL = '回到正常模式';

/**
 * 迷你模式「回到正常模式」按钮。
 * 迷你模式与正常模式共用同一个窗口，仅切换布局，因此这里只负责在迷你模式布局里
 * 挂载一个可见按钮，点击后回调既有的退出路径（不新增窗口切换逻辑）。
 */
class MiniModeExitButtonController {
    private readonly addDomListener: MiniModeExitButtonControllerOptions['addDomListener'];
    private readonly removeDomListener: MiniModeExitButtonControllerOptions['removeDomListener'];
    private readonly onExitRequested: MiniModeExitButtonControllerOptions['onExitRequested'];

    private container: HTMLElement | null = null;
    private button: HTMLButtonElement | null = null;
    private clickHandler: EventListener | null = null;
    private exiting = false;

    constructor(options: MiniModeExitButtonControllerOptions) {
        this.addDomListener = options.addDomListener;
        this.removeDomListener = options.removeDomListener;
        this.onExitRequested = options.onExitRequested;
    }

    mount(): void {
        if (this.container) return;

        // 注意：这里**不再**挂到 .player 里。
        // .player 在迷你模式展开/收起时尺寸会变，而按钮是 position: fixed，
        // 一旦祖先有 transform/backdrop-filter 就会以祖先为参照系 → 悬停展开时按钮被"挤开"、点不到。
        // 挂到 body 上，fixed 才是相对视口定位，布局怎么变按钮都不动。

        const container = document.createElement('div');
        container.className = 'mini-mode-actions';

        const button = document.createElement('button');
        button.type = 'button';
        button.id = EXIT_BUTTON_ID;
        button.className = 'button-icon mini-mode-exit-btn';
        button.title = EXIT_BUTTON_LABEL;
        button.setAttribute('aria-label', EXIT_BUTTON_LABEL);

        const icon = document.createElement('img');
        icon.className = 'icon';
        icon.src = 'assets/icons/restore.svg';
        icon.alt = '';
        icon.setAttribute('aria-hidden', 'true');

        button.appendChild(icon);
        container.appendChild(button);
        document.body.appendChild(container);

        this.container = container;
        this.button = button;
        this.clickHandler = () => {
            void this.requestExit();
        };
        this.addDomListener(button, 'click', this.clickHandler);
        // 阻止指针事件冒泡：按钮浮在播放器上方，冒泡会让 .app 的 mouseenter/mouseleave 误判
        // （表现为移向按钮时窗口展开、按钮又跑掉，形成"追不上"的抖动）
        this.addDomListener(container, 'mouseenter', (event: Event) => event.stopPropagation());
        this.addDomListener(container, 'mouseleave', (event: Event) => event.stopPropagation());
        this.addDomListener(container, 'pointerdown', (event: Event) => event.stopPropagation());
        console.log('🎵 MiniModeExitButtonController: 已挂载「回到正常模式」按钮');
    }

    unmount(): void {
        if (!this.container) return;

        if (this.button && this.clickHandler) {
            this.removeDomListener(this.button, 'click', this.clickHandler);
        }

        this.container.remove();
        this.container = null;
        this.button = null;
        this.clickHandler = null;
        this.exiting = false;
    }

    private async requestExit(): Promise<void> {
        if (this.exiting) return;

        this.exiting = true;
        console.log('🎵 MiniModeExitButtonController: 用户请求回到正常模式');

        try {
            await this.onExitRequested();
        } catch (error) {
            console.error('❌ MiniModeExitButtonController: 退回正常模式失败:', error);
            this.exiting = false;
        }
    }
}

export {MiniModeExitButtonController};
