// Checks a mr-hulu1 proxy end to end.
//
//   node test.js                against the proxy that is running now (the live site). PROXY=http://host:port
//                               overrides the address; PORT and PROXY_TOKEN are read from proxy.env like the proxy does.
//   node test.js --mock         (or TARGET_MODE=mock) starts a mock site, API and forward proxies plus its own
//                               proxy.js instances on spare ports, and runs every check - including the ones that need
//                               control over upstream: proxy benching, the 403 backoff sequence, cookies across restarts.
//   node test.js /player/...    live: check these endpoints instead of the default three
//   node test.js --quick        live: skip the pacing checks (they make about 30 extra upstream calls)
import './load-env.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockUpstream } from './test/support/mock-upstream.js';
import { startProcess } from './test/support/proxy-process.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ARGS = process.argv.slice(2);
const MODE = ARGS.includes('--mock') ? 'mock' : (process.env.TARGET_MODE || 'live').toLowerCase();
const QUICK = ARGS.includes('--quick');
const CLIENT_TIMEOUT_MS = 60_000; // longer than the proxy's own 45s so we see its 504, not ours

// Closest matches to the original three among the calls hulusport.com makes (see /api/observed).
const DEFAULT_CASES = [
    '/player/sport/config/?locale=en',             // instead of /sport-data/coredata/?ln=en
    '/player/sport/events/prematch/?locale=en',    // instead of /sport-data/matches/?ln=en
    '/player/casino-new/lobby/?device=desktop',    // was /casino-new/lobby/?device=desktop
];
const CACHE_CHECK_ENDPOINT = '/player/sport/config/?locale=en'; // has a cache rule in proxy.js

let failures = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(pass, label) {
    if (!pass) failures++;
    console.log(`${pass ? '✅' : '❌'} ${label}`);
    return pass;
}
const note = (text) => console.log(`   ${text}`);
const skip = (text) => console.log(`⏭  ${text}`);
const section = (title) => console.log(`\n▶ ${title}`);

function client(base, headers = {}) {
    const request = async (pathname, { method = 'GET', extraHeaders = {} } = {}) => {
        const t0 = Date.now();
        const res = await fetch(base + pathname, { method, headers: { ...headers, ...extraHeaders }, signal: AbortSignal.timeout(CLIENT_TIMEOUT_MS) });
        const text = await res.text();
        let body;
        try { body = JSON.parse(text); } catch { body = text; }
        return {
            status: res.status, body, ms: Date.now() - t0,
            cache: res.headers.get('x-cache'), age: res.headers.get('age'), proxy: res.headers.get('x-proxy'),
            retryAfter: res.headers.get('retry-after'), staleReason: res.headers.get('x-stale-reason'),
        };
    };
    return {
        base,
        get: (pathname) => request(pathname),
        post: (pathname, { admin = true } = {}) => request(pathname, { method: 'POST', extraHeaders: admin ? { 'X-Proxy-Admin': '1' } : {} }),
        api: (endpoint, query = '') => request(`/api/fetch?endpoint=${encodeURIComponent(endpoint)}${query}`),
        json: async (pathname) => (await request(pathname)).body,
    };
}

async function waitForReady(c, maxMs = 90_000) {
    const deadline = Date.now() + maxMs;
    let last;
    while (Date.now() < deadline) {
        try {
            last = await c.json('/health');
            if (last.session?.warmedAt || (MODE === 'live' && last.session?.warmupError)) return last;
        } catch { /* not listening yet */ }
        await sleep(1000);
    }
    return last;
}

function describe(value) {
    if (Array.isArray(value)) return `array(${value.length})`;
    if (value === null) return 'null';
    if (typeof value === 'object') return `object(${Object.keys(value).length} keys)`;
    return typeof value;
}

function printStructure(json) {
    if (Array.isArray(json)) {
        note(`top level: array, length ${json.length}`);
        if (json.length && typeof json[0] === 'object' && json[0] !== null) note(`item[0] keys: ${Object.keys(json[0]).join(', ')}`);
    } else if (json && typeof json === 'object') {
        note(`top level: object, ${Object.keys(json).length} keys`);
        for (const [k, v] of Object.entries(json)) note(`  ${k.padEnd(28)} ${describe(v)}`);
    } else {
        note(`top level: ${typeof json}`);
    }
}

function printFailure(r) {
    note(`${r.status}: ${r.body?.error ?? String(r.body).slice(0, 200)}`);
    if (r.body?.upstreamStatus) note(`upstream status: ${r.body.upstreamStatus}`);
    if (r.body?.contentType) note(`upstream content-type: ${r.body.contentType}`);
    if (r.body?.bodySnippet) note(`upstream body: ${r.body.bodySnippet.slice(0, 200).replace(/\s+/g, ' ')}`);
}

// ---------------------------------------------------------------------------
// Checks shared by live and mock runs
// ---------------------------------------------------------------------------

async function checkEndpoints(c, endpoints) {
    for (const endpoint of endpoints) {
        section(endpoint);
        const r = await c.api(endpoint);
        if (check(r.status === 200, `200 in ${r.ms}ms (${r.cache}${r.proxy ? `, via ${r.proxy}` : ''})`)) printStructure(r.body);
        else printFailure(r);
    }
}

async function printObserved(c) {
    try {
        const body = await c.json('/api/observed');
        console.log(`ℹ API calls the site made during warmup (${body.count}), hosts: ${body.hosts.join(', ') || 'none'}`);
        for (const call of body.calls.slice(-25)) note(`${call.status} ${call.method.padEnd(4)} ${call.url}  [${call.contentType.split(';')[0]}]`);
        note(`full details incl. request headers: ${c.base}/api/observed`);
    } catch (err) {
        console.log(`ℹ could not read /api/observed: ${err.message}`);
    }
}

async function checkCache(c) {
    section(`cache (${CACHE_CHECK_ENDPOINT})`);
    await c.api(CACHE_CHECK_ENDPOINT); // make sure it is stored
    const repeat = await c.api(CACHE_CHECK_ENDPOINT);
    check(repeat.status === 200 && repeat.cache === 'HIT', `repeat request -> ${repeat.cache}, age ${repeat.age}s, ${repeat.ms}ms (expected HIT)`);
    const fresh = await c.api(CACHE_CHECK_ENDPOINT, '&fresh=1');
    check(fresh.status === 200 && fresh.cache === 'MISS', `&fresh=1 -> ${fresh.cache}, ${fresh.ms}ms (expected MISS)`);
    const burst = await Promise.all(Array.from({ length: 5 }, () => c.api(CACHE_CHECK_ENDPOINT, '&fresh=1')));
    const states = burst.map((r) => r.cache);
    check(burst.every((r) => r.status === 200) && states.filter((s) => s === 'MISS').length === 1,
        `5 simultaneous requests -> ${states.join(', ')} (expected one upstream call)`);
}

async function checkErrors(c) {
    section('error handling');
    const missing = await c.get('/api/fetch');
    check(missing.status === 400, `missing endpoint -> ${missing.status} (expected 400)`);
    const offsite = await c.api('//example.com/x');
    check(offsite.status === 400, `off-site endpoint -> ${offsite.status} (expected 400)`);
}

async function checkLegacy(c, url) {
    const legacy = await c.get(`/fetch?url=${encodeURIComponent(url)}`);
    check(legacy.status === 200 && typeof legacy.body?.bodySnippet === 'string',
        `legacy /fetch -> ${legacy.status}, upstream status ${legacy.body?.status ?? '-'}, ${legacy.ms}ms`);
}

async function checkOperationalEndpoints(c) {
    section('operational endpoints');
    const m = await c.get('/metrics');
    check(m.status === 200 && m.body.totals && m.body.endpoints && m.body.blockRate && m.body.pacing && m.body.backoff,
        '/metrics: totals, per-endpoint counters, 403/429 rate, pacing and backoff');
    for (const [endpoint, e] of Object.entries(m.body.endpoints ?? {}).slice(0, 6)) {
        note(`${endpoint}: ${e.requests} requests, ${e.cacheHits} hits / ${e.cacheMisses} misses, upstream 200 x${e.upstream200}`
            + `${Object.keys(e.upstream4xx).length ? `, 4xx ${JSON.stringify(e.upstream4xx)}` : ''}, p50 ${e.latencyMs.p50 ?? '-'}ms / p95 ${e.latencyMs.p95 ?? '-'}ms`);
    }
    note(`403/429 rate: ${m.body.blockRate?.ratePct}% over ${m.body.blockRate?.windowMinutes} min (${m.body.blockRate?.calls} calls); backoff ${m.body.backoff?.state}`);
    const s = await c.get('/session/status');
    check(s.status === 200 && typeof s.body.cfClearancePresent === 'boolean' && 'cfClearanceExpiresAt' in s.body
        && 'lastVerifiedAt' in s.body && 'sessionAgeSec' in s.body,
    `/session/status: cf_clearance ${s.body.cfClearancePresent ? 'present' : 'missing'}, expires ${s.body.cfClearanceExpiresAt ?? '-'}, `
        + `last verified ${s.body.lastVerifiedAt ?? '-'}, session age ${s.body.sessionAgeSec ?? '-'}s`);
    const p = await c.get('/health/proxies');
    check(p.status === 200 && typeof p.body.mode === 'string' && Array.isArray(p.body.proxies),
        `/health/proxies: mode ${p.body.mode}, ${p.body.available}/${p.body.total} proxies available`);
    const denied = await c.post('/session/refresh', { admin: false });
    check(denied.status === 403, `admin action without the X-Proxy-Admin header -> ${denied.status} (expected 403)`);
}

const stdDev = (values) => {
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    return Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
};

async function checkJitter(c, endpoint, count = 10) {
    section(`pacing: jitter over ${count} sequential upstream calls (${endpoint}, &fresh=1)`);
    const before = (await c.json('/metrics')).pacing;
    const results = [];
    for (let i = 0; i < count; i++) results.push(await c.api(endpoint, '&fresh=1'));
    const after = (await c.json('/metrics')).pacing;
    const jitters = after.recent.filter((e) => e.n > before.calls).map((e) => e.jitterMs);
    const [lo, hi] = after.jitterMs;
    check(results.every((r) => r.status === 200), `${count} calls answered 200`);
    check(jitters.length >= count, `${jitters.length} paced upstream calls recorded`);
    if (!jitters.length) return;
    check(jitters.every((j) => j >= lo && j <= hi), `every jitter within ${lo}-${hi}ms (got ${Math.min(...jitters)}-${Math.max(...jitters)}ms)`);
    if (hi > lo) {
        const spread = Math.max(...jitters) - Math.min(...jitters);
        check(spread >= (hi - lo) * 0.1, `jitter varies: std dev ${Math.round(stdDev(jitters))}ms, spread ${spread}ms over ${jitters.length} calls`);
    }
    note(`jitter: ${jitters.join(', ')} ms`);
    note(`end-to-end: ${results.map((r) => r.ms).join(', ')} ms (std dev ${Math.round(stdDev(results.map((r) => r.ms)))}ms)`);
}

async function checkTokenBucket(c, endpoints) {
    section(`pacing: token bucket under ${endpoints.length} concurrent upstream calls`);
    const before = (await c.json('/metrics')).pacing;
    const t0 = Date.now();
    const results = await Promise.all(endpoints.map((e) => c.api(e, '&fresh=1')));
    const tookMs = Date.now() - t0;
    const after = (await c.json('/metrics')).pacing;
    const starts = after.recent.filter((e) => e.n > before.calls).map((e) => e.t).sort((a, b) => a - b);
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    const floor = after.minIntervalMs;
    const statuses = results.map((r) => r.status);
    check(statuses.every((s) => s === 200), `all ${endpoints.length} calls answered 200 in ${tookMs}ms${statuses.every((s) => s === 200) ? '' : ` (${statuses.join(',')})`}`);
    check(starts.length >= endpoints.length, `${starts.length} upstream starts recorded`);
    if (gaps.length) check(gaps.every((g) => g >= floor - 0.01), `every gap between upstream starts >= ${floor}ms (smallest ${Math.min(...gaps).toFixed(1)}ms)`);
}

// ---------------------------------------------------------------------------
// Live: against the running proxy
// ---------------------------------------------------------------------------

async function runLive() {
    const base = process.env.PROXY || `http://127.0.0.1:${process.env.PORT || 8080}`;
    const c = client(base, process.env.PROXY_TOKEN ? { 'X-Proxy-Token': process.env.PROXY_TOKEN } : {});
    console.log(`Waiting for ${base} to finish warmup...`);
    const health = await waitForReady(c);
    if (!health) {
        console.error(`❌ proxy not reachable at ${base}. Start it with: node start.js`);
        process.exit(1);
    }
    if (!health.session) {
        console.error(`❌ ${base}/health didn't return the expected JSON - is an older proxy.js still running on that port?`);
        process.exit(1);
    }
    console.log(`Health: status=${health.status}, cookies=${health.session.cookiesLoaded}, cf_clearance=${health.session.cfClearance}, `
        + `circuit=${health.upstream?.circuit ?? '-'}, backoff=${health.upstream?.backoff?.state ?? '-'}, proxies=${health.proxies?.mode ?? '-'}, `
        + `warmupError=${health.session.warmupError ?? 'none'}`);

    const cliCases = ARGS.filter((a) => a.startsWith('/'));
    const before = failures;
    await checkEndpoints(c, cliCases.length ? cliCases : DEFAULT_CASES);
    if (failures > before) await printObserved(c);
    await checkCache(c);
    await checkErrors(c);
    await checkLegacy(c, process.env.LEGACY_URL || 'https://hulusport.com/');
    await checkOperationalEndpoints(c);

    if (QUICK) {
        skip('pacing checks skipped (--quick)');
    } else {
        await checkJitter(c, '/player/casino-new/lobby/?device=desktop', 10);
        const observed = await c.json('/api/observed');
        const apiHost = new URL(observed.apiOrigin).host;
        const distinct = [...new Set(observed.calls
            .filter((call) => call.method === 'GET' && call.status === 200 && /json/.test(call.contentType) && new URL(call.url).host === apiHost)
            .map((call) => { const u = new URL(call.url); return u.pathname + u.search; }))].slice(0, 20);
        if (distinct.length >= 5) await checkTokenBucket(c, distinct);
        else skip(`token bucket check skipped: only ${distinct.length} distinct API calls observed (need 5)`);
    }
    skip('not run against the live site (they need control over upstream): proxy benching and fallback, '
        + 'the 403/429 backoff sequence, cookies across a restart - run: node test.js --mock');
}

// ---------------------------------------------------------------------------
// Mock: own upstream, own proxy instances
// ---------------------------------------------------------------------------

async function mockBasicsAndPacing({ upstream, launch, direct, ports }) {
    console.log('\n===== mock: basics, operational endpoints, pacing =====');
    const proxy = launch('pacing', ports.instances[0], { ...direct, REQUEST_JITTER_MS: '100-600', REQUEST_MIN_INTERVAL_MS: '300' });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up against the mock site')) return proxy.kill();
    await checkEndpoints(c, DEFAULT_CASES);
    await checkCache(c);
    await checkErrors(c);
    await checkLegacy(c, direct.WARMUP_URL);
    await checkOperationalEndpoints(c);
    await checkJitter(c, '/player/plain/?jitter=1', 10);
    await checkTokenBucket(c, Array.from({ length: 20 }, (_, i) => `/player/plain/?n=${i}`));
    const hits = Array.from({ length: 20 }, (_, i) => upstream.hits(`/player/plain/?n=${i}`));
    check(hits.every((n) => n === 1), 'each of the 20 calls reached the mock API exactly once');
    proxy.kill();
}

async function mockBackoff({ upstream, launch, direct, ports }) {
    console.log('\n===== mock: 403 backoff sequence and pause =====');
    const steps = [500, 1500, 6000];
    const proxy = launch('backoff', ports.instances[1], {
        ...direct, REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', BLOCK_BACKOFF_STEPS_MS: steps.join(','),
        BLOCK_PAUSE_MS: '8000', CACHE_TTL_SCALE: '0.001', PAUSE_STALE_MAX_MIN: '60', BLOCK_WARN_MIN_SAMPLES: '4',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up')) return proxy.kill();
    note(`backoff steps scaled down for the test: ${steps.join('ms, ')}ms, pause 8s (defaults 5s, 15s, 60s, 10 min)`);

    const config = await c.api(CACHE_CHECK_ENDPOINT, '&fresh=1');
    check(config.status === 200, 'cached a config response before the blocks start');
    await sleep(800); // its (scaled) 0.6s TTL is over: only a stale copy is left

    section('upstream answers 403 to everything');
    upstream.setApiMode('block403');
    const statuses = [];
    for (let i = 1; i <= 4; i++) statuses.push((await c.api(`/player/plain/?block=${i}`)).status);
    const t = [1, 2, 3, 4].map((i) => upstream.times(`/player/plain/?block=${i}`)[0]);
    const gaps = t.slice(1).map((time, i) => time - t[i]);
    check(statuses.every((s) => s === 502) && t.every(Boolean), `4 calls, each reached upstream and got 403 (client saw ${statuses.join(', ')})`);
    for (let i = 0; i < 3; i++) {
        check(gaps[i] >= steps[i] - 5 && gaps[i] < steps[i] + 2000, `403 #${i + 1} -> next upstream call ${gaps[i]}ms later (expected ~${steps[i]}ms)`);
    }
    const status = await c.json('/session/status');
    check(status.backoff.state === 'paused' && status.backoff.consecutiveBlocks === 4, `403 #4 -> ${status.backoff.state}, ${status.backoff.consecutiveBlocks} blocks in a row`);
    check(/CRITICAL \[backoff\].*pausing ALL upstream calls/.test(proxy.log()), 'CRITICAL log written');

    section('during the pause');
    const before = upstream.hits('/player/plain/?paused=1');
    const uncached = await c.api('/player/plain/?paused=1');
    check(uncached.status === 503 && Number(uncached.retryAfter) > 0 && uncached.ms < 500 && upstream.hits('/player/plain/?paused=1') === before,
        `no cached copy -> ${uncached.status} with Retry-After ${uncached.retryAfter}s in ${uncached.ms}ms, nothing sent upstream`);
    const stale = await c.api(CACHE_CHECK_ENDPOINT);
    check(stale.status === 200 && stale.cache === 'STALE' && Boolean(stale.staleReason),
        `cached endpoint -> ${stale.status} X-Cache: ${stale.cache} (age ${stale.age}s, reason "${stale.staleReason}")`);
    const fresh = await c.api(CACHE_CHECK_ENDPOINT, '&fresh=1');
    check(fresh.status === 503, `&fresh=1 never gets stale data -> ${fresh.status}`);
    const metrics = await c.json('/metrics');
    check(metrics.totals.upstream4xx['403'] === 4, `/metrics counted ${metrics.totals.upstream4xx['403']} upstream 403s`);
    check(metrics.blockRate.warning && /WARN \[telemetry\] upstream 403\/429 rate/.test(proxy.log()),
        `403/429 rate ${metrics.blockRate.ratePct}% over the window -> WARN logged`);

    section('recovery');
    upstream.setApiMode('ok');
    const reopened = await (async () => {
        for (let i = 0; i < 40; i++) {
            if ((await c.json('/session/status')).backoff.state === 'open') return true;
            await sleep(250);
        }
        return false;
    })();
    check(reopened, 'gate open again when the pause ends');
    for (let i = 1; i <= 4; i++) await c.api(`/player/plain/?ok=${i}`);
    const afterFour = (await c.json('/session/status')).backoff.consecutiveBlocks;
    await c.api('/player/plain/?ok=5');
    const afterFive = (await c.json('/session/status')).backoff.consecutiveBlocks;
    check(afterFour === 4 && afterFive === 0, `block count after 4 successes: ${afterFour}, after 5: ${afterFive} (expected 4, then 0)`);
    proxy.kill();
}

async function mockProxyPool({ upstream, launch, ports, tmp }) {
    console.log('\n===== mock: proxy pool (round-robin), benching, fallback to direct =====');
    const [p1, p2, p3] = ports.proxies.map((port) => `127.0.0.1:${port}`);
    const proxyFile = path.join(tmp, 'proxies.txt');
    fs.writeFileSync(proxyFile, ['# test proxies', ...ports.proxies.map((port) => `http://user:pass@127.0.0.1:${port}`)].join('\n'));
    upstream.setProxyMode(0, 'dead');
    const proxy = launch('pool', ports.instances[2], {
        WARMUP_URL: `http://site.test:${ports.site}/`,
        API_ORIGIN: `http://api.test:${ports.api}`,
        CHROME_EXTRA_ARGS: '--host-resolver-rules=MAP site.test 127.0.0.1,MAP api.test 127.0.0.1', // so "direct" can reach the mock too
        PROXY_MODE: 'round-robin', PROXY_FILE: proxyFile, PROXY_FAIL_THRESHOLD: '2', PROXY_BENCH_MINUTES: '0.5',
        REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', WATCHDOG_INTERVAL_MS: '1000',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (first proxy is dead)')) return proxy.kill();

    section(`${p1} is dead, ${p2} and ${p3} work`);
    const vias = [];
    const codes = [];
    for (let i = 0; i < 9; i++) {
        const r = await c.api(`/player/plain/?rr=${i}`);
        codes.push(r.status);
        vias.push(r.proxy);
    }
    let pool = await c.json('/health/proxies');
    const byId = (id) => pool.proxies.find((p) => p.id === id);
    check(codes.every((s) => s === 200), `9 calls answered 200 (${codes.join(',')})`);
    check(vias.every((v) => v === p2 || v === p3) && vias.includes(p2) && vias.includes(p3), `X-Proxy alternates between the healthy proxies: ${vias.join(', ')}`);
    check(byId(p1)?.status === 'benched' && byId(p1).consecutiveFailures >= 2,
        `${p1} benched after ${byId(p1)?.consecutiveFailures} failures (last: ${byId(p1)?.lastError?.slice(0, 70)})`);
    check(byId(p2)?.status === 'healthy' && byId(p3)?.status === 'healthy', `${p2} and ${p3} healthy`);
    check(upstream.state.proxies[1].requests > 0 && upstream.state.proxies[2].requests > 0, 'both healthy proxies carried traffic');

    section('unbench while still dead: calls switch to another proxy');
    const denied = await c.post(`/health/proxies/${p1}/unbench`, { admin: false });
    check(denied.status === 403, `unbench without X-Proxy-Admin -> ${denied.status}`);
    const unbench = await c.post(`/health/proxies/${p1}/unbench`);
    check(unbench.status === 200 && unbench.body.unbenched === 1, `POST /health/proxies/${p1}/unbench -> ${unbench.status}`);
    const p1Before = upstream.state.proxies[0].requests;
    const after = [];
    for (let i = 0; i < 4; i++) after.push(await c.api(`/player/plain/?again=${i}`));
    check(after.every((r) => r.status === 200 && r.proxy !== p1), `4 calls answered 200 via ${after.map((r) => r.proxy).join(', ')}`);
    check(upstream.state.proxies[0].requests > p1Before, `${p1} was tried again and failed over`);

    section('every proxy dead: fallback to direct');
    upstream.setProxyMode(1, 'dead');
    upstream.setProxyMode(2, 'dead');
    // Until the last proxy is benched (it may be cooling down after a failed warmup) calls get 503 + Retry-After.
    let fallback = null;
    const transition = [];
    const giveUpAt = Date.now() + 30_000;
    for (let i = 0; !fallback && Date.now() < giveUpAt; i++) {
        const r = await c.api(`/player/plain/?fb=${i}`);
        if (r.proxy === 'fallback' && r.status === 200) fallback = r;
        else {
            transition.push(r.status);
            await sleep(500);
        }
    }
    check(Boolean(fallback), `answer via direct with X-Proxy: fallback (statuses while the last proxies were failing: ${transition.join(',') || 'none'})`);
    pool = await c.json('/health/proxies');
    const health = await c.json('/health');
    check(pool.fallbackToDirect && pool.available === 0, `/health/proxies: fallbackToDirect=${pool.fallbackToDirect}, ${pool.available} available`);
    check(health.status === 'degraded', `/health status while falling back: ${health.status}`);

    section('a proxy recovers');
    upstream.setProxyMode(1, 'ok');
    await c.post(`/health/proxies/${p2}/unbench`);
    const recovered = await c.api('/player/plain/?recovered=1');
    check(recovered.status === 200 && recovered.proxy === p2, `after unbenching ${p2}: 200 via ${recovered.proxy}`);

    section('reload proxies.txt without a restart');
    fs.writeFileSync(proxyFile, `http://user:pass@${p2}\n`);
    const reload = await c.post('/health/proxies/reload');
    check(reload.status === 200 && reload.body.total === 1 && reload.body.removed.length === 2, `reload -> ${reload.body.total} proxy, removed ${reload.body.removed?.join(', ')}`);
    proxy.kill();
}

async function mockPersistence({ upstream, launch, direct, ports, tmp }) {
    console.log('\n===== mock: cookies and clearance across restarts =====');
    const stateDir = path.join(tmp, 'persist');
    const env = { ...direct, STATE_DIR: stateDir, REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', COOKIE_SAVE_INTERVAL_MIN: '0.05' };
    const cookiesFile = path.join(stateDir, 'cookies.json');

    const challengesBefore = upstream.state.challengeServes;
    const first = launch('persist-1', ports.instances[3], env, { ipc: true });
    let c = client(first.url);
    if (!check(Boolean(await waitForReady(c)), 'first start warmed up')) return first.kill();
    let s = await c.json('/session/status');
    check(upstream.state.challengeServes > challengesBefore && s.challengeSolvedAtWarmup === true, 'first start: challenge shown and solved');
    check(s.cfClearancePresent && Boolean(s.cfClearanceExpiresAt) && Boolean(s.lastVerifiedAt) && s.sessionAgeSec >= 0 && !s.cookiesRestoredFromDisk,
        `/session/status: cf_clearance present, expires ${s.cfClearanceExpiresAt}, last verified ${s.lastVerifiedAt}, age ${s.sessionAgeSec}s`);
    await sleep(4000);
    check(/\(periodic save\)/.test(first.log()), 'periodic save ran (every 3s in this test, 10 min by default)');
    const code = await Promise.race([first.stop(), sleep(20_000).then(() => 'timeout')]);
    check(code === 0 && /\(shutdown\)/.test(first.log()), `graceful shutdown saved the cookies (exit ${code})`);
    const saved = JSON.parse(fs.readFileSync(cookiesFile, 'utf8'));
    check(saved.routes?.direct?.cookies.some((cookie) => cookie.name === 'cf_clearance'), 'cookies.json holds the cf_clearance');

    section('restart: the saved clearance skips the challenge');
    const challengesAfterFirst = upstream.state.challengeServes;
    const second = launch('persist-2', ports.instances[3], env);
    c = client(second.url);
    check(Boolean(await waitForReady(c)), 'second start warmed up');
    s = await c.json('/session/status');
    check(s.cookiesRestoredFromDisk && s.challengeSolvedAtWarmup === false && upstream.state.challengeServes === challengesAfterFirst,
        `restored from disk, no challenge page served (${upstream.state.challengeServes - challengesAfterFirst} new)`);
    second.kill(); // a crash this time: no shutdown save, the warmup save must be enough
    await sleep(500);
    const third = launch('persist-3', ports.instances[3], env);
    c = client(third.url);
    check(Boolean(await waitForReady(c)), 'third start (after a crash) warmed up');
    s = await c.json('/session/status');
    check(s.cookiesRestoredFromDisk && upstream.state.challengeServes === challengesAfterFirst, 'after a crash too: restored, no challenge');
    third.kill();
    await sleep(500);

    section('an expired clearance is not restored');
    const data = JSON.parse(fs.readFileSync(cookiesFile, 'utf8'));
    for (const cookie of data.routes.direct.cookies) if (cookie.name === 'cf_clearance') cookie.expires = Math.floor(Date.now() / 1000) - 60;
    fs.writeFileSync(cookiesFile, JSON.stringify(data));
    const fourth = launch('persist-4', ports.instances[3], env);
    c = client(fourth.url);
    check(Boolean(await waitForReady(c)), 'fourth start warmed up');
    check(/not restoring saved cookies - saved cf_clearance expired/.test(fourth.log()) && upstream.state.challengeServes > challengesAfterFirst,
        'expired cf_clearance skipped, challenge solved again');
    fourth.kill();
}

async function runMock() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-hulu1-test-'));
    const base = Number(process.env.MOCK_PORT_BASE) || 18300;
    const ports = { site: base, api: base + 1, proxies: [base + 11, base + 12, base + 13], instances: [base + 21, base + 22, base + 23, base + 24] };
    console.log(`Mock run: site :${ports.site}, API :${ports.api}, proxies :${ports.proxies.join(', :')}, proxy instances :${ports.instances.join(', :')}`);
    console.log(`Logs and state: ${tmp}`);
    const upstream = await startMockUpstream({ sitePort: ports.site, apiPort: ports.api, proxyPorts: ports.proxies });
    const started = [];
    const launch = (name, port, env, opts = {}) => {
        const proc = startProcess({ root: ROOT, port, env: { STATE_DIR: path.join(tmp, name), ...env }, logFile: path.join(tmp, `${name}.log`), ...opts });
        started.push(proc);
        return proc;
    };
    const direct = { WARMUP_URL: `http://127.0.0.1:${ports.site}/`, API_ORIGIN: `http://127.0.0.1:${ports.api}` };
    const ctx = { upstream, launch, direct, ports, tmp };
    try {
        for (const scenario of [mockBasicsAndPacing, mockBackoff, mockProxyPool, mockPersistence]) {
            try {
                await scenario(ctx);
            } catch (err) {
                check(false, `${scenario.name} aborted: ${err.stack || err.message}`);
            }
            upstream.setApiMode('ok');
            upstream.state.proxies.forEach((_, i) => upstream.setProxyMode(i, 'ok'));
        }
    } finally {
        for (const proc of started) proc.kill();
        await upstream.close();
        if (!failures) fs.rmSync(tmp, { recursive: true, force: true });
        else console.log(`\nLogs kept in ${tmp}`);
    }
}

// ---------------------------------------------------------------------------

try {
    if (MODE === 'mock') await runMock();
    else await runLive();
} catch (err) {
    check(false, `test run aborted: ${err.stack || err.message}`);
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
