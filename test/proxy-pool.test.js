import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProxyList, ProxyPool } from '../proxy-pool.js';

const FILE = [
    '# residential exits',
    'http://alice:s%40cret@10.0.0.1:8000',
    '',
    'http://10.0.0.2:8001   # no credentials',
    '   https://bob:pw@proxy.example.com   ',
    'socks5://carol:pw@10.0.0.3:1080',
    '10.0.0.4:8000',
    'http://dup:dup@10.0.0.1:8000',
    'not a url at all://',
].join('\r\n');

test('parse: comments, blanks, credentials, default ports and bad lines', () => {
    const { entries, errors } = parseProxyList(FILE);
    assert.deepEqual(entries.map((e) => e.id), ['10.0.0.1:8000', '10.0.0.2:8001', 'proxy.example.com:443']);
    assert.equal(entries[0].username, 'alice');
    assert.equal(entries[0].password, 's@cret'); // percent-decoded
    assert.equal(entries[0].server, 'http://10.0.0.1:8000'); // never contains credentials
    assert.equal(entries[1].username, '');
    assert.deepEqual(errors.map((e) => e.line), [6, 7, 8, 9]);
    assert.match(errors[0].message, /socks5 proxies are not supported/);
    assert.match(errors[1].message, /missing http:\/\//);
    assert.match(errors[2].message, /already listed on line 2/);
});

function pool(mode, opts = {}) {
    let t = 1_000_000;
    const p = new ProxyPool({ mode, benchMs: 60_000, failThreshold: 3, now: () => t, ...opts });
    p.load('http://a:1@10.0.0.1:1\nhttp://10.0.0.2:2\nhttp://10.0.0.3:3');
    p.advance = (ms) => { t += ms; };
    return p;
}

test('pool mode sticks to the first healthy proxy and fails over in file order', () => {
    const p = pool('pool');
    assert.equal(p.pick().id, '10.0.0.1:1');
    assert.equal(p.pick().id, '10.0.0.1:1');
    for (let i = 0; i < 3; i++) p.report(p.get('10.0.0.1:1'), false, 'ERR_PROXY_CONNECTION_FAILED');
    assert.equal(p.pick().id, '10.0.0.2:2');
});

test('round-robin cycles through healthy proxies and skips benched ones', () => {
    const p = pool('round-robin');
    assert.deepEqual([1, 2, 3, 4].map(() => p.pick().id), ['10.0.0.1:1', '10.0.0.2:2', '10.0.0.3:3', '10.0.0.1:1']);
    for (let i = 0; i < 3; i++) p.report(p.get('10.0.0.2:2'), false, 'timeout');
    assert.deepEqual([1, 2, 3, 4].map(() => p.pick().id), ['10.0.0.3:3', '10.0.0.1:1', '10.0.0.3:3', '10.0.0.1:1']);
});

test('random picks only among healthy proxies', () => {
    const rolls = [0, 0.5, 0.99];
    const p = pool('random', { random: () => rolls.shift() ?? 0 });
    for (let i = 0; i < 3; i++) p.report(p.get('10.0.0.1:1'), false, 'x');
    assert.deepEqual([1, 2, 3].map(() => p.pick().id), ['10.0.0.2:2', '10.0.0.3:3', '10.0.0.3:3']);
});

test('benching: threshold failures in a row bench it; a success in between resets the count', () => {
    const p = pool('pool');
    const a = p.get('10.0.0.1:1');
    assert.equal(p.report(a, false, 'e1'), false);
    assert.equal(p.report(a, false, 'e2'), false);
    p.report(a, true);
    assert.equal(p.report(a, false, 'e3'), false); // count restarted
    assert.equal(p.report(a, false, 'e4'), false);
    assert.equal(p.report(a, false, 'e5'), true); // benched by this report
    assert.equal(p.statusOf(a), 'benched');
    const snap = p.snapshot().proxies[0];
    assert.equal(snap.consecutiveFailures, 3);
    assert.equal(snap.failures, 5);
    assert.equal(snap.benchedForSec, 60);
    assert.equal(snap.lastError, 'e5');
});

test('bench expiry: back in rotation on probation; one more failure benches it again', () => {
    const p = pool('pool');
    const a = p.get('10.0.0.1:1');
    for (let i = 0; i < 3; i++) p.report(a, false, 'x');
    p.advance(60_001);
    assert.equal(p.statusOf(a), 'probation');
    assert.equal(p.pick().id, a.id);
    assert.equal(p.report(a, false, 'still down'), true);
    assert.equal(p.statusOf(a), 'benched');
    p.advance(60_001);
    p.report(a, true);
    assert.equal(p.statusOf(a), 'healthy');
});

test('all benched: nothing to pick and the snapshot says it falls back to direct', () => {
    const p = pool('round-robin');
    for (const e of p.entries) for (let i = 0; i < 3; i++) p.report(e, false, 'x');
    assert.equal(p.pick(), null);
    assert.equal(p.availableCount(), 0);
    assert.equal(p.snapshot().fallbackToDirect, true);
});

test('unbench one proxy or all of them', () => {
    const p = pool('pool');
    for (const e of p.entries) for (let i = 0; i < 3; i++) p.report(e, false, 'x');
    assert.equal(p.unbench('10.0.0.2:2'), 1);
    assert.equal(p.pick().id, '10.0.0.2:2');
    assert.equal(p.unbench('nope:1'), 0);
    assert.equal(p.unbench('all'), 3);
    assert.equal(p.availableCount(), 3);
});

test('reload keeps the history of proxies that stay and reports what changed', () => {
    const p = pool('pool');
    for (let i = 0; i < 3; i++) p.report(p.get('10.0.0.1:1'), false, 'x');
    const result = p.load('http://other:2@10.0.0.1:1\nhttp://10.0.0.9:9');
    assert.deepEqual(result.added, ['10.0.0.9:9']);
    assert.deepEqual(result.removed, ['10.0.0.2:2', '10.0.0.3:3']);
    assert.deepEqual(result.changed, ['10.0.0.1:1']);
    assert.equal(p.statusOf(p.get('10.0.0.1:1')), 'benched'); // history kept
});

test('direct mode never picks a proxy', () => {
    const p = pool('direct');
    assert.equal(p.pick(), null);
    assert.equal(p.snapshot().fallbackToDirect, false);
});
