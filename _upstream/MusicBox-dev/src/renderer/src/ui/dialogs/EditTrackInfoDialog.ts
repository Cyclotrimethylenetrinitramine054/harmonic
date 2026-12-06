/**
 * 编辑歌曲信息对话框组件
 */

import {Component} from "@ui/base/Component";
import {showToast} from "@utils/index.js";
import {formatRadioMeta, RadioMetaPresenter} from "@/features/radio/RadioMetaPresenter";
import type {Track} from "@api/types/track";
import {
    trackMetadataEditService,
    type EditableTrackMetadata as EditableTrack,
    type MetadataUpdatePayload
} from "@/features/library/service/TrackMetadataEditService";

interface OriginalTrackFormData {
    title: string;
    artist: string;
    album: string;
    year: string;
    genre: string;
}

interface CoverObject {
    data?: any;
    format?: string;
    [key: string]: unknown;
}

type CoverData = string | CoverObject;

type FieldName = 'title' | 'artist' | 'album' | 'year' | 'genre';

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function getErrorStack(error: unknown): string | undefined {
    return error instanceof Error ? error.stack : undefined;
}

/* ------------------------------------------------------------------ *
 * 内容标签（本地音频分析结果）相关类型与词表兜底
 * ------------------------------------------------------------------ */

/** 情绪 / 风格下拉项：value 是分析层英文键，label 是中文显示名 */
interface LabelOption {
    value: string;
    label: string;
}

/** 弹窗里「内容标签」这一块的当前值快照（mood/style 为空串表示跟随自动识别） */
interface TrackLabelsSnapshot {
    mood: string;
    style: string;
    valence: number;
    arousal: number;
}

interface LabelsGetResult {
    success?: boolean;
    mood?: string;
    style?: string;
    valence?: number;
    arousal?: number;
    overridden?: boolean;
    error?: string;
}

interface LabelsSetPayload {
    filePath: string;
    mood?: string;
    style?: string;
    valence?: number;
    arousal?: number;
}

interface LabelsActionResult {
    success?: boolean;
    error?: string;
}

/** 主进程 labels:* 命名空间（preload 由主代理统一补，这里按约定自行声明） */
interface LabelsBridge {
    get?: (payload: {filePath: string}) => Promise<LabelsGetResult>;
    set?: (payload: LabelsSetPayload) => Promise<LabelsActionResult>;
    reset?: (payload: {filePath: string}) => Promise<LabelsActionResult>;
    vocab?: () => Promise<{moods?: unknown[]; styles?: unknown[]}>;
}

/** radio:info 返回的分析快照（与 RadioMetaPresenter 内部声明保持一致） */
interface RadioTrackInfo {
    mood?: string;
    style?: string;
    tempo?: number;
    keyName?: string;
    keyMode?: string;
    valence?: number;
    arousal?: number;
}

interface RadioInfoBridge {
    info?: (filePath: string) => Promise<RadioTrackInfo | null>;
}

/**
 * 中文词表兜底：主进程 `labels:vocab` 没返回（或返回失败）时用这套。
 * 与 RadioMetaPresenter 里的中文映射保持同步，避免同一标签两处译名不一致。
 */
const MOOD_LABEL_MAP: Record<string, string> = {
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

const STYLE_LABEL_MAP: Record<string, string> = {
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

/** 词表 → 下拉项（保持插入顺序，且中文优先） */
function toLabelOptions(labelMap: Record<string, string>): LabelOption[] {
    return Object.keys(labelMap).map((value) => ({value, label: labelMap[value]}));
}

const FALLBACK_MOOD_OPTIONS: LabelOption[] = toLabelOptions(MOOD_LABEL_MAP);
const FALLBACK_STYLE_OPTIONS: LabelOption[] = toLabelOptions(STYLE_LABEL_MAP);

/** 把 0–1 的强度值夹到合法区间，非法值回落到 0.5 */
function clampUnit(value: unknown): number {
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num)) return 0.5;
    return Math.min(1, Math.max(0, num));
}

/** 滑杆步进 0.05，取值对齐到步进网格，避免 0.30000000000000004 这类脏值 */
function snapStep(value: number): number {
    return Math.round(value * 20) / 20;
}

/**
 * 归一化主进程返回的词表：允许 `string[]`、`{value,label}[]`、
 * `{id,name}[]` 以及中文直接当键等多种形态，未知形态直接忽略。
 */
function normalizeVocabOptions(items: unknown, labelMap: Record<string, string>): LabelOption[] {
    if (!Array.isArray(items)) return [];

    const options: LabelOption[] = [];
    const seen = new Set<string>();

    for (const item of items) {
        let value = '';
        let label = '';

        if (typeof item === 'string') {
            value = item.trim();
            label = labelMap[value] || '';
        } else if (item && typeof item === 'object') {
            const record = item as Record<string, unknown>;
            const rawValue = record.value ?? record.id ?? record.key ?? record.name ?? record.label;
            if (typeof rawValue === 'string') value = rawValue.trim();

            const rawLabel = record.label ?? record.name ?? record.display ?? record.title;
            if (typeof rawLabel === 'string') label = rawLabel.trim();
        }

        if (!value || seen.has(value)) continue;
        seen.add(value);
        options.push({value, label: label || labelMap[value] || value});
    }

    return options;
}

/** 取 preload 暴露的 labels 命名空间；主进程还没实现时返回 null */
function resolveLabelsBridge(): LabelsBridge | null {
    const api = (window as unknown as {electronAPI?: {labels?: LabelsBridge}}).electronAPI;
    return api?.labels ?? null;
}

/** 取 preload 暴露的 radio 命名空间（读分析快照） */
function resolveRadioBridge(): RadioInfoBridge | null {
    const api = (window as unknown as {electronAPI?: {radio?: RadioInfoBridge}}).electronAPI;
    return api?.radio ?? null;
}

class EditTrackInfoDialog extends Component {
    private isVisible: boolean;
    private currentTrack: EditableTrack | null;
    private selectedCoverFile: File | null;
    private originalData: OriginalTrackFormData | null;
    private coverObjectUrls: Set<string>;
    private listenersSetup: boolean;
    private dialog!: HTMLElement;
    private closeBtn!: HTMLElement;
    private cancelBtn!: HTMLElement;
    private confirmBtn!: HTMLButtonElement;
    private coverPreview!: HTMLImageElement;
    private selectCoverBtn!: HTMLElement;
    private removeCoverBtn!: HTMLElement;
    private titleInput!: HTMLInputElement;
    private artistInput!: HTMLInputElement;
    private albumInput!: HTMLInputElement;
    private yearInput!: HTMLInputElement;
    private genreInput!: HTMLInputElement;
    private titleError!: HTMLElement;
    private artistError!: HTMLElement;
    private albumError!: HTMLElement;

    // 内容标签（情绪 / 风格 / 强度）控件
    private labelsSection: HTMLElement | null;
    private moodSelect: HTMLSelectElement | null;
    private styleSelect: HTMLSelectElement | null;
    private valenceRange: HTMLInputElement | null;
    private arousalRange: HTMLInputElement | null;
    private valenceValue: HTMLElement | null;
    private arousalValue: HTMLElement | null;
    private labelsResetBtn: HTMLButtonElement | null;
    private labelsStatus: HTMLElement | null;
    private labelsBridge: LabelsBridge | null;
    private radioBridge: RadioInfoBridge | null;
    /** 打开弹窗时读到的标签值，用于判断是否有改动 */
    private originalLabels: TrackLabelsSnapshot | null;
    /** 用户是否动过标签控件（动过就不再被异步加载的结果覆盖） */
    private labelsTouched: boolean;
    private labelsDisabled: boolean;
    /** labels:vocab 只拉一次 */
    private vocabRequested: boolean;
    private moodOptions: LabelOption[];
    private styleOptions: LabelOption[];
    private labelsStyleInjected: boolean;

    constructor() {
        super(null, false);
        this.isVisible = false;
        this.currentTrack = null;
        this.selectedCoverFile = null;
        this.originalData = null;
        this.coverObjectUrls = new Set(); // 用于跟踪创建的Object URLs
        this.listenersSetup = false; // 事件监听器是否已设置

        this.labelsSection = null;
        this.moodSelect = null;
        this.styleSelect = null;
        this.valenceRange = null;
        this.arousalRange = null;
        this.valenceValue = null;
        this.arousalValue = null;
        this.labelsResetBtn = null;
        this.labelsStatus = null;
        this.labelsBridge = resolveLabelsBridge();
        this.radioBridge = resolveRadioBridge();
        this.originalLabels = null;
        this.labelsTouched = false;
        this.labelsDisabled = false;
        this.vocabRequested = false;
        this.moodOptions = [...FALLBACK_MOOD_OPTIONS];
        this.styleOptions = [...FALLBACK_STYLE_OPTIONS];
        this.labelsStyleInjected = false;
    }

    async show(track: EditableTrack | null): Promise<void> {
        if (!this.listenersSetup) {
            this.setupElements();
            this.setupEventListeners();
            this.listenersSetup = true;
        }
        if (!track) {
            console.error('❌ EditTrackInfoDialog: 无效的歌曲数据');
            return;
        }

        this.currentTrack = track;
        this.selectedCoverFile = null;
        this.isVisible = true;

        // 清理之前的Object URLs
        this.cleanupCoverUrls();

        // 保存原始数据用于比较
        this.originalData = {
            title: track.title || '',
            artist: track.artist || '',
            album: track.album || '',
            year: String(track.year || ''),
            genre: track.genre || ''
        };

        // 填充表单数据（先显示基本信息）
        this.populateForm();

        // 内容标签：先清空为默认值，再异步回填（不阻塞弹窗显示）
        this.resetLabelsUi();
        void this.loadLabels(track);

        // 显示对话框
        this.dialog.style.display = 'flex';

        // 聚焦到第一个输入框
        this.setTimeoutManaged(() => {
            this.titleInput.focus();
            this.titleInput.select();
        }, 100);

        // 异步加载封面（如果需要）
        if (!track.cover && track.filePath) {
            this.loadCoverFromAPI(track).then(success => {
                if (success) {
                    console.log('✅ EditTrackInfoDialog: 封面加载完成');
                }
            }).catch(error => {
                console.error('❌ EditTrackInfoDialog: 异步加载封面失败', error);
            });
        }
    }

    hide(): void {
        this.isVisible = false;
        this.dialog.style.display = 'none';
        this.clearForm();
        this.clearErrors();
        this.cleanupCoverUrls(); // 清理Object URLs
    }

    destroy(): void {
        this.currentTrack = null;
        this.selectedCoverFile = null;
        this.originalData = null;
        this.originalLabels = null;
        this.coverObjectUrls.clear();
        this.listenersSetup = false;
        super.destroy();
    }

    setupElements(): void {
        this.dialog = document.getElementById('edit-track-info-dialog') as HTMLElement;
        this.closeBtn = document.getElementById('edit-track-info-close') as HTMLElement;
        this.cancelBtn = document.getElementById('edit-track-info-cancel') as HTMLElement;
        this.confirmBtn = document.getElementById('edit-track-info-confirm') as HTMLButtonElement;

        // 表单元素
        this.coverPreview = document.getElementById('edit-track-cover') as HTMLImageElement;
        this.selectCoverBtn = document.getElementById('select-cover-btn') as HTMLElement;
        this.removeCoverBtn = document.getElementById('remove-cover-btn') as HTMLElement;
        this.titleInput = document.getElementById('edit-track-title') as HTMLInputElement;
        this.artistInput = document.getElementById('edit-track-artist') as HTMLInputElement;
        this.albumInput = document.getElementById('edit-track-album') as HTMLInputElement;
        this.yearInput = document.getElementById('edit-track-year') as HTMLInputElement;
        this.genreInput = document.getElementById('edit-track-genre') as HTMLInputElement;

        // 错误提示元素
        this.titleError = document.getElementById('edit-track-title-error') as HTMLElement;
        this.artistError = document.getElementById('edit-track-artist-error') as HTMLElement;
        this.albumError = document.getElementById('edit-track-album-error') as HTMLElement;

        // 内容标签区块（emoji 日志里区分「标签控件缺失」和「接口不可用」两种情况）
        this.labelsSection = document.getElementById('edit-track-labels');
        this.moodSelect = document.getElementById('edit-track-mood') as HTMLSelectElement | null;
        this.styleSelect = document.getElementById('edit-track-style') as HTMLSelectElement | null;
        this.valenceRange = document.getElementById('edit-track-valence') as HTMLInputElement | null;
        this.arousalRange = document.getElementById('edit-track-arousal') as HTMLInputElement | null;
        this.valenceValue = document.getElementById('edit-track-valence-value');
        this.arousalValue = document.getElementById('edit-track-arousal-value');
        this.labelsResetBtn = document.getElementById('edit-track-labels-reset') as HTMLButtonElement | null;
        this.labelsStatus = document.getElementById('edit-track-labels-status');

        this.injectLabelsStyles();

        if (!this.moodSelect || !this.styleSelect) {
            console.warn('⚠️ EditTrackInfoDialog: 未找到内容标签控件，跳过标签编辑初始化');
        }
        if (!this.labelsBridge) {
            console.warn('⚠️ EditTrackInfoDialog: window.electronAPI.labels 不可用，标签区块将禁用');
        }
    }

    setupEventListeners(): void {
        // 关闭按钮
        this.addEventListenerManaged(this.closeBtn, 'click', () => this.hide());
        this.addEventListenerManaged(this.cancelBtn, 'click', () => this.hide());

        // 确认保存
        this.addEventListenerManaged(this.confirmBtn, 'click', () => this.saveChanges());

        // 封面操作
        this.addEventListenerManaged(this.selectCoverBtn, 'click', () => this.selectCover());
        this.addEventListenerManaged(this.removeCoverBtn, 'click', () => this.removeCover());

        // 输入验证
        this.addEventListenerManaged(this.titleInput, 'input', () => this.validateForm());
        this.addEventListenerManaged(this.artistInput, 'input', () => this.validateForm());
        this.addEventListenerManaged(this.albumInput, 'input', () => this.validateForm());

        // 内容标签：改动后立刻刷新数值显示与保存按钮状态
        if (this.moodSelect) {
            this.addEventListenerManaged(this.moodSelect, 'change', () => this.handleLabelsChanged());
        }
        if (this.styleSelect) {
            this.addEventListenerManaged(this.styleSelect, 'change', () => this.handleLabelsChanged());
        }
        if (this.valenceRange) {
            this.addEventListenerManaged(this.valenceRange, 'input', () => {
                this.syncRangeValueDisplay();
                this.handleLabelsChanged();
            });
        }
        if (this.arousalRange) {
            this.addEventListenerManaged(this.arousalRange, 'input', () => {
                this.syncRangeValueDisplay();
                this.handleLabelsChanged();
            });
        }
        if (this.labelsResetBtn) {
            this.addEventListenerManaged(this.labelsResetBtn, 'click', () => void this.resetLabelsToAuto());
        }

        // 点击遮罩关闭
        this.addEventListenerManaged(this.dialog, 'click', (e: Event) => {
            if (e.target === this.dialog) {
                this.hide();
            }
        });

        // ESC键关闭
        this.addEventListenerManaged(document, 'keydown', (e: Event) => {
            const event = e as KeyboardEvent;
            if (event.key === 'Escape' && this.isVisible) {
                this.hide();
            }
        });
    }

    // 清理创建的Object URLs
    cleanupCoverUrls() {
        if (this.coverObjectUrls && this.coverObjectUrls.size > 0) {
            console.log(`🧹 EditTrackInfoDialog: 清理 ${this.coverObjectUrls.size} 个Object URLs`);
            this.coverObjectUrls.forEach(url => {
                this.revokeObjectUrlManaged(url);
            });
            this.coverObjectUrls.clear();
        }
    }

    // 使用API加载封面
    async loadCoverFromAPI(track: EditableTrack): Promise<boolean> {
        try {
            const imageUrl = await trackMetadataEditService.loadCover(track);
            if (imageUrl) {
                track.cover = imageUrl;

                if (this.isVisible) {
                    this.refreshCoverPreview();
                }

                return true;
            }

            return false;
        } catch (error) {
            console.error('获取封面失败:', error);
            return false;
        }
    }

    /* ------------------------------------------------------------------ *
     * 内容标签（情绪 / 风格 / 强度）：读取、回填、保存、恢复自动识别
     * ------------------------------------------------------------------ */

    /** 注入标签区块的局部样式（统一走注入 <style>，不动全局 scss） */
    private injectLabelsStyles(): void {
        if (this.labelsStyleInjected || document.getElementById('edit-track-labels-style')) {
            this.labelsStyleInjected = true;
            return;
        }

        const style = document.createElement('style');
        style.id = 'edit-track-labels-style';
        style.textContent = `
            #edit-track-info-dialog .label-section {
                border-top: 1px dashed var(--color-border, #3a3a3a);
                padding-top: var(--spacing-lg, 16px);
            }
            #edit-track-info-dialog .label-hint {
                margin: 0 0 var(--spacing-sm, 8px);
                font-size: var(--font-size-sm, 12px);
                line-height: 1.6;
                color: var(--color-text-secondary, #9aa0a6);
            }
            #edit-track-info-dialog .label-select-row {
                display: flex;
                gap: var(--spacing-md, 12px);
            }
            #edit-track-info-dialog .label-select-item {
                flex: 1 1 0;
                min-width: 0;
            }
            #edit-track-info-dialog .label-sub-label {
                font-size: var(--font-size-sm, 12px);
                font-weight: 400;
                color: var(--color-text-secondary, #9aa0a6);
                margin-bottom: var(--spacing-xs, 4px);
            }
            #edit-track-info-dialog select.label-select {
                cursor: pointer;
                appearance: auto;
            }
            #edit-track-info-dialog .label-slider-group {
                margin-top: var(--spacing-md, 12px);
            }
            #edit-track-info-dialog .label-slider-item + .label-slider-item {
                margin-top: var(--spacing-md, 12px);
            }
            #edit-track-info-dialog .label-slider-head {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: var(--spacing-md, 12px);
                font-size: var(--font-size-sm, 12px);
                color: var(--color-text-secondary, #9aa0a6);
            }
            #edit-track-info-dialog .label-slider-value {
                font-variant-numeric: tabular-nums;
                font-weight: 600;
                color: var(--color-text, #e6e6e6);
            }
            #edit-track-info-dialog input.label-range {
                width: 100%;
                margin: var(--spacing-xs, 4px) 0 0;
                accent-color: var(--color-primary, #4f8cff);
                cursor: pointer;
            }
            #edit-track-info-dialog .label-footer-row {
                display: flex;
                align-items: center;
                gap: var(--spacing-md, 12px);
                margin-top: var(--spacing-md, 12px);
            }
            #edit-track-info-dialog .label-status {
                font-size: var(--font-size-sm, 12px);
                color: var(--color-text-secondary, #9aa0a6);
            }
            #edit-track-info-dialog .label-section.is-disabled {
                opacity: 0.55;
            }
            #edit-track-info-dialog .label-section.is-disabled select,
            #edit-track-info-dialog .label-section.is-disabled input,
            #edit-track-info-dialog .label-section.is-disabled button {
                cursor: not-allowed;
            }
        `;
        document.head.appendChild(style);
        this.labelsStyleInjected = true;
    }

    /** 打开弹窗时回填标签：labels:get 优先，失败则用 radio:info 的快照兜底 */
    private async loadLabels(track: EditableTrack): Promise<void> {
        const filePath = String(track.filePath ?? '');
        if (!filePath) return;

        await this.ensureVocab();

        let snapshot: TrackLabelsSnapshot | null = null;
        let overridden = false;
        const bridge = this.labelsBridge;

        if (bridge?.get) {
            try {
                const result = await bridge.get({filePath});
                if (result?.success) {
                    snapshot = {
                        mood: typeof result.mood === 'string' ? result.mood : '',
                        style: typeof result.style === 'string' ? result.style : '',
                        valence: snapStep(clampUnit(result.valence)),
                        arousal: snapStep(clampUnit(result.arousal))
                    };
                    overridden = Boolean(result.overridden);
                } else if (result?.error) {
                    console.warn('⚠️ EditTrackInfoDialog: labels:get 返回失败', result.error);
                }
            } catch (error) {
                console.warn('⚠️ EditTrackInfoDialog: labels:get 调用异常', error);
            }
        }

        if (!snapshot) {
            // 兜底：直接读分析快照（只读展示，此时 overridden 未知，按未覆盖显示）
            const info = await this.fetchRadioInfo(filePath);
            snapshot = {
                mood: info?.mood ?? '',
                style: info?.style ?? '',
                valence: snapStep(clampUnit(info?.valence)),
                arousal: snapStep(clampUnit(info?.arousal))
            };
        }

        // 异步返回时可能已经关窗或换了曲目
        if (!this.isVisible || String(this.currentTrack?.filePath ?? '') !== filePath) {
            return;
        }

        if (this.labelsTouched) {
            // 用户手快先改了，别用异步结果覆盖他的输入
            this.originalLabels = this.originalLabels ?? {...snapshot};
            this.validateForm();
            return;
        }

        this.applyLabels(snapshot, overridden);
        if (!this.labelsBridge?.set || !bridge?.get) {
            this.disableLabels('标签接口不可用（等待主进程 labels:get / labels:set 实现）');
        }
        this.validateForm();
    }

    /** 拉一次 labels:vocab，失败或缺失时保留内置中文词表 */
    private async ensureVocab(): Promise<void> {
        if (this.vocabRequested) return;
        this.vocabRequested = true;

        const bridge = this.labelsBridge;
        if (!bridge?.vocab) return;

        try {
            const result = await bridge.vocab();
            const moods = normalizeVocabOptions(result?.moods, MOOD_LABEL_MAP);
            const styles = normalizeVocabOptions(result?.styles, STYLE_LABEL_MAP);
            if (moods.length > 0) this.moodOptions = moods;
            if (styles.length > 0) this.styleOptions = styles;
            console.log(`✅ EditTrackInfoDialog: 标签词表已加载（情绪 ${this.moodOptions.length} / 风格 ${this.styleOptions.length}）`);
        } catch (error) {
            console.warn('⚠️ EditTrackInfoDialog: labels:vocab 调用失败，使用内置词表', error);
        }
    }

    /** 把快照写进控件，同时记下来作为「是否改动」的基准 */
    private applyLabels(snapshot: TrackLabelsSnapshot, overridden: boolean): void {
        this.originalLabels = {...snapshot};

        this.fillLabelSelect(this.moodSelect, this.moodOptions, snapshot.mood, MOOD_LABEL_MAP);
        this.fillLabelSelect(this.styleSelect, this.styleOptions, snapshot.style, STYLE_LABEL_MAP);

        if (this.valenceRange) this.valenceRange.value = String(snapshot.valence);
        if (this.arousalRange) this.arousalRange.value = String(snapshot.arousal);
        this.syncRangeValueDisplay();

        this.setLabelsStatus(overridden ? '已手动覆盖分析结果' : '跟随自动识别结果');
    }

    /** 用词表填充下拉框；当前值不在词表里时补一项，避免显示错位 */
    private fillLabelSelect(
        select: HTMLSelectElement | null,
        options: LabelOption[],
        current: string,
        labelMap: Record<string, string>
    ): void {
        if (!select) return;

        const list = [...options];
        if (current && !list.some((item) => item.value === current)) {
            list.unshift({value: current, label: labelMap[current] || current});
        }

        select.innerHTML = '';

        const autoOption = document.createElement('option');
        autoOption.value = '';
        autoOption.textContent = '自动（跟随识别结果）';
        select.appendChild(autoOption);

        for (const option of list) {
            const element = document.createElement('option');
            element.value = option.value;
            element.textContent = option.label;
            select.appendChild(element);
        }

        select.value = current;
    }

    /** 滑杆数值显示同步（两位小数，和 0.05 的步进对齐） */
    private syncRangeValueDisplay(): void {
        if (this.valenceValue && this.valenceRange) {
            this.valenceValue.textContent = snapStep(clampUnit(this.valenceRange.value)).toFixed(2);
        }
        if (this.arousalValue && this.arousalRange) {
            this.arousalValue.textContent = snapStep(clampUnit(this.arousalRange.value)).toFixed(2);
        }
    }

    private handleLabelsChanged(): void {
        this.labelsTouched = true;
        this.validateForm();
    }

    private setLabelsStatus(text: string): void {
        if (this.labelsStatus) this.labelsStatus.textContent = text;
    }

    /** 接口不可用时整块置灰（值仍然展示，只是不能改） */
    private disableLabels(reason: string): void {
        if (this.labelsDisabled) return;
        this.labelsDisabled = true;
        this.labelsSection?.classList.add('is-disabled');
        if (this.moodSelect) this.moodSelect.disabled = true;
        if (this.styleSelect) this.styleSelect.disabled = true;
        if (this.valenceRange) this.valenceRange.disabled = true;
        if (this.arousalRange) this.arousalRange.disabled = true;
        if (this.labelsResetBtn) this.labelsResetBtn.disabled = true;
        this.setLabelsStatus(reason);
    }

    /** 打开弹窗时先把标签区恢复成默认态 */
    private resetLabelsUi(): void {
        this.originalLabels = null;
        this.labelsTouched = false;

        this.fillLabelSelect(this.moodSelect, this.moodOptions, '', MOOD_LABEL_MAP);
        this.fillLabelSelect(this.styleSelect, this.styleOptions, '', STYLE_LABEL_MAP);
        if (this.valenceRange) this.valenceRange.value = '0.5';
        if (this.arousalRange) this.arousalRange.value = '0.5';
        this.syncRangeValueDisplay();
        this.setLabelsStatus(this.labelsBridge?.get ? '正在读取分析结果…' : '标签接口不可用');
    }

    /** 读当前控件值（保存与变更判断共用） */
    private collectLabels(): TrackLabelsSnapshot {
        return {
            mood: this.moodSelect?.value ?? '',
            style: this.styleSelect?.value ?? '',
            valence: snapStep(clampUnit(this.valenceRange?.value)),
            arousal: snapStep(clampUnit(this.arousalRange?.value))
        };
    }

    private hasLabelChanges(): boolean {
        if (!this.originalLabels) return false;

        const current = this.collectLabels();
        if (current.mood !== this.originalLabels.mood) return true;
        if (current.style !== this.originalLabels.style) return true;
        if (Math.abs(current.valence - this.originalLabels.valence) > 1e-6) return true;
        return Math.abs(current.arousal - this.originalLabels.arousal) > 1e-6;
    }

    /** 保存标签（合并写入本机覆盖表）；成功返回 true */
    private async saveLabels(filePath: string, labels: TrackLabelsSnapshot): Promise<boolean> {
        const bridge = this.labelsBridge;
        if (!bridge?.set) {
            showToast('内容标签保存失败：标签接口不可用', 'error', 3000);
            return false;
        }

        const payload: LabelsSetPayload = {
            filePath,
            valence: labels.valence,
            arousal: labels.arousal
        };
        // 「自动」= 不提交该维度，交给主进程沿用识别结果
        if (labels.mood) payload.mood = labels.mood;
        if (labels.style) payload.style = labels.style;

        try {
            const result = await bridge.set(payload);
            if (!result || result.success === false) {
                showToast(`内容标签保存失败：${result?.error || '未知错误'}`, 'error', 3000);
                return false;
            }

            this.originalLabels = {...labels};
            this.setLabelsStatus('已手动覆盖分析结果');
            showToast('内容标签已保存', 'success', 1800);
            console.log('✅ EditTrackInfoDialog: 内容标签已保存', payload);
            return true;
        } catch (error) {
            console.error('❌ EditTrackInfoDialog: labels:set 调用异常', error);
            showToast(`内容标签保存失败：${getErrorMessage(error)}`, 'error', 3000);
            return false;
        }
    }

    /** 「恢复自动识别」：删掉本机覆盖值，读回纯分析结果 */
    private async resetLabelsToAuto(): Promise<void> {
        const track = this.currentTrack;
        const filePath = String(track?.filePath ?? '');
        if (!track || !filePath) return;

        const bridge = this.labelsBridge;
        if (!bridge?.reset) {
            showToast('恢复自动识别失败：标签接口不可用', 'error', 3000);
            return;
        }

        if (this.labelsResetBtn) this.labelsResetBtn.disabled = true;
        try {
            const result = await bridge.reset({filePath});
            if (!result || result.success === false) {
                showToast(`恢复自动识别失败：${result?.error || '未知错误'}`, 'error', 3000);
                return;
            }

            showToast('已恢复自动识别结果', 'success', 1800);
            console.log('✅ EditTrackInfoDialog: 已恢复自动识别', filePath);

            // reset 是立即生效的（不等「保存更改」），这里重新读回并刷新播放器标签行
            this.labelsTouched = false;
            this.originalLabels = null;
            await this.loadLabels(track);
            void this.refreshPlayingTrackLabels(filePath);
        } catch (error) {
            console.error('❌ EditTrackInfoDialog: labels:reset 调用异常', error);
            showToast(`恢复自动识别失败：${getErrorMessage(error)}`, 'error', 3000);
        } finally {
            if (this.labelsResetBtn) this.labelsResetBtn.disabled = false;
        }
    }

    /** 读 radio:info 的分析快照（失败静默返回 null，不打断弹窗） */
    private async fetchRadioInfo(filePath: string): Promise<RadioTrackInfo | null> {
        const bridge = this.radioBridge;
        if (!bridge?.info) return null;
        try {
            return await bridge.info(filePath);
        } catch (error) {
            console.warn('⚠️ EditTrackInfoDialog: radio:info 读取失败', error);
            return null;
        }
    }

    /**
     * 保存后刷新播放器下方那行标签（#track-radio-meta）。
     * 先走标准路径 RadioMetaPresenter，若 radio:info 还没合并覆盖值，再用刚保存的
     * 标签重渲染一次，保证界面立刻见到改动。
     */
    private async refreshPlayingTrackLabels(filePath: string, labels?: TrackLabelsSnapshot): Promise<void> {
        const element = document.getElementById('track-radio-meta');
        if (!element) return;

        let current: Track | null = null;
        try {
            current = await window.electronAPI.audio.getCurrentTrack();
        } catch (error) {
            console.warn('⚠️ EditTrackInfoDialog: 读取当前播放曲目失败', error);
            return;
        }

        // 改的不是正在播放的曲目就不用刷
        if (!current || String(current.filePath ?? '') !== filePath) return;

        const presenter = new RadioMetaPresenter(element);
        await presenter.showFor(current);

        const info = await this.fetchRadioInfo(filePath);
        const mood = labels?.mood || info?.mood;
        const style = labels?.style || info?.style;
        if (!info && !mood && !style) return;

        element.textContent = formatRadioMeta({
            ...(info ?? {}),
            mood,
            style
        });
        console.log('🔄 EditTrackInfoDialog: 已刷新播放器标签行');
    }

    populateForm(): void {
        if (!this.currentTrack) return;

        // 填充基本信息
        this.titleInput.value = this.currentTrack.title || '';
        this.artistInput.value = this.currentTrack.artist || '';
        this.albumInput.value = this.currentTrack.album || '';
        this.yearInput.value = String(this.currentTrack.year || '');
        this.genreInput.value = this.currentTrack.genre || '';

        // 设置封面（支持异步加载的封面数据）
        this.updateCoverPreview();

        // 验证表单
        this.validateForm();
    }

    // 刷新封面预览（用于异步加载封面后的更新）
    refreshCoverPreview(): void {
        console.log('🔄 EditTrackInfoDialog: 刷新封面预览');
        this.updateCoverPreview();
    }

    updateCoverPreview(): void {
        try {
            console.log('🔄 EditTrackInfoDialog: 更新封面预览');

            if (this.selectedCoverFile) {
                // 如果选择了新封面，显示新封面
                console.log('🖼️ EditTrackInfoDialog: 使用新选择的封面文件');
                const reader = new FileReader();
                reader.onload = (e: ProgressEvent<FileReader>) => {
                    const dataUrl = e.target?.result;
                    if (typeof dataUrl !== 'string') {
                        this.setDefaultCover();
                        this.showError('封面预览加载失败');
                        return;
                    }
                    console.log('✅ EditTrackInfoDialog: FileReader生成Data URL成功', dataUrl.substring(0, 50) + '...');
                    console.log('🔄 EditTrackInfoDialog: 即将设置coverPreview.src =', dataUrl.substring(0, 50) + '...');
                    this.coverPreview.src = dataUrl;
                    console.log('✅ EditTrackInfoDialog: 封面预览更新成功');
                };
                reader.onerror = (e) => {
                    console.error('❌ EditTrackInfoDialog: FileReader读取失败', e);
                    console.log('🔄 EditTrackInfoDialog: 即将设置coverPreview.src = default-cover.svg');
                    this.coverPreview.src = 'assets/images/default-cover.svg';
                    this.showError('封面预览加载失败');
                };
                reader.readAsDataURL(this.selectedCoverFile);
            } else if (this.currentTrack?.cover) {
                // 显示当前封面 - 需要处理不同的封面数据格式
                const cover = this.currentTrack.cover;
                console.log('🖼️ EditTrackInfoDialog: 使用当前歌曲封面', {
                    type: typeof cover,
                    constructor: cover.constructor.name,
                    value: typeof cover === 'string' ?
                        cover.substring(0, 100) + '...' :
                        JSON.stringify(cover)
                });
                this.processCoverData(cover);
            } else {
                // 显示默认封面
                console.log('🖼️ EditTrackInfoDialog: 使用默认封面');
                console.log('🔄 EditTrackInfoDialog: 即将设置coverPreview.src = default-cover.svg');
                this.coverPreview.src = 'assets/images/default-cover.svg';
            }
        } catch (error) {
            console.error('❌ EditTrackInfoDialog: 更新封面预览失败', error);
            console.log('🔄 EditTrackInfoDialog: 错误恢复，即将设置coverPreview.src = default-cover.svg');
            this.coverPreview.src = 'assets/images/default-cover.svg';
        }
    }

    // 处理不同格式的封面数据
    processCoverData(coverData: CoverData | null | undefined): void {
        try {
            console.log('🔍 EditTrackInfoDialog: 分析封面数据格式', {
                type: typeof coverData,
                isString: typeof coverData === 'string',
                isObject: typeof coverData === 'object',
                isNull: coverData === null,
                isUndefined: coverData === undefined,
                constructor: coverData ? coverData.constructor.name : 'N/A',
                value: typeof coverData === 'string' ?
                    coverData.substring(0, 100) + '...' :
                    (coverData ? JSON.stringify(coverData) : coverData)
            });

            // 首先检查是否为null或undefined
            if (coverData === null || coverData === undefined) {
                console.log('ℹ️ EditTrackInfoDialog: 封面数据为空，使用默认封面');
                this.setDefaultCover();
                return;
            }

            if (typeof coverData === 'string') {
                // 如果是字符串，可能是URL或base64数据
                if (coverData.trim() === '') {
                    console.log('ℹ️ EditTrackInfoDialog: 封面数据为空字符串，使用默认封面');
                    this.setDefaultCover();
                    return;
                }

                if (this.isValidUrl(coverData)) {
                    // 有效的URL格式
                    console.log('✅ EditTrackInfoDialog: 封面数据是有效URL');
                    this.setCoverWithValidation(coverData);
                } else {
                    // 可能是base64编码的数据（没有data:前缀）
                    console.log('🔄 EditTrackInfoDialog: 尝试作为base64数据处理');
                    const base64Url = `data:image/jpeg;base64,${coverData}`;
                    this.setCoverWithValidation(base64Url);
                }
            } else if (typeof coverData === 'object') {
                // 如果是对象，可能包含format和data字段
                console.log('🔄 EditTrackInfoDialog: 处理对象格式的封面数据', {
                    hasData: !!coverData.data,
                    hasFormat: !!coverData.format,
                    keys: Object.keys(coverData)
                });

                if (coverData.data) {
                    console.log('🔄 EditTrackInfoDialog: 对象包含data字段，尝试转换为URL');
                    this.convertCoverObjectToUrl(coverData);
                } else {
                    console.warn('⚠️ EditTrackInfoDialog: 封面对象缺少data字段', coverData);
                    this.setDefaultCover();
                }
            } else {
                console.error('❌ EditTrackInfoDialog: 未知的封面数据格式', {
                    type: typeof coverData,
                    value: coverData
                });
                this.setDefaultCover();
            }
        } catch (error) {
            console.error('❌ EditTrackInfoDialog: 处理封面数据失败', error);
            this.setDefaultCover();
        }
    }

    // 验证URL是否有效
    isValidUrl(url: unknown): url is string {
        if (!url || typeof url !== 'string') {
            console.log('🔍 EditTrackInfoDialog: URL验证失败 - 无效参数', {
                url: url,
                type: typeof url
            });
            return false;
        }

        // 检查常见的URL格式
        const validPrefixes = ['data:', 'blob:', 'file:', 'http:', 'https:'];
        const isValid = validPrefixes.some(prefix => url.startsWith(prefix));

        console.log('🔍 EditTrackInfoDialog: URL验证结果', {
            url: url.substring(0, 50) + '...',
            isValid: isValid,
            matchedPrefix: validPrefixes.find(prefix => url.startsWith(prefix)) || 'none'
        });

        return isValid;
    }

    // 设置封面并添加验证
    setCoverWithValidation(url: unknown): void {
        // 严格的类型检查
        if (typeof url !== 'string') {
            console.error('❌ EditTrackInfoDialog: setCoverWithValidation收到非字符串URL', {
                type: typeof url,
                constructor: url ? url.constructor.name : 'N/A',
                value: url
            });
            this.setDefaultCover();
            return;
        }

        if (!url || url.trim() === '') {
            console.error('❌ EditTrackInfoDialog: setCoverWithValidation收到空URL');
            this.setDefaultCover();
            return;
        }

        console.log('🔄 EditTrackInfoDialog: 设置封面URL', {
            url: url.substring(0, 100) + '...',
            urlType: url.split(':')[0],
            urlLength: url.length
        });

        // 清除之前的事件处理器
        this.coverPreview.onload = null;
        this.coverPreview.onerror = null;

        // 设置新的事件处理器
        this.coverPreview.onload = () => {
            console.log('✅ EditTrackInfoDialog: 封面加载成功', {
                naturalWidth: this.coverPreview.naturalWidth,
                naturalHeight: this.coverPreview.naturalHeight,
                src: this.coverPreview.src.substring(0, 100) + '...'
            });
        };
        this.coverPreview.onerror = (event) => {
            console.warn('⚠️ EditTrackInfoDialog: 封面加载失败，使用默认封面', {
                url: url.substring(0, 100) + '...',
                error: event,
                actualSrc: this.coverPreview.src
            });
            this.setDefaultCover();
        };

        // 设置图片源前再次验证
        console.log('🔄 EditTrackInfoDialog: 即将设置coverPreview.src =', url.substring(0, 100) + '...');
        this.coverPreview.src = url;
        console.log('✅ EditTrackInfoDialog: coverPreview.src已设置');
    }

    // 设置默认封面
    setDefaultCover(): void {
        this.coverPreview.src = 'assets/images/default-cover.svg';
        this.coverPreview.onload = null;
        this.coverPreview.onerror = null;
    }

    // 检查是否为类似Buffer的对象
    isBufferLike(obj: any): boolean {
        if (!obj) return false;

        // 检查是否有Buffer的特征
        if (typeof obj === 'object' &&
            typeof obj.length === 'number' &&
            typeof obj.constructor === 'function') {

            // 检查构造函数名称
            const constructorName = obj.constructor.name;
            if (constructorName === 'Buffer') {
                return true;
            }

            // 检查是否有Buffer的方法
            if (typeof obj.slice === 'function' &&
                typeof obj.toString === 'function' &&
                obj.length >= 0) {
                return true;
            }
        }

        return false;
    }

    // 将封面对象转换为可用的URL
    convertCoverObjectToUrl(coverObject: CoverObject): void {
        try {
            console.log('🔄 EditTrackInfoDialog: 转换封面对象为URL', {
                format: coverObject.format,
                dataType: typeof coverObject.data,
                dataLength: coverObject.data ? coverObject.data.length : 0,
                dataConstructor: coverObject.data ? coverObject.data.constructor.name : 'N/A'
            });

            let imageData = coverObject.data;
            const format = coverObject.format || 'jpeg';

            // 验证数据是否存在
            if (!imageData) {
                console.warn('⚠️ EditTrackInfoDialog: 封面数据为空');
                this.setDefaultCover();
                return;
            }

            // 详细的数据类型分析
            console.log('🔍 EditTrackInfoDialog: 详细数据分析', {
                isArrayBuffer: imageData instanceof ArrayBuffer,
                isArray: Array.isArray(imageData),
                isUint8Array: imageData instanceof Uint8Array,
                isBufferLike: this.isBufferLike(imageData),
                hasLength: typeof imageData.length === 'number',
                length: imageData.length
            });

            // 处理不同类型的数据
            if (imageData instanceof ArrayBuffer) {
                imageData = new Uint8Array(imageData);
                console.log('🔄 EditTrackInfoDialog: 转换ArrayBuffer为Uint8Array');
            } else if (Array.isArray(imageData)) {
                imageData = new Uint8Array(imageData);
                console.log('🔄 EditTrackInfoDialog: 转换Array为Uint8Array');
            } else if (imageData instanceof Uint8Array) {
                // 已经是正确格式
                console.log('✅ EditTrackInfoDialog: 数据已是Uint8Array格式');
            } else if (this.isBufferLike(imageData)) {
                // 处理类似Buffer的对象（如Node.js Buffer在某些环境下的表现）
                imageData = new Uint8Array(imageData);
                console.log('🔄 EditTrackInfoDialog: 转换Buffer-like对象为Uint8Array');
            } else {
                // 最后的降级方案：尝试直接使用数据
                console.warn('⚠️ EditTrackInfoDialog: 未知数据类型，尝试降级处理', {
                    type: typeof imageData,
                    constructor: imageData.constructor ? imageData.constructor.name : 'unknown',
                    hasLength: 'length' in imageData,
                    length: imageData.length
                });

                try {
                    // 尝试将数据转换为Uint8Array
                    if (imageData.length && typeof imageData.length === 'number') {
                        imageData = new Uint8Array(imageData);
                        console.log('✅ EditTrackInfoDialog: 降级转换成功');
                    } else {
                        throw new Error('无法转换数据类型');
                    }
                } catch (conversionError) {
                    console.error('❌ EditTrackInfoDialog: 降级转换失败', conversionError);
                    this.setDefaultCover();
                    return;
                }
            }

            // 验证数据长度
            if (!imageData.length || imageData.length === 0) {
                console.warn('⚠️ EditTrackInfoDialog: 封面数据长度为0');
                this.setDefaultCover();
                return;
            }

            console.log(`✅ EditTrackInfoDialog: 数据转换完成，长度: ${imageData.length}`);

            // 创建Blob
            const mimeType = format.toLowerCase();
            const blob = new Blob([imageData], {type: mimeType});

            // 验证Blob
            if (blob.size === 0) {
                console.warn('⚠️ EditTrackInfoDialog: 创建的Blob大小为0');
                this.setDefaultCover();
                return;
            }
            console.log(`✅ EditTrackInfoDialog: Blob创建成功，大小: ${blob.size}, 类型: ${mimeType}`);

            // 创建Object URL
            const objectUrl = this.manageObjectUrl(URL.createObjectURL(blob));
            if (!objectUrl) {
                this.setDefaultCover();
                return;
            }
            console.log('✅ EditTrackInfoDialog: 封面Object URL创建成功', objectUrl);

            // 设置图片源并添加验证
            this.coverPreview.src = objectUrl;
            this.coverPreview.onload = () => {
                console.log('✅ EditTrackInfoDialog: Object URL封面加载成功');
            };
            this.coverPreview.onerror = () => {
                console.warn('⚠️ EditTrackInfoDialog: Object URL封面加载失败，使用默认封面');
                this.revokeObjectUrlManaged(objectUrl); // 清理URL
                this.coverObjectUrls.delete(objectUrl); // 从集合中移除
                this.setDefaultCover();
            };

            // 记录URL用于后续清理
            this.coverObjectUrls.add(objectUrl);
        } catch (error) {
            console.error('❌ EditTrackInfoDialog: 转换封面对象失败', error);
            console.error('❌ 错误详情:', {
                message: getErrorMessage(error),
                stack: getErrorStack(error),
                coverObject: coverObject
            });
            this.setDefaultCover();
        }
    }

    async selectCover(): Promise<void> {
        try {
            console.log('🎵 EditTrackInfoDialog: 开始选择封面');
            const result = await trackMetadataEditService.selectCoverFile();
            if (result.error) {
                this.showError(result.error);
                return;
            }
            if (!result.canceled && result.file) {
                this.selectedCoverFile = result.file;
                this.updateCoverPreview();
                this.validateForm();
                console.log('✅ EditTrackInfoDialog: 封面选择成功');
            } else {
                console.log('🎵 EditTrackInfoDialog: 用户取消了文件选择');
            }
        } catch (error) {
            console.error('❌ EditTrackInfoDialog: 选择封面失败', error);
            this.showError(`选择封面失败：${getErrorMessage(error) || '未知错误'}`);
        }
    }

    removeCover(): void {
        this.selectedCoverFile = null;
        this.coverPreview.src = 'assets/images/default-cover.svg';
        this.validateForm();
        console.log('🎵 EditTrackInfoDialog: 移除封面');
    }

    validateForm(): boolean {
        this.clearErrors();
        let isValid = true;

        // 验证歌曲名称
        const title = this.titleInput.value.trim();
        if (!title) {
            this.showFieldError('title', '歌曲名称不能为空');
            isValid = false;
        } else if (title.length > 100) {
            this.showFieldError('title', '歌曲名称不能超过100个字符');
            isValid = false;
        }

        // 验证艺术家
        const artist = this.artistInput.value.trim();
        if (!artist) {
            this.showFieldError('artist', '艺术家不能为空');
            isValid = false;
        } else if (artist.length > 100) {
            this.showFieldError('artist', '艺术家名称不能超过100个字符');
            isValid = false;
        }

        // 验证专辑（可选）
        const album = this.albumInput.value.trim();
        if (album.length > 100) {
            this.showFieldError('album', '专辑名称不能超过100个字符');
            isValid = false;
        }

        // 验证年份（可选）
        const year = this.yearInput.value.trim();
        const yearNumber = Number(year);
        if (year && (Number.isNaN(yearNumber) || yearNumber < 1900 || yearNumber > 2099)) {
            this.showFieldError('year', '请输入有效的年份（1900-2099）');
            isValid = false;
        }

        // 检查是否有更改
        const hasChanges = this.hasChanges();

        // 更新确认按钮状态
        this.confirmBtn.disabled = !isValid || !hasChanges;

        return isValid;
    }

    hasChanges(): boolean {
        // 内容标签改动也算改动，否则「保存更改」按钮会一直灰着
        if (this.hasLabelChanges()) {
            return true;
        }

        if (!this.originalData) {
            return this.selectedCoverFile !== null;
        }

        const currentData: OriginalTrackFormData = {
            title: this.titleInput.value.trim(),
            artist: this.artistInput.value.trim(),
            album: this.albumInput.value.trim(),
            year: this.yearInput.value.trim(),
            genre: this.genreInput.value.trim()
        };

        // 检查基本信息是否有变化
        for (const key of Object.keys(currentData) as FieldName[]) {
            if (currentData[key] !== (this.originalData[key] || '')) {
                return true;
            }
        }

        // 检查是否选择了新封面
        return this.selectedCoverFile !== null;
    }

    showFieldError(field: FieldName, message: string): void {
        const errorElements: Partial<Record<FieldName, HTMLElement>> = {
            title: this.titleError,
            artist: this.artistError,
            album: this.albumError
        };
        const errorElement = errorElements[field];
        if (errorElement) {
            errorElement.textContent = message;
            errorElement.style.display = 'block';
        }
    }

    clearErrors(): void {
        this.titleError.style.display = 'none';
        this.artistError.style.display = 'none';
        this.albumError.style.display = 'none';
    }

    showError(message: string): void {
        console.error('❌ EditTrackInfoDialog:', message);
        trackMetadataEditService.showError(message);
    }

    clearForm(): void {
        this.titleInput.value = '';
        this.artistInput.value = '';
        this.albumInput.value = '';
        this.yearInput.value = '';
        this.genreInput.value = '';
        this.coverPreview.src = 'assets/images/default-cover.svg';
        this.selectedCoverFile = null;
        this.confirmBtn.disabled = true;

        // 标签区一起复位，避免下次打开时闪一下上一首的值
        this.resetLabelsUi();
    }

    async saveChanges(): Promise<void> {
        if (!this.validateForm()) {
            return;
        }
        if (!this.currentTrack) {
            return;
        }

        try {
            this.confirmBtn.disabled = true;
            this.confirmBtn.textContent = '保存中...';

            const track = this.currentTrack;
            const updatedData: MetadataUpdatePayload = {
                filePath: track.filePath,
                title: this.titleInput.value.trim(),
                artist: this.artistInput.value.trim(),
                album: this.albumInput.value.trim(),
                year: this.yearInput.value.trim() || null,
                genre: this.genreInput.value.trim() || null
            };

            const result = await trackMetadataEditService.saveTrackMetadata(track, updatedData, this.selectedCoverFile);
            if (this.selectedCoverFile) {
                this.selectedCoverFile = null;
                this.updateCoverPreview();
            }

            // 内容标签：先写覆盖表再 emit，保证 trackUpdated 的监听方读到的是新值
            const labelsDirty = this.hasLabelChanges();
            const labelsSnapshot = this.collectLabels();
            const filePath = String(track.filePath ?? '');
            const labelsSaved = labelsDirty ? await this.saveLabels(filePath, labelsSnapshot) : false;

            this.emit('trackUpdated', result);
            this.hide();

            // 改的正是当前播放曲目时，延后一点刷新播放器下方标签行，
            // 让 trackUpdated 监听链（会重绘标题/封面）先跑完，避免被它覆盖
            if (labelsDirty) {
                this.setTimeoutManaged(() => {
                    void this.refreshPlayingTrackLabels(filePath, labelsSaved ? labelsSnapshot : undefined);
                }, 200);
            }
        } catch (error) {
            console.error('❌ EditTrackInfoDialog: 保存失败', error);

            // 根据错误类型提供更具体的错误信息
            let errorMessage = '保存失败：';
            const message = getErrorMessage(error);
            if (message.includes('权限')) {
                errorMessage += '文件没有写入权限，请检查文件是否被其他程序占用';
            } else if (message.includes('格式')) {
                errorMessage += '文件格式不支持元数据编辑';
            } else if (message.includes('网络')) {
                errorMessage += '网络文件访问失败，请检查网络连接';
            } else {
                errorMessage += message;
            }

            this.showError(errorMessage);
        } finally {
            this.confirmBtn.disabled = false;
            this.confirmBtn.textContent = '保存更改';
        }
    }
}

export { EditTrackInfoDialog };
