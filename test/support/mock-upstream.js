// Fake narobet.bet for `node test.js --mock` (no live network calls): a Next.js-style site whose /home page
// loads JSON from its own /api/ routes, behind a Cloudflare-style challenge; the same API on a second port
// (cross-origin, for TARGET_API_BASE on another host); and HTTP forward proxies (Basic auth) - each switchable
// into failure modes, with counters the checks read.
import http from 'node:http';

// A small match list, and a large one (over the 20 KB scripts/discover.js lists by default).
const MATCHES = [
    { id: 101, sport: 'football', league: 'Mock League', home: 'Red Lions', away: 'Blue Rivers', kickoff: '2026-12-12T13:00:00Z', odds: { home: 1.85, draw: 3.3, away: 4.2 } },
    { id: 102, sport: 'football', league: 'Mock League', home: 'Green Hills', away: 'Gold Stars', kickoff: '2026-12-12T15:00:00Z', odds: { home: 2.4, draw: 3.1, away: 2.9 } },
    { id: 103, sport: 'basketball', league: 'Mock Cup', home: 'Iron Hawks', away: 'Silver Owls', kickoff: '2026-12-12T18:30:00Z', odds: { home: 1.6, away: 2.3 } },
];
const EVENTS = Array.from({ length: 250 }, (_, i) => ({
    id: 1000 + i, sport: 'football', league: `Mock League ${1 + (i % 12)}`, home: `Home Team ${i}`, away: `Away Team ${i}`,
    kickoff: new Date(Date.UTC(2026, 11, 12, 12) + i * 15 * 60_000).toISOString(),
    odds: { home: 1.5 + (i % 7) / 4, draw: 3 + (i % 5) / 5, away: 2 + (i % 9) / 3 },
}));

const hasClearance = (req) => /(^|;\s*)cf_clearance=/.test(req.headers.cookie || '');

export async function startMockUpstream({ sitePort, apiPort, proxyPorts = [], proxyAuth = 'user:pass' }) {
    const state = {
        apiMode: 'ok',         // ok | block403 | block429
        hits: {},              // "path?query" -> API calls received (on either port)
        hitTimes: {},          // "path?query" -> [epoch ms]
        withClearance: {},     // "path?query" -> API calls that carried the cf_clearance cookie
        apiPortRequests: 0,    // API calls that came to the cross-origin port
        challengeServes: 0,    // times a page answered with its challenge (no cf_clearance cookie)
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
            case '/api/sports/matches': return send(200, { matches: MATCHES, locale: url.searchParams.get('locale') }, 150);
            case '/api/sports/events': return send(200, { events: EVENTS, total: EVENTS.length, locale: url.searchParams.get('locale') });
            case '/api/plain/': return send(200, { plain: true, n: state.hits[key] });
            default: return send(404, { error: 'Not found' });
        }
    }

    // The site. Without cf_clearance every page shows "Just a moment..." which sets the cookie and reloads, like
    // Cloudflare. With it, /home is a Next.js-style page that fetches its data from /api/ on the same origin.
    servers.push([sitePort, http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        if (url.pathname.startsWith('/api/')) return serveApi(req, res, url);
        if (url.pathname === '/favicon.ico') {
            res.writeHead(404);
            return res.end();
        }
        const cleared = hasClearance(req);
        if (!cleared) state.challengeServes++;
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(cleared
            ? `<!DOCTYPE html><html><head><title>Narobet (mock)</title></head><body><div id="__next">Sports</div>
               <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}},"page":"${url.pathname}","buildId":"mock"}</script>
               <script>
                 fetch('/api/sports/matches?locale=en').catch(() => {});
                 fetch('/api/sports/events?locale=en').catch(() => {});
               </script></body></html>`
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
