/**
 * 相似电台的相似度服务（主进程侧）
 *
 * 数据来源是 Python 分析层导出的只读快照（`data/radio/radio.json` + `vectors.f32`），
 * 运行期不依赖 Python，也不需要向量库：165 首、512 维时一次全库打分是微秒级，
 * 1 万首量级也只要几毫秒。
 *
 * 打包后数据目录换成可写的便携目录（`<exe>\MusicBoxData\data\radio`），首次运行时
 * 由 `RadioDataBootstrap.ensureRadioData()` 把随包快照播种进去（幂等、失败不抛），
 * 之后分析流水线的新结果直接写进同一目录，运行期读到的不再是只读副本。
 *
 * 打分与调度公式和 `analysis/similar.py`、`player/app.js` 完全一致，
 * 三处任何一处改动都必须同步，参考 `player/README` 的说明。
 */

import * as fs from 'fs';
import * as path from 'path';
import {LabelOverrideService} from '../labels/LabelOverrideService';
import {ensureRadioData, resolveShippedRadioDir} from './RadioDataBootstrap';

/** 单首曲目的可读元数据 */
export interface RadioTrack {
    path: string;
    file: string;
    title: string;
    artist: string;
    duration: number;
    tempo: number;
    keyIndex: number;
    keyName: string;
    keyMode: string;
    mood: string;
    style: string;
    valence: number;
    arousal: number;
}

/** radio.json 的结构 */
interface RadioPayload {
    version: number;
    generatedAt: string;
    model: string;
    count: number;
    dim: number;
    moodDim: number;
    styleDim: number;
    emotions: string[];
    styles: string[];
    offsets: { emb: number; mood: number; style: number };
    vectorFile: string;
    tracks: RadioTrack[];
}

/** 打权重：语义为主，情绪次之，BPM 与调性只做微调 */
export const RADIO_WEIGHTS = {
    emb: 1.0,
    style: 0.1,
    mood: 0.35,
    bpm: 0.15,
    key: 0.05
} as const;

const HISTORY_WINDOW = 20;
const ARTIST_WINDOW = 5;
const ARTIST_PENALTY = 0.15;
const TITLE_PENALTY = 0.6;
const ENERGY_GUARD = 0.25;
const BPM_TAU = 0.06;

/** 五度圈上「相容」的音程关系（同调 / 属 / 下属 / 关系大小调） */
const KEY_COMPAT: Record<number, number> = {
    0: 1.0,
    7: 0.8,
    5: 0.8,
    3: 0.5,
    9: 0.5,
    2: 0.3,
    10: 0.3
};

export interface RadioPick {
    path: string;
    /** 相对链上前一首的相似度；链首固定为 1 */
    score: number;
    track: RadioTrack;
}

/**
 * 相似度分量贡献（已乘 RADIO_WEIGHTS，与 radio 打分同一口径）。
 * emb/style/mood 为向量点积乘权重，bpm/key 为接近度乘权重。
 * 分量按双精度给出；total 与 score 一样是 Float32 存储值（Math.fround(五项之和)），
 * 因此 breakdown.total 与相似度 score 逐位一致，五项直接相加与 total 仅差 float32 舍入误差。
 */
export interface RadioScoreBreakdown {
    emb: number;
    style: number;
    mood: number;
    bpm: number;
    key: number;
    total: number;
}

export interface RadioSimilarOptions {
    /**
     * 候选池（曲目路径）：只在给定集合内选相似（与 buildChain 的 pool 语义一致）。
     * 空数组或缺省 = 全库；池中无法在分析快照定位的路径忽略；无可用候选返回 []。
     */
    pool?: string[];
}

export interface RadioNextOptions {
    /** 探索度 0–1，越大越随机 */
    explore?: number;
    /** 最近播放过的曲目路径，按时间先后排列（末尾为最近） */
    history?: string[];
    /** 便于测试时注入确定性随机数 */
    rng?: () => number;
}

export interface RadioStatus {
    ready: boolean;
    count: number;
    model: string;
    generatedAt: string;
    dim: number;
    error?: string;
}

/** Windows 路径比较：忽略大小写与分隔符差异 */
function normalizePath(filePath: string): string {
    return filePath.replace(/\//g, '\\').toLowerCase();
}

/** `existsSync` 在异常卷上也可能抛，统一兜住 */
function existsSyncSafe(filePath: string): boolean {
    try {
        return fs.existsSync(filePath);
    } catch {
        return false;
    }
}

/**
 * 定位电台数据目录（`radio.json` + `vectors.f32`）。
 *
 * 顺序：
 * 1. 环境变量 `MUSICBOX_RADIO_DATA`（便携模式下 main.ts 指向 `<exe>\MusicBoxData\data\radio`）。
 *    **即使该目录里还没有 `radio.json` 也直接采用**：首次运行时它就是空的，调用方
 *    （Application）会先用 `ensureRadioData()` 从随包快照播种。这里如果退回只读快照，
 *    就会出现「分析结果写便携目录、运行期读旧副本」的错位 —— 那正是本次要修的 bug。
 * 2. 兜底：appPath 与 cwd 各向上 6 级的 `data\radio`（开发版 / 绿色版没有设环境变量时）。
 *    不用 `app.getAppPath()` 直接拼，是因为某些启动方式下它返回 `dist\main`。
 */
export function resolveRadioDataDir(appPath: string): string {
    const fromEnv = process.env.MUSICBOX_RADIO_DATA;
    if (fromEnv && fromEnv.trim()) {
        const dir = path.resolve(fromEnv.trim());
        if (!existsSyncSafe(path.join(dir, 'radio.json'))) {
            console.log(`📦 电台数据目录还是空的，等待首次播种: ${dir}`);
        }
        return dir;
    }

    const searched: string[] = [];
    for (const start of [appPath, process.cwd()]) {
        let dir = path.resolve(start);
        for (let depth = 0; depth < 6; depth++) {
            const candidate = path.join(dir, 'data', 'radio');
            searched.push(candidate);
            if (fs.existsSync(path.join(candidate, 'radio.json'))) return candidate;
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
    }
    console.warn('⚠️ 未找到电台数据目录，已搜索: ' + searched.join(' | '));
    return path.join(appPath, 'data', 'radio');
}

/** 五度圈音级距离查表 */
function keySimilarity(a: number, b: number): number {
    const diff = (((b - a) % 12) + 12) % 12;
    return KEY_COMPAT[diff] ?? 0;
}

/** BPM 接近度，对倍频（60/120/240）不敏感 */
function bpmSimilarity(a: number, b: number): number {
    if (!a || !b) return 0.5;
    const ratio = Math.abs(Math.log2(a / b));
    const frac = Math.abs(ratio - Math.round(ratio));
    return Math.exp(-frac / BPM_TAU);
}

export class SimilarityService {
    private readonly dataDir: string;
    private payload: RadioPayload | null = null;
    private vectors: Float32Array | null = null;
    private indexByPath = new Map<string, number>();
    private loadError: string | null = null;
    private loadingPromise: Promise<void> | null = null;
    /** 手动标签覆盖：只改展示字段，不动向量 */
    private readonly labelOverrides: LabelOverrideService;
    /**
     * 分析快照里的原始标签。覆盖是原地改写 payload.tracks 的，
     * 存一份原值才能在用户 reset 后还原（否则要重新读 radio.json）。
     */
    private baseLabels: Array<{mood: string; style: string; valence: number; arousal: number}> = [];
    /**
     * 随包分发的只读快照目录（含 `radio.json`），由调用方传入（本类不 import PortablePaths）。
     * 为 `null` 时退到 `resolveShippedRadioDir()` 自动定位，避免调用方漏接线就没有数据。
     */
    private readonly shippedDir: string | null;

    /**
     * @param dataDir 电台数据目录（`radio.json` + `vectors.f32` 所在层），通常是便携可写目录
     * @param labelOverrides 可注入的覆盖服务；缺省时自动在同一个数据目录里建一个，
     *                       保证与 `labels:*` 控制器读到的是同一份文件
     * @param shippedDir 可选：随包快照目录。`dataDir` 里没有 `radio.json` 时
     *                   （首次运行）自动从这里播种一次，幂等且失败不抛；
     *                   不传则用 `resolveShippedRadioDir()` 自动定位兜底
     */
    constructor(dataDir: string, labelOverrides?: LabelOverrideService, shippedDir?: string) {
        this.dataDir = dataDir;
        this.labelOverrides = labelOverrides ?? new LabelOverrideService(dataDir);
        this.shippedDir = shippedDir && shippedDir.trim() ? shippedDir : null;
    }

    /** 供控制器直接使用同一份覆盖实例（避免出现两份内存缓存） */
    get overrides(): LabelOverrideService {
        return this.labelOverrides;
    }

    /** 首次调用时读盘，之后复用内存快照；失败只记一次，不会反复抛 */
    load(): Promise<void> {
        if (this.loadingPromise) return this.loadingPromise;
        this.loadingPromise = this.loadInternal();
        return this.loadingPromise;
    }

    /**
     * `radio.json` 不存在时先分流，再决定报什么错：
     * - 有随包快照 → 属于「首次运行还没播种」，尝试播种一次（幂等，失败不抛）；
     * - 没有快照 → 属于「真的还没有分析数据」，直接给出可操作的错误信息。
     * 两种情况只打一句 not found 的话，线上排查分不清「没播种」和「没分析」。
     *
     * 调用方没显式传 `shippedDir` 时兜底自动定位（打包后 `<resources>\data\radio`，
     * 开发版从 cwd 向上找 `data\radio`），保证漏接线时首次运行也不会读不到数据。
     */
    private seedIfNeeded(jsonPath: string): void {
        if (existsSyncSafe(jsonPath)) return;

        const shippedDir = this.shippedDir ?? resolveShippedRadioDir(process.cwd());
        const shippedJson = shippedDir ? path.join(shippedDir, 'radio.json') : null;

        if (shippedDir && shippedJson && existsSyncSafe(shippedJson)) {
            console.log(`🌱 首次运行：可写目录还没有电台快照，从随包副本播种 → ${this.dataDir}`);
            if (!ensureRadioData(this.dataDir, shippedDir)) {
                throw new Error(
                    `电台数据尚未播种且播种失败：${this.dataDir}（随包快照 ${shippedDir}）`
                );
            }
            return;
        }

        if (this.shippedDir) {
            throw new Error(
                `电台数据尚未生成：${jsonPath}（随包快照也缺少 radio.json：${this.shippedDir}，需先运行分析流水线）`
            );
        }
        throw new Error(
            `电台数据尚未生成：${jsonPath}（自动定位也没有找到随包快照目录，` +
            `需先运行分析流水线或由调用方调用 ensureRadioData 播种）`
        );
    }

    private async loadInternal(): Promise<void> {
        try {
            const jsonPath = path.join(this.dataDir, 'radio.json');
            this.seedIfNeeded(jsonPath);
            const raw = await fs.promises.readFile(jsonPath, 'utf-8');
            const payload = JSON.parse(raw) as RadioPayload;
            if (!Array.isArray(payload.tracks) || typeof payload.count !== 'number') {
                throw new Error('radio.json 结构不符合预期');
            }
            if (payload.tracks.length !== payload.count) {
                throw new Error(`radio.json 曲目数不一致：count=${payload.count} tracks=${payload.tracks.length}`);
            }

            const vectorPath = path.join(this.dataDir, payload.vectorFile || 'vectors.f32');
            const buffer = await fs.promises.readFile(vectorPath);
            const expectedFloats =
                payload.count * payload.dim +
                payload.count * payload.moodDim +
                payload.count * payload.styleDim;
            if (buffer.byteLength !== expectedFloats * 4) {
                throw new Error(
                    `vectors.f32 大小不符：期望 ${expectedFloats * 4} 字节，实际 ${buffer.byteLength}`
                );
            }

            this.vectors = new Float32Array(buffer.buffer, buffer.byteOffset, expectedFloats);
            this.indexByPath.clear();
            payload.tracks.forEach((track, index) => {
                this.indexByPath.set(normalizePath(track.path), index);
            });
            this.payload = payload;
            this.loadError = null;

            // 记录原始标签后立刻叠加手动覆盖：读到的 tracks 就是用户看到的最终值
            this.baseLabels = payload.tracks.map((track) => ({
                mood: track.mood,
                style: track.style,
                valence: track.valence,
                arousal: track.arousal
            }));
            await this.labelOverrides.load();
            this.applyLabelOverrides();

            console.log(`🎧 相似电台数据就绪：${payload.count} 首 / ${payload.dim} 维（${payload.model}）`);
        } catch (error) {
            this.loadError = error instanceof Error ? error.message : String(error);
            console.warn(`⚠️ 相似电台数据加载失败：${this.loadError}`);
        }
    }

    /** 丢弃内存快照并重新读盘（分析流水线跑完后调用；覆盖表也一并刷新） */
    async reload(): Promise<void> {
        this.payload = null;
        this.vectors = null;
        this.indexByPath.clear();
        this.baseLabels = [];
        this.loadError = null;
        this.loadingPromise = null;
        await this.labelOverrides.reload();
        await this.load();
    }

    /**
     * 把当前覆盖表重新叠到内存曲目上（标签改完后调用，免去整份快照重读）。
     * 先按 `baseLabels` 还原原始值，再应用覆盖 —— 这样 reset 也能立刻生效。
     */
    applyLabelOverrides(): void {
        const payload = this.payload;
        if (!payload) return;

        let applied = 0;
        payload.tracks.forEach((track, index) => {
            const base = this.baseLabels[index];
            if (base) {
                track.mood = base.mood;
                track.style = base.style;
                track.valence = base.valence;
                track.arousal = base.arousal;
            }
            if (this.labelOverrides.applyTo(track)) applied++;
        });
        if (applied > 0) console.log(`🏷️ 已应用 ${applied} 首曲目的手动标签覆盖`);
    }

    get status(): RadioStatus {
        return {
            ready: this.payload !== null && this.vectors !== null,
            count: this.payload?.count ?? 0,
            model: this.payload?.model ?? '',
            generatedAt: this.payload?.generatedAt ?? '',
            dim: this.payload?.dim ?? 0,
            error: this.loadError ?? undefined
        };
    }

    get tracks(): RadioTrack[] {
        return this.payload?.tracks ?? [];
    }

    /** 曲目在矩阵里的下标；未分析过的文件返回 -1 */
    indexOf(filePath: string): number {
        return this.indexByPath.get(normalizePath(filePath)) ?? -1;
    }

    info(filePath: string): RadioTrack | null {
        const index = this.indexOf(filePath);
        return index >= 0 && this.payload ? this.payload.tracks[index] : null;
    }

    /** 全库各曲目与种子的相似度；种子未知时返回 null */
    scoreAll(seedIndex: number): Float32Array | null {
        const payload = this.payload;
        const vectors = this.vectors;
        if (!payload || !vectors || seedIndex < 0 || seedIndex >= payload.count) return null;

        const {count, dim, moodDim, styleDim, offsets} = payload;
        const seed = payload.tracks[seedIndex];
        const out = new Float32Array(count);
        const seedEmb = offsets.emb + seedIndex * dim;
        const seedMood = offsets.mood + seedIndex * moodDim;
        const seedStyle = offsets.style + seedIndex * styleDim;

        for (let j = 0; j < count; j++) {
            if (j === seedIndex) {
                out[j] = 1;
                continue;
            }
            let embDot = 0;
            const jEmb = offsets.emb + j * dim;
            for (let d = 0; d < dim; d++) embDot += vectors[seedEmb + d] * vectors[jEmb + d];

            let moodDot = 0;
            const jMood = offsets.mood + j * moodDim;
            for (let d = 0; d < moodDim; d++) moodDot += vectors[seedMood + d] * vectors[jMood + d];

            let styleDot = 0;
            const jStyle = offsets.style + j * styleDim;
            for (let d = 0; d < styleDim; d++) styleDot += vectors[seedStyle + d] * vectors[jStyle + d];

            const candidate = payload.tracks[j];
            out[j] =
                RADIO_WEIGHTS.emb * embDot +
                RADIO_WEIGHTS.style * styleDot +
                RADIO_WEIGHTS.mood * moodDot +
                RADIO_WEIGHTS.bpm * bpmSimilarity(seed.tempo, candidate.tempo) +
                RADIO_WEIGHTS.key * keySimilarity(seed.keyIndex, candidate.keyIndex);
        }
        return out;
    }

    /** 给定曲目的 top-K 近邻（不含自身）；可选 pool 限定候选集合（与 buildChain 同语义） */
    similar(filePath: string, k = 20, options: RadioSimilarOptions = {}): RadioPick[] {
        const index = this.indexOf(filePath);
        const payload = this.payload;
        const scores = this.scoreAll(index);
        if (!payload || !scores) return [];

        let allowance: Set<number> | null = null;
        if (Array.isArray(options.pool) && options.pool.length > 0) {
            allowance = new Set<number>();
            for (const candidatePath of options.pool) {
                const candidateIndex = this.indexOf(candidatePath);
                if (candidateIndex >= 0) allowance.add(candidateIndex);
            }
            if (allowance.size === 0) return [];
        }

        const order = Array.from({length: payload.count}, (_, i) => i)
            .filter((i) => i !== index && (!allowance || allowance.has(i)))
            .sort((a, b) => scores[b] - scores[a])
            .slice(0, Math.max(1, k));
        return order.map((i) => ({path: payload.tracks[i].path, score: scores[i], track: payload.tracks[i]}));
    }

    /**
     * 计算两首曲目之间的分量贡献（与 scoreAll 完全一致的公式与权重；用于 explain）。
     * 任一路径不在分析快照中返回 null；自身对自身与 scoreAll 一样特判为总分 1。
     */
    scoreBreakdown(seedPath: string, candidatePath: string): RadioScoreBreakdown | null {
        const seedIndex = this.indexOf(seedPath);
        const candidateIndex = this.indexOf(candidatePath);
        const payload = this.payload;
        const vectors = this.vectors;
        if (!payload || !vectors || seedIndex < 0 || candidateIndex < 0
            || seedIndex >= payload.count || candidateIndex >= payload.count) {
            return null;
        }
        if (seedIndex === candidateIndex) {
            return {emb: 1, style: 0, mood: 0, bpm: 0, key: 0, total: 1};
        }

        const {dim, moodDim, styleDim, offsets} = payload;
        const seed = payload.tracks[seedIndex];
        const candidate = payload.tracks[candidateIndex];
        const seedEmb = offsets.emb + seedIndex * dim;
        const candidateEmb = offsets.emb + candidateIndex * dim;
        let embDot = 0;
        for (let d = 0; d < dim; d++) embDot += vectors[seedEmb + d] * vectors[candidateEmb + d];

        const seedMood = offsets.mood + seedIndex * moodDim;
        const candidateMood = offsets.mood + candidateIndex * moodDim;
        let moodDot = 0;
        for (let d = 0; d < moodDim; d++) moodDot += vectors[seedMood + d] * vectors[candidateMood + d];

        const seedStyle = offsets.style + seedIndex * styleDim;
        const candidateStyle = offsets.style + candidateIndex * styleDim;
        let styleDot = 0;
        for (let d = 0; d < styleDim; d++) styleDot += vectors[seedStyle + d] * vectors[candidateStyle + d];

        // 与 scoreAll 相同的加法顺序；scoreAll 把结果存入 Float32Array，
        // 这里同样用 Math.fround 得到与 score 完全一致的 total。
        const emb = RADIO_WEIGHTS.emb * embDot;
        const style = RADIO_WEIGHTS.style * styleDot;
        const mood = RADIO_WEIGHTS.mood * moodDot;
        const bpm = RADIO_WEIGHTS.bpm * bpmSimilarity(seed.tempo, candidate.tempo);
        const key = RADIO_WEIGHTS.key * keySimilarity(seed.keyIndex, candidate.keyIndex);
        return {emb, style, mood, bpm, key, total: Math.fround(emb + style + mood + bpm + key)};
    }

    /**
     * 一次生成整条电台链（电台模式的「播放计划」）。
     *
     * 与 `next()` 的区别：这里把已选曲目放进 visited，**不会重复**，并按上一首的相似度
     * 继续游走，所以产出的是一条听感平滑、可选作队列展示的完整顺序。
     * 每首歌的分数是它相对**前一首**的相似度（第一首固定为种子）。
     */
    buildChain(
        seedPath: string,
        options: RadioNextOptions & {limit?: number; pool?: string[]} = {}
    ): RadioPick[] {
        const payload = this.payload;
        if (!payload) return [];

        const rng = options.rng ?? Math.random;
        const explore = Math.min(1, Math.max(0, options.explore ?? 0.35));

        // pool：只在给定曲目集合内游走（电台模式「基于当前歌单重排」）。
        // 未分析的曲目没有向量，排不进来，由调用方原序补到队尾。
        let allowance: Set<number> | null = null;
        if (Array.isArray(options.pool) && options.pool.length > 0) {
            allowance = new Set<number>();
            for (const path of options.pool) {
                const index = this.indexOf(path);
                if (index >= 0) allowance.add(index);
            }
            if (allowance.size === 0) return [];
        }

        const limit = Math.max(1, Math.min(options.limit ?? (allowance ? allowance.size : payload.count), payload.count));
        const visited = new Set<number>();
        const chain: RadioPick[] = [];

        let current = this.indexOf(seedPath);
        if (current < 0 || (allowance && !allowance.has(current))) {
            current = allowance ? Array.from(allowance)[0] : Math.floor(rng() * payload.count);
        }

        // incomingScore：当前曲目相对「链上前一首」的相似度，第一首固定为 1
        let incomingScore = 1;

        for (let step = 0; step < limit; step++) {
            const track = payload.tracks[current];
            const scores = this.scoreAll(current);
            if (!scores) break;

            chain.push({path: track.path, score: incomingScore, track});
            visited.add(current);

            const candidates: number[] = [];
            for (const index of allowance ?? Array.from({length: payload.count}, (_, i) => i)) {
                if (!visited.has(index)) candidates.push(index);
            }
            if (candidates.length === 0) break;

            candidates.sort((a, b) => scores[b] - scores[a]);
            const k = Math.max(1, Math.min(Math.round(4 + 36 * explore), candidates.length));
            const pool = candidates.slice(0, k);
            const temp = 0.08 + 0.3 * explore;
            const maxScore = scores[pool[0]];

            let total = 0;
            const probs = pool.map((index) => {
                const p = Math.exp((scores[index] - maxScore) / temp);
                total += p;
                return p;
            });
            let r = rng() * total;
            let chosen = pool[0];
            for (let i = 0; i < pool.length; i++) {
                r -= probs[i];
                if (r <= 0) {
                    chosen = pool[i];
                    break;
                }
            }
            incomingScore = scores[chosen];
            current = chosen;
        }
        return chain;
    }

    /**
     * 电台选下一首：top-K 内按 softmax 加权随机，并施加去重/同艺人/能量突变惩罚。
     * 逻辑与 `player/app.js` 的 pickNext 一致。
     */
    next(filePath: string, options: RadioNextOptions = {}): RadioPick | null {
        const payload = this.payload;
        const index = this.indexOf(filePath);
        if (!payload) return null;

        const history = options.history ?? [];
        const historyIndexes: number[] = [];
        for (const item of history) {
            const i = this.indexOf(item);
            if (i >= 0) historyIndexes.push(i);
        }

        // 种子未知（未分析过的新文件）时退化为在已分析曲目里随机
        if (index < 0) {
            const pool = payload.tracks.map((_, i) => i);
            if (!pool.length) return null;
            const rng = options.rng ?? Math.random;
            const chosen = pool[Math.floor(rng() * pool.length)];
            return {path: payload.tracks[chosen].path, score: 0, track: payload.tracks[chosen]};
        }

        const scores = this.scoreAll(index);
        if (!scores) return null;

        const banned = new Set(historyIndexes.slice(-HISTORY_WINDOW));
        banned.add(index);

        const order = Array.from({length: payload.count}, (_, i) => i)
            .filter((i) => !banned.has(i))
            .sort((a, b) => scores[b] - scores[a]);
        if (!order.length) {
            return {path: payload.tracks[index].path, score: 0, track: payload.tracks[index]};
        }

        const explore = Math.min(1, Math.max(0, options.explore ?? 0.35));
        const k = Math.max(2, Math.min(Math.round(4 + 36 * explore), payload.count - 1));
        const temp = 0.08 + 0.3 * explore;
        const pool = order.slice(0, k);

        // 候选池内归一化，让固定惩罚量与相似度量纲可比
        let lo = Infinity;
        let hi = -Infinity;
        for (const i of pool) {
            const s = scores[i];
            if (s < lo) lo = s;
            if (s > hi) hi = s;
        }
        const span = hi - lo;

        const recentArtists = new Set(
            historyIndexes
                .slice(-ARTIST_WINDOW)
                .map((i) => payload.tracks[i].artist)
                .filter(Boolean)
        );
        const usedTitles = new Set(historyIndexes.map((i) => payload.tracks[i].title));
        const curArousal = payload.tracks[index].arousal;

        const adjusted = pool.map((i) => {
            const raw = span > 1e-9 ? (scores[i] - lo) / span : 1;
            let s = raw;
            const track = payload.tracks[i];
            if (track.artist && recentArtists.has(track.artist)) s -= ARTIST_PENALTY;
            if (usedTitles.has(track.title)) s -= TITLE_PENALTY;
            s -= ENERGY_GUARD * Math.abs(track.arousal - curArousal);
            return s;
        });

        const maxScore = Math.max(...adjusted);
        const rng = options.rng ?? Math.random;
        let total = 0;
        const probs = adjusted.map((s) => {
            const p = Math.exp((s - maxScore) / temp);
            total += p;
            return p;
        });

        let r = rng() * total;
        let chosen = pool[0];
        for (let p = 0; p < pool.length; p++) {
            r -= probs[p];
            if (r <= 0) {
                chosen = pool[p];
                break;
            }
        }
        return {path: payload.tracks[chosen].path, score: scores[chosen], track: payload.tracks[chosen]};
    }
}
