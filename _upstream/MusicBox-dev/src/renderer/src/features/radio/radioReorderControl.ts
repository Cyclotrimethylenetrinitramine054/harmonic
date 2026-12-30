/**
 * 电台重排代次控制（A5，纯逻辑，不依赖 Electron / DOM）。
 *
 * 供 MusicBoxAPI 管理“当前有效的电台重排”：
 * - 每次 start 都开启一个新代次（revision +1、epoch +1），不再复用旧的 in-flight；
 *   旧任务仍可能在后台算，但只能通过 `isCurrent(epoch)` 判断自己是否仍有效，失效后不得应用结果；
 * - invalidate() 让当前代次立即失效（暂停 / 新的播放意图 / 队列变更等），并唤醒所有等待者返回 cancelled；
 * - waitForCompletion(timeoutMs, sinceRevision, signal) 支持超时、AbortSignal 中止、代次失效取消；
 *   没有 in-flight 时按 sinceRevision 语义立即返回（期间未触发新重排 → outcome:null；否则最近一次结果）；
 * - 旧任务完成时不会覆盖新代次的 lastOutcome，也不会清除新代次的 in-flight。
 */

export interface RadioReorderWaitResult<TOutcome> {
    /** true 表示重排已落定（或本来就无 in-flight）；false 表示超时 / 中止 / 代次失效 */
    completed: boolean;
    outcome: TOutcome | null;
    /** 等待被 AbortSignal 中止（调用方主动取消等待） */
    aborted?: boolean;
    /** 等待期间代次被 invalidate（被更新的播放意图/队列变更取消） */
    cancelled?: boolean;
}

interface InFlightEntry<TOutcome> {
    epoch: number;
    promise: Promise<TOutcome>;
}

export class RadioReorderControl<TOutcome> {
    private epoch = 0;
    private revisionValue = 0;
    private inFlight: InFlightEntry<TOutcome> | null = null;
    private lastOutcome: TOutcome | null = null;
    private readonly cancelWaiters = new Set<() => void>();

    /** 启动新代次；executor 会在同步阶段收到本代次的 epoch 编号 */
    start(executor: (epoch: number) => Promise<TOutcome>): Promise<TOutcome> {
        this.revisionValue += 1;
        const epoch = ++this.epoch;
        const promise = executor(epoch)
            .then((outcome) => {
                if (epoch === this.epoch) {
                    this.lastOutcome = outcome;
                }
                return outcome;
            })
            .finally(() => {
                if (this.inFlight && this.inFlight.epoch === epoch) {
                    this.inFlight = null;
                }
            });
        this.inFlight = {epoch, promise};
        return promise;
    }

    isCurrent(epoch: number): boolean {
        return epoch === this.epoch;
    }

    getEpoch(): number {
        return this.epoch;
    }

    /** 已启动的重排次数（含被 invalidate 掉的） */
    getRevision(): number {
        return this.revisionValue;
    }

    isInFlight(): boolean {
        return this.inFlight !== null;
    }

    getLastOutcome(): TOutcome | null {
        return this.lastOutcome;
    }

    /** 使当前代次立即失效：在途任务结果作废，唤醒等待者返回 cancelled */
    invalidate(): void {
        this.epoch += 1;
        this.inFlight = null;
        this.lastOutcome = null;
        for (const wake of Array.from(this.cancelWaiters)) {
            try {
                wake();
            } catch {
                // 单个等待者异常不影响其余等待者
            }
        }
        this.cancelWaiters.clear();
    }

    async waitForCompletion(
        timeoutMs = 10000,
        sinceRevision?: number,
        signal?: AbortSignal
    ): Promise<RadioReorderWaitResult<TOutcome>> {
        if (signal?.aborted) {
            return {completed: false, outcome: null, aborted: true};
        }
        const waitMs = Number.isFinite(timeoutMs) ? Math.max(0, Math.floor(timeoutMs)) : 10000;
        if (!this.inFlight) {
            return this.immediateResult(sinceRevision);
        }

        const deadline = Date.now() + waitMs;
        while (true) {
            if (signal?.aborted) {
                return {completed: false, outcome: null, aborted: true};
            }
            const current = this.inFlight;
            if (!current) {
                return this.immediateResult(sinceRevision);
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                return {completed: false, outcome: null};
            }
            const result = await this.waitForEntry(current, remaining, signal);
            if (result === 'aborted') {
                return {completed: false, outcome: null, aborted: true};
            }
            if (result === 'cancelled') {
                return {completed: false, outcome: null, cancelled: true};
            }
            if (result === 'timeout') {
                return {completed: false, outcome: null};
            }
            // 当前任务已落定；若期间有新代次启动，继续等最新任务（共享同一个 deadline），否则下一轮立即返回结果
        }
    }

    private immediateResult(sinceRevision?: number): RadioReorderWaitResult<TOutcome> {
        if (typeof sinceRevision === 'number' && sinceRevision === this.revisionValue) {
            // 期间没有新的重排被触发
            return {completed: true, outcome: null};
        }
        return {completed: true, outcome: this.lastOutcome};
    }

    private waitForEntry(
        entry: InFlightEntry<TOutcome>,
        timeoutMs: number,
        signal?: AbortSignal
    ): Promise<'settled' | 'timeout' | 'aborted' | 'cancelled'> {
        return new Promise((resolve) => {
            let done = false;
            let timer: ReturnType<typeof setTimeout> | null = null;
            const finish = (result: 'settled' | 'timeout' | 'aborted' | 'cancelled'): void => {
                if (done) return;
                done = true;
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                }
                signal?.removeEventListener('abort', onAbort);
                this.cancelWaiters.delete(onCancel);
                resolve(result);
            };
            const onAbort = (): void => finish('aborted');
            const onCancel = (): void => finish('cancelled');
            timer = setTimeout(() => finish('timeout'), Math.max(1, timeoutMs));
            signal?.addEventListener('abort', onAbort, {once: true});
            this.cancelWaiters.add(onCancel);
            entry.promise.then(() => finish('settled'), () => finish('settled'));
        });
    }
}
