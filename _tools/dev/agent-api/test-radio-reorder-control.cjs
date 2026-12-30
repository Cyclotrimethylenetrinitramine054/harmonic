'use strict';

/**
 * RadioReorderControl 纯逻辑单测（A5 电台重排代次/等待/取消/清理）。
 * 运行：node _tools/dev/agent-api/test-radio-reorder-control.cjs
 */

const assert = require('assert');
const {install, rendererPath} = require('./_renderer-loader.cjs');

install();
const {RadioReorderControl} = require(rendererPath('features', 'radio', 'radioReorderControl.ts'));

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`PASS  ${name}`);
    } catch (error) {
        failed++;
        console.error(`FAIL  ${name}\n      ${error && error.stack ? error.stack.split('\n').slice(0, 5).join('\n      ') : error}`);
    }
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {promise, resolve, reject};
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

(async () => {
    await test('start: revision/epoch 递增，完成后记录 outcome 并清除 in-flight', async () => {
        const control = new RadioReorderControl();
        assert.strictEqual(control.getRevision(), 0);
        assert.strictEqual(control.getEpoch(), 0);
        assert.strictEqual(control.isInFlight(), false);
        assert.strictEqual(control.getLastOutcome(), null);

        const gate = deferred();
        let seenEpoch = -1;
        const task = control.start(async (epoch) => {
            seenEpoch = epoch;
            await gate.promise;
            return {applied: true, reason: 'completed'};
        });
        assert.strictEqual(seenEpoch, 1);
        assert.strictEqual(control.getRevision(), 1);
        assert.strictEqual(control.getEpoch(), 1);
        assert.strictEqual(control.isInFlight(), true);
        assert.strictEqual(control.isCurrent(1), true);
        assert.strictEqual(control.isCurrent(0), false);

        const waiter = control.waitForCompletion(1000, 0);
        gate.resolve();
        const outcome = await task;
        assert.deepStrictEqual(outcome, {applied: true, reason: 'completed'});
        assert.strictEqual(control.isInFlight(), false);
        assert.deepStrictEqual(control.getLastOutcome(), outcome);
        const waited = await waiter;
        assert.strictEqual(waited.completed, true);
        assert.deepStrictEqual(waited.outcome, outcome);
        // 无 in-flight + sinceRevision 等于当前 revision → 说明期间未触发新重排
        assert.deepStrictEqual(await control.waitForCompletion(100, control.getRevision()), {completed: true, outcome: null});
        // sinceRevision 不同 → 返回最近一次结果
        assert.deepStrictEqual(await control.waitForCompletion(100, 0), {completed: true, outcome});
    });

    await test('新 start 开启新代次：旧任务完成不覆盖 lastOutcome，且旧 epoch 失效', async () => {
        const control = new RadioReorderControl();
        const gate1 = deferred();
        const gate2 = deferred();
        let epoch1 = 0;
        let epoch2 = 0;
        const p1 = control.start(async (epoch) => {
            epoch1 = epoch;
            await gate1.promise;
            return {applied: true, reason: 'old'};
        });
        const p2 = control.start(async (epoch) => {
            epoch2 = epoch;
            await gate2.promise;
            return {applied: true, reason: 'new'};
        });
        assert.strictEqual(epoch1, 1);
        assert.strictEqual(epoch2, 2);
        assert.strictEqual(control.getRevision(), 2);
        assert.strictEqual(control.isCurrent(epoch1), false);
        assert.strictEqual(control.isCurrent(epoch2), true);

        gate1.resolve();
        await p1;
        // 旧任务已完成，但 lastOutcome 不能被它写入
        assert.strictEqual(control.getLastOutcome(), null);
        assert.strictEqual(control.isInFlight(), true);

        gate2.resolve();
        await p2;
        assert.deepStrictEqual(control.getLastOutcome(), {applied: true, reason: 'new'});
        assert.strictEqual(control.isInFlight(), false);
    });

    await test('invalidate: 代次立即失效、在途任务结果作废、等待者被唤醒为 cancelled、清空 lastOutcome', async () => {
        const control = new RadioReorderControl();
        const gate = deferred();
        const p = control.start(async (epoch) => {
            await gate.promise;
            return control.isCurrent(epoch)
                ? {applied: true, reason: 'applied'}
                : {applied: false, reason: 'stale'};
        });
        const waitA = control.waitForCompletion(5000);
        const waitB = control.waitForCompletion(5000);
        let waitASettled = false;
        void waitA.then(() => {
            waitASettled = true;
        });
        control.invalidate();
        assert.strictEqual(control.isCurrent(1), false);
        assert.strictEqual(control.isInFlight(), false);
        assert.strictEqual(control.getLastOutcome(), null);
        assert.strictEqual(control.getRevision(), 1, 'invalidate 不改变启动次数');
        assert.deepStrictEqual(await waitA, {completed: false, outcome: null, cancelled: true});
        assert.deepStrictEqual(await waitB, {completed: false, outcome: null, cancelled: true});
        assert.strictEqual(waitASettled, true);
        gate.resolve();
        assert.deepStrictEqual(await p, {applied: false, reason: 'stale'});
        assert.strictEqual(control.getLastOutcome(), null);
        assert.strictEqual(control.isInFlight(), false);
        // invalidate 后再等待：无 in-flight，立即返回且不悬挂
        const afterInvalidate = await control.waitForCompletion(5000);
        assert.deepStrictEqual(afterInvalidate, {completed: true, outcome: null});
    });

    await test('wait: 超时返回 completed=false 且重排仍在 in-flight；随后完成可继续等待', async () => {
        const control = new RadioReorderControl();
        const gate = deferred();
        const p = control.start(async () => {
            await gate.promise;
            return {applied: true, reason: 'completed'};
        });
        const startedAt = Date.now();
        const timed = await control.waitForCompletion(30);
        const elapsed = Date.now() - startedAt;
        assert.ok(elapsed >= 20, `timeout should wait ~30ms, got ${elapsed}`);
        assert.ok(elapsed < 500, `timeout should not hang, got ${elapsed}`);
        assert.deepStrictEqual(timed, {completed: false, outcome: null});
        assert.strictEqual(control.isInFlight(), true, '超时只结束等待，不取消重排');
        gate.resolve();
        await p;
        assert.deepStrictEqual(await control.waitForCompletion(100), {
            completed: true,
            outcome: {applied: true, reason: 'completed'}
        });
    });

    await test('wait: AbortSignal（预先中止 / 等待中中止）立即返回 aborted 且之后不影响任务', async () => {
        const control = new RadioReorderControl();
        const gate = deferred();
        const p = control.start(async () => {
            await gate.promise;
            return {applied: true, reason: 'completed'};
        });

        const pre = new AbortController();
        pre.abort();
        assert.deepStrictEqual(await control.waitForCompletion(5000, undefined, pre.signal), {
            completed: false,
            outcome: null,
            aborted: true
        });
        assert.strictEqual(control.isInFlight(), true, '预中止的等待不取消重排');

        const live = new AbortController();
        const waiting = control.waitForCompletion(5000, undefined, live.signal);
        setTimeout(() => live.abort(), 20);
        const result = await waiting;
        assert.deepStrictEqual(result, {completed: false, outcome: null, aborted: true});
        assert.strictEqual(control.isInFlight(), true);
        gate.resolve();
        await p;
        assert.deepStrictEqual(control.getLastOutcome(), {applied: true, reason: 'completed'});
        // 已中止的 signal 即使之后再次被 abort 也不影响已完成的等待
        live.abort();
    });

    await test('wait: 等待期间新 start 会继续等最新代次（同一 deadline）', async () => {
        const control = new RadioReorderControl();
        const gate1 = deferred();
        const gate2 = deferred();
        const p1 = control.start(async () => {
            await gate1.promise;
            return {reason: 'old'};
        });
        const waiting = control.waitForCompletion(1000);
        const p2 = control.start(async () => {
            await gate2.promise;
            return {reason: 'new'};
        });
        gate1.resolve();
        await p1;
        let settled = false;
        void waiting.then(() => {
            settled = true;
        });
        await sleep(20);
        assert.strictEqual(settled, false, '旧任务结束后应继续等新代次');
        gate2.resolve();
        await p2;
        assert.deepStrictEqual(await waiting, {completed: true, outcome: {reason: 'new'}});
    });

    await test('wait: timeoutMs=0 且任务未完成时不悬挂', async () => {
        const control = new RadioReorderControl();
        const gate = deferred();
        const p = control.start(async () => {
            await gate.promise;
            return {reason: 'completed'};
        });
        assert.deepStrictEqual(await control.waitForCompletion(0), {completed: false, outcome: null});
        gate.resolve();
        await p;
    });

    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
