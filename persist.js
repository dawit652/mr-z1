// Cookie persistence: cookies.json survives restarts, so a still-valid Cloudflare clearance skips the
// challenge. One cookie set per route ("direct", or "proxy:host:port") - a clearance only works from
// the IP that earned it. proxy.js saves after each session warmup, every COOKIE_SAVE_INTERVAL_MIN
// and on graceful shutdown.
import fs from 'node:fs';
import path from 'node:path';

export const COOKIE_FIELDS = ['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite'];

/** The fields setCookie() accepts, from a Puppeteer cookie. */
export const pickCookie = (c) => Object.fromEntries(COOKIE_FIELDS.filter((k) => c[k] !== undefined).map((k) => [k, c[k]]));

/** expires is in seconds; -1 / 0 / missing = session cookie (no expiry). */
export const isExpired = (cookie, nowMs = Date.now()) => cookie.expires > 0 && cookie.expires * 1000 <= nowMs;

/** The cf_clearance cookie in `cookies`: { present, expiresAt (ms, null for a session cookie), expired }. */
export function clearanceInfo(cookies, nowMs = Date.now()) {
    const cookie = (cookies || []).find((c) => c.name === 'cf_clearance');
    if (!cookie) return { present: false, expiresAt: null, expired: false };
    return { present: true, expiresAt: cookie.expires > 0 ? cookie.expires * 1000 : null, expired: isExpired(cookie, nowMs) };
}

export class CookieStore {
    constructor({ file, legacyFiles = [], now = Date.now, logger = { info() {}, warn: console.warn } } = {}) {
        this.file = file;
        this.legacyFiles = legacyFiles;
        this.now = now;
        this.logger = logger;
        this.routes = {};      // routeKey -> { savedAt, cookies }
        this.savedAt = 0;
        this.loadedFrom = null;
    }

    /** Reads cookies.json (or an older cookies-<port>.json). Never throws: a missing or broken file means no cookies. */
    load() {
        for (const candidate of [this.file, ...this.legacyFiles]) {
            let text;
            try {
                text = fs.readFileSync(candidate, 'utf8');
            } catch {
                continue;
            }
            try {
                const data = JSON.parse(text);
                if (Array.isArray(data)) {
                    this.routes = { direct: { savedAt: null, cookies: data.map(pickCookie) } }; // single-session format
                } else if (data && typeof data.routes === 'object' && data.routes) {
                    this.routes = Object.fromEntries(Object.entries(data.routes)
                        .filter(([, saved]) => Array.isArray(saved?.cookies))
                        .map(([key, saved]) => [key, { savedAt: saved.savedAt ?? null, cookies: saved.cookies.map(pickCookie) }]));
                    this.savedAt = Date.parse(data.savedAt) || 0;
                } else {
                    throw new Error('unexpected format');
                }
                this.loadedFrom = candidate;
                return { file: candidate, routes: Object.keys(this.routes) };
            } catch (err) {
                this.logger.warn(`[cookies] ignoring ${candidate}: ${err.message}`);
            }
        }
        return null;
    }

    /**
     * Saved cookies for `routeKey` worth putting back before navigating: only when they include a
     * cf_clearance that hasn't expired (otherwise the challenge runs anyway). Expired cookies are left out.
     * Returns { cookies, reason } - reason explains an empty result.
     */
    usableFor(routeKey) {
        const saved = this.routes[routeKey];
        if (!saved?.cookies.length) return { cookies: [], reason: 'no saved cookies' };
        const now = this.now();
        const clearance = clearanceInfo(saved.cookies, now);
        if (!clearance.present) return { cookies: [], reason: 'saved cookies have no cf_clearance' };
        if (clearance.expired) return { cookies: [], reason: `saved cf_clearance expired at ${new Date(clearance.expiresAt).toISOString()}` };
        return { cookies: saved.cookies.filter((c) => !isExpired(c, now)), reason: null };
    }

    set(routeKey, cookies) {
        this.routes[routeKey] = { savedAt: new Date(this.now()).toISOString(), cookies: cookies.map(pickCookie) };
    }

    /** Writes cookies.json atomically (temp file + rename): a crash never leaves a half-written file. */
    save() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            const tmp = `${this.file}.tmp`;
            const data = { version: 1, savedAt: new Date(this.now()).toISOString(), routes: this.routes };
            fs.writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 }); // session tokens: owner-only on Linux
            fs.renameSync(tmp, this.file);
            this.savedAt = this.now();
            return true;
        } catch (err) {
            this.logger.warn(`[cookies] could not save ${this.file}: ${err.message}`);
            return false;
        }
    }
}
