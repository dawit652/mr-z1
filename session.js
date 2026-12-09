// Block backoff: what the proxy does when upstream answers 403 (forbidden) or 429 (rate limited).
// Each block in a row closes the gate for ALL upstream calls a little longer - 5s, then 15s, then 60s
// by default - and from the 4th block on it pauses all upstream calls for 10 minutes with a CRITICAL
// log. While the gate is closed, callers are served cached data (X-Cache: STALE) or get 503 with
// Retry-After. Five upstream 200s in a row clear the count. Session warmups are held back too: no
// traffic to the site during a pause.

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

export class BlockBackoff {
    constructor({
        stepsMs = [5_000, 15_000, 60_000], pauseMs = 10 * 60_000, resetAfterOk = 5, now = Date.now,
        logger = { info: console.log, warn: console.warn, critical: console.error },
    } = {}) {
        Object.assign(this, { stepsMs, pauseMs, resetAfterOk, now, logger });
        this.blocks = 0;        // consecutive 403/429 answers
        this.okStreak = 0;      // consecutive 2xx answers
        this.closedUntil = 0;
        this.pausedUntil = 0;
        this.pauses = 0;
        this.lastBlock = null;
    }

    /** Feed every upstream HTTP status. Returns { blocks, waitMs, paused } for a 403/429, else null. */
    record(status) {
        if (status === 403 || status === 429) return this.#block(status);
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

    #block(status) {
        const now = this.now();
        this.blocks++;
        this.okStreak = 0;
        const paused = this.blocks > this.stepsMs.length;
        const waitMs = paused ? this.pauseMs : this.stepsMs[this.blocks - 1];
        this.closedUntil = Math.max(this.closedUntil, now + waitMs);
        if (paused) {
            this.pausedUntil = this.closedUntil;
            this.pauses++;
        }
        this.lastBlock = { at: now, status };
        const what = `upstream answered ${status}, ${this.blocks} block(s) in a row`;
        if (paused) {
            this.logger.critical(`[backoff] ${what} - pausing ALL upstream calls for ${Math.round(waitMs / 6_000) / 10} min `
                + '(cached data is served as STALE meanwhile)');
        } else {
            this.logger.warn(`[backoff] ${what} - next upstream call in ${waitMs / 1000}s`);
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
            lastBlock: this.lastBlock && { status: this.lastBlock.status, at: iso(this.lastBlock.at) },
            stepsSec: this.stepsMs.map((ms) => ms / 1000),
            pauseMinutes: this.pauseMs / 60_000,
        };
    }
}
