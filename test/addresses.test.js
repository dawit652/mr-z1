import test from 'node:test';
import assert from 'node:assert/strict';
import { AddressPool, formatIp, ipBytes, parseAddresses, randomAddressIn } from '../addresses.js';

const MIN = 60_000;

/** A pool on a virtual clock; local addresses get fake relay logins, gateway sessions are s1, s2, ... */
function pool({ mode = 'pool', addresses = 'proxies', proxies = 'http://a:1@10.0.0.1:1\nhttp://10.0.0.2:2\nhttp://10.0.0.3:3', ...opts } = {}) {
    let t = 1_000_000;
    let sessions = 0;
    const logins = [];
    const p = new AddressPool({
        mode,
        addresses: parseAddresses(addresses),
        restMs: 25 * MIN,
        restMaxMs: 240 * MIN,
        benchMs: MIN,
        failThreshold: 3,
        freshTries: 3,
        now: () => t,
        makeSessionId: () => `s${++sessions}`,
        localEgress: (bind) => {
            const login = { server: 'http://127.0.0.1:1', username: `token-${bind.address ?? `v${bind.family}`}`, password: 'secret', released: false };
            login.release = () => { login.released = true; };
            logins.push(login);
            return login;
        },
        ...opts,
    });
    if (p.usesProxyFile) p.loadProxies(proxies);
    p.advance = (ms) => { t += ms; };
    p.logins = logins;
    p.fail = (id, n = 3) => { for (let i = 0; i < n; i++) p.report(id, p.get(id).entry?.key ?? p.entryOf(p.get(id)).key, false, 'ERR_PROXY_CONNECTION_FAILED'); };
    p.refuseNow = (id, extra = {}) => p.refuse(id, p.entryOf(p.get(id)).key, { status: 403, detail: '/api/x: text/html, "403 Forbidden"', ...extra });
    return p;
}

const ids = (slots) => slots.map((s) => s.id);

// --- parsing ---------------------------------------------------------------------

test('ADDRESSES: words, local addresses, prefixes and proxies, in order', () => {
    const specs = parseAddresses('direct, IPv4,ipv6, 203.0.113.7, 2A02:C207:1:2::10, 2a02:c207:1:2::/64, 198.51.100.0/29, proxies');
    assert.deepEqual(specs.map((s) => [s.kind, s.id]), [
        ['direct', 'direct'], ['local', 'ipv4'], ['local', 'ipv6'], ['local', '203.0.113.7'], ['local', '2a02:c207:1:2::10'],
        ['prefix', '2a02:c207:1:2::/64'], ['prefix', '198.51.100.0/29'], ['proxies', 'proxies'],
    ]);
    assert.deepEqual([specs[1].family, specs[1].address], [4, null]);
    assert.deepEqual([specs[4].family, specs[4].address], [6, '2a02:c207:1:2::10']);
    assert.deepEqual([specs[5].family, specs[5].base, specs[5].bits], [6, '2a02:c207:1:2::', 64]);
});

test('ADDRESSES: what is rejected, and why', () => {
    for (const [value, why] of [
        ['', /no addresses/], ['direct,direct', /listed twice/], ['ipv4,IPV4', /listed twice/], ['10.0.0.1/7', /from 8 to 30/],
        ['10.0.0.1/31', /from 8 to 30/], ['2a02::/127', /from 16 to 126/], ['2a02::/x', /prefix length/], ['fe80::1%eth0', /not an address/],
        ['example.com', /not an address/], ['::ffff:1.2.3.4', /not an address/], ['999.1.1.1/24', /not an IPv4 or IPv6 address/],
    ]) {
        assert.throws(() => parseAddresses(value), (err) => why.test(err.message), value);
    }
});

test('ip bytes round-trip; random addresses stay inside their prefix and off its edges', () => {
    assert.equal(formatIp(ipBytes('2a02:c207::1')), '2a02:c207:0:0:0:0:0:1');
    assert.equal(formatIp(ipBytes('::')), '0:0:0:0:0:0:0:0');
    assert.equal(formatIp(ipBytes('192.0.2.200')), '192.0.2.200');
    const v6 = randomAddressIn('2a02:c207:2244:1234::', 64);
    assert.match(v6, /^2a02:c207:2244:1234:[0-9a-f]{1,4}:[0-9a-f]{1,4}:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/);
    assert.notEqual(v6, randomAddressIn('2a02:c207:2244:1234::', 64)); // 64 random bits
    const seen = new Set();
    for (let i = 0; i < 200; i++) seen.add(randomAddressIn('198.51.100.8', 30));
    assert.deepEqual([...seen].sort(), ['198.51.100.9', '198.51.100.10'].sort()); // never .8 (network) or .11 (broadcast)
    // The prefix bits are kept whatever the random bytes are.
    assert.equal(randomAddressIn('10.20.30.40', 20, (n) => Buffer.alloc(n, 0x55)), '10.20.21.85');
    // An edge address only when the random source gives nothing else (it is asked 20 times).
    assert.equal(randomAddressIn('10.20.30.40', 20, (n) => Buffer.alloc(n, 0xff)), '10.20.31.255');
});

// --- picking, as the proxy pool did -------------------------------------------------

test('pool mode sticks to the first available address and fails over in order', () => {
    const p = pool();
    assert.equal(p.pick().id, '10.0.0.1:1');
    assert.equal(p.pick().id, '10.0.0.1:1');
    p.fail('10.0.0.1:1');
    assert.equal(p.pick().id, '10.0.0.2:2');
    assert.equal(p.pick().entry.key, 'proxy:10.0.0.2:2');
    assert.equal(p.get('10.0.0.1:1').entry.username, 'a');
});

test('round-robin cycles through available addresses and skips benched ones', () => {
    const p = pool({ mode: 'round-robin' });
    assert.deepEqual([1, 2, 3, 4].map(() => p.pick().id), ['10.0.0.1:1', '10.0.0.2:2', '10.0.0.3:3', '10.0.0.1:1']);
    p.fail('10.0.0.2:2');
    assert.deepEqual([1, 2, 3, 4].map(() => p.pick().id), ['10.0.0.3:3', '10.0.0.1:1', '10.0.0.3:3', '10.0.0.1:1']);
});

test('random picks only among available addresses', () => {
    const rolls = [0, 0.5, 0.99];
    const p = pool({ mode: 'random', random: () => rolls.shift() ?? 0 });
    p.fail('10.0.0.1:1');
    assert.deepEqual([1, 2, 3].map(() => p.pick().id), ['10.0.0.2:2', '10.0.0.3:3', '10.0.0.3:3']);
});

test('benching: threshold failures in a row bench it; a success in between resets the count', () => {
    const p = pool();
    const key = p.entryOf(p.get('10.0.0.1:1')).key;
    assert.equal(p.report('10.0.0.1:1', key, false, 'e1'), false);
    assert.equal(p.report('10.0.0.1:1', key, false, 'e2'), false);
    p.report('10.0.0.1:1', key, true);
    assert.equal(p.report('10.0.0.1:1', key, false, 'e3'), false); // count restarted
    assert.equal(p.report('10.0.0.1:1', key, false, 'e4'), false);
    assert.equal(p.report('10.0.0.1:1', key, false, 'e5'), true); // benched by this report
    assert.equal(p.statusOf(p.get('10.0.0.1:1')), 'benched');
    const snap = p.snapshot().addresses[0];
    assert.deepEqual([snap.consecutiveFailures, snap.failures, snap.benchedForSec, snap.lastError], [3, 5, 60, 'e5']);
    assert.equal(p.report('10.0.0.1:1', 'proxy:elsewhere', true), false); // an outdated entry's report changes nothing
});

test('bench expiry: back in use on probation; one more failure benches it again', () => {
    const p = pool();
    p.fail('10.0.0.1:1');
    p.advance(MIN + 1);
    assert.equal(p.statusOf(p.get('10.0.0.1:1')), 'probation');
    assert.equal(p.pick().id, '10.0.0.1:1');
    assert.equal(p.report('10.0.0.1:1', 'proxy:10.0.0.1:1', false, 'still down'), true);
    p.advance(MIN + 1);
    p.report('10.0.0.1:1', 'proxy:10.0.0.1:1', true);
    assert.equal(p.statusOf(p.get('10.0.0.1:1')), 'healthy');
});

test('proxies.txt alone: all benched means direct as the last resort, as before', () => {
    const p = pool({ mode: 'round-robin', lastResortDirect: true });
    for (const id of ['10.0.0.1:1', '10.0.0.2:2', '10.0.0.3:3']) p.fail(id);
    assert.equal(p.pick(), null);
    assert.equal(p.availableCount(), 0);
    assert.equal(p.snapshot().fallbackToDirect, true);
});

test('ADDRESSES: all benched means the one whose bench ends first is still tried - benching never stops every call', () => {
    const p = pool({ addresses: 'proxies' });
    p.fail('10.0.0.2:2');
    p.advance(1000);
    p.fail('10.0.0.1:1');
    p.fail('10.0.0.3:3');
    assert.equal(p.availableCount(), 0);
    assert.equal(p.pick().id, '10.0.0.2:2');
    assert.deepEqual(ids(p.wanted()), ['10.0.0.2:2']);
    assert.equal(p.snapshot().fallbackToDirect, false);
});

test('unbench one address or all of them', () => {
    const p = pool();
    for (const id of ['10.0.0.1:1', '10.0.0.2:2', '10.0.0.3:3']) p.fail(id);
    p.refuseNow('10.0.0.3:3');
    assert.equal(p.unbench('10.0.0.2:2'), 1);
    assert.equal(p.pick().id, '10.0.0.2:2');
    assert.equal(p.unbench('nope:1'), 0);
    assert.equal(p.unbench('all'), 3);
    assert.equal(p.availableCount(), 3);
    assert.equal(p.get('10.0.0.3:3').stats.refusalsInARow, 0);
});

test('reload keeps the history of proxies that stay and reports what changed', () => {
    const p = pool();
    p.fail('10.0.0.1:1');
    p.entryOf(p.get('10.0.0.2:2'));
    const result = p.loadProxies('http://other:2@10.0.0.1:1\nhttp://10.0.0.9:9');
    assert.deepEqual(result.added, ['10.0.0.9:9']);
    assert.deepEqual(result.removed, ['10.0.0.2:2', '10.0.0.3:3']);
    assert.deepEqual(result.changed, ['10.0.0.1:1']);
    assert.deepEqual(result.retired.map((e) => e.key), ['proxy:10.0.0.1:1', 'proxy:10.0.0.2:2']); // routes to close
    assert.equal(p.statusOf(p.get('10.0.0.1:1')), 'benched'); // history kept
    assert.equal(p.entryOf(p.get('10.0.0.1:1')).username, 'other'); // the new credentials
});

test('direct mode: one address, never benched or rested - refusals back every call off instead', () => {
    const p = pool({ mode: 'direct', addresses: 'direct' });
    assert.equal(p.rotating, false);
    assert.equal(p.pick().entry.key, 'direct');
    p.fail('direct', 5);
    assert.equal(p.refuseNow('direct'), null);
    assert.equal(p.pick().id, 'direct');
    assert.equal(p.snapshot().fallbackToDirect, false);
});

// --- refusals: the automatic change of address ---------------------------------------

test('a refusal rests the address for ADDRESS_REST_MIN and the next takes over; it comes back after its rest', () => {
    const p = pool({ addresses: 'direct,ipv4,proxies', proxies: 'http://10.0.0.1:1' });
    assert.equal(p.rotating, true);
    assert.equal(p.pick().id, 'direct');
    const out = p.refuseNow('direct');
    assert.equal(out.restMs, 25 * MIN);
    assert.equal(out.dropped, null);
    assert.equal(p.statusOf(p.get('direct')), 'resting');
    assert.equal(p.pick().id, 'ipv4');
    assert.equal(p.get('ipv4').entry.username, 'token-v4'); // through the relay, IPv4 only
    assert.equal(p.get('ipv4').entry.key, 'local:ipv4');
    const snap = p.snapshot().addresses[0];
    assert.equal(snap.restingForSec, 25 * 60);
    assert.deepEqual([snap.lastRefusal.status, snap.lastRefusal.address], [403, 'direct']);
    p.advance(25 * MIN);
    assert.equal(p.pick().id, 'direct'); // pool order: the preferred address again
});

test('refused again on its return: the rest doubles, up to ADDRESS_REST_MAX_MIN; a 2xx ends the run', () => {
    const p = pool({ addresses: 'direct,ipv6' });
    const rests = [];
    for (let i = 0; i < 6; i++) {
        rests.push(p.refuseNow('direct').restMs / MIN);
        p.advance(p.get('direct').stats.restUntil - p.now()); // its rest is over
    }
    assert.deepEqual(rests, [25, 50, 100, 200, 240, 240]);
    p.answered('direct', 'direct');
    assert.equal(p.refuseNow('direct').restMs, 25 * MIN);
});

test('a Retry-After longer than the rest is honoured; calls already on their way do not count again', () => {
    const p = pool({ addresses: 'direct,ipv4' });
    assert.equal(p.refuseNow('direct', { retryAfterMs: 90 * MIN }).restMs, 90 * MIN);
    assert.deepEqual(p.refuseNow('direct'), { repeat: true });
    assert.equal(p.get('direct').stats.refusals, 1);
});

test('every address refused: nothing to pick, the first back says when', () => {
    const p = pool({ addresses: 'direct,ipv4' });
    p.refuseNow('direct');
    p.advance(MIN);
    p.refuseNow('ipv4');
    assert.equal(p.allResting(), true);
    assert.equal(p.pick(), null);
    assert.deepEqual(p.wanted(), []);
    assert.equal(p.nextAvailableInMs(), 24 * MIN);
    assert.equal(p.snapshot().nextBackInSec, 24 * 60);
});

test('a refused gateway session is dropped and a fresh one takes its place; after ADDRESS_FRESH_TRIES in a row it rests', () => {
    const p = pool({ addresses: 'proxies', proxies: 'http://user-{session}:pw@gate.example.com:7777' });
    assert.equal(p.rotating, true); // one gateway line is enough
    const first = p.pick().entry;
    assert.deepEqual([first.key, first.label, first.username, first.generated], ['proxy:gate.example.com:7777#s1', 'gate.example.com:7777#s1', 'user-s1', true]);
    let out = p.refuseNow('gate.example.com:7777');
    assert.deepEqual([out.restMs, out.dropped.key], [0, 'proxy:gate.example.com:7777#s1']);
    assert.deepEqual(p.refuse('gate.example.com:7777', first.key), { repeat: true }); // the dropped session again
    assert.equal(p.pick().entry.username, 'user-s2');
    p.refuseNow('gate.example.com:7777');
    out = p.refuseNow('gate.example.com:7777'); // s3: third in a row
    assert.equal(out.restMs, 25 * MIN);
    assert.equal(p.pick(), null);
    p.advance(25 * MIN);
    assert.equal(p.pick().entry.username, 'user-s4');
    p.answered('gate.example.com:7777', p.get('gate.example.com:7777').entry.key);
    assert.equal(p.refuseNow('gate.example.com:7777').restMs, 0); // the run is over: fresh tries again
    assert.equal(p.snapshot().addresses[0].freshAddresses, 4);
});

test('a prefix gives a fresh random address after each refusal, through the relay', () => {
    let n = 0;
    const p = pool({ addresses: '2a02:c207:1:2::/64', randomBytes: (len) => Buffer.alloc(len, ++n) });
    const first = p.pick().entry;
    assert.equal(first.label, '2a02:c207:1:2:101:101:101:101');
    assert.deepEqual(first.bind, { family: 6, address: '2a02:c207:1:2:101:101:101:101' });
    assert.equal(first.key, 'local:2a02:c207:1:2:101:101:101:101');
    const out = p.refuseNow('2a02:c207:1:2::/64');
    assert.equal(out.dropped.key, first.key);
    out.dropped.release();
    assert.equal(p.logins[0].released, true);
    assert.equal(p.pick().entry.label, '2a02:c207:1:2:202:202:202:202');
});

test('standby: pool mode keeps the next available address warm too; round-robin wants every available one', () => {
    const p = pool({ addresses: 'direct,ipv4,ipv6' });
    assert.deepEqual(ids(p.wanted({ standby: 1 })), ['direct', 'ipv4']);
    p.refuseNow('direct');
    assert.deepEqual(ids(p.wanted({ standby: 1 })), ['ipv4', 'ipv6']);
    assert.deepEqual(ids(p.wanted()), ['ipv4']);
    const rr = pool({ mode: 'round-robin', addresses: 'direct,ipv4,ipv6' });
    rr.refuseNow('ipv4');
    assert.deepEqual(ids(rr.wanted({ standby: 1 })), ['direct', 'ipv6']);
});

test('operator rotate: a fixed address rests, a generated one gets a fresh address; nothing to do with one address', () => {
    const p = pool({ addresses: 'direct,proxies', proxies: 'http://u-{session}:p@gw.example.com:1' });
    assert.equal(p.rotate('direct').restMs, 25 * MIN);
    assert.equal(p.pick().id, 'gw.example.com:1');
    const out = p.rotate('gw.example.com:1');
    assert.equal(out.dropped.username, 'u-s1');
    assert.equal(p.pick().entry.username, 'u-s2');
    assert.equal(p.rotate('nope'), null);
    assert.equal(pool({ mode: 'direct', addresses: 'direct' }).rotate('direct'), null);
});

test('local addresses need the relay', () => {
    const p = new AddressPool({ mode: 'pool', addresses: parseAddresses('direct,ipv4') });
    assert.throws(() => p.entryOf(p.get('ipv4')), /needs the local relay/);
});
