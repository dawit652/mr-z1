// Pacing for upstream calls. Before every call: a random delay (REQUEST_JITTER_MS), then a token
// from a bucket that keeps at least REQUEST_MIN_INTERVAL_MS between the starts of any two calls -
// across all endpoints and routes. Many cache entries expiring at once never turn into a burst.
import { performance } from 'node:perf_hooks';

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The wait a caller would face is longer than it can afford. */
export class PacingQueueFull extends Error {
    constructor(waitMs) {
        super(`upstream pacing queue is full (about ${Math.ceil(waitMs / 1000)}s of waiting ahead)`);
        this.name = 'PacingQueueFull';
        this.waitMs = waitMs;
    }
}

/**
 * Token bucket refilled with one token every `intervalMs`, holding at most `capacity` tokens.
 * With capacity 1 (the default) it is a strict floor: no two acquire() calls are granted less than
 * intervalMs apart, however many callers arrive at once. Callers are served in arrival order.
 * `now` and `sleep` are injectable so tests can run on a virtual clock.
 */
export class TokenBucket {
    constructor({ intervalMs, capacity = 1, now = () => performance.now(), sleep = realSleep }) {
        this.intervalMs = intervalMs;
        this.capacity = capacity;
        this.now = now;
        this.sleep = sleep;
        this.tokens = capacity;
        this.updatedAt = now();
        this.waiting = 0;
        this.tail = Promise.resolve();
    }

    refill() {
        const t = this.now();
        if (this.intervalMs > 0) this.tokens = Math.min(this.capacity, this.tokens + (t - this.updatedAt) / this.intervalMs);
        this.updatedAt = t;
    }

    /** How long a caller arriving now would wait for its token (ms). */
    estimateWaitMs() {
        if (this.intervalMs <= 0) return 0;
        this.refill();
        return Math.max(0, (this.waiting + 1 - this.tokens) * this.intervalMs);
    }

    /** Waits for a token. Resolves with the time it was granted, on the bucket's clock. */
    async acquire() {
        if (this.intervalMs <= 0) return this.now();
        this.waiting++;
        const previous = this.tail;
        let release;
        this.tail = new Promise((resolve) => { release = resolve; });
        try {
            await previous; // first come, first served
            for (;;) {
                this.refill();
                if (this.tokens >= 1) {
                    this.tokens -= 1;
                    return this.updatedAt;
                }
                await this.sleep((1 - this.tokens) * this.intervalMs);
            }
        } finally {
            this.waiting--;
            release();
        }
    }
}

/**
 * At most `max` calls in any `windowMs` (sliding window); max 0 = no limit. take() books a call now and returns 0,
 * or books nothing and returns how long until one fits. Pacing spaces calls out; this caps how many there are -
 * narobet.bet bans the server's address for 15-25 minutes after too many calls in a few minutes (11 Dec 2026),
 * however well spaced. `now` is injectable for tests.
 */
export class CallBudget {
    constructor({ max = 0, windowMs = 5 * 60_000, now = Date.now } = {}) {
        Object.assign(this, { max, windowMs, now });
        this.times = []; // when each call in the window was booked, oldest first
        this.refused = 0;
    }

    #prune(t) {
        while (this.times.length && this.times[0] <= t - this.windowMs) this.times.shift();
    }

    /** Books a call and returns 0, or returns the ms until the oldest booked call leaves the window. */
    take() {
        if (!this.max) return 0;
        const t = this.now();
        this.#prune(t);
        if (this.times.length < this.max) {
            this.times.push(t);
            return 0;
        }
        return this.times[0] + this.windowMs - t;
    }

    snapshot() {
        const t = this.now();
        this.#prune(t);
        const full = this.max > 0 && this.times.length >= this.max;
        return {
            maxCalls: this.max,
            windowMin: this.windowMs / 60_000,
            used: this.times.length,
            nextFreeInSec: full ? Math.ceil((this.times[0] + this.windowMs - t) / 1000) : 0,
            refused: this.refused,
        };
    }
}

export class Pacer {
    /**
     * jitterMs: [min, max] random delay before each call. minIntervalMs: floor between call starts.
     * random/now/sleep are injectable for tests.
     */
    constructor({ jitterMs = [0, 0], minIntervalMs = 0, random = Math.random, now = () => performance.now(), sleep = realSleep } = {}) {
        this.jitterRange = jitterMs;
        this.minIntervalMs = minIntervalMs;
        this.random = random;
        this.sleep = sleep;
        this.bucket = new TokenBucket({ intervalMs: minIntervalMs, now, sleep });
        this.calls = 0;
        this.recent = [];
    }

    drawJitter() {
        const [lo, hi] = this.jitterRange;
        return Math.round(lo + this.random() * (hi - lo));
    }

    /**
     * Jitter, then a token. Rejects at once with PacingQueueFull - before waiting at all - when the
     * expected wait is longer than `maxWaitMs`. Resolves with { n, t, jitterMs, queueMs }, where `t`
     * is when the call may start (bucket clock, ms).
     */
    async pace({ maxWaitMs = Infinity } = {}) {
        const jitterMs = this.drawJitter();
        const expectedMs = jitterMs + this.bucket.estimateWaitMs();
        if (expectedMs > maxWaitMs) throw new PacingQueueFull(expectedMs);
        if (jitterMs > 0) await this.sleep(jitterMs);
        const queuedAt = this.bucket.now();
        const t = await this.bucket.acquire();
        const event = {
            n: ++this.calls,
            at: new Date().toISOString(),
            t: Math.round(t * 1000) / 1000,
            jitterMs,
            queueMs: Math.round(t - queuedAt),
        };
        this.recent.push(event);
        if (this.recent.length > 100) this.recent.shift();
        return event;
    }

    stats() {
        return {
            minIntervalMs: this.minIntervalMs,
            jitterMs: this.jitterRange,
            calls: this.calls,
            waiting: this.bucket.waiting,
            recent: this.recent.slice(-50),
        };
    }
}
