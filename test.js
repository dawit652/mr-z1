// Checks the proxy end to end.
//
//   node test.js                against the proxy that is running now (the live target). PROXY=http://host:port
//                               overrides the address; PORT and PROXY_TOKEN are read from proxy.env like the proxy does.
//   node test.js /api/...       live: check these endpoints (default: the JSON calls under TARGET_API_BASE that the
//                               site made during warmup, from /api/observed)
//   node test.js --quick        live: skip the pacing checks (they make about 30 extra upstream calls)
//   node test.js --mock         (or TARGET_MODE=mock) no live network calls: starts a fake narobet.bet on 127.0.0.1:9911
//                               (MOCK_SITE_PORT), a cross-origin API and forward proxies, plus its own proxy.js instances on
//                               spare ports (from MOCK_PORT_BASE, 18300), and runs every check - including the ones that need
//                               control over upstream: proxy benching, the 403 backoff sequence, cookies across restarts.
//   node test.js --discover     runs scripts/discover.js against the live target and prints the candidate endpoints;
//                               never fails. Other options go to the script (--min-kb 5, --wait-ms 15000).
//                               With --mock: checks scripts/discover.js against the fake site instead.
import './load-env.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAGE_CALLS, POLLED_CALL, startMockUpstream } from './test/support/mock-upstream.js';
import { cleanEnv, startProcess } from './test/support/proxy-process.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ARGS = process.argv.slice(2);
const MODE = ARGS.includes('--mock') ? 'mock' : (process.env.TARGET_MODE || 'live').toLowerCase();
const DISCOVER = ARGS.includes('--discover');
const QUICK = ARGS.includes('--quick');
const CLIENT_TIMEOUT_MS = 60_000; // longer than the proxy's own 45s so we see its 504, not ours

// The fake site's API (test/support/mock-upstream.js) has narobet.bet's fixtures endpoint: scheduled matches,
// and results with status=FINISHED. Mock instances give it a cache rule (CACHE_SPORTS_PREFIX), as proxy.env does.
const MOCK_FIXTURES = '/api/sports/fixtures?status=SCHEDULED&limit=20&date=2026-12-10&sportSlug=football';
const MOCK_RESULTS = '/api/sports/fixtures?status=FINISHED&limit=20&date=2026-12-09&sportSlug=football';
const MOCK_CASES = [MOCK_FIXTURES, MOCK_RESULTS, '/api/sports/live'];
const MOCK_SPORTS_PREFIX = '/api/sports/fixtures';
const MOCK_CACHE_ENDPOINT = MOCK_FIXTURES;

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
        api: (endpoint, query = '', extraHeaders = {}) => request(`/api/fetch?endpoint=${encodeURIComponent(endpoint)}${query}`, { extraHeaders }),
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

/**
 * The ?endpoint= values of the GET JSON calls under TARGET_API_BASE that the site made while loading (/api/observed),
 * including its data calls that the warmup kept from going out (blocked: true).
 */
async function observedEndpoints(c) {
    const observed = await c.json('/api/observed');
    return [...new Set((observed.calls ?? [])
        .filter((call) => call.endpoint && call.method === 'GET' && (call.blocked || (call.status === 200 && /json/.test(call.contentType))))
        .map((call) => call.endpoint))];
}

/** Whether a cache rule (GET /health -> cache.rules) covers `endpoint`: its path starts with the rule's prefix. */
const hasCacheRule = (health, endpoint) => (health.cache?.rules ?? []).some((r) => endpoint.split('?')[0].startsWith(r.prefix));

/**
 * Runs scripts/discover.js. With `env`: those settings instead of this shell's and proxy.env, and stdout
 * (its --json result) captured; without: everything passes through to this console.
 */
function runDiscover(args, env = null) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'discover.js'), ...args], {
            cwd: ROOT,
            env: env ? cleanEnv(env) : process.env,
            stdio: ['ignore', env ? 'pipe' : 'inherit', 'inherit'],
        });
        let out = '';
        child.stdout?.on('data', (chunk) => { out += chunk; });
        child.on('error', (err) => resolve({ code: null, out, error: err.message }));
        child.on('close', (code) => resolve({ code, out }));
    });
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

async function checkCache(c, endpoint) {
    section(`cache (${endpoint})`);
    await c.api(endpoint); // make sure it is stored
    const repeat = await c.api(endpoint);
    check(repeat.status === 200 && repeat.cache === 'HIT', `repeat request -> ${repeat.cache}, age ${repeat.age}s, ${repeat.ms}ms (expected HIT)`);
    const fresh = await c.api(endpoint, '&fresh=1');
    check(fresh.status === 200 && fresh.cache === 'MISS', `&fresh=1 -> ${fresh.cache}, ${fresh.ms}ms (expected MISS)`);
    const burst = await Promise.all(Array.from({ length: 5 }, () => c.api(endpoint, '&fresh=1')));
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
    const offTarget = await c.get(`/fetch?url=${encodeURIComponent('https://example.com/')}`);
    check(offTarget.status === 400, `legacy /fetch of a URL not on TARGET_ORIGIN -> ${offTarget.status} (expected 400)`);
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
    if (!health.session || !health.target) {
        console.error(`❌ ${base}/health didn't return the expected JSON - is an older proxy.js still running on that port?`);
        process.exit(1);
    }
    console.log(`Target: sessions load ${health.target.homeUrl}, /api/fetch calls ${health.target.apiBase} + endpoint`);
    console.log(`Health: status=${health.status}, cookies=${health.session.cookiesLoaded}, cf_clearance=${health.session.cfClearance}, `
        + `circuit=${health.upstream?.circuit ?? '-'}, backoff=${health.upstream?.backoff?.state ?? '-'}, proxies=${health.proxies?.mode ?? '-'}, `
        + `warmupError=${health.session.warmupError ?? 'none'}`);

    const observed = await observedEndpoints(c);
    const cliCases = ARGS.filter((a) => a.startsWith('/'));
    const cases = cliCases.length ? cliCases : observed.slice(0, 3);
    if (!cliCases.length && cases.length) {
        console.log(`No endpoints given: checking ${cases.length} of the ${observed.length} JSON calls under ${health.target.apiBase} the site made during warmup`);
    }
    if (cases.length) {
        const before = failures;
        await checkEndpoints(c, cases);
        if (failures > before) await printObserved(c);
        const cached = cases.find((endpoint) => hasCacheRule(health, endpoint));
        if (cached) await checkCache(c, cached);
        else skip('cache check skipped: no cache rule covers these endpoints - set CACHE_SPORTS_PREFIX (deploy/README.md, "Changing target")');
    } else {
        check(false, `no endpoint to check: none given, and the site made no JSON calls under ${health.target.apiBase} during warmup - `
            + 'run node test.js --discover, then node test.js /api/<endpoint>');
        await printObserved(c);
    }
    await checkErrors(c);
    await checkLegacy(c, process.env.LEGACY_URL || health.target.homeUrl);
    await checkOperationalEndpoints(c);

    const cap = health.upstream?.budget?.maxCalls;
    if (QUICK) {
        skip('pacing checks skipped (--quick)');
    } else if (!cases.length) {
        skip('pacing checks skipped: no endpoint to call');
    } else if (cap && cap < 40) {
        skip(`pacing checks skipped: they make about 30 upstream calls, more than UPSTREAM_MAX_CALLS=${cap} allows `
            + '(and they would use up the budget the real callers need)');
    } else {
        await checkJitter(c, cases[0], 10);
        if (observed.length >= 5) await checkTokenBucket(c, observed.slice(0, 20));
        else skip(`token bucket check skipped: only ${observed.length} distinct API calls observed (need 5)`);
    }
    skip('not run against the live site (they need control over upstream): proxy benching and fallback, '
        + 'the 403/429 backoff sequence, cookies across a restart - run: node test.js --mock');
}

// ---------------------------------------------------------------------------
// Discover: candidate endpoints on the live target (prints, never fails)
// ---------------------------------------------------------------------------

async function runDiscoverLive() {
    console.log('Running scripts/discover.js against the live target (one page load, like a session warmup)...\n');
    const run = await runDiscover(ARGS.filter((a) => !['--discover', '--mock', '--quick'].includes(a)));
    if (run.code !== 0) console.log(`\nℹ scripts/discover.js stopped early (${run.error ?? `exit ${run.code}`}) - see its messages above`);
}

// ---------------------------------------------------------------------------
// Mock: a fake narobet.bet, own proxy instances - no live network calls
// ---------------------------------------------------------------------------

async function mockBasicsAndPacing({ upstream, launch, direct, ports, homeUrl }) {
    console.log('\n===== mock: basics, operational endpoints, pacing =====');
    // A cap far above what the checks use, so the budget counts what the warmup cost.
    const proxy = launch('pacing', ports.instances[0], { ...direct, REQUEST_JITTER_MS: '100-600', REQUEST_MIN_INTERVAL_MS: '300', UPSTREAM_MAX_CALLS: '1000' });
    const c = client(proxy.url);
    const health = await waitForReady(c);
    if (!check(Boolean(health), 'proxy warmed up against the fake narobet.bet')) return proxy.kill();
    check(health.target?.homeUrl === homeUrl && health.target?.apiBase === direct.TARGET_ORIGIN,
        `/health target: sessions load ${health.target?.homeUrl}, API base ${health.target?.apiBase}`);

    section('a warmup asks the site only for what a session needs (SESSION_BLOCK_URLS, WARMUP_BLOCK_URLS)');
    const pageHits = PAGE_CALLS.map((e) => upstream.hits(e));
    const blockedCalls = ((await c.json('/api/observed')).calls ?? []).filter((call) => call.blocked).map((call) => call.endpoint);
    check(pageHits.every((n) => n === 0) && PAGE_CALLS.every((e) => blockedCalls.includes(e)),
        `the page's own data calls were blocked in Chrome (site hits: ${pageHits.join(', ')}); /api/observed still lists them as blocked (${blockedCalls.join(', ')})`);
    const ready = /\[session\] #\d+ ready \(.*?(\d+) requests to the site, (\d+) of them API calls, (\d+) blocked/.exec(proxy.log());
    const warmHealth = await c.json('/health');
    const charged = warmHealth.upstream?.budget?.charged;
    check(Boolean(ready) && Number(ready[2]) === 0 && Number(ready[3]) >= PAGE_CALLS.length && charged === 0
        && warmHealth.session?.warmupCost?.blocked === Number(ready[3]),
        `the warmup says what it cost: ${ready ? ready.slice(1).join(' / ') : 'no ready line'} (sent / API / blocked); `
        + `its pages and the challenge are no API calls: ${charged} charged to the call budget`);
    await checkEndpoints(c, MOCK_CASES);
    const served = await c.api(PAGE_CALLS[1]);
    check(served.status === 200, `after the warmup the session serves what the page was kept from asking: ${PAGE_CALLS[1]} -> ${served.status}`);

    section('the warm session page is parked: the site\'s own polling stops');
    const parked = await c.json('/health');
    check(parked.session?.parked === true && parked.target?.parkUrl === `${direct.TARGET_ORIGIN}/robots.txt`
        && /ready \(.*parked on \/robots\.txt\)/.test(proxy.log()), `/health: session parked on ${parked.target?.parkUrl}`);
    const polledBefore = upstream.hits(POLLED_CALL);
    await sleep(3000);
    const polledAfter = upstream.hits(POLLED_CALL);
    check(polledAfter === polledBefore, `${POLLED_CALL}, which /home polls every second: ${polledAfter - polledBefore} calls in 3s while parked (expected 0)`);
    const results = await c.api(MOCK_RESULTS);
    const finished = results.body?.fixtures ?? [];
    check(results.status === 200 && finished.length === 20 && finished.every((f) => f.status === 'FINISHED' && Number.isInteger(f.homeScore) && Number.isInteger(f.awayScore)),
        `match results (status=FINISHED) come through as the API sent them: ${finished.length} fixtures with scores`);
    await checkCache(c, MOCK_CACHE_ENDPOINT);
    const otherQuery = MOCK_CACHE_ENDPOINT.replace('status=SCHEDULED', 'status=FINISHED');
    const first = await c.api(otherQuery);
    const again = await c.api(otherQuery);
    check(first.cache === 'MISS' && again.cache === 'HIT',
        `another query string (${otherQuery}) -> ${first.cache}, then ${again.cache}: the rule matches the path prefix, each query is cached on its own`);
    await checkErrors(c);
    await checkLegacy(c, homeUrl);
    await checkOperationalEndpoints(c);
    const cookie = await c.api('/api/plain/?cookie=1');
    check(cookie.status === 200 && upstream.withClearance('/api/plain/?cookie=1') === 1,
        "same-origin API calls carry the session's cookies (cf_clearance), like the site's own");
    await checkJitter(c, '/api/plain/?jitter=1', 10);
    await checkTokenBucket(c, Array.from({ length: 20 }, (_, i) => `/api/plain/?n=${i}`));
    const hits = Array.from({ length: 20 }, (_, i) => upstream.hits(`/api/plain/?n=${i}`));
    check(hits.every((n) => n === 1), 'each of the 20 calls reached the mock API exactly once');
    proxy.kill();
}

async function mockCrossOriginApi({ upstream, launch, direct, ports }) {
    console.log('\n===== mock: API on another origin, TARGET_API_BASE with a path =====');
    const apiBase = `http://127.0.0.1:${ports.api}/api`;
    const proxy = launch('cross-origin', ports.instances[4], {
        ...direct, TARGET_API_BASE: apiBase, CACHE_SPORTS_PREFIX: '/sports/fixtures', REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0',
        TARGET_PARK_PATH: '/favicon.ico', // not a plain file of the mock site (404): sessions must stay on /home
        UPSTREAM_MAX_CALLS: '4', UPSTREAM_RESERVED_CALLS: '1', UPSTREAM_WINDOW_MIN: '2', CACHE_SPORTS_TTL_MS: '2000', // a call budget small enough to use up here
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (site and API on different origins)')) return proxy.kill();
    const health = await c.json('/health');
    check(health.session?.parked === false && /session pages stay on .*\/home: .*\/favicon\.ico answered HTTP 404/.test(proxy.log()),
        'TARGET_PARK_PATH that is no plain file (404): parking turns off with a WARN, the session stays on /home');
    const endpoint = '/sports/fixtures?status=FINISHED&limit=5&date=2026-12-09&sportSlug=football';
    const before = upstream.state.apiPortRequests;
    const r = await c.api(endpoint);
    check(r.status === 200 && r.body?.fixtures?.length === 5 && upstream.hits(`/api${endpoint}`) === 1
        && upstream.state.apiPortRequests === before + 1, `?endpoint=${endpoint} -> ${r.status}, answered by ${apiBase}/sports/fixtures`);
    check(proxy.log().includes(`[api] /api${endpoint} -> 200 (MISS, credentials: omit)`), 'the cross-origin call went without cookies (credentials: omit)');
    const again = await c.api(endpoint);
    check(again.status === 200 && again.cache === 'HIT', `CACHE_SPORTS_PREFIX=/sports/fixtures is matched below TARGET_API_BASE -> ${again.cache}`);
    const escape = await c.api('/../plain/');
    check(escape.status === 400, `?endpoint=/../plain/ (out of ${apiBase}) -> ${escape.status} (expected 400)`);

    section('call budget: at most 4 upstream calls in 2 min, the last one kept for priority calls (UPSTREAM_RESERVED_CALLS)');
    const second = await c.api('/plain/?budget=1');
    const third = await c.api('/plain/?budget=2');
    check(second.status === 200 && third.status === 200, `calls 2 and 3 -> ${second.status}, ${third.status}`);
    const over = await c.api('/plain/?budget=3');
    check(over.status === 503 && Number(over.retryAfter) > 0 && over.ms < 1000 && upstream.hits('/api/plain/?budget=3') === 0,
        `call 4 -> ${over.status} with Retry-After ${over.retryAfter}s in ${over.ms}ms, nothing sent upstream (${over.body?.error})`);
    const list = await c.api('/plain/?budget=list', '', { 'X-Proxy-Priority': 'high' });
    check(list.status === 200 && upstream.hits('/api/plain/?budget=list') === 1, `a priority call still gets the reserved slot -> ${list.status}`);
    const overList = await c.api('/plain/?budget=list2', '', { 'X-Proxy-Priority': 'high' });
    check(overList.status === 503 && overList.ms < 1000 && upstream.hits('/api/plain/?budget=list2') === 0,
        `the next priority call -> ${overList.status} in ${overList.ms}ms: the cap holds for everyone`);
    await sleep(2100); // the fixture list stored by the first call is past its TTL (2 s), inside its stale window (2 min)
    const stale = await c.api(endpoint);
    check(stale.status === 200 && stale.cache === 'STALE' && /call budget used up/.test(stale.staleReason ?? ''),
        `a recent cached copy stands in over the budget -> ${stale.status} X-Cache: ${stale.cache} ("${stale.staleReason}"), like Nahubet's lists`);
    const budgetHealth = await c.json('/health');
    const b = budgetHealth.upstream?.budget;
    check(b?.maxCalls === 4 && b.used === 4 && b.reservedForPriority === 1 && b.nextFreeInSec > 0 && budgetHealth.status === 'ready'
        && /\[budget\] 3 calls to the site in the last 2 min \(the last 1 of 4 kept for priority calls\)/.test(proxy.log()),
        `/health: budget ${b?.used}/${b?.maxCalls} (${b?.reservedForPriority} reserved), next free in ${b?.nextFreeInSec}s, status ${budgetHealth.status}; logged once`);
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
    note(`backoff steps scaled down for the test: ${steps.join('ms, ')}ms, pause 8s (defaults 1 min, 3 min, then a 10-min pause)`);

    const fixtures = await c.api(MOCK_CACHE_ENDPOINT, '&fresh=1');
    check(fixtures.status === 200, 'cached the fixture list before the blocks start');
    await sleep(800); // its (scaled) TTL is over: only a stale copy is left

    section('upstream answers 403 to everything');
    upstream.setApiMode('block403');
    const statuses = [];
    let afterFirst = null;
    for (let i = 1; i <= 4; i++) {
        statuses.push((await c.api(`/api/plain/?block=${i}`)).status);
        if (i === 1) afterFirst = await c.json('/health');
    }
    const t = [1, 2, 3, 4].map((i) => upstream.times(`/api/plain/?block=${i}`)[0]);
    const gaps = t.slice(1).map((time, i) => time - t[i]);
    check(statuses.every((s) => s === 502) && t.every(Boolean), `4 calls, each reached upstream and got 403 (client saw ${statuses.join(', ')})`);
    for (let i = 0; i < 3; i++) {
        check(gaps[i] >= steps[i] - 5 && gaps[i] < steps[i] + 2000, `403 #${i + 1} -> next upstream call ${gaps[i]}ms later (expected ~${steps[i]}ms)`);
    }
    check(afterFirst?.status === 'ready' && afterFirst.upstream?.backoff?.state === 'backoff',
        `/health right after one refusal: ${afterFirst?.status} (backoff ${afterFirst?.upstream?.backoff?.state}) - a short backoff is no outage`);
    check(/WARN \[backoff\] upstream answered 403 \(\/api\/plain\/: application\/json, "\{"error":"Forbidden"\}"\), 1 block\(s\) in a row/.test(proxy.log()),
        'the refusal is logged with what the site answered');
    const status = await c.json('/session/status');
    check(status.backoff.state === 'paused' && status.backoff.consecutiveBlocks === 4, `403 #4 -> ${status.backoff.state}, ${status.backoff.consecutiveBlocks} blocks in a row`);
    check(/CRITICAL \[backoff\].*pausing ALL upstream calls/.test(proxy.log()), 'CRITICAL log written');
    const pausedHealth = await c.json('/health');
    check(pausedHealth.status === 'degraded', `/health during the pause: ${pausedHealth.status} (expected degraded)`);

    section('during the pause');
    const before = upstream.hits('/api/plain/?paused=1');
    const uncached = await c.api('/api/plain/?paused=1');
    check(uncached.status === 503 && Number(uncached.retryAfter) > 0 && uncached.ms < 500 && upstream.hits('/api/plain/?paused=1') === before,
        `no cached copy -> ${uncached.status} with Retry-After ${uncached.retryAfter}s in ${uncached.ms}ms, nothing sent upstream`);
    const stale = await c.api(MOCK_CACHE_ENDPOINT);
    check(stale.status === 200 && stale.cache === 'STALE' && Boolean(stale.staleReason),
        `cached endpoint -> ${stale.status} X-Cache: ${stale.cache} (age ${stale.age}s, reason "${stale.staleReason}")`);
    const fresh = await c.api(MOCK_CACHE_ENDPOINT, '&fresh=1');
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
    for (let i = 1; i <= 4; i++) await c.api(`/api/plain/?ok=${i}`);
    const afterFour = (await c.json('/session/status')).backoff.consecutiveBlocks;
    await c.api('/api/plain/?ok=5');
    const afterFive = (await c.json('/session/status')).backoff.consecutiveBlocks;
    check(afterFour === 4 && afterFive === 0, `block count after 4 successes: ${afterFour}, after 5: ${afterFive} (expected 4, then 0)`);

    section('a session refresh while the site refuses its pages: the working session keeps serving');
    const healthBefore = await c.json('/health');
    upstream.setPageMode('block403');
    const refresh = await c.post('/session/refresh');
    upstream.setPageMode('ok');
    const healthAfter = await c.json('/health');
    const error = refresh.body?.results?.[0]?.error ?? '';
    check(refresh.status === 502 && /warmup page answered HTTP 403/.test(error), `manual refresh -> ${refresh.status} (${error})`);
    check(healthAfter.session?.warm === true && healthAfter.session.id === healthBefore.session?.id,
        `session #${healthAfter.session?.id} still in use (was #${healthBefore.session?.id})`);
    check(/upstream answered 403 \(warmup \/home: "Access denied"\)/.test(proxy.log()), 'the refused warmup counts as a refusal, logged with the page title');
    const served = await c.api('/api/plain/?afterRefusedWarmup=1');
    check(served.status === 200, `the next API call is answered (${served.status}) once the short backoff is over`);
    proxy.kill();
}

async function mockProxyPool({ upstream, launch, ports, tmp }) {
    console.log('\n===== mock: proxy pool (round-robin), benching, fallback to direct =====');
    const [p1, p2, p3] = ports.proxies.map((port) => `127.0.0.1:${port}`);
    const proxyFile = path.join(tmp, 'proxies.txt');
    fs.writeFileSync(proxyFile, ['# test proxies', ...ports.proxies.map((port) => `http://user:pass@127.0.0.1:${port}`)].join('\n'));
    upstream.setProxyMode(0, 'dead');
    const proxy = launch('pool', ports.instances[2], {
        // A name, because Chrome never sends 127.0.0.1 through a proxy; mapped so "direct" reaches the fake site too.
        TARGET_ORIGIN: `http://narobet.test:${ports.site}`, TARGET_HOME_PATH: '/home', CACHE_SPORTS_PREFIX: MOCK_SPORTS_PREFIX,
        CHROME_EXTRA_ARGS: '--host-resolver-rules=MAP narobet.test 127.0.0.1',
        PROXY_MODE: 'round-robin', PROXY_FILE: proxyFile, PROXY_FAIL_THRESHOLD: '2', PROXY_BENCH_MINUTES: '0.5',
        REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', WATCHDOG_INTERVAL_MS: '1000',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (first proxy is dead)')) return proxy.kill();

    section(`${p1} is dead, ${p2} and ${p3} work`);
    const vias = [];
    const codes = [];
    for (let i = 0; i < 9; i++) {
        const r = await c.api(`/api/plain/?rr=${i}`);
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
    for (let i = 0; i < 4; i++) after.push(await c.api(`/api/plain/?again=${i}`));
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
        const r = await c.api(`/api/plain/?fb=${i}`);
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
    const recovered = await c.api('/api/plain/?recovered=1');
    check(recovered.status === 200 && recovered.proxy === p2, `after unbenching ${p2}: 200 via ${recovered.proxy}`);

    section('reload proxies.txt without a restart');
    fs.writeFileSync(proxyFile, `http://user:pass@${p2}\n`);
    const reload = await c.post('/health/proxies/reload');
    check(reload.status === 200 && reload.body.total === 1 && reload.body.removed.length === 2, `reload -> ${reload.body.total} proxy, removed ${reload.body.removed?.join(', ')}`);
    proxy.kill();
}

/** Polls `probe` (async, truthy when done) every 250ms for up to `maxMs`; resolves with its last value. */
async function until(probe, maxMs) {
    const giveUpAt = Date.now() + maxMs;
    for (;;) {
        const value = await probe();
        if (value || Date.now() > giveUpAt) return value;
        await sleep(250);
    }
}

async function mockAddressRotation({ upstream, launch, ports }) {
    console.log('\n===== mock: automatic change of address (ADDRESSES: this server, a local address, a prefix) =====');
    const restMs = 20_000;
    const prefix = '127.0.2.0/24';
    const proxy = launch('addresses', ports.instances[5], {
        // A name, because Chrome never sends 127.0.0.1 through a proxy (the relay is one); the relay applies the MAP rule too.
        TARGET_ORIGIN: `http://narobet.test:${ports.site}`, TARGET_HOME_PATH: '/home', CACHE_SPORTS_PREFIX: MOCK_SPORTS_PREFIX,
        CHROME_EXTRA_ARGS: '--host-resolver-rules=MAP narobet.test 127.0.0.1',
        ADDRESSES: `direct,127.0.0.2,${prefix}`, ADDRESS_REST_MIN: String(restMs / 60_000), ADDRESS_FRESH_TRIES: '2',
        REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', WATCHDOG_INTERVAL_MS: '1000', CACHE_TTL_SCALE: '0.001', PAUSE_STALE_MAX_MIN: '60',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up')) return proxy.kill();
    note(`a refused address rests ${restMs / 1000}s here (ADDRESS_REST_MIN, 25 min by default)`);
    const standbyWarm = await until(async () => (await c.json('/health')).addresses?.standby?.[0]?.warm, 30_000);
    const h0 = await c.json('/health');
    check(h0.addresses?.inUse === 'direct' && h0.addresses.standby?.[0]?.address === '127.0.0.2' && standbyWarm && h0.addresses.rotating,
        `in use: ${h0.addresses?.inUse}; standby ${h0.addresses?.standby?.[0]?.address} warm: ${standbyWarm}`);
    const first = await c.api('/api/plain/?addr=1');
    check(first.status === 200 && first.proxy === 'direct' && upstream.state.lastFrom === '127.0.0.1',
        `a call goes from this server: ${first.status} via ${first.proxy}, the site saw ${upstream.state.lastFrom}`);

    section("the site bans this server's address: the next address takes over within the same call");
    upstream.ban('127.0.0.1');
    const moved = await c.api('/api/plain/?addr=2');
    check(moved.status === 200 && moved.proxy === '127.0.0.2' && upstream.state.lastFrom === '127.0.0.2' && upstream.refused('127.0.0.1') >= 1,
        `refused from 127.0.0.1, answered from ${upstream.state.lastFrom}: ${moved.status} via ${moved.proxy} in ${moved.ms}ms`);
    const h1 = await c.json('/health');
    check(h1.status === 'ready' && h1.addresses.inUse === '127.0.0.2' && h1.addresses.resting === 1 && h1.addresses.lastChange?.from === 'direct',
        `/health: ${h1.status}, in use ${h1.addresses.inUse}, ${h1.addresses.resting} resting - one refused address is no outage`);
    check(/WARN \[addresses\] direct refused \(403, \/api\/plain\/: text\/html, "403 Forbidden"\) - it rests 20s; calls move to 127\.0\.0\.2/.test(proxy.log())
        && /\[addresses\] \/api\/plain\/: refused via direct - sent again via 127\.0\.0\.2: HTTP 200/.test(proxy.log()),
    'the change is logged with what the site answered');
    const list = await c.json('/health/addresses');
    const byId = (id) => list.addresses.find((a) => a.id === id);
    check(byId('direct')?.status === 'resting' && byId('direct').restingForSec > 0 && byId('direct').lastRefusal?.status === 403
        && byId('127.0.0.2')?.status === 'healthy' && byId('127.0.0.2').session?.warm && list.relay?.logins >= 2,
    `/health/addresses: direct ${byId('direct')?.status} for ${byId('direct')?.restingForSec}s, 127.0.0.2 ${byId('127.0.0.2')?.status} and warm`);
    const cached = await c.api(MOCK_CACHE_ENDPOINT, '&fresh=1');
    check(cached.status === 200 && cached.proxy === '127.0.0.2', `the fixture list read from the new address (${cached.status})`);

    section(`a prefix (${prefix}): a fresh random address after each refusal; when every address is refused, cached data stands in`);
    upstream.ban('127.0.0.2', '127.0.2.');
    const refused = await c.api('/api/plain/?addr=3');
    check([502, 503].includes(refused.status), `every address refused within the call -> ${refused.status} (${refused.body?.error ?? ''})`);
    const fresh = await until(async () => (await c.json('/health/addresses')).addresses.find((a) => a.id === prefix)?.status === 'resting', 20_000);
    const prefixInfo = (await c.json('/health/addresses')).addresses.find((a) => a.id === prefix);
    const prefixRefusals = Object.keys(upstream.state.refused).filter((a) => a.startsWith('127.0.2.'));
    check(fresh && prefixInfo?.freshAddresses >= 2 && prefixRefusals.length >= 2,
        `${prefix} rests after ${prefixInfo?.freshAddresses} fresh addresses were refused (${prefixRefusals.join(', ')})`);
    const allResting = await c.json('/health');
    check(allResting.status === 'degraded' && allResting.addresses.available === 0, `/health while every address rests: ${allResting.status}`);
    const before = upstream.hits('/api/plain/?addr=4');
    const none = await c.api('/api/plain/?addr=4');
    check(none.status === 503 && Number(none.retryAfter) > 0 && none.ms < 1000 && upstream.hits('/api/plain/?addr=4') === before,
        `nothing cached -> ${none.status} with Retry-After ${none.retryAfter}s in ${none.ms}ms, nothing sent`);
    const stale = await c.api(MOCK_CACHE_ENDPOINT);
    check(stale.status === 200 && stale.cache === 'STALE' && /every address was refused/.test(stale.staleReason ?? ''),
        `cached list -> ${stale.cache} ("${stale.staleReason}")`);
    check(/CRITICAL \[addresses\] every address is resting after refusals/.test(proxy.log()), 'CRITICAL log written');

    section('the bans end: after its rest the preferred address carries the calls again');
    upstream.unban();
    const back = await until(async () => (await c.json('/health')).addresses?.available === 3, restMs * 3);
    const again = await c.api('/api/plain/?addr=5');
    check(back && again.status === 200 && again.proxy === 'direct' && upstream.state.lastFrom === '127.0.0.1',
        `every address back; a call -> ${again.status} via ${again.proxy}`);
    check((await c.json('/health')).status === 'ready', '/health ready again');

    section('operator: POST /health/addresses/rotate moves calls off the address in use');
    const denied = await c.post('/health/addresses/rotate', { admin: false });
    check(denied.status === 403, `without X-Proxy-Admin -> ${denied.status}`);
    const rotated = await c.post('/health/addresses/rotate');
    const afterRotate = await c.api('/api/plain/?addr=6');
    check(rotated.status === 200 && rotated.body.rotated === 'direct' && afterRotate.status === 200 && afterRotate.proxy === '127.0.0.2',
        `rotate -> ${rotated.status} (${rotated.body.rotated} rests ${rotated.body.restSec}s); next call via ${afterRotate.proxy}`);
    const unbenched = await c.post(`/health/addresses/unbench?id=direct`);
    const home = await c.api('/api/plain/?addr=7');
    check(unbenched.status === 200 && home.proxy === 'direct', `unbench?id=direct -> ${unbenched.status}; next call via ${home.proxy}`);
    proxy.kill();
}

async function mockRotatingGateway({ upstream, launch, ports, tmp }) {
    console.log('\n===== mock: a rotating proxy gateway (proxies.txt line with {session}) =====');
    const gateway = `127.0.0.1:${ports.gateway}`;
    const proxyFile = path.join(tmp, 'gateway-proxies.txt');
    fs.writeFileSync(proxyFile, `# a provider's sticky sessions\nhttp://user-{session}:pass@${gateway}\n`);
    const proxy = launch('gateway', ports.instances[6], {
        TARGET_ORIGIN: `http://narobet.test:${ports.site}`, TARGET_HOME_PATH: '/home', CACHE_SPORTS_PREFIX: MOCK_SPORTS_PREFIX,
        CHROME_EXTRA_ARGS: '--host-resolver-rules=MAP narobet.test 127.0.0.1',
        ADDRESSES: 'proxies', PROXY_FILE: proxyFile, ADDRESS_REST_MIN: String(6_000 / 60_000), ADDRESS_FRESH_TRIES: '3',
        REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', WATCHDOG_INTERVAL_MS: '1000',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up through the gateway')) return proxy.kill();
    const one = await c.api('/api/plain/?gw=1');
    const firstExit = upstream.state.lastFrom;
    check(one.status === 200 && one.proxy?.startsWith(`${gateway}#`) && firstExit?.startsWith('127.0.1.'),
        `${one.status} via ${one.proxy}, the site saw ${firstExit}`);
    upstream.ban(firstExit);
    const two = await c.api('/api/plain/?gw=2');
    check(two.status === 200 && two.proxy !== one.proxy && upstream.state.lastFrom !== firstExit && upstream.state.lastFrom?.startsWith('127.0.1.'),
        `that exit banned: a fresh session answers -> ${two.status} via ${two.proxy} from ${upstream.state.lastFrom}`);
    check(new RegExp(`\\[addresses\\] ${one.proxy.replace(/[.#]/g, '\\$&')} refused .* - a fresh address of ${gateway.replace(/\./g, '\\.')} takes over`).test(proxy.log()),
        'logged: a fresh address takes over');
    const saved = fs.existsSync(path.join(proxy.stateDir ?? '', 'cookies.json')) ? JSON.parse(fs.readFileSync(path.join(proxy.stateDir, 'cookies.json'), 'utf8')) : { routes: {} };
    check(!Object.keys(saved.routes ?? {}).some((key) => key.includes('#')), 'cookies of gateway sessions are never saved');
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
    await sleep(500);

    section('cookies saved for another site are not restored (TARGET_ORIGIN changed)');
    const foreign = JSON.parse(fs.readFileSync(cookiesFile, 'utf8'));
    for (const cookie of foreign.routes.direct.cookies) {
        cookie.domain = '.old-target.example';
        if (cookie.name === 'cf_clearance') cookie.expires = Math.floor(Date.now() / 1000) + 3600;
    }
    fs.writeFileSync(cookiesFile, JSON.stringify(foreign));
    const challengesBeforeFifth = upstream.state.challengeServes;
    const fifth = launch('persist-5', ports.instances[3], env);
    c = client(fifth.url);
    check(Boolean(await waitForReady(c)), 'fifth start warmed up');
    s = await c.json('/session/status');
    check(/not restoring the saved clearance of old-target\.example/.test(fifth.log()) && !s.cookiesRestoredFromDisk
        && upstream.state.challengeServes > challengesBeforeFifth, "the old site's clearance is skipped, the new target's challenge solved");
    fifth.kill();
}

async function mockDiscovery({ ports, tmp }) {
    console.log('\n===== mock: scripts/discover.js against the fake site =====');
    const run = await runDiscover(['--json', '--wait-ms', '1500'], {
        TARGET_ORIGIN: `http://127.0.0.1:${ports.site}`, TARGET_HOME_PATH: '/home',
        STATE_DIR: path.join(tmp, 'discover'), PROXY_ENV_FILE: path.join(tmp, 'no-such.env'),
    });
    let result = null;
    try { result = JSON.parse(run.out); } catch { /* checked next */ }
    if (!check(run.code === 0 && Boolean(result), `discover.js finished (exit ${run.code}) and printed its result as JSON`)) return;
    const listed = (p) => result.candidates.find((x) => x.path === p);
    const [fixturesCall, liveCall] = PAGE_CALLS;
    const big = listed(fixturesCall);
    check(Boolean(big) && big.method === 'GET' && big.bytes > 20 * 1024 && big.endpoint === fixturesCall
        && /^object \{ fixtures: array\(250\), pagination: object\(4\) \}$/.test(big.shape),
    `the large JSON endpoint is listed: ${big ? `${big.method} ${big.path}, ${(big.bytes / 1024).toFixed(1)} KB, ${big.shape}` : 'missing'}`);
    check(!listed(liveCall), `the small ${liveCall} answer (under 20 KB) is left out`);
    check(result.page?.challenge === true, 'the challenge was waited out before listening');
}

async function runMock() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-z1-test-'));
    const base = Number(process.env.MOCK_PORT_BASE) || 18300;
    const ports = {
        site: Number(process.env.MOCK_SITE_PORT) || 9911, api: base + 1, proxies: [base + 11, base + 12, base + 13], gateway: base + 14,
        instances: [base + 21, base + 22, base + 23, base + 24, base + 25, base + 26, base + 27],
    };
    console.log(`Mock run: fake narobet.bet on 127.0.0.1:${ports.site}, cross-origin API :${ports.api}, proxies :${ports.proxies.join(', :')}, `
        + `gateway :${ports.gateway}, proxy instances :${ports.instances.join(', :')}`);
    console.log(`Logs and state: ${tmp}`);
    let upstream;
    try {
        upstream = await startMockUpstream({ sitePort: ports.site, apiPort: ports.api, proxyPorts: ports.proxies, gatewayPort: ports.gateway });
    } catch (err) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw new Error(`${err.message} - choose other ports with MOCK_SITE_PORT / MOCK_PORT_BASE`);
    }
    const started = [];
    const launch = (name, port, env, opts = {}) => {
        // The checks make far more upstream calls than the default call budget allows: off unless a scenario sets it.
        const stateDir = path.join(tmp, name);
        const proc = startProcess({ root: ROOT, port, env: { STATE_DIR: stateDir, UPSTREAM_MAX_CALLS: '0', ...env }, logFile: path.join(tmp, `${name}.log`), ...opts });
        started.push(proc);
        return Object.assign(proc, { stateDir: env.STATE_DIR ?? stateDir });
    };
    const siteOrigin = `http://127.0.0.1:${ports.site}`;
    const direct = { TARGET_ORIGIN: siteOrigin, TARGET_HOME_PATH: '/home', CACHE_SPORTS_PREFIX: MOCK_SPORTS_PREFIX };
    const ctx = { upstream, launch, direct, ports, tmp, homeUrl: `${siteOrigin}/home` };
    const scenarios = DISCOVER ? [mockDiscovery]
        : [mockBasicsAndPacing, mockCrossOriginApi, mockBackoff, mockProxyPool, mockAddressRotation, mockRotatingGateway, mockPersistence, mockDiscovery];
    // MOCK_ONLY=mockAddressRotation,mockBackoff runs just those scenarios (while working on one).
    const only = (process.env.MOCK_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (only.length) scenarios.splice(0, scenarios.length, ...scenarios.filter((s) => only.includes(s.name)));
    try {
        for (const scenario of scenarios) {
            try {
                await scenario(ctx);
            } catch (err) {
                check(false, `${scenario.name} aborted: ${err.stack || err.message}`);
            }
            upstream.setApiMode('ok');
            upstream.setPageMode('ok');
            upstream.unban();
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
    if (DISCOVER && MODE !== 'mock') await runDiscoverLive();
    else if (MODE === 'mock') await runMock();
    else await runLive();
} catch (err) {
    check(false, `test run aborted: ${err.stack || err.message}`);
}
if (DISCOVER && MODE !== 'mock') process.exit(0); // discovery against the live target only reports
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
