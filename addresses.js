// Addresses: where upstream calls come from, and the automatic change of address (ADDRESSES, PROXY_MODE).
//
// An address is one way out to the site, with its own public IP:
//   direct            this server, as its network routes it (Chrome's own connection)
//   ipv4 / ipv6       this server over IPv4 only / IPv6 only, from its main address of that family
//   <ip>              this server from that address - an extra IPv4 or IPv6 address on its network interface
//   <ip>/<bits>       this server from a fresh random address of that prefix each time one is needed (generated)
//   proxies           every line of proxies.txt: proxies, and rotating gateways ({session}: each session id is a new
//                     exit address - generated)
// The local ones (ipv4, ipv6, <ip>, <ip>/<bits>) go through egress-relay.js: Chrome cannot choose its source address.
//
// narobet.bet's refusals are about the address they come from: it banned the server's address for 15-25 minutes after
// too many calls (11 Dec 2026). With more than one address (or a generated one), a refusal - a 403/429 that is not a
// Cloudflare challenge - rests the address that got it for ADDRESS_REST_MIN, doubling each time it is refused again
// after coming back (up to ADDRESS_REST_MAX_MIN), and the next address takes over at once. A generated address is
// dropped instead and a fresh one takes its place; when ADDRESS_FRESH_TRIES fresh ones in a row are refused, the whole
// range is refused and it rests like any address. A 2xx answer ends an address's run of refusals. Connection failures
// (the proxy or the network, not the site) bench an address for PROXY_BENCH_MINUTES after PROXY_FAIL_THRESHOLD in a
// row, as they did proxies before. The call budget stays one for all addresses: changing address never means more
// calls to the site, only that a ban on one address is no outage.
//
// Modes: pool - the first available address in ADDRESSES order carries every call (an earlier one takes over again
// once its rest is over); round-robin / random - calls spread over the available ones; direct - this server only.
// Without ADDRESSES, PROXY_MODE=pool/round-robin/random use proxies.txt with this server as the last resort, as before.
import crypto from 'node:crypto';
import net from 'node:net';
import { parseProxyList, sessionCredentials } from './proxy-pool.js';

export const ADDRESS_MODES = ['direct', 'pool', 'round-robin', 'random'];

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

// ---------------------------------------------------------------------------
// IP addresses and prefixes
// ---------------------------------------------------------------------------

/** The 4 or 16 bytes of an IPv4 or IPv6 address (no zone, no embedded IPv4); throws on anything else. */
export function ipBytes(ip) {
    const text = String(ip);
    if (net.isIPv4(text)) return Uint8Array.from(text.split('.').map(Number));
    if (!net.isIPv6(text) || text.includes('%') || text.includes('.')) throw new Error(`${text} is not an IPv4 or IPv6 address`);
    const [head, tail] = text.split('::');
    const groups = (part) => (part ? part.split(':') : []);
    const left = groups(head);
    const right = text.includes('::') ? groups(tail) : [];
    const all = text.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
    const bytes = new Uint8Array(16);
    all.forEach((group, i) => {
        const n = Number.parseInt(group, 16);
        bytes[2 * i] = n >> 8;
        bytes[2 * i + 1] = n & 0xff;
    });
    return bytes;
}

/** An address from its bytes: dotted IPv4, or IPv6 as eight lowercase groups (no :: shortening). */
export function formatIp(bytes) {
    if (bytes.length === 4) return [...bytes].join('.');
    const groups = [];
    for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
    return groups.join(':');
}

/**
 * A random address of `base`/`bits`: the first `bits` bits from `base`, the rest random - never the prefix's first or
 * last address (network and broadcast for IPv4, the subnet-router anycast for IPv6).
 */
export function randomAddressIn(base, bits, randomBytes = crypto.randomBytes) {
    const prefix = ipBytes(base);
    // Per byte: the bits that come from the prefix.
    const keep = prefix.map((_, i) => (0xff << (8 - Math.max(0, Math.min(8, bits - i * 8)))) & 0xff);
    for (let attempt = 0; ; attempt++) {
        const random = randomBytes(prefix.length);
        const bytes = prefix.map((byte, i) => (byte & keep[i]) | (random[i] & ~keep[i] & 0xff));
        const host = bytes.map((byte, i) => byte & ~keep[i] & 0xff);
        const edge = host.every((b) => b === 0) || host.every((b, i) => b === (~keep[i] & 0xff));
        if (!edge || attempt >= 20) return formatIp(bytes);
    }
}

// ---------------------------------------------------------------------------
// ADDRESSES
// ---------------------------------------------------------------------------

/**
 * Parses an ADDRESSES value (comma-separated; see the top of this file). Returns the address specs in order -
 * { kind: 'direct' | 'local' | 'prefix' | 'proxies', id, family?, address?, base?, bits? } - or throws an Error naming
 * the item that is wrong.
 */
export function parseAddresses(value) {
    const specs = [];
    const seen = new Set();
    const items = String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!items.length) throw new Error('no addresses listed');
    for (const item of items) {
        const lower = item.toLowerCase();
        let spec;
        if (lower === 'direct') spec = { kind: 'direct', id: 'direct' };
        else if (lower === 'ipv4' || lower === 'ipv6') spec = { kind: 'local', id: lower, family: lower === 'ipv4' ? 4 : 6, address: null };
        else if (lower === 'proxies') spec = { kind: 'proxies', id: 'proxies' };
        else if (lower.includes('/')) {
            const [base, bitsText] = lower.split('/');
            const family = net.isIP(base);
            const bits = Number(bitsText);
            const [min, max] = family === 4 ? [8, 30] : [16, 126];
            if (!family || base.includes('%') || (family === 6 && base.includes('.'))) throw new Error(`"${item}": ${base} is not an IPv4 or IPv6 address`);
            if (!/^\d+$/.test(bitsText) || bits < min || bits > max) {
                throw new Error(`"${item}": the prefix length must be a whole number from ${min} to ${max} for IPv${family}`);
            }
            spec = { kind: 'prefix', id: `${base}/${bits}`, family, base, bits };
        } else if (net.isIP(lower) && !lower.includes('%') && !(net.isIPv6(lower) && lower.includes('.'))) {
            spec = { kind: 'local', id: lower, family: net.isIP(lower), address: lower };
        } else {
            throw new Error(`"${item}" is not an address: expected direct, ipv4, ipv6, an IP address of this server, `
                + 'a prefix such as 2a02:c207:1234:5678::/64, or proxies');
        }
        if (seen.has(spec.id)) throw new Error(`"${item}" is listed twice`);
        seen.add(spec.id);
        specs.push(spec);
    }
    return specs;
}

// ---------------------------------------------------------------------------
// The pool
// ---------------------------------------------------------------------------

/** A random gateway session id: 10 letters and digits. */
export const newSessionId = (randomBytes = crypto.randomBytes) => [...randomBytes(10)].map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');

const newStats = () => ({
    picks: 0, successes: 0, failures: 0, consecutiveFailures: 0, benchedUntil: 0, benchCount: 0,
    lastError: null, lastErrorAt: 0, lastSuccessAt: 0, lastPickedAt: 0,
    refusals: 0, refusalsInARow: 0, restUntil: 0, rests: 0, lastRefusal: null, fresh: 0,
});

/**
 * The addresses, in ADDRESSES order. Each is a slot: { id, kind, generated, spec, entry, stats }. `entry` is the
 * concrete address calls use - { key, label, slotId, server, username, password, generated, bind, release } - made
 * when first needed: `key` names its route (its own browser context, session and cookies in proxy.js; a Cloudflare
 * clearance only works from the address that earned it), `server` is the proxy Chrome goes through (null for direct).
 * A generated slot (gateway, prefix) gets a fresh entry after a refusal.
 */
export class AddressPool {
    constructor({
        mode = 'direct', addresses = [{ kind: 'direct', id: 'direct' }], lastResortDirect = false,
        restMs = 25 * 60_000, restMaxMs = 4 * 3_600_000, freshTries = 3, benchMs = 10 * 60_000, failThreshold = 3,
        localEgress = null, makeSessionId = () => newSessionId(), randomBytes = crypto.randomBytes,
        now = Date.now, random = Math.random,
    } = {}) {
        if (!ADDRESS_MODES.includes(mode)) throw new Error(`unknown PROXY_MODE ${mode}`);
        Object.assign(this, { mode, specs: addresses, lastResortDirect, restMs, restMaxMs, freshTries, benchMs, failThreshold });
        Object.assign(this, { localEgress, makeSessionId, randomBytes, now, random });
        this.cursor = 0;
        this.fileSlots = []; // the "proxies" part, from proxies.txt
        this.slots = [];
        this.#build();
    }

    /** Whether "proxies" is among the addresses (proxies.txt is read). */
    get usesProxyFile() {
        return this.specs.some((s) => s.kind === 'proxies');
    }

    get size() {
        return this.slots.length;
    }

    /** Whether a refusal moves calls to another address (else every call backs off together, session.js). */
    get rotating() {
        return this.mode !== 'direct' && (this.slots.length > 1 || this.slots.some((s) => s.generated) || this.lastResortDirect);
    }

    #build() {
        const fixed = new Map(this.slots.map((s) => [s.id, s]));
        this.slots = this.specs.flatMap((spec) => {
            if (spec.kind === 'proxies') return this.fileSlots;
            return [fixed.get(spec.id) ?? {
                id: spec.id, kind: spec.kind, generated: spec.kind === 'prefix', spec, entry: null, stats: newStats(),
            }];
        });
        this.cursor = 0;
    }

    /**
     * Replaces the proxies.txt part with `text`, keeping the history of proxies that stay listed. Returns ids added,
     * removed and changed (address, credentials or gateway line), the route keys whose sessions must close
     * (`retired`), and the file's errors.
     */
    loadProxies(text) {
        const { entries, errors } = parseProxyList(text);
        const previous = new Map(this.fileSlots.map((s) => [s.id, s]));
        const changed = [];
        const retired = [];
        this.fileSlots = entries.map((parsed) => {
            const old = previous.get(parsed.id);
            if (!old) return { id: parsed.id, kind: parsed.kind, generated: parsed.kind === 'gateway', spec: parsed, entry: null, stats: newStats() };
            const same = ['kind', 'server', 'username', 'password', 'template'].every((k) => old.spec[k] === parsed[k]);
            if (same) return Object.assign(old, { spec: parsed });
            changed.push(parsed.id);
            if (old.entry) retired.push(old.entry);
            return { ...old, kind: parsed.kind, generated: parsed.kind === 'gateway', spec: parsed, entry: null };
        });
        const listed = new Set(this.fileSlots.map((s) => s.id));
        const removed = [...previous.keys()].filter((id) => !listed.has(id));
        for (const id of removed) if (previous.get(id).entry) retired.push(previous.get(id).entry);
        this.#build();
        return { added: this.fileSlots.filter((s) => !previous.has(s.id)).map((s) => s.id), removed, changed, retired, errors };
    }

    get(id) {
        return this.slots.find((s) => s.id === id) || null;
    }

    isBenched(slot) {
        return slot.stats.benchedUntil > this.now();
    }

    isResting(slot) {
        return slot.stats.restUntil > this.now();
    }

    isAvailable(slot) {
        return !this.isBenched(slot) && !this.isResting(slot);
    }

    availableCount() {
        return this.slots.filter((s) => this.isAvailable(s)).length;
    }

    /** ms until the first unavailable address is back (0 when one is available now, or there is none). */
    nextAvailableInMs() {
        const now = this.now();
        if (!this.slots.length || this.slots.some((s) => this.isAvailable(s))) return 0;
        return Math.min(...this.slots.map((s) => Math.max(s.stats.benchedUntil, s.stats.restUntil) - now));
    }

    /** The slot's current entry, made now if it has none (a generated slot: a fresh address). */
    entryOf(slot) {
        if (slot.entry) return slot.entry;
        const { spec } = slot;
        const base = { slotId: slot.id, server: null, username: '', password: '', generated: slot.generated, bind: null, release: null };
        let entry;
        if (slot.kind === 'direct') {
            entry = { ...base, key: 'direct', label: 'direct' };
        } else if (slot.kind === 'proxy') {
            entry = { ...base, key: `proxy:${slot.id}`, label: slot.id, server: spec.server, username: spec.username, password: spec.password };
        } else if (slot.kind === 'gateway') {
            const session = this.makeSessionId();
            entry = { ...base, key: `proxy:${slot.id}#${session}`, label: `${slot.id}#${session}`, server: spec.server, ...sessionCredentials(spec.template, session) };
        } else {
            if (!this.localEgress) throw new Error(`address ${slot.id} needs the local relay (egress-relay.js), which is not running`);
            const address = slot.kind === 'prefix' ? randomAddressIn(spec.base, spec.bits, this.randomBytes) : spec.address;
            const bind = { family: spec.family, address };
            const label = slot.kind === 'prefix' ? address : slot.id;
            entry = { ...base, key: `local:${label}`, label, bind, ...this.localEgress(bind) };
        }
        if (slot.generated) slot.stats.fresh++;
        slot.entry = entry;
        return entry;
    }

    /** Whether every address rests after refusals: nothing may go out until the first one is back. */
    allResting() {
        return this.slots.length > 0 && this.slots.every((s) => this.isResting(s));
    }

    /**
     * When no address is available because they are all benched (connection failures) and some are not resting: the
     * one whose bench ends first, tried as on probation - benching steers calls to the addresses that work, it never
     * stops them all (a site outage fails every address alike). With proxies.txt alone, this server is the last resort
     * instead, as before.
     */
    #benchedFallback(exclude) {
        if (this.lastResortDirect || this.availableCount() > 0) return null;
        const benched = this.slots.filter((s) => this.isBenched(s) && !this.isResting(s) && !exclude.has(s.id));
        return benched.length ? benched.reduce((a, b) => (a.stats.benchedUntil <= b.stats.benchedUntil ? a : b)) : null;
    }

    /** The slot pick() would choose for the next call in pool order, without choosing it (nothing made or counted). */
    peek({ exclude = new Set() } = {}) {
        return this.slots.find((s) => this.isAvailable(s) && !exclude.has(s.id)) ?? this.#benchedFallback(exclude);
    }

    /** The slot for the next call according to the mode, skipping unavailable ones and ids in `exclude`; null if none. */
    pick({ exclude = new Set() } = {}) {
        let candidates = this.slots.filter((s) => this.isAvailable(s) && !exclude.has(s.id));
        if (!candidates.length) {
            const fallback = this.#benchedFallback(exclude);
            if (!fallback) return null;
            candidates = [fallback];
        }
        let chosen = candidates[0]; // pool (and direct): the first available address in order
        if (this.mode === 'random') {
            chosen = candidates[Math.floor(this.random() * candidates.length)];
        } else if (this.mode === 'round-robin') {
            const n = this.slots.length;
            for (let i = 0; i < n; i++) {
                const slot = this.slots[(this.cursor + i) % n];
                if (candidates.includes(slot)) {
                    chosen = slot;
                    this.cursor = (this.cursor + i + 1) % n;
                    break;
                }
            }
        }
        this.entryOf(chosen);
        chosen.stats.picks++;
        chosen.stats.lastPickedAt = this.now();
        return chosen;
    }

    /** The addresses that should have a warm session now: pool - the first available and `standby` more; else all available. */
    wanted({ standby = 0 } = {}) {
        let available = this.slots.filter((s) => this.isAvailable(s));
        if (!available.length) available = [this.#benchedFallback(new Set())].filter(Boolean);
        const wanted = this.mode === 'pool' || this.mode === 'direct' ? available.slice(0, 1 + standby) : available;
        for (const slot of wanted) this.entryOf(slot);
        return wanted;
    }

    /** The slot `key`'s entry belongs to, or null when that entry is no longer current (dropped, reloaded). */
    #current(slotId, key) {
        const slot = this.get(slotId);
        return slot && slot.entry?.key === key ? slot : null;
    }

    /**
     * The network outcome of one call or warmup through an address (true: it reached the site, whatever the site
     * answered). Returns true when this report benched it. Only rotating pools bench: with one address there is
     * nowhere else to go.
     */
    report(slotId, key, ok, reason = '') {
        const slot = this.#current(slotId, key);
        if (!slot) return false;
        const s = slot.stats;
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
        if (this.rotating && s.consecutiveFailures >= this.failThreshold && !(s.benchedUntil > now)) {
            s.benchedUntil = now + this.benchMs;
            s.benchCount++;
            return true;
        }
        return false;
    }

    /** The site answered 2xx through this address: its run of refusals is over. */
    answered(slotId, key) {
        const slot = this.#current(slotId, key);
        if (slot) slot.stats.refusalsInARow = 0;
    }

    #restFor(n, retryAfterMs) {
        return Math.max(Math.min(this.restMs * 2 ** (n - 1), this.restMaxMs), Math.min(Math.max(0, retryAfterMs || 0), this.restMaxMs));
    }

    /**
     * The site refused a call or warmup through this address (403/429, not a challenge). Returns null when the pool does
     * not rotate (the caller backs every call off instead), { repeat: true } for a refusal of an address already resting
     * or dropped (a call that was on its way), else { restMs, dropped, slot }: restMs is how long it rests (0: a generated
     * slot that goes on with a fresh address), dropped the generated entry it lost - its route must close.
     */
    refuse(slotId, key, { status = 403, retryAfterMs = 0, detail = null } = {}) {
        if (!this.rotating) return null;
        const slot = this.#current(slotId, key);
        if (!slot || this.isResting(slot)) return { repeat: true };
        const s = slot.stats;
        const now = this.now();
        s.refusals++;
        s.refusalsInARow++;
        s.lastRefusal = { at: now, status, detail, address: slot.entry.label };
        let restMs = 0;
        let dropped = null;
        if (slot.generated) {
            dropped = slot.entry;
            slot.entry = null;
            if (s.refusalsInARow >= this.freshTries) restMs = this.#restFor(s.refusalsInARow - this.freshTries + 1, retryAfterMs);
        } else {
            restMs = this.#restFor(s.refusalsInARow, retryAfterMs);
        }
        if (restMs) {
            s.restUntil = now + restMs;
            s.rests++;
        }
        return { repeat: false, restMs, dropped, slot };
    }

    /**
     * Operator: rests the address `id` now (calls move to the next one), or gives a generated one a fresh address.
     * Returns the same as refuse(), or null when there is no such address or nothing to move to.
     */
    rotate(id) {
        const slot = this.get(id);
        if (!slot || !this.rotating) return null;
        if (slot.generated) {
            const dropped = slot.entry;
            slot.entry = null;
            return { repeat: false, restMs: 0, dropped, slot };
        }
        slot.stats.restUntil = this.now() + this.restMs;
        slot.stats.rests++;
        return { repeat: false, restMs: this.restMs, dropped: null, slot };
    }

    /** Puts a benched or resting address (or "all") back into use now, its counts cleared. Returns how many matched. */
    unbench(id) {
        const targets = id === 'all' ? this.slots : this.slots.filter((s) => s.id === id);
        for (const slot of targets) Object.assign(slot.stats, { benchedUntil: 0, consecutiveFailures: 0, restUntil: 0, refusalsInARow: 0 });
        return targets.length;
    }

    statusOf(slot) {
        if (this.isResting(slot)) return 'resting';
        if (this.isBenched(slot)) return 'benched';
        if (slot.stats.consecutiveFailures >= this.failThreshold && this.rotating) return 'probation'; // bench over, next call decides
        if (slot.stats.consecutiveFailures > 0) return 'failing';
        return 'healthy';
    }

    snapshot() {
        const now = this.now();
        const forSec = (until) => (until > now ? Math.ceil((until - now) / 1000) : 0);
        const addresses = this.slots.map((slot) => {
            const s = slot.stats;
            return {
                id: slot.id,
                kind: slot.kind,
                status: this.statusOf(slot),
                address: slot.entry?.label ?? null,
                generated: slot.generated,
                credentials: Boolean(slot.spec.username || slot.spec.template),
                picks: s.picks,
                successes: s.successes,
                failures: s.failures,
                consecutiveFailures: s.consecutiveFailures,
                benchCount: s.benchCount,
                benchedUntil: s.benchedUntil > now ? iso(s.benchedUntil) : null,
                benchedForSec: forSec(s.benchedUntil),
                refusals: s.refusals,
                refusalsInARow: s.refusalsInARow,
                rests: s.rests,
                restingUntil: s.restUntil > now ? iso(s.restUntil) : null,
                restingForSec: forSec(s.restUntil),
                lastRefusal: s.lastRefusal && { ...s.lastRefusal, at: iso(s.lastRefusal.at) },
                freshAddresses: slot.generated ? s.fresh : undefined,
                lastError: s.lastError,
                lastErrorAt: iso(s.lastErrorAt),
                lastSuccessAt: iso(s.lastSuccessAt),
                lastPickedAt: iso(s.lastPickedAt),
            };
        });
        const available = addresses.filter((a) => a.status !== 'benched' && a.status !== 'resting').length;
        return {
            mode: this.mode,
            rotating: this.rotating,
            total: addresses.length,
            available,
            resting: addresses.filter((a) => a.status === 'resting').length,
            benched: addresses.filter((a) => a.status === 'benched').length,
            fallbackToDirect: this.lastResortDirect && available === 0,
            nextBackInSec: Math.ceil(this.nextAvailableInMs() / 1000),
            failThreshold: this.failThreshold,
            benchMinutes: this.benchMs / 60_000,
            restMinutes: this.restMs / 60_000,
            restMaxMinutes: this.restMaxMs / 60_000,
            freshTries: this.freshTries,
            addresses,
        };
    }
}
