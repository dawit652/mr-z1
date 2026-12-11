// Telemetry for GET /metrics: per-endpoint counters and upstream latency, plus the early-warning
// signal - a WARN log when 403/429 answers exceed BLOCK_WARN_PCT of upstream calls over the last
// BLOCK_WARN_WINDOW_MIN minutes. Dependency-free; endpoints are keyed by path (no query string).

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

/** Nearest-rank percentile of an ascending array (p between 0 and 1); null when empty. */
export function percentile(sorted, p) {
    if (!sorted.length) return null;
    const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
    return sorted[rank - 1];
}

const newCounters = () => ({
    requests: 0,
    cacheHits: 0,
    cacheMisses: 0,
    coalesced: 0,
    staleServed: 0,
    upstreamCalls: 0,
    upstream200: 0,
    upstream4xx: {},
    upstream5xx: 0,
    upstreamOther: 0,
    upstreamErrors: 0,
    upstreamTimeouts: 0,
    breakerTrips: 0,
    latency: { count: 0, totalMs: 0, samples: [] },
});

const CACHE_FIELDS = { HIT: 'cacheHits', MISS: 'cacheMisses', COALESCED: 'coalesced', STALE: 'staleServed' };

export class Telemetry {
    constructor({
        windowMs = 5 * 60_000, warnPct = 5, minSamples = 20, warnEveryMs = 60_000,
        maxEndpoints = 200, maxSamples = 500, now = Date.now,
        logger = { info: console.log, warn: console.warn },
    } = {}) {
        Object.assign(this, { windowMs, warnPct, minSamples, warnEveryMs, maxEndpoints, maxSamples, now, logger });
        this.since = now();
        this.totals = newCounters();
        this.endpoints = new Map();
        this.window = []; // { t, blocked } per upstream HTTP answer in the last windowMs
        this.warning = false;
        this.lastWarnAt = 0;
    }

    #counters(key) {
        let counters = this.endpoints.get(key);
        if (!counters && this.endpoints.size >= this.maxEndpoints) key = '(other)'; // cap: clients choose the paths
        counters = this.endpoints.get(key);
        if (!counters) {
            counters = newCounters();
            this.endpoints.set(key, counters);
        }
        return counters;
    }

    #both(key, update) {
        update(this.totals);
        update(this.#counters(key));
    }

    request(key) {
        this.#both(key, (c) => { c.requests++; });
    }

    /** state: HIT | MISS | COALESCED | STALE */
    cache(key, state) {
        const field = CACHE_FIELDS[state];
        if (field) this.#both(key, (c) => { c[field]++; });
    }

    breakerTrip(key) {
        this.#both(key, (c) => { c.breakerTrips++; });
    }

    /** One upstream call: { status } for an HTTP answer, or { error } / { timeout: true }; ms = duration. */
    upstream(key, { status, error, timeout, ms } = {}) {
        this.#both(key, (c) => {
            c.upstreamCalls++;
            if (timeout) c.upstreamTimeouts++;
            else if (error) c.upstreamErrors++;
            else if (status === 200) c.upstream200++;
            else if (status >= 400 && status < 500) c.upstream4xx[status] = (c.upstream4xx[status] || 0) + 1;
            else if (status >= 500) c.upstream5xx++;
            else c.upstreamOther++;
            if (Number.isFinite(ms)) {
                c.latency.count++;
                c.latency.totalMs += ms;
                c.latency.samples.push(ms);
                if (c.latency.samples.length > this.maxSamples) c.latency.samples.shift();
            }
        });
        if (Number.isFinite(status) && !error && !timeout) {
            this.window.push({ t: this.now(), blocked: status === 403 || status === 429 });
            this.#checkBlockRate();
        }
    }

    blockRate() {
        const cutoff = this.now() - this.windowMs;
        while (this.window.length && this.window[0].t < cutoff) this.window.shift();
        if (this.window.length > 50_000) this.window.splice(0, this.window.length - 50_000);
        const calls = this.window.length;
        const blocked = this.window.reduce((n, x) => n + (x.blocked ? 1 : 0), 0);
        const ratePct = calls ? Math.round((blocked / calls) * 10_000) / 100 : 0;
        return {
            windowMinutes: this.windowMs / 60_000,
            calls,
            blocked,
            ratePct,
            thresholdPct: this.warnPct,
            minSamples: this.minSamples,
            warning: calls >= this.minSamples && ratePct > this.warnPct,
        };
    }

    #checkBlockRate() {
        const rate = this.blockRate();
        const now = this.now();
        if (rate.warning) {
            if (!this.warning || now - this.lastWarnAt >= this.warnEveryMs) {
                this.logger.warn(`[telemetry] upstream 403/429 rate is ${rate.ratePct}% over the last ${rate.windowMinutes} min `
                    + `(${rate.blocked} of ${rate.calls} calls), above ${rate.thresholdPct}% - access is degrading`);
                this.lastWarnAt = now;
            }
            this.warning = true;
        } else if (this.warning && rate.calls >= this.minSamples) { // too few calls left in the window prove nothing
            this.warning = false;
            this.logger.info(`[telemetry] upstream 403/429 rate back to ${rate.ratePct}% over the last ${rate.windowMinutes} min`);
        }
    }

    snapshot() {
        const format = (c) => {
            const { latency, ...counts } = c;
            const sorted = [...latency.samples].sort((a, b) => a - b);
            return {
                ...counts,
                upstream4xx: { ...c.upstream4xx },
                latencyMs: {
                    avg: latency.count ? Math.round(latency.totalMs / latency.count) : null,
                    p50: percentile(sorted, 0.5),
                    p95: percentile(sorted, 0.95),
                    samples: latency.count,
                },
            };
        };
        return {
            since: iso(this.since),
            totals: format(this.totals),
            blockRate: this.blockRate(),
            endpoints: Object.fromEntries([...this.endpoints].map(([key, c]) => [key, format(c)])),
        };
    }
}
