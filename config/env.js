// All settings in one place: read from proxy.env / environment variables (documented in
// proxy.env.example) and validated once at startup. An invalid value stops the process with exit
// code 78 - start.js and systemd don't restart on it - instead of running with a setting you didn't mean.
import '../load-env.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wildcardMatch } from '../target.js';
import { parseAddresses } from '../addresses.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_ERROR_EXIT = 78;
export const PROXY_MODES = ['direct', 'pool', 'round-robin', 'random'];
const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];

// Never needed by a session page, which only holds the site's origin and cookies for API calls: images, fonts, media
// and trackers. Blocked for the page's whole life.
export const DEFAULT_SESSION_BLOCK_URLS = [
    '*/_next/image*', '*.png*', '*.jpg*', '*.jpeg*', '*.gif*', '*.webp*', '*.avif*', '*.svg*',
    '*.woff*', '*.ttf*', '*.otf*', '*.eot*', '*.mp3*', '*.mp4*', '*.webm*', '*.m3u8*',
    '*google-analytics.com*', '*googletagmanager.com*', '*cloudflareinsights.com*', '*/cdn-cgi/rum*',
];
// Blocked only while the page loads, until it is parked: the front-end's page prefetches (Next.js ?_rsc=) and
// narobet.bet's data calls for what the home page shows. The calls that set the session's cookies (/api/device,
// /api/auth/session) still go out. Lifted before the session serves a call, so /api/fetch can ask for any of them.
export const DEFAULT_WARMUP_BLOCK_URLS = [
    '*_rsc=*', '*/api/sports/*', '*/api/tournament/*', '*/api/bonus/*', '*/api/games/*', '*/api/predictor*',
];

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
    // Comma-separated items, or off/none for an empty list. `check` returns why one item is invalid, or null.
    const items = (name, fallback, check) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        if (/^(off|none)$/i.test(value)) return [];
        const list = value.split(',').map((s) => s.trim()).filter(Boolean);
        for (const item of list) {
            const why = check(item);
            if (why) throw new ConfigError(`${name}: "${item}" is invalid - ${why} (comma-separated, or off)`);
        }
        return list;
    };
    const urlPattern = (item) => (/\s/.test(item) ? 'no spaces inside a pattern'
        : !/[^*]/.test(item) ? 'it would block everything' : null);

    const HOST = raw('HOST') ?? '127.0.0.1';
    const PROXY_TOKEN = raw('PROXY_TOKEN') ?? '';
    if (!LOOPBACK_HOSTS.includes(HOST) && !PROXY_TOKEN) {
        throw new ConfigError(`Refusing to listen on ${HOST} without PROXY_TOKEN: anyone who can reach this port could use the proxy `
            + 'and its session on the target site. Set PROXY_TOKEN (in proxy.env), or keep HOST=127.0.0.1.');
    }
    if (raw('UPSTREAM_RPS') !== undefined || raw('UPSTREAM_BURST') !== undefined) {
        warnings.push('UPSTREAM_RPS / UPSTREAM_BURST are no longer used - upstream pacing is REQUEST_MIN_INTERVAL_MS + REQUEST_JITTER_MS');
    }
    const STATE_DIR = file('STATE_DIR', '.proxy-state');

    // Target (deploy/README.md, "Changing target"): the site, the page every session loads, and the base that
    // /api/fetch endpoints are appended to. The settings they replaced must not linger in proxy.env.
    for (const [old, replacement] of [['WARMUP_URL', 'TARGET_ORIGIN and TARGET_HOME_PATH'], ['API_ORIGIN', 'TARGET_API_BASE']]) {
        if (raw(old) !== undefined) throw new ConfigError(`${old} is no longer used - set ${replacement} instead and remove ${old} (see proxy.env.example)`);
    }
    const origin = httpUrl('TARGET_ORIGIN', 'https://narobet.bet');
    if (origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
        throw new ConfigError(`TARGET_ORIGIN=${raw('TARGET_ORIGIN')} is invalid: expected scheme and host only, e.g. https://narobet.bet `
            + '(the page path goes in TARGET_HOME_PATH)');
    }
    const TARGET_ORIGIN = origin.origin;
    const TARGET_HOME_PATH = raw('TARGET_HOME_PATH') ?? '/home';
    const pathOnTarget = (value) => (/^\/(?!\/)[^\s\\]*$/.test(value) ? new URL(value, TARGET_ORIGIN) : null);
    const homeUrl = pathOnTarget(TARGET_HOME_PATH);
    if (homeUrl?.origin !== TARGET_ORIGIN) {
        throw new ConfigError(`TARGET_HOME_PATH=${TARGET_HOME_PATH} is invalid: expected a path starting with a single "/", e.g. /home`);
    }
    // Where a warm session page waits between API calls: a plain file of the site, so the site's own scripts stop
    // (narobet.bet's home page polls its live API every 5 s). "off" keeps the page on TARGET_HOME_PATH.
    const TARGET_PARK_PATH = raw('TARGET_PARK_PATH') ?? '/robots.txt';
    const parkOff = /^(off|none|0)$/i.test(TARGET_PARK_PATH);
    const parkUrl = parkOff ? null : pathOnTarget(TARGET_PARK_PATH);
    if (!parkOff && parkUrl?.origin !== TARGET_ORIGIN) {
        throw new ConfigError(`TARGET_PARK_PATH=${TARGET_PARK_PATH} is invalid: expected a path starting with a single "/", e.g. /robots.txt, or off`);
    }
    const apiBase = httpUrl('TARGET_API_BASE', TARGET_ORIGIN);
    if (apiBase.search || apiBase.hash || apiBase.username || apiBase.password) {
        throw new ConfigError(`TARGET_API_BASE=${raw('TARGET_API_BASE')} is invalid: expected scheme, host and optionally a path `
            + '(e.g. https://narobet.bet/api), without a ?query, #fragment or credentials');
    }
    const UPSTREAM_MAX_CALLS = number('UPSTREAM_MAX_CALLS', 25, { min: 0, integer: true });
    const UPSTREAM_RESERVED_CALLS = number('UPSTREAM_RESERVED_CALLS', Math.min(3, Math.floor(UPSTREAM_MAX_CALLS / 5)), { min: 0, integer: true });
    if (UPSTREAM_MAX_CALLS > 0 && UPSTREAM_RESERVED_CALLS >= UPSTREAM_MAX_CALLS) {
        throw new ConfigError(`UPSTREAM_RESERVED_CALLS=${UPSTREAM_RESERVED_CALLS} is invalid: it must be below UPSTREAM_MAX_CALLS=${UPSTREAM_MAX_CALLS}`);
    }
    // Requests the site must never see from a session page, and requests it only skips while loading (see
    // proxy.env.example): a page that is blocked here would break the session, so the session's own pages never are.
    const unblockable = [homeUrl.href, parkUrl?.href].filter(Boolean);
    const blockList = (name, fallback) => {
        const list = items(name, fallback, urlPattern);
        const kept = list.filter((p) => !unblockable.some((url) => wildcardMatch(p, url)));
        if (kept.length < list.length) {
            warnings.push(`${name}: ${list.filter((p) => !kept.includes(p)).join(', ')} would block the session's own page `
                + `(${unblockable.join(' or ')}) - left out`);
        }
        return kept;
    };
    const CACHE_SPORTS_PREFIX = raw('CACHE_SPORTS_PREFIX') ?? '';
    if (CACHE_SPORTS_PREFIX && !/^\/[^\s?#]*$/.test(CACHE_SPORTS_PREFIX)) {
        throw new ConfigError(`CACHE_SPORTS_PREFIX=${CACHE_SPORTS_PREFIX} is invalid: expected the start of an endpoint path, `
            + 'e.g. /api/sports/ (without the ?query - rules ignore it)');
    }
    // Addresses (addresses.js). With ADDRESSES the mode defaults to pool; without it, PROXY_MODE=direct is this server
    // alone and the other modes use proxies.txt with this server as the last resort, as before ADDRESSES existed.
    let ADDRESSES;
    let PROXY_MODE;
    const addressList = raw('ADDRESSES');
    if (addressList !== undefined) {
        try {
            ADDRESSES = parseAddresses(addressList);
        } catch (err) {
            throw new ConfigError(`ADDRESSES=${addressList} is invalid: ${err.message}`);
        }
        PROXY_MODE = oneOf('PROXY_MODE', PROXY_MODES, 'pool');
        if (PROXY_MODE === 'direct') {
            throw new ConfigError('PROXY_MODE=direct sends every call from this server alone, so ADDRESSES would be ignored - '
                + 'remove PROXY_MODE (with ADDRESSES the mode is pool) or set pool, round-robin or random');
        }
    } else {
        PROXY_MODE = oneOf('PROXY_MODE', PROXY_MODES, 'direct');
        ADDRESSES = PROXY_MODE === 'direct' ? parseAddresses('direct') : parseAddresses('proxies');
    }
    const ADDRESS_REST_MS = number('ADDRESS_REST_MIN', 25, { min: 0, above: true }) * 60_000;
    const ADDRESS_REST_MAX_MS = number('ADDRESS_REST_MAX_MIN', Math.max(240, ADDRESS_REST_MS / 60_000), { min: 0, above: true }) * 60_000;
    if (ADDRESS_REST_MAX_MS < ADDRESS_REST_MS) {
        throw new ConfigError(`ADDRESS_REST_MAX_MIN=${ADDRESS_REST_MAX_MS / 60_000} is invalid: it must be at least ADDRESS_REST_MIN=${ADDRESS_REST_MS / 60_000}`);
    }

    return Object.freeze({
        // Server
        PORT: number('PORT', 8080, { min: 1, max: 65535, integer: true }),
        HOST,
        PROXY_TOKEN,
        // Target
        TARGET_ORIGIN,
        TARGET_HOME_PATH,
        TARGET_HOME_URL: homeUrl.href, // where every session starts
        TARGET_PARK_PATH: parkOff ? 'off' : TARGET_PARK_PATH,
        TARGET_PARK_URL: parkUrl?.href ?? null, // where it waits once warm (null: stays on the home page)
        TARGET_API_BASE: apiBase.origin + apiBase.pathname.replace(/\/+$/, ''), // /api/fetch calls this + ?endpoint=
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
        // At most UPSTREAM_MAX_CALLS API calls to the site in any UPSTREAM_WINDOW_MIN minutes (0 = no cap). narobet.bet banned
        // the server for 15-25 min after ~40 calls every 5 min (11 Dec 2026), even with the calls well spaced.
        UPSTREAM_MAX_CALLS,
        UPSTREAM_WINDOW_MS: number('UPSTREAM_WINDOW_MIN', 5, { min: 0, above: true }) * 60_000,
        // Calls whose endpoint (path and query) starts with one of these go first in the budget's queue and may use the
        // UPSTREAM_RESERVED_CALLS slots the others never get: one day's list prices hundreds of matches, a detail one.
        UPSTREAM_RESERVED_CALLS,
        UPSTREAM_PRIORITY_ENDPOINTS: items('UPSTREAM_PRIORITY_ENDPOINTS', ['/api/sports/fixtures?'],
            (item) => (item.startsWith('/') ? null : 'an endpoint starts with "/"')),
        // Blocked in session pages (Chrome's own request blocking: they never reach the site). One warmup of narobet.bet's
        // home page was ~100 requests in 16 s, most of them images, page prefetches and the page's own data calls.
        SESSION_BLOCK_URLS: blockList('SESSION_BLOCK_URLS', DEFAULT_SESSION_BLOCK_URLS),
        WARMUP_BLOCK_URLS: blockList('WARMUP_BLOCK_URLS', DEFAULT_WARMUP_BLOCK_URLS),
        // Circuit breaker (network errors, timeouts, 5xx/non-JSON answers)
        BREAKER_THRESHOLD: number('BREAKER_THRESHOLD', 5, { min: 1, integer: true }),
        BREAKER_OPEN_MS: number('BREAKER_OPEN_MS', 30_000, { min: 1 }),
        // Block backoff on 403/429 (session.js): narobet.bet refuses in spells of minutes, so seconds-long steps only
        // spent refused calls and ran the count up to the 10-minute pause.
        BLOCK_BACKOFF_STEPS_MS: list('BLOCK_BACKOFF_STEPS_MS', [60_000, 180_000]),
        BLOCK_PAUSE_MS: number('BLOCK_PAUSE_MS', 10 * 60_000, { min: 1 }),
        BLOCK_RESET_AFTER_OK: number('BLOCK_RESET_AFTER_OK', 5, { min: 1, integer: true }),
        PAUSE_STALE_MAX_MS: number('PAUSE_STALE_MAX_MIN', 60, { min: 0 }) * 60_000,
        // Telemetry (telemetry.js)
        BLOCK_WARN_PCT: number('BLOCK_WARN_PCT', 5, { min: 0 }),
        BLOCK_WARN_WINDOW_MS: number('BLOCK_WARN_WINDOW_MIN', 5, { min: 0, above: true }) * 60_000,
        BLOCK_WARN_MIN_SAMPLES: number('BLOCK_WARN_MIN_SAMPLES', 20, { min: 1, integer: true }),
        // Addresses (addresses.js) and proxies.txt (proxy-pool.js)
        PROXY_MODE,
        ADDRESSES,
        ADDRESS_LAST_RESORT_DIRECT: addressList === undefined && PROXY_MODE !== 'direct', // proxies.txt, then this server
        // A refused address rests this long, doubling while it is refused again on its return (narobet.bet's bans lasted
        // 15-25 min, 11 Dec 2026); a Retry-After that asks for longer is honoured.
        ADDRESS_REST_MS,
        ADDRESS_REST_MAX_MS,
        // Addresses kept warm behind the one in use (pool mode), so a change of address needs no warmup first.
        ADDRESS_STANDBY: number('ADDRESS_STANDBY', 1, { min: 0, integer: true }),
        // Fresh addresses a generated address (gateway session, prefix) may try in a row before it rests too.
        ADDRESS_FRESH_TRIES: number('ADDRESS_FRESH_TRIES', 3, { min: 1, integer: true }),
        PROXY_FILE: file('PROXY_FILE', 'proxies.txt'),
        PROXY_BENCH_MS: number('PROXY_BENCH_MINUTES', 10, { min: 0, above: true }) * 60_000,
        PROXY_FAIL_THRESHOLD: number('PROXY_FAIL_THRESHOLD', 3, { min: 1, integer: true }),
        PROXY_WARM_ON_START: flag('PROXY_WARM_ON_START', true),
        // Session and browser lifecycle
        // Each rebuild loads the whole home page (about 50 requests to the site). A parked page has nothing to go stale,
        // and refusals or a challenge rebuild it sooner anyway.
        SESSION_MAX_AGE_MS: number('SESSION_MAX_AGE_MIN', 360, { min: 0, above: true }) * 60_000,
        BROWSER_MAX_AGE_MS: number('BROWSER_MAX_AGE_H', 12, { min: 0, above: true }) * 3_600_000,
        WATCHDOG_INTERVAL_MS: number('WATCHDOG_INTERVAL_MS', 20_000, { min: 100 }),
        PROBE_TIMEOUT_MS: number('PROBE_TIMEOUT_MS', 10_000, { min: 100 }),
        // Cache
        CACHE_MAX_BYTES: number('CACHE_MAX_MB', 200, { min: 0, above: true }) * 1024 * 1024,
        CACHE_TTL_SCALE: number('CACHE_TTL_SCALE', 1, { min: 0, above: true }),
        // Cache rule for the sports endpoint (CACHE_RULES in proxy.js) - off while the prefix is empty
        CACHE_SPORTS_PREFIX,
        CACHE_SPORTS_TTL_MS: number('CACHE_SPORTS_TTL_MS', 10_000, { min: 0 }),
        CACHE_SPORTS_STALE_MS: number('CACHE_SPORTS_STALE_MS', 2 * 60_000, { min: 0 }),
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
