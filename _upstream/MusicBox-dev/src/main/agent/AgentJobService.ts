/**
 * Agent 长任务（C1）内存作业表：管理 queued/running/canceling/completed/failed/canceled 生命周期。
 *
 * 纯 Node 模块（不 import electron），可在普通 Node 进程里做隔离测试。
 * 设计约束：
 * - 作业表只在主进程内存中：应用重启即丢失（文档需说明）；
 * - 终态任务按 TTL 过期、总量超上限时优先淘汰最旧的终态任务；全为运行中任务时返回 BUSY；
 * - 取消是协作式的：running → canceling → canceled（由任务 runner 在批次/条目之间检查 cancelRequested），
 *   queued 期间取消则直接进入 canceled，不再执行 runner；
 * - runner 的返回值即任务 result；runner 抛错为 failed（保留结构化错误），ctx.fail 用于「有结果但结果算失败」
 *   （例如分析未启动或分析阶段 error）。
 */

import {randomUUID} from 'crypto';
import {ToolError} from './ToolRegistry';
import type {AgentJobError, AgentJobProgress, AgentJobSnapshot, AgentJobStatus} from './contracts';

/** 终态任务默认保留 1 小时。 */
export const DEFAULT_JOB_TTL_MS = 60 * 60 * 1000;
/** 默认最多保留 100 个任务（含运行中与终态）。 */
export const DEFAULT_MAX_JOBS = 100;

/** 可协作取消任务的默认说明。 */
export const JOB_CANCEL_NOTE = '已请求取消：当前批次结束后停止';
/** 分析流水线无法中途打断（AnalysisRunner 无取消接口），取消请求在本次分析结束后生效。 */
export const ANALYSIS_JOB_CANCEL_NOTE = '已请求取消：分析流水线不支持中断，当前批次结束后停止';

export interface AgentJobServiceOptions {
    /** 作业表最大条数（默认 100） */
    maxJobs?: number;
    /** 终态任务保留时长（毫秒，默认 1 小时） */
    ttlMs?: number;
    /** 可注入时钟（测试用） */
    now?: () => number;
}

/** runner 拿到的任务上下文（更新阶段/计数，检查取消，标记业务失败）。 */
export interface AgentJobContext {
    readonly jobId: string;
    readonly tool: string;
    isCancelRequested(): boolean;
    setPhase(phase: string): void;
    setProgress(progress: Partial<AgentJobProgress>): void;
    /** 任务未能达成目标但 runner 仍正常返回时，标记失败原因（例如 ANALYSIS_NOT_STARTED）。多次调用只取第一次。 */
    fail(error: AgentJobError): void;
}

export interface StartedAgentJob {
    jobId: string;
    tool: string;
    /** 任务进入终态（completed/failed/canceled）时 resolve，永不 reject。 */
    done: Promise<void>;
}

export interface AgentJobWaitResult {
    completed: boolean;
    snapshot: AgentJobSnapshot | null;
}

interface JobRecord {
    jobId: string;
    tool: string;
    status: AgentJobStatus;
    phase: string;
    progress: AgentJobProgress;
    startedAtMs: number;
    finishedAtMs: number | null;
    cancelRequested: boolean;
    cancelNote?: string;
    result?: unknown;
    hasResult: boolean;
    error?: AgentJobError;
    failureViaContext: boolean;
    done: Promise<void>;
    resolveDone: () => void;
    resolved: boolean;
}

type AgentJobRunner = (context: AgentJobContext) => Promise<unknown>;

function isTerminalStatus(status: AgentJobStatus): boolean {
    return status === 'completed' || status === 'failed' || status === 'canceled';
}

function cloneJson<T>(value: T): T {
    if (value === undefined) return value;
    try {
        return JSON.parse(JSON.stringify(value)) as T;
    } catch {
        return value;
    }
}

function initialProgress(): AgentJobProgress {
    return {processed: 0, total: 0, added: 0, existing: 0, failed: 0};
}

export class AgentJobService {
    private readonly jobs = new Map<string, JobRecord>();
    private readonly maxJobs: number;
    private readonly ttlMs: number;
    private readonly now: () => number;

    constructor(options: AgentJobServiceOptions = {}) {
        const maxJobs = options.maxJobs === undefined ? DEFAULT_MAX_JOBS : Math.floor(options.maxJobs);
        const ttlMs = options.ttlMs === undefined ? DEFAULT_JOB_TTL_MS : Math.floor(options.ttlMs);
        this.maxJobs = Number.isFinite(maxJobs) && maxJobs >= 1 ? maxJobs : DEFAULT_MAX_JOBS;
        this.ttlMs = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : DEFAULT_JOB_TTL_MS;
        this.now = options.now ?? (() => Date.now());
    }

    /**
     * 新建任务并排队执行。立即返回 queued 状态的任务句柄（runner 在下一个事件循环轮次才开始执行），
     * 便于 wait:false 在任何重活开始前就拿到 jobId。
     */
    startJob(tool: string, runner: AgentJobRunner): StartedAgentJob {
        this.prune();
        this.ensureCapacity();
        const startedAtMs = this.now();
        let resolveDone!: () => void;
        const done = new Promise<void>((resolve) => {
            resolveDone = resolve;
        });
        const record: JobRecord = {
            jobId: randomUUID(),
            tool,
            status: 'queued',
            phase: 'queued',
            progress: initialProgress(),
            startedAtMs,
            finishedAtMs: null,
            cancelRequested: false,
            hasResult: false,
            failureViaContext: false,
            done,
            resolveDone,
            resolved: false
        };
        this.jobs.set(record.jobId, record);
        setImmediate(() => {
            void this.execute(record, runner);
        });
        return {jobId: record.jobId, tool, done};
    }

    /** 查询任务快照；不存在或终态已过期返回 null。 */
    getJob(jobId: string): AgentJobSnapshot | null {
        this.prune();
        const record = this.jobs.get(jobId);
        if (!record) return null;
        return this.snapshot(record);
    }

    /**
     * 请求取消任务；不存在/过期返回 null。
     * - 终态任务（completed/failed/canceled）：幂等返回原快照，不改变 cancelRequested/status；
     * - queued：直接 canceled（runner 不再执行）；
     * - running：cancelRequested=true、status=canceling，由 runner 在安全点停止后进入 canceled；
     * - canceling：重复取消返回当前快照。
     */
    cancelJob(jobId: string, options: {note?: string} = {}): AgentJobSnapshot | null {
        this.prune();
        const record = this.jobs.get(jobId);
        if (!record) return null;
        if (isTerminalStatus(record.status)) return this.snapshot(record);
        const note = options.note ?? (record.tool === 'analysis_run' ? ANALYSIS_JOB_CANCEL_NOTE : JOB_CANCEL_NOTE);
        if (!record.cancelRequested) {
            record.cancelRequested = true;
            record.cancelNote = note;
        }
        if (record.status === 'queued') {
            this.finish(record, 'canceled');
            return this.snapshot(record);
        }
        if (record.status === 'running') {
            record.status = 'canceling';
        }
        return this.snapshot(record);
    }

    /**
     * 等待任务进入终态。timeoutMs 省略时一直等到终态；timeoutMs 到期仍未完成时 completed=false 并返回当前快照。
     * 内部 timeout 定时器在 finally 中清理，不会泄漏。
     */
    async waitForJob(jobId: string, timeoutMs?: number): Promise<AgentJobWaitResult> {
        const record = this.jobs.get(jobId);
        if (!record) return {completed: true, snapshot: null};
        if (isTerminalStatus(record.status)) {
            return {completed: true, snapshot: this.snapshot(record)};
        }
        if (timeoutMs === undefined) {
            await record.done;
            return {completed: true, snapshot: this.snapshot(record)};
        }
        if (timeoutMs <= 0) {
            return {completed: false, snapshot: this.snapshot(record)};
        }
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), timeoutMs);
        });
        try {
            const outcome = await Promise.race([
                record.done.then(() => 'done' as const),
                timeout
            ]);
            return {completed: outcome === 'done', snapshot: this.snapshot(record)};
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    // ── 内部实现 ────────────────────────────────────────────

    private async execute(record: JobRecord, runner: AgentJobRunner): Promise<void> {
        // queued 阶段已被取消（或已进入终态）：不再执行 runner
        if (record.status !== 'queued') return;
        record.status = 'running';
        record.phase = 'running';
        const context = this.createContext(record);
        try {
            const value = await runner(context);
            record.result = value;
            record.hasResult = true;
            if (record.failureViaContext) {
                // ctx.fail 已设置 error；结果照常保留（如 analysis_run 的 {started:false,status}）
                this.finish(record, 'failed');
            } else if (record.cancelRequested) {
                this.finish(record, 'canceled');
            } else {
                this.finish(record, 'completed');
            }
        } catch (error) {
            record.hasResult = false;
            record.result = undefined;
            record.error = this.describeThrownError(record.tool, error);
            if (!(error instanceof ToolError)) {
                const message = error instanceof Error ? error.message : String(error);
                console.error(`❌ Agent 任务执行失败 ${record.tool}:`, message);
            }
            this.finish(record, 'failed');
        }
    }

    private createContext(record: JobRecord): AgentJobContext {
        return {
            jobId: record.jobId,
            tool: record.tool,
            isCancelRequested: () => record.cancelRequested,
            setPhase: (phase: string) => {
                if (!isTerminalStatus(record.status)) record.phase = phase;
            },
            setProgress: (progress: Partial<AgentJobProgress>) => {
                if (isTerminalStatus(record.status)) return;
                this.applyProgress(record.progress, progress);
            },
            fail: (error: AgentJobError) => {
                if (isTerminalStatus(record.status) || record.failureViaContext) return;
                record.failureViaContext = true;
                record.error = cloneJson(error);
            }
        };
    }

    private applyProgress(target: AgentJobProgress, patch: Partial<AgentJobProgress>): void {
        if (patch.processed !== undefined) target.processed = patch.processed;
        if (patch.total !== undefined) target.total = patch.total;
        if (patch.added !== undefined) target.added = patch.added;
        if (patch.existing !== undefined) target.existing = patch.existing;
        if (patch.failed !== undefined) target.failed = patch.failed;
        if (patch.skipped !== undefined) target.skipped = patch.skipped;
        if (patch.discovered !== undefined) target.discovered = patch.discovered;
        if (patch.pending !== undefined) target.pending = patch.pending;
    }

    private finish(record: JobRecord, status: AgentJobStatus): void {
        record.status = status;
        record.phase = status;
        record.finishedAtMs = this.now();
        if (!record.resolved) {
            record.resolved = true;
            record.resolveDone();
        }
    }

    private describeThrownError(tool: string, error: unknown): AgentJobError {
        if (error instanceof ToolError) {
            const out: AgentJobError = {code: error.code, message: error.message};
            if (error.details !== undefined) out.details = cloneJson(error.details);
            return out;
        }
        // 与 ToolRegistry 的兜底一致：不把内部异常细节/堆栈暴露给客户端
        return {code: 'INTERNAL', message: `Internal error while executing tool: ${tool}`};
    }

    private snapshot(record: JobRecord): AgentJobSnapshot {
        const progress: AgentJobProgress = {
            processed: record.progress.processed,
            total: record.progress.total,
            added: record.progress.added,
            existing: record.progress.existing,
            failed: record.progress.failed
        };
        if (record.progress.skipped !== undefined) progress.skipped = record.progress.skipped;
        if (record.progress.discovered !== undefined) progress.discovered = record.progress.discovered;
        if (record.progress.pending !== undefined) progress.pending = record.progress.pending;
        const result: AgentJobSnapshot = {
            jobId: record.jobId,
            tool: record.tool,
            status: record.status,
            phase: record.phase,
            progress,
            startedAt: new Date(record.startedAtMs).toISOString(),
            cancelRequested: record.cancelRequested
        };
        if (record.finishedAtMs !== null) result.finishedAt = new Date(record.finishedAtMs).toISOString();
        if (record.cancelNote !== undefined) result.cancelNote = record.cancelNote;
        if (record.hasResult) result.result = cloneJson(record.result);
        if (record.error !== undefined) result.error = cloneJson(record.error);
        return result;
    }

    /** 清理终态且超过 TTL 的任务；运行中的任务永不因 TTL 被清理。 */
    private prune(): void {
        if (this.jobs.size === 0) return;
        const now = this.now();
        for (const [jobId, record] of this.jobs) {
            if (!isTerminalStatus(record.status) || record.finishedAtMs === null) continue;
            if (now - record.finishedAtMs >= this.ttlMs) {
                this.jobs.delete(jobId);
            }
        }
    }

    /** 超过上限时淘汰最旧的终态任务；若全部任务都在运行中则拒绝新建（BUSY）。 */
    private ensureCapacity(): void {
        while (this.jobs.size >= this.maxJobs) {
            let oldest: JobRecord | undefined;
            for (const record of this.jobs.values()) {
                if (!isTerminalStatus(record.status)) continue;
                if (!oldest || (record.finishedAtMs ?? 0) < (oldest.finishedAtMs ?? 0)) {
                    oldest = record;
                }
            }
            if (!oldest) {
                throw new ToolError('BUSY', `运行中的任务过多（上限 ${this.maxJobs}），请稍后重试`, {
                    maxJobs: this.maxJobs
                });
            }
            this.jobs.delete(oldest.jobId);
        }
    }
}
