// 标签（情绪 / 风格）手动覆盖 IPC 控制器
//
// 只操作覆盖文件，绝不写音频文件：渲染端在编辑弹窗里改 mood/style/valence/arousal，
// 主进程把结果存进 `<数据目录>/label-overrides.json`，再叠加到相似电台的内存快照上。

import {BaseController, Controller, IpcHandle} from '../decorators/IpcHandler';
import {
    LABEL_MOODS,
    LABEL_STYLES,
    LabelOverrideService,
    type LabelSetPayload
} from '../services/labels/LabelOverrideService';
import type {RadioTrack, SimilarityService} from '../services/radio/SimilarityService';

export interface LabelGetResult {
    success: boolean;
    mood?: string;
    style?: string;
    valence?: number;
    arousal?: number;
    /** 是否来自手动覆盖（false 表示仍用分析快照的值） */
    overridden: boolean;
    error?: string;
}

export interface LabelVocabResult {
    moods: string[];
    styles: string[];
}

/** 把异常统一成中文错误串，避免把内部堆栈传给渲染端 */
function toMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

@Controller('labels')
export class LabelController extends BaseController {
    private readonly overrides: LabelOverrideService;
    /** 用于读取「未覆盖时的原始值」；由 Application 注入，缺省时 get 只返回覆盖值 */
    private readonly similarity: SimilarityService | null;

    constructor(overrides: LabelOverrideService, similarity?: SimilarityService | null) {
        super();
        this.overrides = overrides;
        this.similarity = similarity ?? null;
    }

    /**
     * 查标签：优先返回覆盖值，未覆盖时回落到分析快照。
     * 未知曲目（还没分析过）也能查，只是没有可回落的值。
     */
    @IpcHandle('labels:get')
    async get(payload: {filePath: string}): Promise<LabelGetResult> {
        try {
            const filePath = payload?.filePath;
            if (typeof filePath !== 'string' || !filePath.trim()) {
                return {success: false, overridden: false, error: '缺少 filePath'};
            }

            await this.overrides.load();
            const override = await this.overrides.get(filePath);
            const base = await this.readBaseTrack(filePath);

            const result: LabelGetResult = {
                success: true,
                overridden: override !== null
            };
            const mood = override?.mood ?? base?.mood;
            const style = override?.style ?? base?.style;
            const valence = override?.valence ?? base?.valence;
            const arousal = override?.arousal ?? base?.arousal;
            if (mood !== undefined) result.mood = mood;
            if (style !== undefined) result.style = style;
            if (valence !== undefined) result.valence = valence;
            if (arousal !== undefined) result.arousal = arousal;
            return result;
        } catch (error) {
            console.error('❌ labels:get 失败:', error);
            return {success: false, overridden: false, error: toMessage(error)};
        }
    }

    /** 写入覆盖（只写传入字段；不碰音频文件） */
    @IpcHandle('labels:set')
    async set(payload: LabelSetPayload): Promise<{ success: boolean; error?: string }> {
        try {
            if (!payload || typeof payload.filePath !== 'string' || !payload.filePath.trim()) {
                return {success: false, error: '缺少 filePath'};
            }
            await this.overrides.set(payload);
            this.refreshSimilarity();
            return {success: true};
        } catch (error) {
            console.warn('⚠️ labels:set 失败:', error);
            return {success: false, error: toMessage(error)};
        }
    }

    /** 撤销覆盖，回到分析快照的值 */
    @IpcHandle('labels:reset')
    async reset(payload: {filePath: string}): Promise<{ success: boolean; error?: string }> {
        try {
            const filePath = payload?.filePath;
            if (typeof filePath !== 'string' || !filePath.trim()) {
                return {success: false, error: '缺少 filePath'};
            }
            await this.overrides.reset(filePath);
            this.refreshSimilarity();
            return {success: true};
        } catch (error) {
            console.warn('⚠️ labels:reset 失败:', error);
            return {success: false, error: toMessage(error)};
        }
    }

    /** 可选词表：渲染端下拉用，和 analysis/features_clap.py 的白名单同源 */
    @IpcHandle('labels:vocab')
    async vocab(): Promise<LabelVocabResult> {
        return {moods: [...LABEL_MOODS], styles: [...LABEL_STYLES]};
    }

    /** 读分析快照里的曲目；快照未加载或没有该曲目时返回 null */
    private async readBaseTrack(filePath: string): Promise<RadioTrack | null> {
        if (!this.similarity) return null;
        try {
            await this.similarity.load();
            return this.similarity.info(filePath);
        } catch (error) {
            console.warn('⚠️ 读取分析快照失败（标签回落为空）:', error);
            return null;
        }
    }

    /**
     * 让已加载的电台快照立刻反映新标签。
     * 不重读 radio.json/vectors.f32：覆盖只改展示字段，重读纯属浪费。
     */
    private refreshSimilarity(): void {
        try {
            this.similarity?.applyLabelOverrides();
        } catch (error) {
            console.warn('⚠️ 刷新电台标签失败（下次 reload 会补上）:', error);
        }
    }
}
