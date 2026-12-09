import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CookieStore, clearanceInfo, isExpired } from '../persist.js';

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const sec = (ms) => Math.floor(ms / 1000);
const cookie = (name, expiresMs, extra = {}) => ({ name, value: `${name}-v`, domain: '.hulusport.com', path: '/', expires: expiresMs === null ? -1 : sec(expiresMs), ...extra });

function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'mr-hulu1-persist-'));
}

test('clearanceInfo: present / expired / session cookie', () => {
    assert.deepEqual(clearanceInfo([], NOW), { present: false, expiresAt: null, expired: false });
    assert.equal(clearanceInfo([cookie('cf_clearance', NOW + 60_000)], NOW).expired, false);
    assert.equal(clearanceInfo([cookie('cf_clearance', NOW - 1)], NOW).expired, true);
    assert.deepEqual(clearanceInfo([cookie('cf_clearance', null)], NOW), { present: true, expiresAt: null, expired: false });
    assert.equal(isExpired({ expires: -1 }, NOW), false);
});

test('save + load round trip, per route, written atomically', () => {
    const dir = tempDir();
    const file = path.join(dir, 'state', 'cookies.json');
    const a = new CookieStore({ file, now: () => NOW });
    a.set('direct', [cookie('cf_clearance', NOW + 3_600_000, { size: 99, session: false }), cookie('__cf_bm', NOW + 1_800_000)]);
    a.set('proxy:10.0.0.1:8000', [cookie('cf_clearance', NOW + 3_600_000)]);
    assert.equal(a.save(), true);
    assert.equal(fs.existsSync(`${file}.tmp`), false);
    const b = new CookieStore({ file, now: () => NOW });
    assert.deepEqual(b.load().routes, ['direct', 'proxy:10.0.0.1:8000']);
    const { cookies, reason } = b.usableFor('direct');
    assert.equal(reason, null);
    assert.deepEqual(cookies.map((c) => c.name), ['cf_clearance', '__cf_bm']);
    assert.equal('size' in cookies[0], false); // only fields setCookie() accepts
    fs.rmSync(dir, { recursive: true, force: true });
});

test('usableFor: only with an unexpired cf_clearance; expired cookies are left out', () => {
    const store = new CookieStore({ file: 'unused', now: () => NOW });
    store.routes = {
        good: { cookies: [cookie('cf_clearance', NOW + 60_000), cookie('old', NOW - 60_000), cookie('sess', null)] },
        expired: { cookies: [cookie('cf_clearance', NOW - 1)] },
        none: { cookies: [cookie('__cf_bm', NOW + 60_000)] },
    };
    assert.deepEqual(store.usableFor('good').cookies.map((c) => c.name), ['cf_clearance', 'sess']);
    assert.match(store.usableFor('expired').reason, /expired at/);
    assert.equal(store.usableFor('expired').cookies.length, 0);
    assert.match(store.usableFor('none').reason, /no cf_clearance/);
    assert.match(store.usableFor('missing').reason, /no saved cookies/);
});

test('reads the old cookies-<port>.json (a plain array) when cookies.json does not exist yet', () => {
    const dir = tempDir();
    const legacy = path.join(dir, 'cookies-8080.json');
    fs.writeFileSync(legacy, JSON.stringify([cookie('cf_clearance', NOW + 60_000)]));
    const store = new CookieStore({ file: path.join(dir, 'cookies.json'), legacyFiles: [legacy], now: () => NOW });
    assert.equal(store.load().file, legacy);
    assert.equal(store.usableFor('direct').cookies.length, 1);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('a corrupt or missing file means no cookies, never a crash', () => {
    const dir = tempDir();
    const file = path.join(dir, 'cookies.json');
    const warnings = [];
    const store = new CookieStore({ file, now: () => NOW, logger: { warn: (m) => warnings.push(m) } });
    assert.equal(store.load(), null);
    fs.writeFileSync(file, '{ not json');
    assert.equal(store.load(), null);
    assert.equal(warnings.length, 1);
    assert.match(store.usableFor('direct').reason, /no saved cookies/);
    fs.rmSync(dir, { recursive: true, force: true });
});
