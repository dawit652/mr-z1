'use strict';

/**
 * Sends one request per header profile to a URL and logs what Nginx answered.
 *
 *   node header-test.js https://your-site.example/path
 *   node header-test.js http://localhost:8080/ --delay 1000 --method POST --only chrome
 *
 * Uses node:http/https rather than fetch: fetch injects its own User-Agent, Accept,
 * Accept-Language and Sec-Fetch-* headers, which would hide "header missing" cases.
 * Node itself only adds Host and Connection.
 */

const http = require('node:http');
const https = require('node:https');

// --- CLI ----------------------------------------------------------------------

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const target = args.find((a) => /^https?:\/\//.test(a));
if (!target) {
  console.error('usage: node header-test.js <url> [--delay ms] [--method GET] [--only substring] [--timeout ms]');
  process.exit(1);
}
const delayMs = Number(flag('delay', 500)); // keep this above your limit_req rate or 503s will mask header rules
const method = flag('method', 'GET').toUpperCase();
const only = flag('only', null);
const timeoutMs = Number(flag('timeout', 10000));
const url = new URL(target);

// --- profiles -------------------------------------------------------------------
// A profile is a header map; a value of null removes that header from the request.

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

const chromeBase = {
  'User-Agent': CHROME_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: `${url.origin}/`,
  Origin: null,
};

const profiles = [
  // Baselines: these should pass. If they don't, the rule is too broad.
  { name: 'chrome-windows', headers: chromeBase },
  {
    name: 'firefox-linux',
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:144.0) Gecko/20100101 Firefox/144.0',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.5',
      Referer: `${url.origin}/`,
    },
  },
  {
    name: 'safari-iphone',
    headers: {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-GB,en;q=0.9',
    },
  },
  { name: 'chrome-no-referer', headers: { ...chromeBase, Referer: null } },
  { name: 'chrome-same-origin', headers: { ...chromeBase, Origin: url.origin } },
  { name: 'chrome-french', headers: { ...chromeBase, 'Accept-Language': 'fr-FR,fr;q=0.9' } },

  // Variations that bot rules commonly key on.
  { name: 'chrome-no-accept-language', headers: { ...chromeBase, 'Accept-Language': null } },
  { name: 'chrome-foreign-referer', headers: { ...chromeBase, Referer: 'https://spam-referrer.example/' } },
  { name: 'chrome-foreign-origin', headers: { ...chromeBase, Origin: 'https://evil.example' } },
  { name: 'chrome-origin-null', headers: { ...chromeBase, Origin: 'null' } },
  { name: 'empty-user-agent', headers: { ...chromeBase, 'User-Agent': '' } },
  { name: 'no-user-agent', headers: { ...chromeBase, 'User-Agent': null } },
  { name: 'no-headers-at-all', headers: { 'User-Agent': null, Accept: null } },

  // Tool / bot User-Agents.
  { name: 'curl', headers: { 'User-Agent': 'curl/8.10.1', Accept: '*/*' } },
  { name: 'wget', headers: { 'User-Agent': 'Wget/1.24.5', Accept: '*/*' } },
  { name: 'python-requests', headers: { 'User-Agent': 'python-requests/2.32.3', Accept: '*/*', 'Accept-Encoding': 'gzip, deflate' } },
  { name: 'go-http-client', headers: { 'User-Agent': 'Go-http-client/1.1' } },
  { name: 'scrapy', headers: { 'User-Agent': 'Scrapy/2.12.0 (+https://scrapy.org)', 'Accept-Language': 'en' } },
  { name: 'googlebot-claimed', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', Accept: '*/*' } },
  { name: 'sqlmap', headers: { 'User-Agent': 'sqlmap/1.8.11#stable (https://sqlmap.org)' } },
];

// --- request ----------------------------------------------------------------------

function buildHeaders(profile) {
  const headers = {};
  for (const [k, v] of Object.entries(profile)) if (v !== null && v !== undefined) headers[k] = v;
  return headers;
}

function probe(headers) {
  return new Promise((resolve) => {
    const lib = url.protocol === 'https:' ? https : http;
    const started = Date.now();
    const req = lib.request(url, { method, headers, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 2000) body += c; });
      res.on('end', () => resolve({
        status: res.statusCode,
        ms: Date.now() - started,
        location: res.headers.location,
        server: res.headers.server,
        snippet: (body.match(/<title>([^<]*)<\/title>/i)?.[1] || body).replace(/\s+/g, ' ').trim().slice(0, 60),
      }));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', (err) => resolve({
      status: null,
      ms: Date.now() - started,
      // `return 444;` in Nginx closes the socket without a response, which surfaces as a reset.
      error: err.code === 'ECONNRESET' || err.message === 'socket hang up' ? 'no response (Nginx 444?)' : err.code || err.message,
    }));
    if (method !== 'GET' && method !== 'HEAD') req.end('');
    else req.end();
  });
}

// --- main -------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const selected = profiles.filter((p) => !only || p.name.includes(only));
  console.log(`${method} ${url.href}  (${selected.length} profiles, ${delayMs}ms apart)\n`);
  console.log(`${'profile'.padEnd(27)} ${'status'.padEnd(26)} ${'ms'.padStart(5)}  detail`);
  console.log('-'.repeat(90));

  const tally = {};
  for (const [i, p] of selected.entries()) {
    if (i > 0) await sleep(delayMs);
    const r = await probe(buildHeaders(p.headers));
    const status = r.status ?? r.error;
    tally[status] = (tally[status] || 0) + 1;
    const detail = r.location ? `-> ${r.location}` : r.snippet || '';
    console.log(`${p.name.padEnd(27)} ${String(status).padEnd(26)} ${String(r.ms).padStart(5)}  ${detail}`);
  }

  console.log('\nsummary:', Object.entries(tally).map(([s, n]) => `${s} x${n}`).join(', '));
  const baseline = selected.find((p) => p.name === 'chrome-windows');
  if (baseline && only === null) {
    console.log('Rows whose status differs from chrome-windows are the ones a header rule is acting on.');
  }
}

main();
