import test from 'node:test';
import assert from 'node:assert/strict';
import { BlockBackoff } from '../session.js';

function setup(opts = {}) {
    let t = 0;
    const logs = { info: [], warn: [], critical: [] };
    const backoff = new BlockBackoff({
        now: () => t,
        logger: { info: (m) => logs.info.push(m), warn: (m) => logs.warn.push(m), critical: (m) => logs.critical.push(m) },
        ...opts,
    });
    return { backoff, logs, advance: (ms) => { t += ms; } };
}

test('403 -> 5s, 403 -> 15s, 403 -> 60s, 4th -> 10 min pause with a CRITICAL log', () => {
    const { backoff, logs, advance } = setup();
    assert.deepEqual(backoff.record(403), { blocks: 1, waitMs: 5_000, paused: false });
    assert.equal(backoff.check().retryInMs, 5_000);
    advance(5_000);
    assert.equal(backoff.check().open, true);
    assert.deepEqual(backoff.record(403), { blocks: 2, waitMs: 15_000, paused: false });
    advance(15_000);
    assert.deepEqual(backoff.record(429), { blocks: 3, waitMs: 60_000, paused: false });
    advance(60_000);
    assert.equal(logs.critical.length, 0);
    assert.deepEqual(backoff.record(403), { blocks: 4, waitMs: 600_000, paused: true });
    assert.equal(logs.critical.length, 1);
    assert.match(logs.critical[0], /pausing ALL upstream calls for 10 min/);
    assert.equal(logs.warn.length, 3);
    const gate = backoff.check();
    assert.equal(gate.open, false);
    assert.equal(gate.paused, true);
    assert.equal(gate.retryInMs, 600_000);
    assert.equal(backoff.snapshot().state, 'paused');
});

test('every further block re-pauses for the full period', () => {
    const { backoff, logs, advance } = setup();
    for (let i = 0; i < 4; i++) backoff.record(403);
    advance(600_000);
    assert.equal(backoff.check().open, true);
    assert.deepEqual(backoff.record(403), { blocks: 5, waitMs: 600_000, paused: true });
    assert.equal(logs.critical.length, 2);
});

test('five 200s in a row reset the count; four do not', () => {
    const { backoff } = setup();
    backoff.record(403);
    backoff.record(403);
    for (let i = 0; i < 4; i++) backoff.record(200);
    assert.equal(backoff.snapshot().consecutiveBlocks, 2);
    backoff.record(200);
    assert.equal(backoff.snapshot().consecutiveBlocks, 0);
    assert.deepEqual(backoff.record(403), { blocks: 1, waitMs: 5_000, paused: false }); // starts over
});

test('a non-200 answer breaks a run of successes without counting as a block', () => {
    const { backoff } = setup();
    backoff.record(403);
    for (let i = 0; i < 4; i++) backoff.record(200);
    backoff.record(404);
    backoff.record(200);
    assert.equal(backoff.snapshot().consecutiveBlocks, 1);
    assert.equal(backoff.snapshot().okStreak, 1);
});

test('the gate never shortens: an earlier, longer closure wins', () => {
    const { backoff } = setup({ stepsMs: [60_000, 5_000] });
    backoff.record(403); // 60s
    backoff.record(403); // 5s - must not reopen the gate after 5s
    assert.equal(backoff.check().retryInMs, 60_000);
});

test('operator reset opens the gate', () => {
    const { backoff } = setup();
    for (let i = 0; i < 4; i++) backoff.record(429);
    backoff.reset();
    assert.equal(backoff.check().open, true);
    assert.equal(backoff.snapshot().consecutiveBlocks, 0);
});

test('custom steps (used to run the sequence quickly in tests)', () => {
    const { backoff } = setup({ stepsMs: [500, 1500, 6000], pauseMs: 8000 });
    assert.deepEqual([1, 2, 3, 4].map(() => backoff.record(403).waitMs), [500, 1500, 6000, 8000]);
});
