// Lists the JSON endpoints a page of the target loads, so you can pick the one to serve through
// /api/fetch (deploy/README.md, "Changing target"):
//
//   node scripts/discover.js                   loads TARGET_ORIGIN + TARGET_HOME_PATH (from proxy.env) once in Chrome
//   node scripts/discover.js --path /sports    another page of the site instead (e.g. where it shows results)
//   node scripts/discover.js --min-kb 5        list JSON answers over 5 KB (default 20; 0 lists them all)
//   node scripts/discover.js --wait-ms 15000   keep listening this long after the page has loaded (default 8000)
//   node scripts/discover.js --json            the result as JSON on stdout (the report goes to stderr)
//
// One page load, like a session warmup, straight from this machine (not through proxies.txt). The proxy's
// saved cookies for the target are put back first, so a still-valid clearance skips the challenge; nothing
// is written. Always exits 0 once the page was loaded, whether or not anything was found.
import fs from 'node:fs';
import puppeteer from 'puppeteer';
import { config } from '../config/env.js';
import { CookieStore, clearanceInfo, isExpired } from '../persist.js';
import { cookieForHosts, endpointPathUnder, targetHosts } from '../target.js';

const { TARGET_ORIGIN, TARGET_HOME_URL, TARGET_API_BASE, CHROME_PATH, CHROME_EXTRA_ARGS, REQUEST_TIMEOUT_MS } = config;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
    console.log('usage: node scripts/discover.js [--path /page] [--min-kb 20] [--wait-ms 8000] [--json]');
    process.exit(0);
}
const pathArg = args.includes('--path') ? (args[args.indexOf('--path') + 1] ?? '') : null;
if (pathArg !== null && !/^\/(?!\/)[^\s\\]*$/.test(pathArg)) {
    console.error('--path needs a path on the site starting with a single "/", e.g. --path /sports');
    process.exit(2);
}
const PAGE_URL = pathArg === null ? TARGET_HOME_URL : new URL(pathArg, TARGET_ORIGIN).href;
const numberArg = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    if (i === -1) return fallback;
    const n = Number(args[i + 1]);
    if (!Number.isFinite(n) || n < 0) {
        console.error(`--${name} needs a number, e.g. --${name} ${fallback}`);
        process.exit(2);
    }
    return n;
};
const JSON_OUT = args.includes('--json');
const MIN_BYTES = numberArg('min-kb', 20) * 1024;
const WAIT_MS = numberArg('wait-ms', 8000);

const say = JSON_OUT ? console.error : console.log; // with --json, stdout carries only the result
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
const JSON_TYPE = /^application\/(?:[\w.+-]+\+)?json\b/i;
const isChallengeTitle = (title) => /just a moment|attention required|checking your browser/i.test(title || ''); // as proxy.js

// ---------------------------------------------------------------------------
// Shape of a JSON answer: array length, or object keys
// ---------------------------------------------------------------------------

const kindOf = (v) => (Array.isArray(v) ? `array(${v.length})` : v === null ? 'null' : typeof v === 'object' ? `object(${Object.keys(v).length})` : typeof v);
const keyList = (entries, show) => entries.slice(0, 12).map(show).join(', ') + (entries.length > 12 ? `, +${entries.length - 12} more` : '');

function shapeOf(json) {
    if (Array.isArray(json)) {
        const item = json.find((x) => x && typeof x === 'object' && !Array.isArray(x));
        return `array(${json.length})${item ? ` of { ${keyList(Object.keys(item), (k) => k)} }` : ''}`;
    }
    if (json && typeof json === 'object') return `object { ${keyList(Object.entries(json), ([k, v]) => `${k}: ${kindOf(v)}`)} }`;
    return kindOf(json);
}

// ---------------------------------------------------------------------------
// The page load
// ---------------------------------------------------------------------------

/** The proxy's saved cookies (direct route) that belong to the target, minus expired ones. */
function savedCookies() {
    const store = new CookieStore({ file: config.COOKIES_FILE, logger: { info() {}, warn() {} } });
    if (!store.load()) return [];
    const hosts = targetHosts(config);
    return (store.routes.direct?.cookies ?? []).filter((c) => !isExpired(c) && cookieForHosts(c, hosts));
}

async function waitForChallengeToClear(page, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!isChallengeTitle(await page.title().catch(() => ''))) return true;
        await sleep(1000);
    }
    return false;
}

/** Loads the home page and collects the XHR/fetch answers over MIN_BYTES. */
async function discover(browser) {
    const page = await browser.newPage();
    await page.setUserAgent((await browser.userAgent()).replace('HeadlessChrome', 'Chrome')); // as proxy.js
    const cookies = savedCookies();
    if (cookies.length) {
        await browser.defaultBrowserContext().setCookie(...cookies);
        say(`  restored ${cookies.length} saved cookies${clearanceInfo(cookies).present ? ' (with a cf_clearance)' : ''}`);
    }

    const answers = new Map(); // "METHOD url" -> answer
    let reading = 0;           // bodies still being read
    page.on('response', (res) => {
        const req = res.request();
        if (req.resourceType() !== 'xhr' && req.resourceType() !== 'fetch') return;
        const status = res.status();
        if (status >= 300 && status < 400) return; // redirects carry no body
        reading++;
        res.content().then((body) => {
            if (body.length <= MIN_BYTES) return;
            const key = `${req.method()} ${res.url()}`;
            if (answers.has(key)) {
                answers.get(key).count++;
                return;
            }
            const contentType = res.headers()['content-type'] || '';
            const answer = { method: req.method(), url: res.url(), status, contentType: contentType.split(';')[0].trim(), bytes: body.length, count: 1, json: false };
            if (JSON_TYPE.test(contentType)) {
                try {
                    answer.shape = shapeOf(JSON.parse(Buffer.from(body).toString('utf8')));
                    answer.json = true;
                } catch {
                    answer.contentType += ' (body is not valid JSON)';
                }
            }
            answers.set(key, answer);
        }).catch(() => { /* body gone: the page navigated meanwhile (e.g. after the challenge) */ }).finally(() => { reading--; });
    });

    let response;
    try {
        response = await page.goto(PAGE_URL, { waitUntil: 'networkidle2', timeout: REQUEST_TIMEOUT_MS });
    } catch (err) {
        throw new Error(`could not load ${PAGE_URL}: ${err.message}`);
    }
    const challenge = isChallengeTitle(await page.title().catch(() => ''));
    if (challenge) {
        say('  challenge page shown - waiting up to 30s for it to clear');
        if (!(await waitForChallengeToClear(page, 30_000))) say('  ⚠ the challenge is still showing after 30s - the list below is probably incomplete');
        await page.waitForNetworkIdle({ idleTime: 500, timeout: REQUEST_TIMEOUT_MS }).catch(() => {});
    }
    const title = await page.title().catch(() => '');
    say(`  HTTP ${response?.status() ?? '-'}, title "${title}"${challenge ? ', after the challenge' : ''}; listening ${WAIT_MS / 1000}s more for late calls...`);
    await sleep(WAIT_MS);
    for (const until = Date.now() + 5_000; reading > 0 && Date.now() < until;) await sleep(100);

    // Data a Next.js page brings along in its HTML instead of fetching it.
    const embedded = await page.evaluate(() => ({
        nextData: document.getElementById('__NEXT_DATA__')?.textContent.length ?? 0,
        flight: Array.isArray(self.__next_f) ? self.__next_f.reduce((n, chunk) => n + (typeof chunk?.[1] === 'string' ? chunk[1].length : 0), 0) : 0,
    })).catch(() => ({ nextData: 0, flight: 0 }));

    const described = [...answers.values()].sort((a, b) => b.bytes - a.bytes).map(({ json, ...a }) => {
        const url = new URL(a.url);
        const endpointPath = endpointPathUnder(url, TARGET_API_BASE);
        return {
            json,
            ...a,
            path: url.origin === TARGET_ORIGIN ? url.pathname + url.search : url.href,
            endpoint: endpointPath === null ? null : endpointPath + url.search, // the ?endpoint= value for /api/fetch
        };
    });
    const strip = ({ json, ...a }) => a;
    return {
        target: PAGE_URL,
        apiBase: TARGET_API_BASE,
        minBytes: MIN_BYTES,
        page: { status: response?.status() ?? null, title, challenge },
        candidates: described.filter((a) => a.json).map(strip),
        otherLarge: described.filter((a) => !a.json).map(strip),
        embedded,
    };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function report({ candidates, otherLarge, embedded }) {
    const indent = ' '.repeat(22);
    say('');
    if (!candidates.length) {
        say(`No JSON answers over ${kb(MIN_BYTES)}. Try --min-kb 5, or --wait-ms 20000 if the page loads its data late.`);
    } else {
        say(`${candidates.length} candidate endpoint(s), largest first:`);
        say('');
        say(`  ${'METHOD'.padEnd(7)}${'SIZE'.padStart(11)}  PATH`);
        for (const c of candidates) {
            say(`  ${c.method.padEnd(7)}${kb(c.bytes).padStart(11)}  ${c.path}${c.count > 1 ? `   (seen ${c.count} times)` : ''}`);
            say(`${indent}${c.shape}`);
            if (c.endpoint === null) say(`${indent}not under TARGET_API_BASE (${TARGET_API_BASE}) - /api/fetch can't reach it`);
            else if (c.endpoint !== c.path) say(`${indent}/api/fetch?endpoint=${c.endpoint}`);
            if (c.method !== 'GET') say(`${indent}${c.method}: /api/fetch only makes GET calls`);
            if (new URL(c.url).pathname.startsWith('/_next/data/')) say(`${indent}Next.js page data: the path holds the site's build id, which changes with each deploy`);
        }
    }
    if (otherLarge.length) {
        say('');
        say('Large XHR/fetch answers that are not JSON (/api/fetch only serves JSON):');
        for (const o of otherLarge) say(`  ${o.method.padEnd(7)}${kb(o.bytes).padStart(11)}  ${o.path}   [${o.contentType || 'no content-type'}]`);
        if (otherLarge.some((o) => o.contentType === 'text/x-component')) {
            say('  text/x-component is React Server Components data: the page may get its content this way rather than from a JSON API.');
        }
    }
    if (Math.max(embedded.nextData, embedded.flight) > MIN_BYTES) {
        say('');
        say(`The page's HTML itself carries ${kb(Math.max(embedded.nextData, embedded.flight))} of data `
            + `(${embedded.nextData >= embedded.flight ? '__NEXT_DATA__' : 'React Server Components payload'}): match data may come with the page `
            + 'rather than from an API call.');
    }
    const first = candidates.find((c) => c.endpoint !== null && c.method === 'GET');
    if (first) {
        say('');
        say('Next (deploy/README.md, "Changing target"): try it through the running proxy, then give it a cache rule:');
        say(`  curl "http://127.0.0.1:${config.PORT}/api/fetch?endpoint=${encodeURIComponent(first.endpoint)}"${config.PROXY_TOKEN ? ' -H "X-Proxy-Token: <token>"' : ''}`);
        say(`  CACHE_SPORTS_PREFIX=${first.endpoint.split('?')[0]}   (in proxy.env; the path without the query)`);
    }
}

// ---------------------------------------------------------------------------

async function main() {
    say(`Discovering JSON endpoints on ${PAGE_URL}`);
    say(`  XHR/fetch answers that are JSON and over ${kb(MIN_BYTES)}; /api/fetch reaches those under ${TARGET_API_BASE}`);
    const browser = await puppeteer.launch({
        headless: true,
        executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined, // fall back to Puppeteer's Chrome, as proxy.js does
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', ...CHROME_EXTRA_ARGS],
        protocolTimeout: 60_000,
    });
    const interrupted = () => browser.close().finally(() => process.exit(130));
    process.once('SIGINT', interrupted);
    try {
        const result = await discover(browser);
        report(result);
        if (JSON_OUT) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } finally {
        process.removeListener('SIGINT', interrupted);
        await Promise.race([browser.close().catch(() => {}), sleep(10_000)]);
    }
}

main().then(() => {
    process.exitCode = 0;
}, (err) => {
    console.error(`discover: ${err.message}`);
    process.exitCode = 1;
}).finally(() => setTimeout(() => process.exit(), 5_000).unref()); // in case Chrome leaves a handle open
