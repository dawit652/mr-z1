import test from 'node:test';
import assert from 'node:assert/strict';
import { Telemetry, percentile } from '../telemetry.js';

function setup(opts = {}) {
    let t = 0;
    const logs = { warn: [], info: [] };
    const telemetry = new Telemetry({
        now: () => t,
        logger: { warn: (m) => logs.warn.push(m), info: (m) => logs.info.push(m) },
        ...opts,
    });
    return { telemetry, logs, advance: (ms) => { t += ms; } };
}

test('percentile uses nearest rank', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(values, 0.5), 50);
    assert.equal(percentile(values, 0.95), 95);
    assert.equal(percentile([7], 0.95), 7);
    assert.equal(percentile([], 0.5), null);
});

test('per-endpoint counters, 4xx grouped by code, totals', () => {
    const { telemetry } = setup();
    const ep = '/player/sport/config/';
    telemetry.request(ep);
    telemetry.request(ep);
    telemetry.request('/player/x/');
    telemetry.cache(ep, 'HIT');
    telemetry.cache(ep, 'MISS');
    telemetry.cache('/player/x/', 'STALE');
    telemetry.upstream(ep, { status: 200, ms: 100 });
    telemetry.upstream(ep, { status: 403, ms: 50 });
    telemetry.upstream(ep, { status: 403, ms: 60 });
    telemetry.upstream(ep, { status: 404, ms: 70 });
    telemetry.upstream(ep, { status: 503, ms: 80 });
    telemetry.upstream(ep, { error: 'TypeError: Failed to fetch' });
    telemetry.upstream(ep, { timeout: true });
    telemetry.breakerTrip(ep);
    const snap = telemetry.snapshot();
    const e = snap.endpoints[ep];
    assert.equal(e.requests, 2);
    assert.equal(e.cacheHits, 1);
    assert.equal(e.cacheMisses, 1);
    assert.equal(e.upstreamCalls, 7);
    assert.equal(e.upstream200, 1);
    assert.deepEqual(e.upstream4xx, { 403: 2, 404: 1 });
    assert.equal(e.upstream5xx, 1);
    assert.equal(e.upstreamErrors, 1);
    assert.equal(e.upstreamTimeouts, 1);
    assert.equal(e.breakerTrips, 1);
    assert.deepEqual(e.latencyMs, { avg: 72, p50: 70, p95: 100, samples: 5 });
    assert.equal(snap.totals.requests, 3);
    assert.equal(snap.totals.staleServed, 1);
});

test('WARN when 403/429 exceed 5% of upstream answers in the window (with enough samples)', () => {
    const { telemetry, logs } = setup({ minSamples: 20, warnPct: 5 });
    for (let i = 0; i < 19; i++) telemetry.upstream('/a/', { status: 200 });
    telemetry.upstream('/a/', { status: 429 }); // 1 of 20 = 5%: not above
    assert.equal(logs.warn.length, 0);
    telemetry.upstream('/a/', { status: 403 }); // 2 of 21 = 9.5%
    assert.equal(logs.warn.length, 1);
    assert.match(logs.warn[0], /403\/429 rate is 9\.52% .*above 5%/);
    telemetry.upstream('/a/', { status: 403 }); // still above: no repeat within a minute
    assert.equal(logs.warn.length, 1);
    assert.equal(telemetry.blockRate().warning, true);
});

test('no WARN on a handful of calls, even if most were blocked', () => {
    const { telemetry, logs } = setup({ minSamples: 20 });
    for (let i = 0; i < 5; i++) telemetry.upstream('/a/', { status: 403 });
    assert.equal(logs.warn.length, 0);
    assert.equal(telemetry.blockRate().ratePct, 100);
});

test('the window slides: old blocks age out and recovery is logged', () => {
    const { telemetry, logs, advance } = setup({ minSamples: 10, windowMs: 5 * 60_000 });
    for (let i = 0; i < 10; i++) telemetry.upstream('/a/', { status: 403 });
    assert.equal(logs.warn.length, 1);
    advance(5 * 60_000 + 1);
    for (let i = 0; i < 10; i++) telemetry.upstream('/a/', { status: 200 });
    assert.equal(telemetry.blockRate().blocked, 0);
    assert.equal(logs.info.length, 1);
    assert.match(logs.info[0], /back to 0%/);
});

test('a window with too few calls neither clears the warning nor logs a recovery', () => {
    const { telemetry, logs, advance } = setup({ minSamples: 10, windowMs: 5 * 60_000 });
    for (let i = 0; i < 9; i++) telemetry.upstream('/a/', { status: 200 });
    telemetry.upstream('/a/', { status: 403 });
    telemetry.upstream('/a/', { status: 403 });
    assert.equal(logs.warn.length, 1);
    advance(5 * 60_000 + 1);
    for (let i = 0; i < 3; i++) telemetry.upstream('/a/', { status: 200 }); // 3 calls say nothing either way
    assert.equal(logs.info.length, 0);
    assert.equal(telemetry.warning, true);
    for (let i = 0; i < 7; i++) telemetry.upstream('/a/', { status: 200 });
    assert.equal(logs.info.length, 1);
    assert.match(logs.info[0], /back to 0%/);
    assert.equal(logs.warn.length, 1);
});

test('errors and timeouts are not counted in the 403/429 rate', () => {
    const { telemetry } = setup();
    telemetry.upstream('/a/', { error: 'x' });
    telemetry.upstream('/a/', { timeout: true });
    assert.equal(telemetry.blockRate().calls, 0);
});

test('endpoint count is capped; extra paths are grouped as (other)', () => {
    const { telemetry } = setup({ maxEndpoints: 3 });
    for (let i = 0; i < 10; i++) telemetry.request(`/p/${i}/`);
    const keys = Object.keys(telemetry.snapshot().endpoints);
    assert.deepEqual(keys, ['/p/0/', '/p/1/', '/p/2/', '(other)']);
    assert.equal(telemetry.snapshot().endpoints['(other)'].requests, 7);
});
