// proxies.txt: the proxies that ADDRESSES' "proxies" stands for (addresses.js) - one per line:
//   http://user:pass@host:port                  a proxy (credentials optional)
//   http://user-{session}:pass@host:port        a rotating gateway: each new session id is a new exit address, so a
//                                               refused one is replaced by a fresh one (the provider's sticky-session
//                                               syntax goes around {session}: user-session-{session}, user_session-...)
// Blank lines and lines starting with # are ignored, a trailing "  # comment" is allowed. HTTP answers from the site -
// 403/429 included - are not proxy failures: refusals rest the address that got them (addresses.js).

/** Where a gateway line takes its session id (letters and digits, which every provider's username syntax accepts). */
export const SESSION_PLACEHOLDER = '{session}';
const SAMPLE_SESSION = 's0';

/**
 * Parses proxies.txt. Returns { entries, errors } - invalid lines are reported, never fatal. An entry is
 * { id: 'host:port', line, kind: 'proxy' | 'gateway', server, username, password, template }: `template` is the line
 * of a gateway ({session} where the session id goes; credentials() of addresses.js fills it), null for a proxy.
 */
export function parseProxyList(text) {
    const entries = [];
    const errors = [];
    const lineOf = new Map();
    String(text ?? '').split(/\r?\n/).forEach((rawLine, index) => {
        const line = index + 1;
        const value = rawLine.replace(/^﻿/, '').replace(/\s+#.*$/, '').trim();
        if (!value || value.startsWith('#')) return;
        if (!value.includes('://')) {
            errors.push({ line, message: 'missing http:// - expected http://user:pass@host:port' });
            return;
        }
        const gateway = value.includes(SESSION_PLACEHOLDER);
        const authority = value.slice(value.indexOf('://') + 3).split('/')[0];
        if (authority.slice(authority.lastIndexOf('@') + 1).includes(SESSION_PLACEHOLDER)) {
            errors.push({ line, message: '{session} goes in the username or password, not in the host or port' });
            return;
        }
        let url;
        try {
            url = new URL(value.replaceAll(SESSION_PLACEHOLDER, SAMPLE_SESSION));
        } catch {
            errors.push({ line, message: 'not a valid URL - expected http://user:pass@host:port' });
            return;
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            errors.push({ line, message: `${url.protocol.slice(0, -1)} proxies are not supported - use http:// or https:// (Chrome can't log in to SOCKS proxies)` });
            return;
        }
        const port = url.port || (url.protocol === 'https:' ? '443' : '80');
        const id = `${url.hostname}:${port}`;
        if (lineOf.has(id)) {
            errors.push({ line, message: `${id} is already listed on line ${lineOf.get(id)} - ignored` });
            return;
        }
        lineOf.set(id, line);
        entries.push({
            id,
            line,
            kind: gateway ? 'gateway' : 'proxy',
            server: `${url.protocol}//${url.hostname}:${port}`,
            username: gateway ? '' : decodeURIComponent(url.username),
            password: gateway ? '' : decodeURIComponent(url.password),
            template: gateway ? value : null,
        });
    });
    return { entries, errors };
}

/** The username and password of a gateway line (`template`) for one session id. */
export function sessionCredentials(template, session) {
    const url = new URL(template.replaceAll(SESSION_PLACEHOLDER, session));
    return { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
}
