import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProxyList, sessionCredentials } from '../proxy-pool.js';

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
    assert.equal(entries[0].kind, 'proxy');
    assert.equal(entries[0].template, null);
    assert.equal(entries[1].username, '');
    assert.deepEqual(errors.map((e) => e.line), [6, 7, 8, 9]);
    assert.match(errors[0].message, /socks5 proxies are not supported/);
    assert.match(errors[1].message, /missing http:\/\//);
    assert.match(errors[2].message, /already listed on line 2/);
});

test('parse: a line with {session} is a rotating gateway; its credentials are filled per session', () => {
    const { entries, errors } = parseProxyList([
        'http://customer-me-sessid-{session}:p%40ss@gate.example.com:7777',
        'http://me:{session}@10.0.0.5:9000   # session in the password',
        'http://me:pw@{session}.example.com:1',
        'http://me:pw@gate2.example.com:{session}',
    ].join('\n'));
    assert.deepEqual(entries.map((e) => [e.id, e.kind]), [['gate.example.com:7777', 'gateway'], ['10.0.0.5:9000', 'gateway']]);
    assert.equal(entries[0].server, 'http://gate.example.com:7777');
    assert.equal(entries[0].username, ''); // per session, never the template itself
    assert.deepEqual(sessionCredentials(entries[0].template, 'abc123'), { username: 'customer-me-sessid-abc123', password: 'p@ss' });
    assert.deepEqual(sessionCredentials(entries[1].template, 'x9'), { username: 'me', password: 'x9' });
    assert.deepEqual(errors.map((e) => e.line), [3, 4]);
    assert.match(errors[0].message, /\{session\} goes in the username or password/);
});
