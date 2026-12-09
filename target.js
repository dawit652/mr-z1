// What the TARGET_* settings (config/env.js) cover: which upstream URLs /api/fetch may call, and which
// saved cookies belong to the target site. Shared by proxy.js and scripts/discover.js.

/**
 * The path of `url` below `apiBase` (TARGET_API_BASE) - what to pass as /api/fetch?endpoint=, without the
 * query string - or null when `url` is not under it (another origin, or outside the base's path).
 */
export function endpointPathUnder(url, apiBase) {
    const u = url instanceof URL ? url : new URL(url);
    const base = new URL(apiBase);
    if (u.origin !== base.origin) return null;
    const basePath = base.pathname.replace(/\/+$/, '');
    if (!basePath) return u.pathname;
    if (u.pathname !== basePath && !u.pathname.startsWith(`${basePath}/`)) return null;
    return u.pathname.slice(basePath.length) || '/';
}

/** The hostnames a session talks to: the site's and the API's. */
export const targetHosts = ({ TARGET_ORIGIN, TARGET_API_BASE }) => [...new Set([new URL(TARGET_ORIGIN).hostname, new URL(TARGET_API_BASE).hostname])];

/** Whether a (Puppeteer) cookie is sent to one of `hosts` - false for cookies saved for another site. */
export function cookieForHosts(cookie, hosts) {
    const domain = String(cookie?.domain || '').replace(/^\./, '').toLowerCase();
    return Boolean(domain) && hosts.some((host) => host === domain || host.endsWith(`.${domain}`));
}
