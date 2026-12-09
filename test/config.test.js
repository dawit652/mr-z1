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
    assert.equal(c.PROXY_MODE, 'direct');
    assert.equal(c.PROXY_BENCH_MS, 10 * 60_000);
    assert.equal(c.PROXY_FAIL_THRESHOLD, 3);
    assert.deepEqual(c.BLOCK_BACKOFF_STEPS_MS, [5_000, 15_000, 60_000]);
    assert.equal(c.BLOCK_PAUSE_MS, 10 * 60_000);
    assert.equal(c.BLOCK_RESET_AFTER_OK, 5);
    assert.equal(c.BLOCK_WARN_PCT, 5);
    assert.equal(c.BLOCK_WARN_WINDOW_MS, 5 * 60_000);
    assert.equal(c.COOKIE_SAVE_INTERVAL_MS, 10 * 60_000);
    assert.equal(c.API_ORIGIN, 'https://api.hulusport.com');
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
        { API_ORIGIN: 'ftp://x' }, { HOST: '0.0.0.0' },
    ];
    for (const env of bad) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name === 'HOST' ? 'PROXY_TOKEN' : name), JSON.stringify(env));
    }
});

test('an exposed HOST is allowed with a token', () => {
    assert.equal(loadConfig({ HOST: '0.0.0.0', PROXY_TOKEN: 't' }).HOST, '0.0.0.0');
});

test('API_ORIGIN is normalised to an origin; modes are case-insensitive', () => {
    const c = loadConfig({ API_ORIGIN: 'https://api.example.com/some/path', PROXY_MODE: 'Round-Robin' });
    assert.equal(c.API_ORIGIN, 'https://api.example.com');
    assert.equal(c.PROXY_MODE, 'round-robin');
});

test('the old UPSTREAM_RPS setting produces a warning, not an error', () => {
    assert.equal(loadConfig({ UPSTREAM_RPS: '5' }).warnings.length, 1);
});

test('CHROME_EXTRA_ARGS splits before each --, keeping values with spaces', () => {
    const c = loadConfig({ CHROME_EXTRA_ARGS: '--host-resolver-rules=MAP a.test 127.0.0.1,MAP b.test 127.0.0.1 --lang=en' });
    assert.deepEqual(c.CHROME_EXTRA_ARGS, ['--host-resolver-rules=MAP a.test 127.0.0.1,MAP b.test 127.0.0.1', '--lang=en']);
});
