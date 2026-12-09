// Upstream proxy pool: which egress route each upstream call takes.
//   PROXY_MODE=direct       no proxies - calls leave from this server (default)
//   PROXY_MODE=pool         the first healthy proxy in proxies.txt order; the next takes over while it's benched
//   PROXY_MODE=round-robin  healthy proxies in turn
//   PROXY_MODE=random       a random healthy proxy for each call
// A proxy that fails PROXY_FAIL_THRESHOLD times in a row (connection/proxy errors, timeouts) is benched
// for PROXY_BENCH_MINUTES. HTTP answers from the site - including 403/429 - are not proxy failures:
// blocks go to the block backoff (session.js), which pauses all routes alike instead of hopping IPs.
import fs from 'node:fs';

export const PROXY_MODES = ['direct', 'pool', 'round-robin', 'random'];

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

/**
 * Parses proxies.txt: one proxy per line as http://user:pass@host:port (credentials optional),
 * blank lines and lines starting with # ignored, a trailing "  # comment" allowed.
 * Returns { entries, errors } - invalid lines are reported, never fatal.
 */
export function parseProxyList(text) {
    const entries = [];
    const errors = [];
    const lineOf = new Map();
    String(text ?? '').split(/\r?\n/).forEach((rawLine, index) => {
        const line = index + 1;
        const value = rawLine.replace(/^﻿/, '').replace(/\s+#.*$/, '').trim();
        if (!value || value.startsWith('#')) return;
        if (!value.includes('://')) {
            errors.push({ line, message: 'missing http:// - expected http://user:pass@host:port' });
            return;
        }
        let url;
        try {
            url = new URL(value);
        } catch {
            errors.push({ line, message: 'not a valid URL - expected http://user:pass@host:port' });
            return;
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            errors.push({ line, message: `${url.protocol.slice(0, -1)} proxies are not supported - use http:// or https:// (Chrome can't log in to SOCKS proxies)` });
            return;
        }
        const port = url.port || (url.protocol === 'https:' ? '443' : '80');
        const id = `${url.hostname}:${port}`;
        if (lineOf.has(id)) {
            errors.push({ line, message: `${id} is already listed on line ${lineOf.get(id)} - ignored` });
            return;
        }
        lineOf.set(id, line);
        entries.push({
            id,
            line,
            server: `${url.protocol}//${url.hostname}:${port}`,
            username: decodeURIComponent(url.username),
            password: decodeURIComponent(url.password),
        });
    });
    return { entries, errors };
}

const newStats = () => ({
    picks: 0, successes: 0, failures: 0, consecutiveFailures: 0, benchedUntil: 0, benchCount: 0,
    lastError: null, lastErrorAt: 0, lastSuccessAt: 0, lastPickedAt: 0,
});

export class ProxyPool {
    constructor({ mode = 'direct', benchMs = 10 * 60_000, failThreshold = 3, now = Date.now, random = Math.random } = {}) {
        if (!PROXY_MODES.includes(mode)) throw new Error(`unknown PROXY_MODE ${mode}`);
        this.mode = mode;
        this.benchMs = benchMs;
        this.failThreshold = failThreshold;
        this.now = now;
        this.random = random;
        this.entries = [];
        this.cursor = 0;
    }

    get size() {
        return this.entries.length;
    }

    /** Replaces the list with proxies.txt contents, keeping the history of proxies that stay listed. */
    load(text) {
        const { entries, errors } = parseProxyList(text);
        const previous = new Map(this.entries.map((e) => [e.id, e]));
        const changed = [];
        this.entries = entries.map((entry) => {
            const old = previous.get(entry.id);
            if (!old) return { ...entry, stats: newStats() };
            if (old.server !== entry.server || old.username !== entry.username || old.password !== entry.password) changed.push(entry.id);
            return { ...entry, stats: old.stats };
        });
        const listed = new Set(this.entries.map((e) => e.id));
        this.cursor = 0;
        return {
            added: this.entries.filter((e) => !previous.has(e.id)).map((e) => e.id),
            removed: [...previous.keys()].filter((id) => !listed.has(id)),
            changed,
            errors,
        };
    }

    loadFile(file) {
        return this.load(fs.readFileSync(file, 'utf8'));
    }

    get(id) {
        return this.entries.find((e) => e.id === id) || null;
    }

    isBenched(entry) {
        return entry.stats.benchedUntil > this.now();
    }

    availableCount() {
        return this.entries.filter((e) => !this.isBenched(e)).length;
    }

    /** The proxy for the next call according to the mode, skipping benched ones and ids in `exclude`. */
    pick({ exclude = new Set() } = {}) {
        if (this.mode === 'direct') return null;
        const candidates = this.entries.filter((e) => !this.isBenched(e) && !exclude.has(e.id));
        if (!candidates.length) return null;
        let chosen = candidates[0]; // pool: first healthy proxy in file order
        if (this.mode === 'random') {
            chosen = candidates[Math.floor(this.random() * candidates.length)];
        } else if (this.mode === 'round-robin') {
            const n = this.entries.length;
            for (let i = 0; i < n; i++) {
                const entry = this.entries[(this.cursor + i) % n];
                if (candidates.includes(entry)) {
                    chosen = entry;
                    this.cursor = (this.cursor + i + 1) % n;
                    break;
                }
            }
        }
        chosen.stats.picks++;
        chosen.stats.lastPickedAt = this.now();
        return chosen;
    }

    /** Outcome of one call or session warmup through `entry`. Returns true when this report benched it. */
    report(entry, ok, reason = '') {
        const current = this.get(entry.id);
        if (!current) return false; // removed from proxies.txt meanwhile
        const s = current.stats;
        const now = this.now();
        if (ok) {
            s.successes++;
            s.consecutiveFailures = 0;
            s.benchedUntil = 0;
            s.lastSuccessAt = now;
            return false;
        }
        s.failures++;
        s.consecutiveFailures++;
        s.lastError = String(reason || 'failed').slice(0, 200);
        s.lastErrorAt = now;
        if (s.consecutiveFailures >= this.failThreshold && !(s.benchedUntil > now)) {
            s.benchedUntil = now + this.benchMs;
            s.benchCount++;
            return true;
        }
        return false;
    }

    /** Puts a benched proxy (or "all") back into rotation now. Returns how many matched. */
    unbench(id) {
        const targets = id === 'all' ? this.entries : this.entries.filter((e) => e.id === id);
        for (const entry of targets) {
            entry.stats.benchedUntil = 0;
            entry.stats.consecutiveFailures = 0;
        }
        return targets.length;
    }

    statusOf(entry) {
        if (this.isBenched(entry)) return 'benched';
        if (entry.stats.consecutiveFailures >= this.failThreshold) return 'probation'; // bench over, next call decides
        if (entry.stats.consecutiveFailures > 0) return 'failing';
        return 'healthy';
    }

    snapshot() {
        const now = this.now();
        const proxies = this.entries.map((entry) => {
            const s = entry.stats;
            const benched = s.benchedUntil > now;
            return {
                id: entry.id,
                status: this.statusOf(entry),
                credentials: Boolean(entry.username),
                consecutiveFailures: s.consecutiveFailures,
                failures: s.failures,
                successes: s.successes,
                picks: s.picks,
                benchCount: s.benchCount,
                benchedUntil: benched ? iso(s.benchedUntil) : null,
                benchedForSec: benched ? Math.ceil((s.benchedUntil - now) / 1000) : 0,
                lastError: s.lastError,
                lastErrorAt: iso(s.lastErrorAt),
                lastSuccessAt: iso(s.lastSuccessAt),
                lastPickedAt: iso(s.lastPickedAt),
            };
        });
        const available = proxies.filter((p) => p.status !== 'benched').length;
        return {
            mode: this.mode,
            total: proxies.length,
            available,
            benched: proxies.length - available,
            fallbackToDirect: this.mode !== 'direct' && available === 0,
            failThreshold: this.failThreshold,
            benchMinutes: this.benchMs / 60_000,
            proxies,
        };
    }
}
