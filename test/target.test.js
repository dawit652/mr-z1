import test from 'node:test';
import assert from 'node:assert/strict';
import { cookieForHosts, endpointClass, endpointPathUnder, targetHosts, wildcardMatch } from '../target.js';

test('endpointClass: id segments become :id, names stay', () => {
    assert.equal(endpointClass('/api/sports/fixtures/cmtgh3h8w2dw52w2or2n9iyf8'), '/api/sports/fixtures/:id');
    assert.equal(endpointClass('/api/sports/fixtures'), '/api/sports/fixtures');
    assert.equal(endpointClass('/api/matches/12345/odds'), '/api/matches/:id/odds');
    assert.equal(endpointClass('/api/x/0b7e6c2a-1d3f-4a5b-9c8d-7e6f5a4b3c2d'), '/api/x/:id');
    assert.equal(endpointClass('/api/tournament/promo-hero'), '/api/tournament/promo-hero');
    assert.equal(endpointClass('/api/games/qt/home-tabs'), '/api/games/qt/home-tabs');
    assert.equal(endpointClass('/'), '/');
});

test('wildcardMatch: Chrome blocking patterns over the whole URL', () => {
    assert.equal(wildcardMatch('*.png*', 'https://narobet.bet/uploads/logo.png?v=2'), true);
    assert.equal(wildcardMatch('*_rsc=*', 'https://narobet.bet/home?_rsc=1x2y'), true);
    assert.equal(wildcardMatch('*/api/sports/*', 'https://narobet.bet/api/sports/live'), true);
    assert.equal(wildcardMatch('*/api/sports/*', 'https://narobet.bet/api/device'), false);
    assert.equal(wildcardMatch('*.png*', 'https://narobet.bet/robots.txt'), false);
    assert.equal(wildcardMatch('*(x)+[y]*', 'https://a.test/(x)+[y]/z'), true); // regex characters are literal
    assert.equal(wildcardMatch('https://a.test/x', 'https://a.test/x/y'), false); // no * : the whole URL
});

test('endpointPathUnder: the ?endpoint= path below TARGET_API_BASE', () => {
    assert.equal(endpointPathUnder('https://narobet.bet/api/sports?locale=en', 'https://narobet.bet'), '/api/sports');
    assert.equal(endpointPathUnder('https://narobet.bet/api/sports', 'https://narobet.bet/api'), '/sports');
    assert.equal(endpointPathUnder('https://narobet.bet/api', 'https://narobet.bet/api'), '/');
    assert.equal(endpointPathUnder(new URL('https://narobet.bet/'), 'https://narobet.bet'), '/');
});

test('endpointPathUnder: null for anything outside TARGET_API_BASE', () => {
    assert.equal(endpointPathUnder('https://narobet.bet/apis/x', 'https://narobet.bet/api'), null);
    assert.equal(endpointPathUnder('https://narobet.bet/api/../x', 'https://narobet.bet/api'), null); // the URL resolves to /x
    assert.equal(endpointPathUnder('https://cdn.narobet.bet/api/x', 'https://narobet.bet'), null);
    assert.equal(endpointPathUnder('http://narobet.bet/x', 'https://narobet.bet'), null);
    assert.equal(endpointPathUnder('https://narobet.bet:8443/x', 'https://narobet.bet'), null);
});

test('targetHosts: the site and API hostnames, once each', () => {
    assert.deepEqual(targetHosts({ TARGET_ORIGIN: 'https://www.narobet.bet', TARGET_API_BASE: 'https://api.narobet.bet/v1' }), ['www.narobet.bet', 'api.narobet.bet']);
    assert.deepEqual(targetHosts({ TARGET_ORIGIN: 'https://narobet.bet', TARGET_API_BASE: 'https://narobet.bet' }), ['narobet.bet']);
});

test('cookieForHosts: cookies of the host or a parent domain match; other sites do not', () => {
    const hosts = ['www.narobet.bet', 'api.narobet.bet'];
    const cookie = (domain) => ({ name: 'cf_clearance', value: 'x', domain });
    assert.equal(cookieForHosts(cookie('.narobet.bet'), hosts), true);
    assert.equal(cookieForHosts(cookie('api.narobet.bet'), hosts), true);
    assert.equal(cookieForHosts(cookie('WWW.narobet.bet'), hosts), true);
    assert.equal(cookieForHosts(cookie('.hulusport.com'), hosts), false);
    assert.equal(cookieForHosts(cookie('evilnarobet.bet'), hosts), false);
    assert.equal(cookieForHosts(cookie('other.narobet.bet'), hosts), false);
    assert.equal(cookieForHosts(cookie(''), hosts), false);
    assert.equal(cookieForHosts({ name: 'x', value: 'y' }, hosts), false);
});
