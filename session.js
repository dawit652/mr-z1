// Block backoff: what the proxy does when upstream answers 403 (forbidden) or 429 (rate limited).
// A refusal closes the gate for ALL upstream calls: 1 min after the first, 3 min after the second in a row by
// default, and from the 3rd on a 10-minute pause with a CRITICAL log - longer when the answer's Retry-After asks
// for it. A refusal of a call that was already on its way when the gate closed is the same refusal, not a new one:
// it never escalates. While the gate is closed, callers are served cached data (X-Cache: STALE) or get 503 with
// Retry-After. Five upstream 2xx in a row clear the count. Session warmups wait for the gate too.
//
// Why these steps (narobet.bet, 10-11 Dec 2026): its refusals came in spells of a few minutes. Calls 5 s and 15 s
// after a refusal were refused as well and only ran the count up, so one spell turned into a 10-minute pause.

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

/** A Retry-After header value (seconds, or an HTTP date) in ms from `now`; 0 when absent or unreadable. */
export function parseRetryAfter(value, now = Date.now()) {
    const text = String(value ?? '').trim();
    if (!text) return 0;
    if (/^\d+$/.test(text)) return Number(text) * 1000;
    const at = Date.parse(text);
    return Number.isFinite(at) ? Math.max(0, at - now) : 0;
}

export class BlockBackoff {
    constructor({
        stepsMs = [60_000, 180_000], pauseMs = 10 * 60_000, resetAfterOk = 5, maxRetryAfterMs = 30 * 60_000, now = Date.now,
        logger = { info: console.log, warn: console.warn, critical: console.error },
    } = {}) {
        Object.assign(this, { stepsMs, pauseMs, resetAfterOk, maxRetryAfterMs, now, logger });
        this.blocks = 0;        // consecutive refusals (repeats of one refusal not counted)
        this.okStreak = 0;      // consecutive 2xx answers
        this.closedUntil = 0;
        this.pausedUntil = 0;
        this.pauses = 0;
        this.lastBlock = null;
    }

    /**
     * Feed every upstream HTTP status. For a 403/429, `retryAfterMs` (from its Retry-After) can lengthen the wait
     * and `detail` (what the answer said) goes into the log and the snapshot. Returns { blocks, waitMs, paused }
     * (plus repeat: true for a call that was sent before the gate closed) for a 403/429, else null.
     */
    record(status, { retryAfterMs = 0, detail = null } = {}) {
        if (status === 403 || status === 429) return this.#block(status, retryAfterMs, detail);
        if (status >= 200 && status < 300) {
            this.okStreak++;
            if (this.blocks > 0 && this.okStreak >= this.resetAfterOk) {
                this.logger.info(`[backoff] ${this.okStreak} upstream successes in a row - block count reset (was ${this.blocks})`);
                this.blocks = 0;
            }
        } else {
            this.okStreak = 0; // anything else breaks a run of successes, but isn't a block
        }
        return null;
    }

    #block(status, retryAfterMs, detail) {
        const now = this.now();
        const asked = Math.min(Math.max(0, Number(retryAfterMs) || 0), this.maxRetryAfterMs);
        this.okStreak = 0;
        this.lastBlock = { at: now, status, detail };
        if (now < this.closedUntil) {
            // Sent before the gate closed: the refusal already counted. Only a longer Retry-After moves the gate.
            this.closedUntil = Math.max(this.closedUntil, now + asked);
            if (now < this.pausedUntil) this.pausedUntil = this.closedUntil;
            return { blocks: this.blocks, waitMs: this.closedUntil - now, paused: now < this.pausedUntil, repeat: true };
        }
        this.blocks++;
        const paused = this.blocks > this.stepsMs.length;
        const waitMs = Math.max(paused ? this.pauseMs : this.stepsMs[this.blocks - 1], asked);
        this.closedUntil = now + waitMs;
        if (paused) {
            this.pausedUntil = this.closedUntil;
            this.pauses++;
        }
        const what = `upstream answered ${status}${detail ? ` (${detail})` : ''}, ${this.blocks} block(s) in a row`;
        if (paused) {
            this.logger.critical(`[backoff] ${what} - pausing ALL upstream calls for ${Math.round(waitMs / 6_000) / 10} min `
                + '(cached data is served as STALE meanwhile)');
        } else {
            this.logger.warn(`[backoff] ${what} - next upstream call in ${waitMs < 10_000 ? waitMs / 1000 : Math.round(waitMs / 1000)}s`);
        }
        return { blocks: this.blocks, waitMs, paused };
    }

    /** { open: true } when upstream calls may go out, else { open: false, retryInMs, paused, blocks }. */
    check() {
        const now = this.now();
        if (now >= this.closedUntil) return { open: true, blocks: this.blocks };
        return { open: false, retryInMs: this.closedUntil - now, paused: now < this.pausedUntil, blocks: this.blocks };
    }

    /** Operator override: clears the count and opens the gate. */
    reset() {
        this.blocks = 0;
        this.okStreak = 0;
        this.closedUntil = 0;
        this.pausedUntil = 0;
    }

    snapshot() {
        const gate = this.check();
        return {
            state: gate.open ? 'open' : gate.paused ? 'paused' : 'backoff',
            consecutiveBlocks: this.blocks,
            okStreak: this.okStreak,
            resetAfterOk: this.resetAfterOk,
            retryInSec: gate.open ? 0 : Math.ceil(gate.retryInMs / 1000),
            closedUntil: gate.open ? null : iso(this.closedUntil),
            pauses: this.pauses,
            lastBlock: this.lastBlock && { status: this.lastBlock.status, at: iso(this.lastBlock.at), detail: this.lastBlock.detail },
            stepsSec: this.stepsMs.map((ms) => ms / 1000),
            pauseMinutes: this.pauseMs / 60_000,
        };
    }
}
