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

/** A call that cannot get a slot of the call budget within the time it has. Nothing was booked for it. */
export class BudgetExceeded extends Error {
    constructor(waitMs) {
        super(`upstream call budget used up; the next call fits in ${Math.ceil(waitMs / 1000)}s`);
        this.name = 'BudgetExceeded';
        this.waitMs = waitMs;
    }
}

/**
 * At most `max` calls in any `windowMs` (sliding window); max 0 = no limit. Pacing spaces calls out; this caps how
 * many there are - narobet.bet bans the server's address for 15-25 minutes after too many calls in a few minutes
 * (11 Dec 2026), however well spaced.
 *
 * Callers queue for a slot in arrival order, priority calls (a whole day's match list) ahead of the others (one
 * match's detail), and `reserve` slots are only ever given to priority calls: single-match calls cannot use up what
 * the lists need. Waiting callers no longer race each other for a freed slot. A caller that would wait longer than
 * it can afford is refused at once (BudgetExceeded) and nothing is booked; a slot booked for a call that then never
 * went out is given back (refund). `now`, `setTimer` and `clearTimer` are injectable for tests.
 */
export class CallBudget {
    constructor({ max = 0, windowMs = 5 * 60_000, reserve = 0, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
        Object.assign(this, { max, windowMs, now, setTimer, clearTimer });
        this.reserve = max > 0 ? Math.min(Math.max(0, reserve), max - 1) : 0;
        this.times = [];   // when each call in the window was booked, oldest first
        this.queue = [];   // callers waiting for a slot: priority ones first, each kind in arrival order
        this.timer = null; // wakes the queue when the next slot frees
        this.refused = 0;
        this.charged = 0;  // calls counted after the fact: the session page's own API calls while it loads
    }

    #prune(t) {
        while (this.times.length && this.times[0] <= t - this.windowMs) this.times.shift();
    }

    #limit(priority) {
        return priority ? this.max : this.max - this.reserve;
    }

    #ahead(priority) {
        return priority ? this.queue.filter((w) => w.priority).length : this.queue.length;
    }

    /** ms from `t` until a caller of `limit` with `ahead` callers before it gets a slot (each of them books one first). */
    #waitFor(limit, ahead, t) {
        const index = this.times.length - limit + ahead; // the booked call whose leaving frees our slot
        if (index < 0) return 0;
        if (index >= this.times.length) return this.windowMs; // only after calls that are not even booked yet
        return Math.max(0, this.times[index] + this.windowMs - t);
    }

    #book(t) {
        this.times.push(t);
        return { at: t, refunded: false };
    }

    /** Hands freed slots to the waiters at the head of the queue, then sleeps until the next slot frees. */
    #drain() {
        if (this.timer) this.clearTimer(this.timer);
        this.timer = null;
        const t = this.now();
        this.#prune(t);
        while (this.queue.length && this.times.length < this.#limit(this.queue[0].priority)) {
            const waiter = this.queue.shift();
            if (waiter.timer) this.clearTimer(waiter.timer);
            waiter.resolve(this.#book(t));
        }
        if (!this.queue.length) return;
        this.timer = this.setTimer(() => { this.timer = null; this.#drain(); },
            Math.max(1, this.#waitFor(this.#limit(this.queue[0].priority), 0, t)));
        this.timer?.unref?.();
    }

    /** ms until a call of this kind, asked now, would get its slot (0: at once). */
    estimateWaitMs(priority = false) {
        if (!this.max) return 0;
        const t = this.now();
        this.#prune(t);
        return this.#waitFor(this.#limit(priority), this.#ahead(priority), t);
    }

    /**
     * Books a slot for one call, waiting in the queue for up to `maxWaitMs`. Resolves with a ticket (null when there
     * is no cap) to pass to refund() if the call does not go out after all. Rejects with BudgetExceeded and books
     * nothing when the wait is too long - at once when that is already known.
     */
    acquire({ priority = false, maxWaitMs = Infinity } = {}) {
        if (!this.max) return Promise.resolve(null);
        const waitMs = this.estimateWaitMs(priority);
        if (waitMs > maxWaitMs) {
            this.refused++;
            return Promise.reject(new BudgetExceeded(waitMs));
        }
        return new Promise((resolve, reject) => {
            const waiter = { priority, resolve, reject, timer: null };
            const firstOther = priority ? this.queue.findIndex((w) => !w.priority) : -1;
            this.queue.splice(firstOther === -1 ? this.queue.length : firstOther, 0, waiter);
            if (Number.isFinite(maxWaitMs)) {
                waiter.timer = this.setTimer(() => {
                    const i = this.queue.indexOf(waiter);
                    if (i === -1) return;
                    this.queue.splice(i, 1);
                    this.refused++;
                    reject(new BudgetExceeded(this.estimateWaitMs(priority)));
                    this.#drain();
                }, maxWaitMs);
                waiter.timer?.unref?.();
            }
            this.#drain();
        });
    }

    /** Gives back the slot of a call that never went out (the gate closed, no session...). */
    refund(ticket) {
        if (!ticket || ticket.refunded) return;
        ticket.refunded = true;
        const i = this.times.lastIndexOf(ticket.at);
        if (i !== -1) this.times.splice(i, 1);
        if (this.queue.length) this.#drain();
    }

    /** Counts `n` calls that went out without asking first - the session page's own API calls while it loads. */
    charge(n = 1) {
        if (!this.max || n <= 0) return;
        const t = this.now();
        for (let i = 0; i < n; i++) this.times.push(t);
        this.charged += n;
    }

    snapshot() {
        const t = this.now();
        this.#prune(t);
        const inSec = (ms) => Math.ceil(ms / 1000);
        return {
            maxCalls: this.max,
            windowMin: this.windowMs / 60_000,
            reservedForPriority: this.reserve,
            used: this.times.length,
            queued: this.queue.length,
            nextFreeInSec: this.max ? inSec(this.#waitFor(this.#limit(false), 0, t)) : 0,
            nextPriorityFreeInSec: this.max ? inSec(this.#waitFor(this.#limit(true), 0, t)) : 0,
            refused: this.refused,
            charged: this.charged,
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
