import test from 'node:test';
import assert from 'node:assert/strict';
import { BlockBackoff, parseRetryAfter } from '../session.js';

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

test('403 -> 1 min, 403 -> 3 min, 3rd -> 10 min pause with a CRITICAL log', () => {
    const { backoff, logs, advance } = setup();
    assert.deepEqual(backoff.record(403), { blocks: 1, waitMs: 60_000, paused: false });
    assert.equal(backoff.check().retryInMs, 60_000);
    advance(60_000);
    assert.equal(backoff.check().open, true);
    assert.deepEqual(backoff.record(429), { blocks: 2, waitMs: 180_000, paused: false });
    advance(180_000);
    assert.equal(logs.critical.length, 0);
    assert.deepEqual(backoff.record(403), { blocks: 3, waitMs: 600_000, paused: true });
    assert.equal(logs.critical.length, 1);
    assert.match(logs.critical[0], /pausing ALL upstream calls for 10 min/);
    assert.equal(logs.warn.length, 2);
    const gate = backoff.check();
    assert.equal(gate.open, false);
    assert.equal(gate.paused, true);
    assert.equal(gate.retryInMs, 600_000);
    assert.equal(backoff.snapshot().state, 'paused');
});

test('refusals of calls already on their way when the gate closed do not escalate', () => {
    const { backoff, logs, advance } = setup();
    backoff.record(403);
    advance(2_000);
    const repeat = backoff.record(403); // sent before the first refusal arrived
    assert.equal(repeat.repeat, true);
    assert.equal(repeat.blocks, 1);
    assert.equal(backoff.check().retryInMs, 58_000); // the gate keeps its time
    assert.equal(logs.warn.length, 1);
    advance(58_000);
    assert.deepEqual(backoff.record(403), { blocks: 2, waitMs: 180_000, paused: false }); // a new call: escalates
});

test('every further refusal after the pause re-pauses for the full period', () => {
    const { backoff, logs, advance } = setup();
    for (const wait of [60_000, 180_000, 600_000]) {
        backoff.record(403);
        advance(wait);
    }
    assert.equal(backoff.check().open, true);
    assert.deepEqual(backoff.record(403), { blocks: 4, waitMs: 600_000, paused: true });
    assert.equal(logs.critical.length, 2);
    assert.equal(backoff.snapshot().pauses, 2);
});

test('a Retry-After longer than the step is honoured, up to the cap', () => {
    const { backoff, advance } = setup({ maxRetryAfterMs: 20 * 60_000 });
    assert.equal(backoff.record(429, { retryAfterMs: 120_000 }).waitMs, 120_000);
    advance(120_000);
    assert.equal(backoff.record(429, { retryAfterMs: 5_000 }).waitMs, 180_000); // shorter than the step: the step wins
    advance(180_000);
    assert.equal(backoff.record(429, { retryAfterMs: 2 * 3_600_000 }).waitMs, 20 * 60_000);
});

test('a repeat refusal can only lengthen the closure with its Retry-After', () => {
    const { backoff, advance } = setup();
    backoff.record(403);
    advance(1_000);
    backoff.record(429, { retryAfterMs: 300_000 });
    assert.equal(backoff.check().retryInMs, 300_000);
    assert.equal(backoff.snapshot().consecutiveBlocks, 1);
});

test('the refusal detail is logged and kept for /health', () => {
    const { backoff, logs } = setup();
    backoff.record(403, { detail: '/api/x: text/html, "Access denied"' });
    assert.match(logs.warn[0], /upstream answered 403 \(\/api\/x: text\/html, "Access denied"\), 1 block\(s\) in a row - next upstream call in 60s/);
    assert.equal(backoff.snapshot().lastBlock.detail, '/api/x: text/html, "Access denied"');
});

test('five 200s in a row reset the count; four do not', () => {
    const { backoff, advance } = setup();
    backoff.record(403);
    advance(60_000);
    backoff.record(403);
    advance(180_000);
    for (let i = 0; i < 4; i++) backoff.record(200);
    assert.equal(backoff.snapshot().consecutiveBlocks, 2);
    backoff.record(200);
    assert.equal(backoff.snapshot().consecutiveBlocks, 0);
    assert.deepEqual(backoff.record(403), { blocks: 1, waitMs: 60_000, paused: false }); // starts over
});

test('a non-200 answer breaks a run of successes without counting as a block', () => {
    const { backoff, advance } = setup();
    backoff.record(403);
    advance(60_000);
    for (let i = 0; i < 4; i++) backoff.record(200);
    backoff.record(404);
    backoff.record(200);
    assert.equal(backoff.snapshot().consecutiveBlocks, 1);
    assert.equal(backoff.snapshot().okStreak, 1);
});

test('operator reset opens the gate', () => {
    const { backoff, advance } = setup();
    for (const wait of [60_000, 180_000, 0]) {
        backoff.record(429);
        advance(wait);
    }
    assert.equal(backoff.check().paused, true);
    backoff.reset();
    assert.equal(backoff.check().open, true);
    assert.equal(backoff.snapshot().consecutiveBlocks, 0);
});

test('custom steps (used to run the sequence quickly in tests)', () => {
    const { backoff, advance } = setup({ stepsMs: [500, 1500, 6000], pauseMs: 8000 });
    const waits = [];
    for (let i = 0; i < 4; i++) {
        waits.push(backoff.record(403).waitMs);
        advance(waits.at(-1));
    }
    assert.deepEqual(waits, [500, 1500, 6000, 8000]);
});

test('parseRetryAfter reads seconds and HTTP dates', () => {
    const now = Date.parse('2026-12-11T03:00:00Z');
    assert.equal(parseRetryAfter('120', now), 120_000);
    assert.equal(parseRetryAfter(' 0 ', now), 0);
    assert.equal(parseRetryAfter('Fri, 11 Dec 2026 03:05:00 GMT', now), 300_000);
    assert.equal(parseRetryAfter('Fri, 11 Dec 2026 02:00:00 GMT', now), 0); // in the past
    assert.equal(parseRetryAfter('', now), 0);
    assert.equal(parseRetryAfter(null, now), 0);
    assert.equal(parseRetryAfter('soon', now), 0);
});
