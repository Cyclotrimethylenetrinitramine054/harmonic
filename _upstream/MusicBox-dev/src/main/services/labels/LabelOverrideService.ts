/**
 * 标签手动覆盖服务（主进程侧）
 *
 * 背景：mood / style / valence / arousal 来自 Python 分析层（CLAP 零样本）导出的
 * 只读快照 `data/radio/radio.json`。零样本打分是「相对最像」而不是校准概率，
 * 所以 top-1 标签经常需要人工纠正。
 *
 * 原则：
 * 1. **只写覆盖文件，永不回写音频文件**，也不改 `radio.json`（那是分析产物的快照，
 *    重跑分析会整份重建）。覆盖值单独存在 `<数据目录>/label-overrides.json`，
 *    读取时叠加到展示字段上。
 * 2. 覆盖只影响展示与筛选，**不影响向量**：向量在 `radio.json` 生成时就固化了，
 *    改标签不会改变电台推荐（见 docs/18-标签覆盖.md 的已知限制）。
 *
 * 存储结构：
 * ```json
 * {
 *   "d:\\music\\a.flac": {"mood": "calm", "style": "ambient", "valence": 0.1, "arousal": -0.4,
 *                         "updatedAt": "2026-01-01T00:00:00.000Z"}
 * }
 * ```
 * key 是归一化后的曲目路径（反斜杠 + 小写），见 `normalizeKey`。
 */

import * as fs from 'fs';
import * as path from 'path';

/**
 * 16 类情绪白名单。
 * 来源：`analysis/features_clap.py` 的 `EMOTION_COORDS`（键名，顺序保持一致）。
 * 改动必须与该文件同步，否则渲染端下拉里会出现分析层永远产不出的标签。
 */
export const LABEL_MOODS = [
    'happy',
    'sad',
    'relaxed',
    'aggressive',
    'party',
    'danceable',
    'melancholic',
    'romantic',
    'epic',
    'dark',
    'dreamy',
    'energetic',
    'calm',
    'tense',
    'nostalgic',
    'hopeful'
] as const;

/**
 * 16 类风格白名单。
 * 来源：`analysis/features_clap.py` 的 `STYLES`（顺序保持一致）。
 */
export const LABEL_STYLES = [
    'pop',
    'rock',
    'hip hop',
    'electronic',
    'jazz',
    'classical',
    'folk',
    'metal',
    'r&b',
    'country',
    'reggae',
    'blues',
    'punk',
    'ambient',
    'soundtrack',
    'traditional Chinese music'
] as const;

export type LabelMood = (typeof LABEL_MOODS)[number];
export type LabelStyle = (typeof LABEL_STYLES)[number];

type MoodSet = ReadonlySet<string>;
type StyleSet = ReadonlySet<string>;

const MOOD_SET: MoodSet = new Set<string>(LABEL_MOODS);
const STYLE_SET: StyleSet = new Set<string>(LABEL_STYLES);

/** 覆盖文件里单条记录 */
export interface LabelOverride {
    mood?: string;
    style?: string;
    valence?: number;
    arousal?: number;
    /** ISO 时间戳，便于排查「谁什么时候改的」 */
    updatedAt: string;
}

/** 覆盖文件整体结构：归一化路径 → 记录 */
export type LabelOverrideTable = Record<string, LabelOverride>;

/** set() 的入参；字段缺省表示「保持原值不动」，要清空整条请用 reset() */
export interface LabelSetPayload {
    filePath: string;
    mood?: string;
    style?: string;
    valence?: number;
    arousal?: number;
}

/** applyTo() 需要的结构，避免与 RadioTrack 形成运行时依赖 */
export interface LabelableTrack {
    path?: string;
    mood?: string;
    style?: string;
    valence?: number;
    arousal?: number;
}

/** 覆盖文件名（固定放在电台数据目录，与 radio.json 同级） */
const OVERRIDE_FILE_NAME = 'label-overrides.json';

/**
 * Windows 路径比较：忽略大小写与分隔符差异。
 * 与 `SimilarityService` 内的同名逻辑保持一致，否则同一首歌会出现两条记录。
 */
function normalizeKey(filePath: string): string {
    return filePath.replace(/\//g, '\\').toLowerCase();
}

/** 逐条校验读到的记录：非法标签丢弃并告警，数值裁剪到 -1..1 */
function sanitizeEntry(key: string, value: unknown): LabelOverride | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        console.warn(`⚠️ 标签覆盖条目格式非法，已跳过：${key}`);
        return null;
    }
    const raw = value as Record<string, unknown>;
    const entry: LabelOverride = {
        updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : new Date(0).toISOString()
    };

    if (typeof raw.mood === 'string') {
        if (MOOD_SET.has(raw.mood)) entry.mood = raw.mood;
        else console.warn(`⚠️ 标签覆盖里的情绪不在白名单，已忽略：${key} → ${raw.mood}`);
    }
    if (typeof raw.style === 'string') {
        if (STYLE_SET.has(raw.style)) entry.style = raw.style;
        else console.warn(`⚠️ 标签覆盖里的风格不在白名单，已忽略：${key} → ${raw.style}`);
    }
    if (typeof raw.valence === 'number' && Number.isFinite(raw.valence)) {
        entry.valence = Math.min(1, Math.max(-1, raw.valence));
    }
    if (typeof raw.arousal === 'number' && Number.isFinite(raw.arousal)) {
        entry.arousal = Math.min(1, Math.max(-1, raw.arousal));
    }

    return entry.mood !== undefined || entry.style !== undefined ||
        entry.valence !== undefined || entry.arousal !== undefined
        ? entry
        : null;
}

/** 写入前校验情绪值 */
function assertMood(value: unknown): string {
    if (typeof value !== 'string' || !MOOD_SET.has(value)) {
        throw new Error(`情绪标签不合法：${String(value)}（可选值见 labels:vocab）`);
    }
    return value;
}

/** 写入前校验风格值 */
function assertStyle(value: unknown): string {
    if (typeof value !== 'string' || !STYLE_SET.has(value)) {
        throw new Error(`风格标签不合法：${String(value)}（可选值见 labels:vocab）`);
    }
    return value;
}

/** 写入前校验 -1..1 的连续量 */
function assertUnitRange(value: unknown, fieldName: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`${fieldName} 必须是数字`);
    }
    if (value < -1 || value > 1) {
        throw new Error(`${fieldName} 超出 -1..1 范围：${value}`);
    }
    return value;
}

export class LabelOverrideService {
    private readonly dataDir: string;
    private readonly filePath: string;
    /** 内存表（归一化路径 → 记录）；null 表示尚未加载 */
    private table: LabelOverrideTable | null = null;
    private loadPromise: Promise<void> | null = null;
    /** 串行化写盘：并发 set 时不至于互相覆盖 */
    private writeChain: Promise<void> = Promise.resolve();

    /**
     * @param dataDir 电台数据目录，调用方用 `resolveRadioDataDir(app.getAppPath())` 解析，
     *                保证覆盖文件与 radio.json 落在同一层。
     */
    constructor(dataDir: string) {
        this.dataDir = dataDir;
        this.filePath = path.join(dataDir, OVERRIDE_FILE_NAME);
    }

    /** 覆盖文件绝对路径（便于日志与自测） */
    get file(): string {
        return this.filePath;
    }

    /** 首次调用读盘，之后复用内存表；文件缺失/损坏时回退空表并只告警一次 */
    load(): Promise<void> {
        if (this.table) return Promise.resolve();
        if (this.loadPromise) return this.loadPromise;
        this.loadPromise = this.loadInternal();
        return this.loadPromise;
    }

    private async loadInternal(): Promise<void> {
        try {
            const raw = await fs.promises.readFile(this.filePath, 'utf-8');
            const parsed: unknown = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                console.warn(`⚠️ 标签覆盖文件结构不符合预期（应为对象），已回退空表：${this.filePath}`);
                this.table = {};
                return;
            }

            const table: LabelOverrideTable = {};
            for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
                const entry = sanitizeEntry(key, value);
                if (entry) table[normalizeKey(key)] = entry;
            }
            this.table = table;
            const size = Object.keys(table).length;
            if (size > 0) console.log(`🏷️ 标签覆盖已加载：${size} 首（${this.filePath}）`);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code;
            if (code === 'ENOENT') {
                // 首次使用没有该文件，属于正常情况，不刷告警
                this.table = {};
                return;
            }
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`⚠️ 标签覆盖文件损坏，已回退空表：${this.filePath}（${message}）`);
            this.table = {};
        }
    }

    /** 丢弃内存表并重新读盘（分析流水线跑完、或外部手工改过文件时调用） */
    async reload(): Promise<void> {
        this.table = null;
        this.loadPromise = null;
        await this.load();
    }

    /** 读单曲覆盖；没有覆盖返回 null */
    async get(filePath: string): Promise<LabelOverride | null> {
        if (typeof filePath !== 'string' || !filePath) return null;
        await this.load();
        const entry = this.table?.[normalizeKey(filePath)];
        return entry ? {...entry} : null;
    }

    /** 是否手动覆盖过（同步版本，调用前请确保已 load） */
    has(filePath: string): boolean {
        if (typeof filePath !== 'string' || !filePath) return false;
        return Boolean(this.table?.[normalizeKey(filePath)]);
    }

    /**
     * 写入覆盖：只改传入的字段，其余字段保留。
     * 未知曲目同样可以设置 —— 覆盖表按路径存，不依赖分析快照。
     */
    async set(payload: LabelSetPayload): Promise<LabelOverride> {
        if (!payload || typeof payload.filePath !== 'string' || !payload.filePath.trim()) {
            throw new Error('filePath 不能为空');
        }
        if (payload.mood === undefined && payload.style === undefined &&
            payload.valence === undefined && payload.arousal === undefined) {
            throw new Error('没有需要写入的字段');
        }

        const key = normalizeKey(payload.filePath);
        const next: LabelOverride = {updatedAt: new Date().toISOString()};

        await this.load();
        const previous = this.table?.[key];
        if (previous) Object.assign(next, previous);
        if (payload.mood !== undefined) next.mood = assertMood(payload.mood);
        if (payload.style !== undefined) next.style = assertStyle(payload.style);
        if (payload.valence !== undefined) next.valence = assertUnitRange(payload.valence, 'valence');
        if (payload.arousal !== undefined) next.arousal = assertUnitRange(payload.arousal, 'arousal');
        next.updatedAt = new Date().toISOString();

        const table: LabelOverrideTable = {...(this.table ?? {}), [key]: next};
        await this.commit(table);
        console.log(`🏷️ 标签覆盖已写入：${path.basename(payload.filePath)}`);
        return {...next};
    }

    /** 删除单曲覆盖；本来没有也当成功（幂等） */
    async reset(filePath: string): Promise<boolean> {
        if (typeof filePath !== 'string' || !filePath.trim()) {
            throw new Error('filePath 不能为空');
        }
        await this.load();
        const key = normalizeKey(filePath);
        if (!this.table?.[key]) return false;

        const table: LabelOverrideTable = {...this.table};
        delete table[key];
        await this.commit(table);
        console.log(`🧹 标签覆盖已移除：${path.basename(filePath)}`);
        return true;
    }

    /** 列出全部覆盖（调试 / 导出用；key 为归一化路径） */
    async list(): Promise<Array<LabelOverride & {filePath: string}>> {
        await this.load();
        const table = this.table ?? {};
        return Object.entries(table).map(([filePath, entry]) => ({filePath, ...entry}));
    }

    /** 词表：供渲染端下拉使用 */
    vocab(): {moods: string[]; styles: string[]} {
        return {moods: [...LABEL_MOODS], styles: [...LABEL_STYLES]};
    }

    /**
     * 把覆盖应用到一首曲目的展示字段（原地改写）。
     * 不触碰向量；返回是否真的应用了覆盖，便于调用方统计。
     */
    applyTo(track: LabelableTrack): boolean {
        if (!track || typeof track.path !== 'string' || !track.path) return false;
        const entry = this.table?.[normalizeKey(track.path)];
        if (!entry) return false;
        if (entry.mood !== undefined) track.mood = entry.mood;
        if (entry.style !== undefined) track.style = entry.style;
        if (entry.valence !== undefined) track.valence = entry.valence;
        if (entry.arousal !== undefined) track.arousal = entry.arousal;
        return true;
    }

    /** 更新内存表并原子落盘；写失败则回滚内存，保证两侧一致 */
    private async commit(table: LabelOverrideTable): Promise<void> {
        const previous = this.table;
        this.table = table;
        try {
            await this.persist(table);
        } catch (error) {
            this.table = previous;
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`⚠️ 标签覆盖写入失败，内存已回滚：${message}`);
            throw error;
        }
    }

    /** 串行写盘（避免并发 set 交错） */
    private persist(table: LabelOverrideTable): Promise<void> {
        this.writeChain = this.writeChain.then(
            () => this.writeAtomic(table),
            () => this.writeAtomic(table)
        );
        return this.writeChain;
    }

    /** 原子写：先写临时文件再 rename，避免进程中断留下半截 JSON */
    private async writeAtomic(table: LabelOverrideTable): Promise<void> {
        await fs.promises.mkdir(this.dataDir, {recursive: true});
        const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const body = `${JSON.stringify(table, null, 2)}\n`;
        try {
            await fs.promises.writeFile(tmpPath, body, 'utf-8');
            await fs.promises.rename(tmpPath, this.filePath);
        } catch (error) {
            await fs.promises.unlink(tmpPath).catch(() => undefined);
            throw error;
        }
    }
}
