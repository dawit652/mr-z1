// Fake narobet.bet for `node test.js --mock` (no live network calls): a Next.js-style site whose /home page
// loads JSON from its own /api/ routes and polls its live list (every second here, every 5 s on the real one),
// behind a Cloudflare-style challenge, with a plain /robots.txt; the same API on a second port
// (cross-origin, for TARGET_API_BASE on another host); and HTTP forward proxies (Basic auth) - each switchable
// into failure modes, with counters the checks read. The fixtures API has the shape of narobet.bet's:
// /api/sports/fixtures?status=SCHEDULED|LIVE|FINISHED&limit=&date=&sportSlug= -> { fixtures, pagination }.
import http from 'node:http';

// What /home fetches, like the real one: a large fixture list (over the 20 KB scripts/discover.js lists by
// default) and the small live list.
export const PAGE_CALLS = ['/api/sports/fixtures?status=SCHEDULED&limit=500&date=2026-12-10&sportSlug=football', '/api/sports/live'];
export const POLLED_CALL = '/api/sports/live'; // what /home keeps asking for while it is open

const TOTAL_FIXTURES = 250;
const LEAGUE = { id: 'league-mock', name: 'Mock League', logo: null, country: 'Mockland', sport: 'football', rank: 1 };
const team = (id, name) => ({ id: `team-${id}`, name, shortName: name.replace(/\W/g, '').slice(0, 3).toUpperCase(), logo: null });
const fixture = (i, status) => ({
    id: `fixture-${status.toLowerCase()}-${i}`,
    homeTeam: team(2 * i, `Home Team ${i}`),
    awayTeam: team(2 * i + 1, `Away Team ${i}`),
    league: LEAGUE,
    status,
    kickoffAt: new Date(Date.UTC(2026, 11, status === 'FINISHED' ? 9 : 10, 12) + i * 15 * 60_000).toISOString(),
    homeScore: status === 'SCHEDULED' ? null : i % 4,
    awayScore: status === 'SCHEDULED' ? null : (i * 3) % 5,
    minute: status === 'FINISHED' ? 90 : status === 'LIVE' ? 30 + (i % 50) : null,
    odds: ['1', 'X', '2', '1X', 'X2', '12', 'O2.5', 'U2.5'].map((pick, n) => ({ market: n < 3 ? '1X2' : n < 6 ? 'DC' : 'OU', pick, price: 1.2 + ((i + n) % 9) / 3 })),
});

const hasClearance = (req) => /(^|;\s*)cf_clearance=/.test(req.headers.cookie || '');

export async function startMockUpstream({ sitePort, apiPort, proxyPorts = [], proxyAuth = 'user:pass' }) {
    const state = {
        apiMode: 'ok',         // ok | block403 | block429
        pageMode: 'ok',        // ok | block403: every page (not /api/) answers 403 "Access denied", like a site refusing a client
        hits: {},              // "path?query" -> API calls received (on either port)
        hitTimes: {},          // "path?query" -> [epoch ms]
        withClearance: {},     // "path?query" -> API calls that carried the cf_clearance cookie
        apiPortRequests: 0,    // API calls that came to the cross-origin port
        challengeServes: 0,    // times a page answered with its challenge (no cf_clearance cookie)
        pageHits: {},          // page path -> requests (not /api/)
        proxies: proxyPorts.map((port) => ({ port, mode: 'ok', requests: 0 })), // mode: ok | dead
    };
    const servers = [];

    // The API. CORS for any origin, without credentials (cross-origin calls must not send cookies).
    function serveApi(req, res, url) {
        const cors = req.headers.origin ? { 'access-control-allow-origin': req.headers.origin } : {};
        const send = (status, body, delayMs = 0) => setTimeout(() => {
            if (res.destroyed) return;
            res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...cors });
            res.end(JSON.stringify(body));
        }, delayMs);
        const key = url.pathname + url.search;
        state.hits[key] = (state.hits[key] || 0) + 1;
        (state.hitTimes[key] ??= []).push(Date.now());
        if (hasClearance(req)) state.withClearance[key] = (state.withClearance[key] || 0) + 1;
        if (state.apiMode === 'block403') return send(403, { error: 'Forbidden' });
        if (state.apiMode === 'block429') return send(429, { error: 'Too many requests' });
        switch (url.pathname) {
            case '/api/sports/fixtures': {
                const status = url.searchParams.get('status') || 'SCHEDULED';
                const limit = Number(url.searchParams.get('limit')) || 20;
                const fixtures = Array.from({ length: Math.min(limit, TOTAL_FIXTURES) }, (_, i) => fixture(i, status));
                const pagination = { page: 1, limit, total: TOTAL_FIXTURES, totalPages: Math.ceil(TOTAL_FIXTURES / limit) };
                return send(200, { fixtures, pagination }, 150);
            }
            case '/api/sports/live': return send(200, { enabled: true, matches: [fixture(0, 'LIVE')], at: Date.now() });
            case '/api/plain/': return send(200, { plain: true, n: state.hits[key] });
            default: return send(404, { error: 'Not found' });
        }
    }

    // The site. Without cf_clearance every page shows "Just a moment..." which sets the cookie and reloads, like
    // Cloudflare. With it, /home is a Next.js-style page that fetches its data from /api/ on the same origin.
    servers.push([sitePort, http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        if (url.pathname.startsWith('/api/')) return serveApi(req, res, url);
        state.pageHits[url.pathname] = (state.pageHits[url.pathname] || 0) + 1;
        if (state.pageMode === 'block403') {
            res.writeHead(403, { 'content-type': 'text/html' });
            return res.end('<html><head><title>Access denied</title></head><body>Too many requests from your address.</body></html>');
        }
        if (url.pathname === '/favicon.ico') {
            res.writeHead(404);
            return res.end();
        }
        if (url.pathname === '/robots.txt') {
            res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
            return res.end('User-agent: *\nAllow: /\n');
        }
        const cleared = hasClearance(req);
        if (!cleared) state.challengeServes++;
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(cleared
            ? `<!DOCTYPE html><html><head><title>Narobet (mock)</title></head><body><div id="__next">Sports</div>
               <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}},"page":"${url.pathname}","buildId":"mock"}</script>
               <script>${PAGE_CALLS.map((call) => `fetch('${call}').catch(() => {});`).join(' ')}
                 setInterval(() => fetch('${POLLED_CALL}').catch(() => {}), 1000);</script></body></html>`
            : `<html><head><title>Just a moment...</title></head><body><script>
                 setTimeout(() => { document.cookie = 'cf_clearance=mock' + Date.now() + '; path=/; max-age=86400'; location.reload(); }, 1000);
               </script></body></html>`);
    })]);

    // The same API on another port: a different origin from the site.
    servers.push([apiPort, http.createServer((req, res) => {
        state.apiPortRequests++;
        serveApi(req, res, new URL(req.url, 'http://x'));
    })]);

    // Forward proxies for plain http:// targets. Every hostname maps to 127.0.0.1 (e.g. narobet.test).
    const expectedAuth = `Basic ${Buffer.from(proxyAuth).toString('base64')}`;
    for (const proxy of state.proxies) {
        servers.push([proxy.port, http.createServer((req, res) => {
            proxy.requests++;
            if (proxy.mode === 'dead') return req.socket.destroy();
            if (req.headers['proxy-authorization'] !== expectedAuth) {
                res.writeHead(407, { 'proxy-authenticate': 'Basic realm="mock"' });
                return res.end();
            }
            let target;
            try {
                target = new URL(req.url);
            } catch {
                res.writeHead(400);
                return res.end();
            }
            const headers = { ...req.headers };
            delete headers['proxy-authorization'];
            delete headers['proxy-connection'];
            const forward = http.request({ host: '127.0.0.1', port: target.port || 80, path: target.pathname + target.search, method: req.method, headers }, (answer) => {
                res.writeHead(answer.statusCode, answer.headers);
                answer.pipe(res);
            });
            forward.on('error', () => {
                if (!res.headersSent) res.writeHead(502);
                res.end();
            });
            req.pipe(forward);
        })]);
    }

    try {
        await Promise.all(servers.map(([port, server]) => new Promise((resolve, reject) => {
            server.once('error', (err) => reject(Object.assign(err, { message: `mock upstream cannot listen on 127.0.0.1:${port}: ${err.message}` })));
            server.listen(port, '127.0.0.1', resolve);
        })));
    } catch (err) {
        servers.forEach(([, server]) => server.close());
        throw err;
    }

    return {
        state,
        setApiMode: (mode) => { state.apiMode = mode; },
        setPageMode: (mode) => { state.pageMode = mode; },
        setProxyMode: (index, mode) => { state.proxies[index].mode = mode; },
        hits: (key) => state.hits[key] || 0,
        times: (key) => state.hitTimes[key] || [],
        withClearance: (key) => state.withClearance[key] || 0,
        close: () => Promise.all(servers.map(([, server]) => new Promise((resolve) => {
            server.closeAllConnections?.();
            server.close(() => resolve());
        }))),
    };
}
