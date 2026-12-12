// The local relay for this server's own addresses (ADDRESSES ipv4, ipv6, <ip>, <ip>/<bits> - addresses.js). Chrome
// cannot choose the address its connections leave from, so a browser context of such an address uses this relay as its
// proxy, and the relay opens each connection from that address: CONNECT tunnels for https://, plain forwarding for
// http://. It listens on 127.0.0.1 only, and each address is a login of its own (a random token, with a password made
// at startup), so it serves nobody but this process's Chrome.
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { wildcardMatch } from './target.js';

const HOP_HEADERS = ['proxy-authorization', 'proxy-connection'];
const PROXY_AUTH_REQUIRED = 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="mr-z1"\r\n'
    + 'Content-Length: 0\r\nConnection: close\r\n\r\n';

/**
 * The MAP rules of Chrome's --host-resolver-rules in CHROME_EXTRA_ARGS (e.g. "MAP narobet.test 127.0.0.1"): with a proxy,
 * Chrome leaves name lookups to the proxy, so the relay applies them instead. Other rule kinds are ignored.
 */
export function hostRulesFrom(args = []) {
    const rules = [];
    for (const arg of args) {
        const match = /^--host-resolver-rules=(.*)$/.exec(arg);
        if (!match) continue;
        for (const rule of match[1].replace(/^"|"$/g, '').split(',')) {
            const [verb, pattern, target] = rule.trim().split(/\s+/);
            if (verb?.toUpperCase() === 'MAP' && pattern && target) rules.push({ pattern: pattern.toLowerCase(), target });
        }
    }
    return rules;
}

/** "host:port" of a CONNECT request ("[::1]:443" for IPv6) as { host, port }, or null. */
export function splitHostPort(value) {
    const match = /^\[([^\]]+)\]:(\d+)$/.exec(value) || /^([^:]+):(\d+)$/.exec(value);
    if (!match) return null;
    const port = Number(match[2]);
    return port > 0 && port < 65536 ? { host: match[1], port } : null;
}

export class EgressRelay {
    constructor({ hostRules = [], connectTimeoutMs = 15_000, logger = { warn: console.warn } } = {}) {
        Object.assign(this, { hostRules, connectTimeoutMs, logger });
        this.secret = crypto.randomBytes(18).toString('base64url');
        this.binds = new Map(); // token -> { family, address }
        this.server = null;
        this.url = null;
        this.sockets = new Set();
        this.stats = { tunnels: 0, requests: 0, failures: 0, refusedLogins: 0, lastError: null };
    }

    /** Listens on a free port of 127.0.0.1. */
    async start() {
        this.server = http.createServer((req, res) => this.#forward(req, res));
        this.server.on('connect', (req, socket, head) => this.#tunnel(req, socket, head));
        this.server.on('connection', (socket) => {
            this.sockets.add(socket);
            socket.on('close', () => this.sockets.delete(socket));
        });
        this.server.on('clientError', (err, socket) => socket.destroy());
        await new Promise((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(0, '127.0.0.1', resolve);
        });
        this.url = `http://127.0.0.1:${this.server.address().port}`;
        return this;
    }

    /**
     * A login for connections from `bind` ({ family: 4 | 6, address: an address of this server, or null for its main
     * one}): { server, username, password, release() } - the proxy settings of one browser context.
     */
    register(bind) {
        const token = crypto.randomBytes(12).toString('hex');
        this.binds.set(token, { family: bind.family, address: bind.address || null });
        return { server: this.url, username: token, password: this.secret, release: () => this.binds.delete(token) };
    }

    #bindOf(req) {
        const header = String(req.headers['proxy-authorization'] || '');
        const match = /^Basic\s+(.+)$/i.exec(header);
        if (!match) return null;
        const decoded = Buffer.from(match[1], 'base64').toString('utf8');
        const colon = decoded.indexOf(':');
        const token = decoded.slice(0, colon);
        const given = Buffer.from(decoded.slice(colon + 1));
        const expected = Buffer.from(this.secret);
        if (colon < 0 || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
        return this.binds.get(token) || null;
    }

    /** Where to connect for `host`:`port` from `bind`: Chrome's MAP rules applied, the address family pinned. */
    connectOptions(host, port, bind) {
        const name = String(host).toLowerCase();
        const rule = this.hostRules.find((r) => wildcardMatch(r.pattern, name));
        let target = { host, port };
        if (rule) target = splitHostPort(rule.target) ?? { host: rule.target, port };
        return {
            host: target.host,
            port: target.port,
            family: bind.family,
            ...(bind.address ? { localAddress: bind.address } : {}),
            autoSelectFamily: false,
        };
    }

    #fail(err, where) {
        this.stats.failures++;
        this.stats.lastError = { at: new Date().toISOString(), where, message: err.code || err.message };
    }

    #tunnel(req, socket, head) {
        socket.on('error', () => {});
        const bind = this.#bindOf(req);
        if (!bind) {
            if (req.headers['proxy-authorization']) this.stats.refusedLogins++;
            socket.end(PROXY_AUTH_REQUIRED);
            return;
        }
        const target = splitHostPort(req.url);
        if (!target) {
            socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
            return;
        }
        this.stats.tunnels++;
        const upstream = net.connect(this.connectOptions(target.host, target.port, bind));
        let connected = false;
        const timer = setTimeout(() => upstream.destroy(new Error(`no connection to ${req.url} within ${this.connectTimeoutMs / 1000}s`)), this.connectTimeoutMs);
        upstream.once('connect', () => {
            connected = true;
            clearTimeout(timer);
            socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head?.length) upstream.write(head);
            upstream.pipe(socket);
            socket.pipe(upstream);
        });
        upstream.on('error', (err) => {
            clearTimeout(timer);
            this.#fail(err, `CONNECT ${req.url}`);
            if (connected) socket.destroy();
            else socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        });
        socket.on('close', () => upstream.destroy());
    }

    #forward(req, res) {
        const bind = this.#bindOf(req);
        if (!bind) {
            if (req.headers['proxy-authorization']) this.stats.refusedLogins++;
            res.writeHead(407, { 'proxy-authenticate': 'Basic realm="mr-z1"', 'content-length': '0', connection: 'close' });
            res.end();
            return;
        }
        let target;
        try {
            target = new URL(req.url);
        } catch {
            target = null;
        }
        if (target?.protocol !== 'http:') {
            res.writeHead(400, { 'content-length': '0' });
            res.end();
            return;
        }
        this.stats.requests++;
        const headers = { ...req.headers };
        for (const name of HOP_HEADERS) delete headers[name];
        const out = http.request({
            ...this.connectOptions(target.hostname.replace(/^\[|\]$/g, ''), Number(target.port) || 80, bind),
            path: target.pathname + target.search,
            method: req.method,
            headers,
            timeout: this.connectTimeoutMs,
        }, (answer) => {
            res.writeHead(answer.statusCode, answer.headers);
            answer.pipe(res);
        });
        out.on('timeout', () => out.destroy(new Error(`no answer from ${target.host} within ${this.connectTimeoutMs / 1000}s`)));
        out.on('error', (err) => {
            this.#fail(err, `${req.method} ${target.origin}`);
            if (!res.headersSent) res.writeHead(502, { 'content-length': '0' });
            res.end();
        });
        req.pipe(out);
    }

    snapshot() {
        return { url: this.url, logins: this.binds.size, openConnections: this.sockets.size, ...this.stats };
    }

    async close() {
        if (!this.server) return;
        for (const socket of this.sockets) socket.destroy();
        await new Promise((resolve) => this.server.close(() => resolve()));
    }
}
