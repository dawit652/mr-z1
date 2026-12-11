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

test('budget: at most max calls in any window; the next one fits when the oldest leaves it', () => {
    let t = 0;
    const budget = new CallBudget({ max: 3, windowMs: 300_000, now: () => t });
    assert.equal(budget.take(), 0);
    t = 1_000;
    assert.equal(budget.take(), 0);
    t = 2_000;
    assert.equal(budget.take(), 0);
    t = 60_000;
    assert.equal(budget.take(), 240_000); // the call at 0 leaves at 300 000
    assert.deepEqual(budget.snapshot(), { maxCalls: 3, windowMin: 5, used: 3, nextFreeInSec: 240, refused: 0 });
    t = 300_000;
    assert.equal(budget.take(), 0); // the slot of the call at 0
    assert.equal(budget.take(), 1_000); // the call at 1 000 is still in
    t = 302_000;
    assert.equal(budget.take(), 0);
    assert.equal(budget.snapshot().used, 2); // the calls at 1 000 and 2 000 have left the window
});

test('budget: a refused take books nothing', () => {
    let t = 0;
    const budget = new CallBudget({ max: 1, windowMs: 10_000, now: () => t });
    budget.take();
    for (let i = 0; i < 5; i++) assert.ok(budget.take() > 0);
    t = 10_000;
    assert.equal(budget.take(), 0);
    assert.equal(budget.snapshot().used, 1);
});

test('budget: max 0 means no limit', () => {
    const budget = new CallBudget({ max: 0 });
    for (let i = 0; i < 1000; i++) assert.equal(budget.take(), 0);
    assert.deepEqual(budget.snapshot(), { maxCalls: 0, windowMin: 5, used: 0, nextFreeInSec: 0, refused: 0 });
});
