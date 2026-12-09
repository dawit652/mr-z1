# Running mr-hulu1 on a server

`start.js` runs `proxy.js` and restarts it if it crashes or stops responding. The files here make
the operating system start `start.js` at boot and restart it if it ever stops, so the proxy comes
back by itself after a server restart.

Settings go in `proxy.env` in the project folder (copy `proxy.env.example`). Logs are written to
`logs/proxy-<port>.log`; saved cookies to `.proxy-state/cookies.json`.

By default the proxy only listens on `127.0.0.1`, which is right when the programs using it run on
the same server. To reach it from other machines, set `HOST=0.0.0.0` **and** `PROXY_TOKEN` (the
proxy refuses to start exposed without a token), and limit the port with the server's firewall.

## Linux (systemd)

1. Install Node.js 20 or newer and Google Chrome (`google-chrome-stable`).
2. Copy the project to `/opt/mr-hulu1` and install dependencies (the system Chrome is used, so
   Puppeteer's own download can be skipped):

   ```bash
   cd /opt/mr-hulu1 && PUPPETEER_SKIP_DOWNLOAD=1 npm install --omit=dev
   ```

3. Create the service user and give it the folder:

   ```bash
   sudo useradd --system --home-dir /opt/mr-hulu1 --shell /usr/sbin/nologin mrhulu1
   sudo chown -R mrhulu1: /opt/mr-hulu1
   ```

4. Create `/opt/mr-hulu1/proxy.env` containing at least `CHROME_PATH=/usr/bin/google-chrome-stable`.
5. Install and start the service:

   ```bash
   sudo cp deploy/mr-hulu1.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now mr-hulu1
   ```

6. Check it: `systemctl status mr-hulu1`, `curl -s 127.0.0.1:8080/health`, `journalctl -u mr-hulu1 -f`.

Stop: `sudo systemctl stop mr-hulu1`. Don't start at boot: `sudo systemctl disable mr-hulu1`.

## Windows

1. Install Node.js 20 or newer and Google Chrome.
2. Copy the project to a folder such as `C:\mr-hulu1` and run `npm install` in it.
3. Optional: create `proxy.env` (e.g. `CHROME_PATH=...` if Chrome is installed elsewhere).
4. In an elevated PowerShell in the project folder:

   ```powershell
   powershell -ExecutionPolicy Bypass -File deploy\install-windows-task.ps1
   ```

   This registers the scheduled task `mr-hulu1`: it runs `node start.js` as SYSTEM at every boot,
   with no login needed, and retries every 5 minutes if it is ever not running.

5. Check it: `Invoke-RestMethod http://127.0.0.1:8080/health`, and `logs\proxy-8080.log`.

Pause: `Disable-ScheduledTask mr-hulu1; Stop-ScheduledTask mr-hulu1`.
Remove: `Unregister-ScheduledTask mr-hulu1 -Confirm:$false`.

## After a reboot

`GET /health` shows `"status": "ready"` once the session is warm (usually within a minute; faster
when `cookies.json` still holds a valid Cloudflare clearance). Until then requests wait for it or
get `503` with `Retry-After`. If hulusport.com is unreachable at boot, the proxy keeps retrying on
its own with backoff.

---

# Operational playbook

The examples use `curl`. In Windows PowerShell type `curl.exe` (plain `curl` is a different command
there). If `PROXY_TOKEN` is set, add `-H "X-Proxy-Token: <token>"` to every call.

## Endpoints

| Endpoint | What it tells you / does |
|---|---|
| `GET /health` | Overall `status`: `ready`, `degraded` (circuit open, 403/429 backoff, or proxies all benched), `warming`, `down` |
| `GET /metrics` | Per-endpoint counters, upstream latency, 403/429 rate, pacing, backoff, circuit breaker |
| `GET /session/status` | Cloudflare clearance present / expiry, last verified, session age, backoff state |
| `GET /health/proxies` | Every proxy: status, failures, bench time left, its session |
| `POST /health/proxies/<host:port>/unbench` | Put a benched proxy back into rotation (`all` for every one) |
| `POST /health/proxies/reload` | Re-read `proxies.txt` without a restart |
| `POST /session/refresh` | Rebuild the session now (see below) |

`POST` endpoints change state, so they need the header `X-Proxy-Admin: 1`. Without it they answer
`403` - which also stops a web page open on the server from triggering them.

## Proxy modes

Set `PROXY_MODE` in `proxy.env` and restart:

- `direct` (default): calls leave from this server; `proxies.txt` is not read.
- `pool`: the first healthy proxy in `proxies.txt` carries everything; the next one takes over while it is benched.
- `round-robin`: healthy proxies take turns.
- `random`: a random healthy proxy for each call.

Each proxy gets its own browser session and cookies (a Cloudflare clearance only works from the IP
that earned it). A proxy is **benched** after `PROXY_FAIL_THRESHOLD` (3) failures in a row -
connection or proxy errors, timeouts - for `PROXY_BENCH_MINUTES` (10). After that it gets one more
call; success puts it back, failure benches it again. When every proxy is benched, calls go
**direct** from this server and responses carry `X-Proxy: fallback` (otherwise `X-Proxy` names the
proxy used). `/health` shows `degraded` while that lasts.

403 and 429 answers are **not** proxy failures and never switch proxy: they mean the site is
pushing back, and every route backs off together (below).

## How to add a proxy

1. Add a line to `proxies.txt` (format in `proxies.example.txt`):
   `http://user:password@host:port` - http or https only, special characters in the password URL-encoded.
2. First time: set `PROXY_MODE=pool` (or `round-robin` / `random`) in `proxy.env` and restart the service.
   Later additions don't need a restart:

   ```bash
   curl -s -X POST -H "X-Proxy-Admin: 1" 127.0.0.1:8080/health/proxies/reload
   ```

   The answer lists what was added, removed or changed, and any line it couldn't read.
3. Check `GET /health/proxies`: the new `host:port` should show `"status": "healthy"` and, after its
   first use, a warm `session`. A bad line or wrong password shows up as failures with `lastError`.

To remove a proxy, delete its line and reload. Its session closes; its saved cookies stay in `cookies.json`.

## How to unbench a proxy

When a proxy was benched for a reason you have fixed (provider outage, wrong password):

```bash
curl -s -X POST -H "X-Proxy-Admin: 1" 127.0.0.1:8080/health/proxies/203.0.113.10:8000/unbench
curl -s -X POST -H "X-Proxy-Admin: 1" 127.0.0.1:8080/health/proxies/all/unbench
```

Ids are `host:port`, exactly as `GET /health/proxies` lists them. If the proxy still fails, it is
benched again after `PROXY_FAIL_THRESHOLD` failures - unbenching never hides a real problem for long.

## How to force a session refresh

```bash
curl -s -X POST -H "X-Proxy-Admin: 1" 127.0.0.1:8080/session/refresh                       # the route in use
curl -s -X POST -H "X-Proxy-Admin: 1" "127.0.0.1:8080/session/refresh?route=all"           # every route with a session
curl -s -X POST -H "X-Proxy-Admin: 1" "127.0.0.1:8080/session/refresh?route=203.0.113.10:8000"
curl -s -X POST -H "X-Proxy-Admin: 1" "127.0.0.1:8080/session/refresh?resetBackoff=1"      # also lift a 403/429 pause
```

A refresh loads hulusport.com in a new page (that is traffic to the site) and swaps it in when it is
ready; requests keep using the old page until then. Sessions also refresh on their own: every
`SESSION_MAX_AGE_MIN`, when the clearance cookie expires, and when the watchdog finds a page stuck.
Only use `resetBackoff=1` after changing something (e.g. a new proxy or a slower pace) - otherwise
the next calls are likely blocked again and the pause starts over.

## How to read /metrics

```bash
curl -s 127.0.0.1:8080/metrics
```

- `totals` and `endpoints["/player/..."]` - per endpoint (by path, without the query string):
  - `requests`: calls to `/api/fetch` for that path.
  - `cacheHits` / `cacheMisses` / `coalesced` / `staleServed`: how they were answered. A high
    `staleServed` means clients are getting old data - see `backoff` and `circuitBreaker`.
  - `upstreamCalls`, `upstream200`, `upstream4xx` (by code, e.g. `{"403": 2, "404": 1}`),
    `upstream5xx`, `upstreamErrors` (network/proxy), `upstreamTimeouts`.
  - `latencyMs`: upstream call time, not counting pacing waits - `avg` over all calls, `p50`/`p95` over the most recent 500.
  - `breakerTrips`: how often failures on this path opened the circuit.
- `blockRate`: share of 403/429 among upstream answers over the last `BLOCK_WARN_WINDOW_MIN`
  minutes. Above `BLOCK_WARN_PCT` (with at least `BLOCK_WARN_MIN_SAMPLES` answers) the log gets
  `WARN [telemetry] upstream 403/429 rate is ...` - the first sign that access is degrading.
- `backoff`: `open`, `backoff` (waiting 5s/15s/60s after a block) or `paused` (10 minutes), with
  `consecutiveBlocks` and `retryInSec`.
- `circuitBreaker`: `closed` is normal; `open` means repeated network errors, timeouts or 5xx.
- `pacing`: `minIntervalMs`, `jitterMs`, how many calls are `waiting`, and the most recent ones.
- `proxies`: mode, available/benched, and whether calls are falling back to direct.

What to do about common patterns:

| You see | Likely cause | Do |
|---|---|---|
| `WARN [telemetry] ... 403/429 rate` | The site is limiting you | Raise `REQUEST_MIN_INTERVAL_MS`, lengthen cache times, check if one proxy's IP is burned (`/health/proxies`) |
| `CRITICAL [backoff] ... pausing ALL upstream calls` | 4 blocks in a row | Wait out the pause; investigate before `resetBackoff=1` |
| `upstream4xx` has `404` | An endpoint moved | Compare with `GET /api/observed` |
| `upstreamErrors` / `upstreamTimeouts` rising | Network or proxy trouble | `GET /health/proxies` - look for `failing` / `benched` |
| `pacing.waiting` stays high | More uncached calls than the pace allows | Longer cache times, fewer distinct endpoints, or a smaller `REQUEST_MIN_INTERVAL_MS` if the site tolerates it |
| `latencyMs.p95` climbing | The site or a proxy is slow | Compare endpoints and proxies |

## How 403 / 429 are handled

Every upstream 403 or 429 closes the gate for **all** upstream calls: 5 s after the first, 15 s
after the second, 60 s after the third in a row, then a 10-minute pause with a `CRITICAL` log from
the fourth on. Calls arriving while the gate is closed wait if that fits in their 45 s budget;
otherwise they get a cached copy (`X-Cache: STALE`, `Age` header, up to `PAUSE_STALE_MAX_MIN` old)
or `503` with `Retry-After` when nothing is cached. `&fresh=1` never gets stale data. Five upstream
200s in a row reset the count. No traffic goes to the site during a pause - not even session
refreshes - unless you force one.

## Testing

```bash
npm run test:unit       # the modules on their own (node --test), a few seconds
node test.js --mock     # everything against a local mock site, API and proxies (~3 min, ports 18300-18324)
node test.js            # against the running proxy and the live site (about 30 extra upstream calls)
node test.js --quick    # live, without the pacing checks
```
