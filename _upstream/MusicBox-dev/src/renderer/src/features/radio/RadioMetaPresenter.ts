/**
 * 曲目「内容标签」展示：情绪 / 风格 / BPM / 调性。
 *
 * 数据来自主进程 `radio:info`（Python 分析层导出的快照），只读、无需联网。
 * 分析层的标签是英文（16 类风格 / 16 类情绪），这里做一次中文映射；
 * 未知标签原样显示，避免新增类别时丢信息。
 */

import type {Track} from '@api/types/track';

interface RadioTrackInfo {
    mood?: string;
    style?: string;
    tempo?: number;
    keyName?: string;
    keyMode?: string;
    valence?: number;
    arousal?: number;
}

interface RadioBridge {
    info: (filePath: string) => Promise<RadioTrackInfo | null>;
}

const MOOD_LABELS: Record<string, string> = {
    happy: '欢快',
    sad: '悲伤',
    relaxed: '放松',
    aggressive: '激烈',
    party: '派对',
    danceable: '律动',
    melancholic: '忧郁',
    romantic: '浪漫',
    epic: '史诗',
    dark: '暗黑',
    dreamy: '梦幻',
    energetic: '活力',
    calm: '平静',
    tense: '紧张',
    nostalgic: '怀旧',
    hopeful: '希望'
};

const STYLE_LABELS: Record<string, string> = {
    pop: '流行',
    rock: '摇滚',
    'hip hop': '嘻哈',
    electronic: '电子',
    jazz: '爵士',
    classical: '古典',
    folk: '民谣',
    metal: '金属',
    'r&b': 'R&B',
    country: '乡村',
    reggae: '雷鬼',
    blues: '蓝调',
    punk: '朋克',
    ambient: '氛围',
    soundtrack: '原声',
    'traditional Chinese music': '国风'
};

const KEY_MODE_LABELS: Record<string, string> = {
    major: '大调',
    minor: '小调'
};

function resolveBridge(): RadioBridge | null {
    const api = (window as unknown as {electronAPI?: {radio?: RadioBridge}}).electronAPI;
    return api?.radio ?? null;
}

/** 把分析快照拼成一行人类可读的标签，空值自动省略 */
export function formatRadioMeta(info: RadioTrackInfo | null): string {
    if (!info) return '';
    const parts: string[] = [];
    if (info.mood) parts.push(MOOD_LABELS[info.mood] ?? info.mood);
    if (info.style) parts.push(STYLE_LABELS[info.style] ?? info.style);
    if (info.tempo && info.tempo > 0) parts.push(`${Math.round(info.tempo)} BPM`);
    if (info.keyName) {
        const mode = info.keyMode ? KEY_MODE_LABELS[info.keyMode] ?? info.keyMode : '';
        parts.push(`${info.keyName}${mode ? ' ' + mode : ''}`);
    }
    return parts.join(' · ');
}

/**
 * 给播放器的标签行绑定「跟随当前曲目」的更新逻辑。
 * 返回一个可主动调用的小接口，PlayerTrackInfoController 在切歌时调用。
 */
export class RadioMetaPresenter {
    private readonly element: HTMLElement | null;
    private readonly bridge: RadioBridge | null;

    constructor(element: HTMLElement | null) {
        this.element = element;
        this.bridge = resolveBridge();
    }

    async showFor(track: Track | null): Promise<void> {
        if (!this.element) return;
        const filePath = track?.filePath ? String(track.filePath) : '';
        if (!filePath) {
            this.element.textContent = '';
            return;
        }

        if (!this.bridge) {
            this.element.textContent = '';
            return;
        }

        try {
            const info = await this.bridge.info(filePath);
            // 异步返回时曲目可能已经又切走了，丢弃过期结果
            if (!this.element.isConnected) return;
            this.element.textContent = formatRadioMeta(info);
        } catch {
            this.element.textContent = '';
        }
    }

    clear(): void {
        if (this.element) this.element.textContent = '';
    }
}
