import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig, ConfigError, ROOT } from '../config/env.js';

test('defaults match the documented values', () => {
    const c = loadConfig({});
    assert.equal(c.PORT, 8080);
    assert.equal(c.HOST, '127.0.0.1');
    assert.deepEqual(c.REQUEST_JITTER_MS, [500, 2000]);
    assert.equal(c.REQUEST_MIN_INTERVAL_MS, 800);
    assert.equal(c.UPSTREAM_MAX_CALLS, 25);
    assert.equal(c.UPSTREAM_WINDOW_MS, 5 * 60_000);
    assert.equal(c.PROXY_MODE, 'direct');
    assert.equal(c.PROXY_BENCH_MS, 10 * 60_000);
    assert.equal(c.PROXY_FAIL_THRESHOLD, 3);
    assert.deepEqual(c.BLOCK_BACKOFF_STEPS_MS, [60_000, 180_000]);
    assert.equal(c.SESSION_MAX_AGE_MS, 6 * 3_600_000);
    assert.equal(c.BLOCK_PAUSE_MS, 10 * 60_000);
    assert.equal(c.BLOCK_RESET_AFTER_OK, 5);
    assert.equal(c.BLOCK_WARN_PCT, 5);
    assert.equal(c.BLOCK_WARN_WINDOW_MS, 5 * 60_000);
    assert.equal(c.COOKIE_SAVE_INTERVAL_MS, 10 * 60_000);
    assert.equal(c.TARGET_ORIGIN, 'https://narobet.bet');
    assert.equal(c.TARGET_HOME_PATH, '/home');
    assert.equal(c.TARGET_HOME_URL, 'https://narobet.bet/home');
    assert.equal(c.TARGET_PARK_PATH, '/robots.txt');
    assert.equal(c.TARGET_PARK_URL, 'https://narobet.bet/robots.txt');
    assert.equal(c.TARGET_API_BASE, 'https://narobet.bet');
    assert.equal(c.CACHE_SPORTS_PREFIX, '');
    assert.equal(c.COOKIES_FILE, path.join(ROOT, '.proxy-state', 'cookies.json'));
    assert.equal(c.PROXY_FILE, path.join(ROOT, 'proxies.txt'));
});

test('jitter accepts min-max (hyphen, en dash, ..), a single max, and 0', () => {
    const jitter = (v) => loadConfig({ REQUEST_JITTER_MS: v }).REQUEST_JITTER_MS;
    assert.deepEqual(jitter('500-2000'), [500, 2000]);
    assert.deepEqual(jitter('500–2000'), [500, 2000]);
    assert.deepEqual(jitter(' 100 .. 300 '), [100, 300]);
    assert.deepEqual(jitter('250'), [0, 250]);
    assert.deepEqual(jitter('0'), [0, 0]);
});

test('invalid values are rejected with the setting name in the message', () => {
    const bad = [
        { REQUEST_JITTER_MS: '2000-500' }, { REQUEST_JITTER_MS: 'lots' }, { REQUEST_MIN_INTERVAL_MS: '-1' },
        { PROXY_MODE: 'sometimes' }, { PORT: '0' }, { PORT: '70000' }, { PORT: '80.5' },
        { BLOCK_BACKOFF_STEPS_MS: '5000,x' }, { PROXY_BENCH_MINUTES: '0' }, { PROXY_WARM_ON_START: 'maybe' },
        { UPSTREAM_MAX_CALLS: '2.5' }, { UPSTREAM_MAX_CALLS: '-1' }, { UPSTREAM_WINDOW_MIN: '0' },
        { TARGET_ORIGIN: 'ftp://x' }, { HOST: '0.0.0.0' },
    ];
    for (const env of bad) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name === 'HOST' ? 'PROXY_TOKEN' : name), JSON.stringify(env));
    }
});

test('an exposed HOST is allowed with a token', () => {
    assert.equal(loadConfig({ HOST: '0.0.0.0', PROXY_TOKEN: 't' }).HOST, '0.0.0.0');
});

test('TARGET_API_BASE keeps its path without the trailing slash; modes are case-insensitive', () => {
    const c = loadConfig({ TARGET_API_BASE: 'https://api.example.com/some/path/', PROXY_MODE: 'Round-Robin' });
    assert.equal(c.TARGET_API_BASE, 'https://api.example.com/some/path');
    assert.equal(c.PROXY_MODE, 'round-robin');
});

test('target settings: the API base follows TARGET_ORIGIN; the home URL joins origin and path', () => {
    const c = loadConfig({ TARGET_ORIGIN: 'http://127.0.0.1:9911/', TARGET_HOME_PATH: '/sports?lang=en' });
    assert.equal(c.TARGET_ORIGIN, 'http://127.0.0.1:9911');
    assert.equal(c.TARGET_HOME_URL, 'http://127.0.0.1:9911/sports?lang=en');
    assert.equal(c.TARGET_API_BASE, 'http://127.0.0.1:9911');
});

test('the park page follows TARGET_ORIGIN and can be switched off', () => {
    const c = loadConfig({ TARGET_ORIGIN: 'http://127.0.0.1:9911', TARGET_PARK_PATH: '/static/ping.txt' });
    assert.equal(c.TARGET_PARK_URL, 'http://127.0.0.1:9911/static/ping.txt');
    for (const off of ['off', 'OFF', 'none', '0']) {
        const o = loadConfig({ TARGET_PARK_PATH: off });
        assert.equal(o.TARGET_PARK_URL, null, off);
        assert.equal(o.TARGET_PARK_PATH, 'off', off);
    }
});

test('target settings that would point somewhere unintended are rejected', () => {
    const bad = [
        { TARGET_ORIGIN: 'https://narobet.bet/home' }, { TARGET_ORIGIN: 'https://narobet.bet/?x=1' }, { TARGET_ORIGIN: 'not a url' },
        { TARGET_HOME_PATH: 'home' }, { TARGET_HOME_PATH: '//evil.example/x' }, { TARGET_HOME_PATH: '/\\evil.example' },
        { TARGET_PARK_PATH: 'robots.txt' }, { TARGET_PARK_PATH: '//evil.example/robots.txt' },
        { TARGET_API_BASE: 'https://narobet.bet/api?x=1' }, { TARGET_API_BASE: 'ftp://narobet.bet' },
        { CACHE_SPORTS_PREFIX: 'api/sports' }, { CACHE_SPORTS_PREFIX: '/api/sports?locale=en' }, { CACHE_SPORTS_TTL_MS: '-1' },
    ];
    for (const env of bad) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name), JSON.stringify(env));
    }
});

test('the replaced WARMUP_URL / API_ORIGIN settings stop startup and name their replacement', () => {
    assert.throws(() => loadConfig({ WARMUP_URL: 'https://hulusport.com/' }), (err) => err instanceof ConfigError && /WARMUP_URL.*TARGET_ORIGIN/.test(err.message));
    assert.throws(() => loadConfig({ API_ORIGIN: 'https://api.hulusport.com' }), (err) => err instanceof ConfigError && /API_ORIGIN.*TARGET_API_BASE/.test(err.message));
});

test('the sports cache rule takes a path prefix and TTLs', () => {
    const c = loadConfig({ CACHE_SPORTS_PREFIX: '/api/sports/', CACHE_SPORTS_TTL_MS: '5000', CACHE_SPORTS_STALE_MS: '0' });
    assert.equal(c.CACHE_SPORTS_PREFIX, '/api/sports/');
    assert.equal(c.CACHE_SPORTS_TTL_MS, 5000);
    assert.equal(c.CACHE_SPORTS_STALE_MS, 0);
});

test('the old UPSTREAM_RPS setting produces a warning, not an error', () => {
    assert.equal(loadConfig({ UPSTREAM_RPS: '5' }).warnings.length, 1);
});

test('call budget: lists first, a few slots of their own; the reserve follows a lowered cap', () => {
    const c = loadConfig({});
    assert.equal(c.UPSTREAM_RESERVED_CALLS, 3);
    assert.deepEqual(c.UPSTREAM_PRIORITY_ENDPOINTS, ['/api/sports/fixtures?']);
    assert.equal(loadConfig({ UPSTREAM_MAX_CALLS: '10' }).UPSTREAM_RESERVED_CALLS, 2);
    assert.equal(loadConfig({ UPSTREAM_MAX_CALLS: '3' }).UPSTREAM_RESERVED_CALLS, 0);
    assert.equal(loadConfig({ UPSTREAM_MAX_CALLS: '0', UPSTREAM_RESERVED_CALLS: '9' }).UPSTREAM_RESERVED_CALLS, 9); // no cap: unused
    const custom = loadConfig({ UPSTREAM_RESERVED_CALLS: '0', UPSTREAM_PRIORITY_ENDPOINTS: ' /a? , /b/c ' });
    assert.equal(custom.UPSTREAM_RESERVED_CALLS, 0);
    assert.deepEqual(custom.UPSTREAM_PRIORITY_ENDPOINTS, ['/a?', '/b/c']);
    assert.deepEqual(loadConfig({ UPSTREAM_PRIORITY_ENDPOINTS: 'off' }).UPSTREAM_PRIORITY_ENDPOINTS, []);
    for (const env of [{ UPSTREAM_RESERVED_CALLS: '25' }, { UPSTREAM_RESERVED_CALLS: '-1' }, { UPSTREAM_PRIORITY_ENDPOINTS: 'api/x' }]) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name), JSON.stringify(env));
    }
});

test('request blocking: defaults, off, and never the session\'s own home or park page', () => {
    const c = loadConfig({});
    assert.ok(c.SESSION_BLOCK_URLS.includes('*.png*') && c.SESSION_BLOCK_URLS.includes('*/_next/image*'));
    assert.ok(c.WARMUP_BLOCK_URLS.includes('*_rsc=*') && c.WARMUP_BLOCK_URLS.includes('*/api/sports/*'));
    assert.equal(c.WARMUP_BLOCK_URLS.some((p) => /device|auth/.test(p)), false, 'the calls that set the session cookies go out');
    assert.deepEqual(loadConfig({ SESSION_BLOCK_URLS: 'off', WARMUP_BLOCK_URLS: 'none' }).SESSION_BLOCK_URLS, []);
    const parkedOnImage = loadConfig({ TARGET_PARK_PATH: '/pixel.png', WARMUP_BLOCK_URLS: '*/x/*,*/home*' });
    assert.equal(parkedOnImage.SESSION_BLOCK_URLS.includes('*.png*'), false);
    assert.deepEqual(parkedOnImage.WARMUP_BLOCK_URLS, ['*/x/*']);
    assert.equal(parkedOnImage.warnings.length, 2);
    for (const env of [{ SESSION_BLOCK_URLS: '*' }, { WARMUP_BLOCK_URLS: '*.png, ** ' }, { SESSION_BLOCK_URLS: '*a b*' }]) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name), JSON.stringify(env));
    }
});

test('CHROME_EXTRA_ARGS splits before each --, keeping values with spaces', () => {
    const c = loadConfig({ CHROME_EXTRA_ARGS: '--host-resolver-rules=MAP a.test 127.0.0.1,MAP b.test 127.0.0.1 --lang=en' });
    assert.deepEqual(c.CHROME_EXTRA_ARGS, ['--host-resolver-rules=MAP a.test 127.0.0.1,MAP b.test 127.0.0.1', '--lang=en']);
});

test('addresses: ADDRESSES means pool mode; without it PROXY_MODE decides, as before', () => {
    const plain = loadConfig({});
    assert.deepEqual(plain.ADDRESSES.map((a) => a.id), ['direct']);
    assert.equal(plain.ADDRESS_LAST_RESORT_DIRECT, false);
    assert.deepEqual([plain.ADDRESS_REST_MS, plain.ADDRESS_REST_MAX_MS, plain.ADDRESS_STANDBY, plain.ADDRESS_FRESH_TRIES],
        [25 * 60_000, 240 * 60_000, 1, 3]);
    const legacy = loadConfig({ PROXY_MODE: 'round-robin' });
    assert.deepEqual(legacy.ADDRESSES.map((a) => a.id), ['proxies']);
    assert.equal(legacy.ADDRESS_LAST_RESORT_DIRECT, true); // proxies.txt, then this server
    const listed = loadConfig({ ADDRESSES: 'direct, ipv4, proxies' });
    assert.equal(listed.PROXY_MODE, 'pool');
    assert.deepEqual(listed.ADDRESSES.map((a) => a.id), ['direct', 'ipv4', 'proxies']);
    assert.equal(listed.ADDRESS_LAST_RESORT_DIRECT, false);
    assert.equal(loadConfig({ ADDRESSES: 'direct,ipv6', PROXY_MODE: 'Random' }).PROXY_MODE, 'random');
    assert.equal(loadConfig({ ADDRESS_REST_MIN: '300' }).ADDRESS_REST_MAX_MS, 300 * 60_000); // the cap follows a longer rest
});

test('addresses: what stops startup', () => {
    for (const [env, why] of [
        [{ ADDRESSES: 'direct,nowhere' }, /ADDRESSES=direct,nowhere is invalid: "nowhere" is not an address/],
        [{ ADDRESSES: 'direct,ipv4', PROXY_MODE: 'direct' }, /PROXY_MODE=direct .*ADDRESSES would be ignored/],
        [{ ADDRESS_REST_MIN: '30', ADDRESS_REST_MAX_MIN: '10' }, /ADDRESS_REST_MAX_MIN=10 is invalid/],
        [{ ADDRESS_STANDBY: '-1' }, /ADDRESS_STANDBY/],
        [{ ADDRESS_FRESH_TRIES: '0' }, /ADDRESS_FRESH_TRIES/],
    ]) {
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && why.test(err.message), JSON.stringify(env));
    }
});
