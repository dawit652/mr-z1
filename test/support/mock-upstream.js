// Mock hulusport for `node test.js --mock`: a site with a Cloudflare-style challenge, a JSON API and
// HTTP forward proxies (Basic auth) - each switchable into failure modes, with counters the checks read.
import http from 'node:http';

export async function startMockUpstream({ sitePort, apiPort, proxyPorts = [], proxyAuth = 'user:pass' }) {
    const state = {
        apiMode: 'ok',        // ok | block403 | block429
        hits: {},             // "path?query" -> upstream calls received
        hitTimes: {},         // "path?query" -> [epoch ms]
        challengeServes: 0,   // times the site answered with its challenge page (no cf_clearance cookie)
        proxies: proxyPorts.map((port) => ({ port, mode: 'ok', requests: 0 })), // mode: ok | dead
    };
    const servers = [];

    // The site: without cf_clearance it shows "Just a moment..." which sets the cookie and reloads, like Cloudflare.
    servers.push([sitePort, http.createServer((req, res) => {
        const cleared = /(^|;\s*)cf_clearance=/.test(req.headers.cookie || '');
        const host = (req.headers.host || '').split(':')[0];
        const apiOrigin = `http://${host === 'site.test' ? 'api.test' : host}:${apiPort}`;
        if (!cleared) state.challengeServes++;
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(cleared
            ? `<html><head><title>Home</title></head><body><script>
                 fetch('${apiOrigin}/player/casino-new/lobby/?device=desktop').catch(() => {});
               </script></body></html>`
            : `<html><head><title>Just a moment...</title></head><body><script>
                 setTimeout(() => { document.cookie = 'cf_clearance=mock' + Date.now() + '; path=/; max-age=86400'; location.reload(); }, 1000);
               </script></body></html>`);
    })]);

    // The API: CORS for the site's origin (no credentials, like the real one).
    servers.push([apiPort, http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        const cors = req.headers.origin ? { 'access-control-allow-origin': req.headers.origin } : {};
        const send = (status, body, delayMs = 0) => setTimeout(() => {
            if (res.destroyed) return;
            res.writeHead(status, { 'content-type': 'application/json', ...cors });
            res.end(JSON.stringify(body));
        }, delayMs);
        const key = url.pathname + url.search;
        state.hits[key] = (state.hits[key] || 0) + 1;
        (state.hitTimes[key] ??= []).push(Date.now());
        if (state.apiMode === 'block403') return send(403, { detail: 'You do not have permission to perform this action.' });
        if (state.apiMode === 'block429') return send(429, { detail: 'Request was throttled.' });
        switch (url.pathname) {
            case '/player/sport/config/': return send(200, { sport_types: [{ id: 1 }, { id: 2 }], categories: [], locale: url.searchParams.get('locale') }, 150);
            case '/player/sport/events/prematch/': return send(200, [{ id: 1, home_competitor: 'A', away_competitor: 'B' }, { id: 2 }]);
            case '/player/casino-new/lobby/': return send(200, [{ id: 1, games: [] }]);
            case '/player/plain/': return send(200, { plain: true, n: state.hits[key] });
            default: return send(404, { detail: 'Not found.' });
        }
    })]);

    // Forward proxies for plain http:// targets. Every hostname maps to 127.0.0.1 (site.test, api.test).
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

    await Promise.all(servers.map(([port, server]) => new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
    })));

    return {
        state,
        setApiMode: (mode) => { state.apiMode = mode; },
        setProxyMode: (index, mode) => { state.proxies[index].mode = mode; },
        hits: (key) => state.hits[key] || 0,
        times: (key) => state.hitTimes[key] || [],
        close: () => Promise.all(servers.map(([, server]) => new Promise((resolve) => {
            server.closeAllConnections?.();
            server.close(() => resolve());
        }))),
    };
}
