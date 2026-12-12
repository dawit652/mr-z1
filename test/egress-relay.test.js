import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { EgressRelay, hostRulesFrom, splitHostPort } from '../egress-relay.js';

/** A site on 127.0.0.1 that answers with the address each request came from. */
async function site() {
    const server = http.createServer((req, res) => {
        const body = `${req.socket.remoteAddress} ${req.url} ${req.headers['proxy-authorization'] ? 'leaked' : 'clean'}`;
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) });
        res.end(body);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { port: server.address().port, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

const basic = (login) => `Basic ${Buffer.from(`${login.username}:${login.password}`).toString('base64')}`;

/** A plain-http request through the relay (absolute URI, as Chrome sends it to a proxy). */
function viaRelay(relay, url, auth) {
    const { port } = new URL(relay.url);
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: url, headers: auth ? { 'proxy-authorization': auth } : {} }, (res) => {
            let body = '';
            res.on('data', (d) => { body += d; });
            res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
        }).on('error', reject);
    });
}

/** A CONNECT tunnel through the relay, then a plain GET inside it. */
function tunnel(relay, target, auth) {
    const { port } = new URL(relay.url);
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => {
            socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n`);
        });
        let data = '';
        let sent = false;
        socket.on('data', (chunk) => {
            data += chunk;
            if (!sent && /^HTTP\/1\.1 200/.test(data) && data.includes('\r\n\r\n')) {
                sent = true;
                data = '';
                socket.write(`GET /inside HTTP/1.1\r\nHost: ${target}\r\nConnection: close\r\n\r\n`);
            }
        });
        socket.on('end', () => resolve(sent ? { status: 200, body: data.split('\r\n\r\n').slice(1).join('\r\n\r\n') } : { status: Number(data.slice(9, 12)), body: '' }));
        socket.on('error', reject);
    });
}

test('forwards http:// requests from the address of the login, without the proxy credentials', async () => {
    const target = await site();
    const relay = await new EgressRelay().start();
    try {
        const two = relay.register({ family: 4, address: '127.0.0.2' });
        const three = relay.register({ family: 4, address: '127.0.0.3' });
        const r2 = await viaRelay(relay, `http://127.0.0.1:${target.port}/a?x=1`, basic(two));
        const r3 = await viaRelay(relay, `http://127.0.0.1:${target.port}/b`, basic(three));
        assert.deepEqual([r2.status, r2.body], [200, '127.0.0.2 /a?x=1 clean']);
        assert.deepEqual([r3.status, r3.body], [200, '127.0.0.3 /b clean']);
        assert.equal(relay.snapshot().requests, 2);
    } finally {
        await relay.close();
        await target.close();
    }
});

test('tunnels CONNECT from the address of the login', async () => {
    const target = await site();
    const relay = await new EgressRelay().start();
    try {
        const login = relay.register({ family: 4, address: '127.0.0.4' });
        const r = await tunnel(relay, `127.0.0.1:${target.port}`, basic(login));
        assert.equal(r.status, 200);
        assert.match(r.body, /^127\.0\.0\.4 \/inside clean$/);
        assert.equal(relay.snapshot().tunnels, 1);
    } finally {
        await relay.close();
        await target.close();
    }
});

test('no login, a wrong password or a released login: 407, nothing sent on', async () => {
    const target = await site();
    const relay = await new EgressRelay().start();
    try {
        const login = relay.register({ family: 4, address: '127.0.0.2' });
        const url = `http://127.0.0.1:${target.port}/`;
        const none = await viaRelay(relay, url);
        assert.equal(none.status, 407);
        assert.match(none.headers['proxy-authenticate'], /^Basic/);
        assert.equal((await viaRelay(relay, url, basic({ ...login, password: 'wrong' }))).status, 407);
        assert.equal((await tunnel(relay, `127.0.0.1:${target.port}`)).status, 407);
        login.release();
        assert.equal((await viaRelay(relay, url, basic(login))).status, 407);
        assert.equal(relay.snapshot().requests, 0);
    } finally {
        await relay.close();
        await target.close();
    }
});

test('an unreachable target is a 502 and counts as a failure', async () => {
    const relay = await new EgressRelay({ connectTimeoutMs: 10_000 }).start();
    try {
        const login = relay.register({ family: 4, address: null });
        const closed = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
        assert.equal((await tunnel(relay, `127.0.0.1:${closed}`, basic(login))).status, 502);
        assert.equal(relay.snapshot().failures, 1);
        assert.match(relay.snapshot().lastError.message, /ECONNREFUSED/);
    } finally {
        await relay.close();
    }
});

test("Chrome's MAP rules apply to the relay's own lookups", async () => {
    const target = await site();
    const rules = hostRulesFrom(['--lang=en', '--host-resolver-rules=MAP narobet.test 127.0.0.1, MAP *.other.test 127.0.0.1:1, EXCLUDE x']);
    assert.deepEqual(rules, [{ pattern: 'narobet.test', target: '127.0.0.1' }, { pattern: '*.other.test', target: '127.0.0.1:1' }]);
    const relay = await new EgressRelay({ hostRules: rules }).start();
    try {
        const login = relay.register({ family: 4, address: '127.0.0.5' });
        const r = await viaRelay(relay, `http://narobet.test:${target.port}/mapped`, basic(login));
        assert.deepEqual([r.status, r.body], [200, '127.0.0.5 /mapped clean']);
        assert.deepEqual(relay.connectOptions('a.other.test', 443, { family: 4, address: null }),
            { host: '127.0.0.1', port: 1, family: 4, autoSelectFamily: false });
    } finally {
        await relay.close();
        await target.close();
    }
});

test('CONNECT targets: host:port and [ipv6]:port', () => {
    assert.deepEqual(splitHostPort('narobet.bet:443'), { host: 'narobet.bet', port: 443 });
    assert.deepEqual(splitHostPort('[2606:4700::1]:443'), { host: '2606:4700::1', port: 443 });
    assert.equal(splitHostPort('narobet.bet'), null);
    assert.equal(splitHostPort('narobet.bet:0'), null);
});
