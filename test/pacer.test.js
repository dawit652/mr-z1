import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { CallBudget, TokenBucket, Pacer, PacingQueueFull } from '../pacer.js';

/** Virtual clock: sleep() advances time instantly, so timing is exact and the test is fast. */
function virtualClock() {
    let t = 0;
    return { now: () => t, sleep: async (ms) => { t += Math.max(0, ms); } };
}

const gaps = (times) => times.slice(1).map((t, i) => t - times[i]);

test('token bucket: 20 concurrent callers are granted exactly one interval apart (virtual clock)', async () => {
    const clock = virtualClock();
    const bucket = new TokenBucket({ intervalMs: 800, ...clock });
    const grants = await Promise.all(Array.from({ length: 20 }, () => bucket.acquire()));
    assert.deepEqual(grants, Array.from({ length: 20 }, (_, i) => i * 800));
});

test('token bucket: the floor holds on real timers under concurrent load', async () => {
    const interval = 25;
    const bucket = new TokenBucket({ intervalMs: interval });
    const started = performance.now();
    const grants = (await Promise.all(Array.from({ length: 20 }, () => bucket.acquire()))).sort((a, b) => a - b);
    const minGap = Math.min(...gaps(grants));
    assert.ok(minGap >= interval - 1e-6, `smallest gap ${minGap.toFixed(3)}ms is below the ${interval}ms floor`);
    assert.ok(performance.now() - started >= 19 * interval - 1, 'finished faster than 19 intervals');
});

test('token bucket: callers arriving later wait for the ones already queued (first come, first served)', async () => {
    const clock = virtualClock();
    const bucket = new TokenBucket({ intervalMs: 100, ...clock });
    const order = [];
    await Promise.all([0, 1, 2, 3].map((i) => bucket.acquire().then(() => order.push(i))));
    assert.deepEqual(order, [0, 1, 2, 3]);
});

test('token bucket: an idle bucket grants at once, but never two tokens in a row with capacity 1', async () => {
    const clock = virtualClock();
    const bucket = new TokenBucket({ intervalMs: 500, ...clock });
    await clock.sleep(10_000); // a long idle period does not bank extra tokens
    const a = await bucket.acquire();
    const b = await bucket.acquire();
    assert.equal(a, 10_000);
    assert.equal(b - a, 500);
});

test('token bucket: interval 0 disables it', async () => {
    const bucket = new TokenBucket({ intervalMs: 0 });
    const t0 = performance.now();
    await Promise.all(Array.from({ length: 50 }, () => bucket.acquire()));
    assert.ok(performance.now() - t0 < 50);
});

test('pacer: jitter stays inside the configured range and actually varies', async () => {
    const pacer = new Pacer({ jitterMs: [500, 2000], minIntervalMs: 0, ...virtualClock() });
    const values = [];
    for (let i = 0; i < 200; i++) values.push((await pacer.pace()).jitterMs);
    assert.ok(Math.min(...values) >= 500 && Math.max(...values) <= 2000, `out of range: ${Math.min(...values)}-${Math.max(...values)}`);
    assert.ok(Math.max(...values) - Math.min(...values) > 1000, 'jitter barely varies');
    assert.ok(new Set(values).size > 50, 'too few distinct jitter values');
});

test('pacer: jitter + floor together still keep call starts an interval apart (virtual clock)', async () => {
    const clock = virtualClock();
    const pacer = new Pacer({ jitterMs: [0, 300], minIntervalMs: 800, ...clock });
    const events = await Promise.all(Array.from({ length: 20 }, () => pacer.pace()));
    const starts = events.map((e) => e.t).sort((a, b) => a - b);
    assert.ok(Math.min(...gaps(starts)) >= 800, `gaps: ${gaps(starts).join(', ')}`);
});

test('pacer: jitter + floor on real timers', async () => {
    const pacer = new Pacer({ jitterMs: [0, 15], minIntervalMs: 30 });
    const events = await Promise.all(Array.from({ length: 20 }, () => pacer.pace()));
    const starts = events.map((e) => e.t).sort((a, b) => a - b);
    assert.ok(Math.min(...gaps(starts)) >= 30 - 0.001, `smallest gap ${Math.min(...gaps(starts))}`);
});

test('pacer: rejects at once when the expected wait exceeds what the caller can afford', async () => {
    const clock = virtualClock();
    const pacer = new Pacer({ jitterMs: [0, 0], minIntervalMs: 1000, now: clock.now, sleep: () => new Promise(() => {}) });
    pacer.pace(); // takes the only token immediately (no sleep needed)
    for (let i = 0; i < 4; i++) pacer.pace(); // 4 callers now wait (forever, on this clock)
    await new Promise((r) => setImmediate(r));
    await assert.rejects(pacer.pace({ maxWaitMs: 3000 }), (err) => err instanceof PacingQueueFull && err.waitMs >= 4000);
});

test('pacer: stats report the settings and recent calls', async () => {
    const pacer = new Pacer({ jitterMs: [1, 2], minIntervalMs: 5, ...virtualClock() });
    await pacer.pace();
    await pacer.pace();
    const stats = pacer.stats();
    assert.equal(stats.calls, 2);
    assert.deepEqual(stats.jitterMs, [1, 2]);
    assert.equal(stats.recent.length, 2);
    assert.equal(stats.recent[1].n, 2);
});

/** Virtual clock with timers for CallBudget: advance() fires due timers in order and lets promises settle. */
function timerClock() {
    let t = 0;
    const timers = new Set();
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    return {
        now: () => t,
        setTimer: (fn, ms) => {
            const timer = { at: t + ms, fn };
            timers.add(timer);
            return timer;
        },
        clearTimer: (timer) => timers.delete(timer),
        async advance(ms) {
            const end = t + ms;
            for (;;) {
                const next = [...timers].filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
                if (!next) break;
                timers.delete(next);
                t = next.at;
                next.fn();
                await settle();
            }
            t = end;
            await settle();
        },
        settle,
    };
}

/** Starts acquire() and records when (virtual time) and how it ended. */
function ask(budget, clock, options) {
    const result = { done: false, at: null, ticket: null, error: null };
    budget.acquire(options).then(
        (ticket) => Object.assign(result, { done: true, at: clock.now(), ticket }),
        (error) => Object.assign(result, { done: true, at: clock.now(), error }),
    );
    return result;
}

test('budget: at most max calls in any window; a waiting call gets the slot when the oldest call leaves', async () => {
    const clock = timerClock();
    const budget = new CallBudget({ max: 3, windowMs: 300_000, ...clock });
    for (const at of [0, 1_000, 2_000]) {
        await clock.advance(at - clock.now());
        const r = ask(budget, clock);
        await clock.settle();
        assert.equal(r.at, at, `call at ${at} goes at once`);
    }
    await clock.advance(58_000); // t = 60 000
    assert.equal(budget.estimateWaitMs(), 240_000); // the call at 0 leaves at 300 000
    const waiting = ask(budget, clock, { maxWaitMs: 250_000 });
    await clock.settle();
    assert.equal(waiting.done, false);
    assert.deepEqual(budget.snapshot(), {
        maxCalls: 3, windowMin: 5, reservedForPriority: 0, used: 3, queued: 1, nextFreeInSec: 240, nextPriorityFreeInSec: 240,
        refused: 0, charged: 0,
    });
    await clock.advance(240_000);
    assert.equal(waiting.at, 300_000);
    assert.equal(budget.snapshot().used, 3); // calls at 1 000, 2 000 and 300 000
});

test('budget: a call that cannot fit within its time is refused at once and books nothing', async () => {
    const clock = timerClock();
    const budget = new CallBudget({ max: 1, windowMs: 10_000, ...clock });
    ask(budget, clock);
    await clock.settle();
    for (let i = 0; i < 5; i++) {
        const r = ask(budget, clock, { maxWaitMs: 5_000 });
        await clock.settle();
        assert.ok(r.error?.name === 'BudgetExceeded' && r.error.waitMs === 10_000, 'refused before waiting');
    }
    assert.deepEqual([budget.snapshot().used, budget.snapshot().queued, budget.refused], [1, 0, 5]);
});

test('budget: waiting callers are served one per freed slot in arrival order, not all at once', async () => {
    const clock = timerClock();
    const budget = new CallBudget({ max: 2, windowMs: 10_000, ...clock });
    ask(budget, clock);
    await clock.advance(1_000);
    ask(budget, clock);
    await clock.settle();
    const waiters = [ask(budget, clock), ask(budget, clock), ask(budget, clock)];
    await clock.advance(9_000); // t = 10 000: the call at 0 leaves
    assert.deepEqual(waiters.map((w) => w.at), [10_000, null, null]);
    await clock.advance(1_000); // the call at 1 000 leaves
    assert.deepEqual(waiters.map((w) => w.at), [10_000, 11_000, null]);
    await clock.advance(9_000); // the first waiter's call (10 000) leaves
    assert.deepEqual(waiters.map((w) => w.at), [10_000, 11_000, 20_000]);
});

test('budget: priority calls go ahead of waiting ones, and the reserve stays theirs', async () => {
    const clock = timerClock();
    const budget = new CallBudget({ max: 4, windowMs: 10_000, reserve: 2, ...clock });
    const normal = [ask(budget, clock), ask(budget, clock), ask(budget, clock)];
    await clock.settle();
    assert.deepEqual(normal.map((r) => r.at), [0, 0, null], 'other calls stop at max - reserve');
    assert.equal(budget.estimateWaitMs(true), 0, 'a priority call still fits');
    await clock.advance(1_000);
    const lists = [ask(budget, clock, { priority: true }), ask(budget, clock, { priority: true })];
    await clock.settle();
    assert.deepEqual(lists.map((r) => r.at), [1_000, 1_000], 'priority calls use the reserve at once');
    const third = ask(budget, clock, { priority: true });
    await clock.settle();
    assert.equal(third.done, false, 'all 4 slots are taken');
    await clock.advance(9_000); // t = 10 000: the two calls at 0 leave the window
    assert.equal(third.at, 10_000, 'the priority call, though it came later, gets the first freed slot');
    assert.equal(normal[2].at, null, 'the other call still waits: 3 of 4 slots are taken and 2 are reserved');
    await clock.advance(1_000); // t = 11 000: the two lists leave
    assert.equal(normal[2].at, 11_000);
});

test('budget: a refunded slot goes to the next waiter at once', async () => {
    const clock = timerClock();
    const budget = new CallBudget({ max: 1, windowMs: 60_000, ...clock });
    const first = ask(budget, clock);
    await clock.settle();
    const second = ask(budget, clock);
    await clock.advance(5_000);
    assert.equal(second.done, false);
    budget.refund(first.ticket); // its call never went out
    budget.refund(first.ticket); // twice is harmless
    await clock.settle();
    assert.equal(second.at, 5_000);
    assert.equal(budget.snapshot().used, 1);
});

test('budget: a waiter whose time runs out is refused and leaves the queue', async () => {
    const clock = timerClock();
    const budget = new CallBudget({ max: 1, windowMs: 60_000, ...clock });
    ask(budget, clock);
    const slow = ask(budget, clock, { maxWaitMs: 70_000 }); // fits: a slot frees at 60 000
    const late = ask(budget, clock, { priority: true, maxWaitMs: 70_000 }); // goes first, so the other gets only 120 000
    await clock.advance(60_000);
    assert.equal(late.at, 60_000);
    await clock.advance(10_000);
    assert.equal(slow.error?.name, 'BudgetExceeded');
    assert.equal(slow.at, 70_000);
    assert.deepEqual([budget.snapshot().queued, budget.refused], [0, 1]);
});

test('budget: charged calls (the session page loading) count like booked ones', async () => {
    const clock = timerClock();
    const budget = new CallBudget({ max: 5, windowMs: 60_000, ...clock });
    budget.charge(4);
    const a = ask(budget, clock);
    const b = ask(budget, clock);
    await clock.settle();
    assert.deepEqual([a.at, b.at], [0, null]);
    assert.equal(budget.snapshot().charged, 4);
    await clock.advance(60_000);
    assert.equal(b.at, 60_000);
});

test('budget: max 0 means no limit', async () => {
    const budget = new CallBudget({ max: 0, reserve: 3 });
    for (let i = 0; i < 1000; i++) assert.equal(await budget.acquire(), null);
    budget.charge(10);
    budget.refund(null);
    assert.deepEqual(budget.snapshot(), {
        maxCalls: 0, windowMin: 5, reservedForPriority: 0, used: 0, queued: 0, nextFreeInSec: 0, nextPriorityFreeInSec: 0, refused: 0, charged: 0,
    });
});
