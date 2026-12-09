// All settings in one place: read from proxy.env / environment variables (documented in
// proxy.env.example) and validated once at startup. An invalid value stops the process with exit
// code 78 - start.js and systemd don't restart on it - instead of running with a setting you didn't mean.
import '../load-env.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_ERROR_EXIT = 78;
export const PROXY_MODES = ['direct', 'pool', 'round-robin', 'random'];
const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];

export class ConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ConfigError';
    }
}

/** Parses and validates the settings in `env`. Throws ConfigError on the first invalid value. */
export function loadConfig(env = process.env) {
    const warnings = [];
    const raw = (name) => {
        const value = env[name];
        return value === undefined || String(value).trim() === '' ? undefined : String(value).trim();
    };
    const number = (name, fallback, { min = 0, above = false, max = Infinity, integer = false } = {}) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        const n = Number(value);
        if (!Number.isFinite(n) || (above ? n <= min : n < min) || n > max || (integer && !Number.isInteger(n))) {
            const kind = integer ? 'a whole number' : 'a number';
            const bound = above ? `above ${min}` : `of at least ${min}`;
            throw new ConfigError(`${name}=${value} is invalid: expected ${kind} ${bound}${max < Infinity ? ` and at most ${max}` : ''}`);
        }
        return n;
    };
    const range = (name, fallback) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        const pair = value.match(/^(\d+(?:\.\d+)?)\s*(?:-|–|\.\.)\s*(\d+(?:\.\d+)?)$/);
        const single = value.match(/^(\d+(?:\.\d+)?)$/);
        if (!pair && !single) {
            throw new ConfigError(`${name}=${value} is invalid: expected "min-max" in ms (e.g. 500-2000), or one number N meaning 0-N`);
        }
        const [lo, hi] = pair ? [Number(pair[1]), Number(pair[2])] : [0, Number(single[1])];
        if (lo > hi) throw new ConfigError(`${name}=${value} is invalid: min is larger than max`);
        return [lo, hi];
    };
    const list = (name, fallback) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        const items = value.split(',').map((s) => Number(s.trim()));
        if (items.some((n) => !Number.isFinite(n) || n <= 0)) {
            throw new ConfigError(`${name}=${value} is invalid: expected comma-separated positive numbers (ms), e.g. 5000,15000,60000`);
        }
        return items;
    };
    const oneOf = (name, values, fallback) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        if (!values.includes(value.toLowerCase())) throw new ConfigError(`${name}=${value} is invalid: expected one of ${values.join(', ')}`);
        return value.toLowerCase();
    };
    const flag = (name, fallback) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        if (/^(1|true|yes|on)$/i.test(value)) return true;
        if (/^(0|false|no|off)$/i.test(value)) return false;
        throw new ConfigError(`${name}=${value} is invalid: expected 1/0, true/false, yes/no or on/off`);
    };
    const httpUrl = (name, fallback) => {
        const value = raw(name) ?? fallback;
        let url;
        try { url = new URL(value); } catch { throw new ConfigError(`${name}=${value} is not a valid URL`); }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError(`${name}=${value} must be an http(s) URL`);
        return url;
    };
    const file = (name, fallback) => path.resolve(ROOT, raw(name) ?? fallback);

    const HOST = raw('HOST') ?? '127.0.0.1';
    const PROXY_TOKEN = raw('PROXY_TOKEN') ?? '';
    if (!LOOPBACK_HOSTS.includes(HOST) && !PROXY_TOKEN) {
        throw new ConfigError(`Refusing to listen on ${HOST} without PROXY_TOKEN: anyone who can reach this port could use the proxy, `
            + 'and /fetch?url= could reach your internal network. Set PROXY_TOKEN (in proxy.env), or keep HOST=127.0.0.1.');
    }
    if (raw('UPSTREAM_RPS') !== undefined || raw('UPSTREAM_BURST') !== undefined) {
        warnings.push('UPSTREAM_RPS / UPSTREAM_BURST are no longer used - upstream pacing is REQUEST_MIN_INTERVAL_MS + REQUEST_JITTER_MS');
    }
    const STATE_DIR = file('STATE_DIR', '.proxy-state');

    return Object.freeze({
        // Server
        PORT: number('PORT', 8080, { min: 1, max: 65535, integer: true }),
        HOST,
        PROXY_TOKEN,
        // Target
        WARMUP_URL: httpUrl('WARMUP_URL', 'https://hulusport.com/').href,
        API_ORIGIN: httpUrl('API_ORIGIN', 'https://api.hulusport.com').origin,
        CHROME_PATH: raw('CHROME_PATH') ?? 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        // Extra Chrome switches, e.g. "--host-resolver-rules=MAP a.test 127.0.0.1 --lang=en" (split before each --)
        CHROME_EXTRA_ARGS: (raw('CHROME_EXTRA_ARGS') ?? '').split(/\s+(?=--)/).map((s) => s.trim()).filter(Boolean),
        // Requests
        REQUEST_TIMEOUT_MS: number('TIMEOUT_MS', 45_000, { min: 1000 }),
        MAX_CONCURRENT_PAGES: number('MAX_PAGES', 5, { min: 1, integer: true }),
        MAX_QUEUE: number('MAX_QUEUE', 100, { min: 1, integer: true }),
        // Pacing (pacer.js)
        REQUEST_JITTER_MS: range('REQUEST_JITTER_MS', [500, 2000]),
        REQUEST_MIN_INTERVAL_MS: number('REQUEST_MIN_INTERVAL_MS', 800, { min: 0 }),
        // Circuit breaker (network errors, timeouts, 5xx/non-JSON answers)
        BREAKER_THRESHOLD: number('BREAKER_THRESHOLD', 5, { min: 1, integer: true }),
        BREAKER_OPEN_MS: number('BREAKER_OPEN_MS', 30_000, { min: 1 }),
        // Block backoff on 403/429 (session.js)
        BLOCK_BACKOFF_STEPS_MS: list('BLOCK_BACKOFF_STEPS_MS', [5_000, 15_000, 60_000]),
        BLOCK_PAUSE_MS: number('BLOCK_PAUSE_MS', 10 * 60_000, { min: 1 }),
        BLOCK_RESET_AFTER_OK: number('BLOCK_RESET_AFTER_OK', 5, { min: 1, integer: true }),
        PAUSE_STALE_MAX_MS: number('PAUSE_STALE_MAX_MIN', 60, { min: 0 }) * 60_000,
        // Telemetry (telemetry.js)
        BLOCK_WARN_PCT: number('BLOCK_WARN_PCT', 5, { min: 0 }),
        BLOCK_WARN_WINDOW_MS: number('BLOCK_WARN_WINDOW_MIN', 5, { min: 0, above: true }) * 60_000,
        BLOCK_WARN_MIN_SAMPLES: number('BLOCK_WARN_MIN_SAMPLES', 20, { min: 1, integer: true }),
        // Proxy pool (proxy-pool.js)
        PROXY_MODE: oneOf('PROXY_MODE', PROXY_MODES, 'direct'),
        PROXY_FILE: file('PROXY_FILE', 'proxies.txt'),
        PROXY_BENCH_MS: number('PROXY_BENCH_MINUTES', 10, { min: 0, above: true }) * 60_000,
        PROXY_FAIL_THRESHOLD: number('PROXY_FAIL_THRESHOLD', 3, { min: 1, integer: true }),
        PROXY_WARM_ON_START: flag('PROXY_WARM_ON_START', true),
        // Session and browser lifecycle
        SESSION_MAX_AGE_MS: number('SESSION_MAX_AGE_MIN', 60, { min: 0, above: true }) * 60_000,
        BROWSER_MAX_AGE_MS: number('BROWSER_MAX_AGE_H', 12, { min: 0, above: true }) * 3_600_000,
        WATCHDOG_INTERVAL_MS: number('WATCHDOG_INTERVAL_MS', 20_000, { min: 100 }),
        PROBE_TIMEOUT_MS: number('PROBE_TIMEOUT_MS', 10_000, { min: 100 }),
        // Cache
        CACHE_MAX_BYTES: number('CACHE_MAX_MB', 200, { min: 0, above: true }) * 1024 * 1024,
        CACHE_TTL_SCALE: number('CACHE_TTL_SCALE', 1, { min: 0, above: true }),
        // Files (persist.js)
        STATE_DIR,
        COOKIES_FILE: raw('COOKIES_FILE') ? file('COOKIES_FILE') : path.join(STATE_DIR, 'cookies.json'),
        COOKIE_SAVE_INTERVAL_MS: number('COOKIE_SAVE_INTERVAL_MIN', 10, { min: 0, above: true }) * 60_000,
        warnings,
    });
}

function loadOrExit() {
    try {
        return loadConfig(process.env);
    } catch (err) {
        if (!(err instanceof ConfigError)) throw err;
        console.error(`Configuration error: ${err.message}`);
        process.exit(CONFIG_ERROR_EXIT);
    }
}

export const config = loadOrExit();
