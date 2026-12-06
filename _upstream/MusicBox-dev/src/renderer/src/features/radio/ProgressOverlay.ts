/**
 * 「准备分析环境 / 分析中」的进度浮层。
 *
 * 背景：一键安装 Python 依赖要 1-3 分钟（离线也差不多），原来只有按钮 title 上的
 * 一行小字，用户完全不知道在干什么、要等多久。这个浮层给三件事：
 *   1. 明确的标题（正在准备分析环境 / 正在分析）
 *   2. 步骤清单 + 当前步骤高亮（按日志关键字推进）
 *   3. 实时日志尾行 + 已用时间（周期性刷新）
 *
 * 纯 DOM，不依赖组件基类；样式在 `styles/components/_env-overlay.scss`。
 */

export interface OverlayOptions {
    title: string;
    /** 步骤名（顺序即进度） */
    steps: string[];
    /**
     * true：全屏半透明遮罩（准备环境时用，避免用户中途乱点导致状态错乱）；
     * false/省略：右下角浮动卡片，不挡操作（分析曲库时用，用户可以继续浏览）。
     */
    blocking?: boolean;
}

/** 把主进程日志行映射到步骤序号（0-based），匹配不到返回 -1 */
export function resolveStepIndex(line: string, steps: string[]): number {
    const rules: Array<{pattern: RegExp; step: number}> = [
        {pattern: /(创建 venv|复用已有 venv|清理损坏的 venv)/, step: 0},
        {pattern: /(升级 pip)/, step: 1},
        {pattern: /(离线安装|安装 torch)/, step: 2},
        {pattern: /(安装分析依赖)/, step: 3},
        {pattern: /(已就绪|分析环境已可用|探测)/, step: 4}
    ];
    for (const rule of rules) {
        if (rule.pattern.test(line) && rule.step < steps.length) return rule.step;
    }
    return -1;
}

export class ProgressOverlay {
    private root: HTMLElement | null = null;
    private titleEl: HTMLElement | null = null;
    private stepEls: HTMLElement[] = [];
    private logEl: HTMLElement | null = null;
    private timeEl: HTMLElement | null = null;
    private ticker: ReturnType<typeof setInterval> | null = null;
    private startedAt = 0;
    private currentStep = -1;

    show(options: OverlayOptions): void {
        this.hide();

        const overlay = document.createElement('div');
        overlay.className = options.blocking ? 'env-overlay is-blocking' : 'env-overlay is-panel';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-busy', 'true');

        const card = document.createElement('div');
        card.className = 'env-overlay-card';

        const head = document.createElement('div');
        head.className = 'env-overlay-head';

        const spinner = document.createElement('span');
        spinner.className = 'env-overlay-spinner';
        spinner.setAttribute('aria-hidden', 'true');

        const title = document.createElement('h3');
        title.className = 'env-overlay-title';
        title.textContent = options.title;

        head.appendChild(spinner);
        head.appendChild(title);
        card.appendChild(head);

        const steps = document.createElement('ol');
        steps.className = 'env-overlay-steps';
        this.stepEls = options.steps.map((label, index) => {
            const li = document.createElement('li');
            li.className = 'env-overlay-step';
            li.dataset.index = String(index);
            const dot = document.createElement('span');
            dot.className = 'env-overlay-dot';
            const text = document.createElement('span');
            text.textContent = label;
            li.appendChild(dot);
            li.appendChild(text);
            steps.appendChild(li);
            return li;
        });
        card.appendChild(steps);

        const log = document.createElement('pre');
        log.className = 'env-overlay-log';
        card.appendChild(log);

        const foot = document.createElement('div');
        foot.className = 'env-overlay-foot';
        const hint = document.createElement('span');
        hint.className = 'env-overlay-hint';
        hint.textContent = '请保持窗口打开，不要关闭应用';
        const time = document.createElement('span');
        time.className = 'env-overlay-time';
        time.textContent = '0s';
        foot.appendChild(hint);
        foot.appendChild(time);
        card.appendChild(foot);

        overlay.appendChild(card);
        document.body.appendChild(overlay);

        this.root = overlay;
        this.titleEl = title;
        this.logEl = log;
        this.timeEl = time;
        this.startedAt = Date.now();
        this.currentStep = -1;

        // 计时器只负责刷新已用时间，避免每次轮询都重排整个浮层
        this.ticker = setInterval(() => this.renderElapsed(), 1000);
        this.renderElapsed();
    }

    /** 更新当前步骤与日志尾行；stepIndex < 0 表示不变 */
    update(stepIndex: number, logTail: string[]): void {
        if (!this.root) return;

        if (stepIndex >= 0 && stepIndex !== this.currentStep) {
            this.currentStep = stepIndex;
            this.stepEls.forEach((el, index) => {
                el.classList.toggle('is-done', index < stepIndex);
                el.classList.toggle('is-active', index === stepIndex);
            });
        }

        if (this.logEl) {
            const tail = logTail.slice(-4).join('\n');
            if (this.logEl.textContent !== tail) this.logEl.textContent = tail;
        }
    }

    /** 设置标题（例如从「准备环境」变成「环境就绪，开始分析」） */
    setTitle(text: string): void {
        if (this.titleEl) this.titleEl.textContent = text;
    }

    hide(): void {
        if (this.ticker !== null) {
            clearInterval(this.ticker);
            this.ticker = null;
        }
        if (this.root && this.root.parentNode) {
            this.root.parentNode.removeChild(this.root);
        }
        this.root = null;
        this.titleEl = null;
        this.stepEls = [];
        this.logEl = null;
        this.timeEl = null;
    }

    get visible(): boolean {
        return this.root !== null;
    }

    private renderElapsed(): void {
        if (!this.timeEl) return;
        const seconds = Math.max(0, Math.round((Date.now() - this.startedAt) / 1000));
        const minutes = Math.floor(seconds / 60);
        this.timeEl.textContent = minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
    }
}

/** 准备分析环境的步骤清单（与 resolveStepIndex 的映射顺序一致） */
export const PREPARE_STEPS = ['创建环境', '升级 pip', '安装 torch', '安装依赖', '验证'];

/** 分析曲库的步骤清单 */
export const ANALYZE_STEPS = ['分析曲目', '导出电台快照'];
