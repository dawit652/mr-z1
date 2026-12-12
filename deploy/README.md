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
get `503` with `Retry-After`. If the target site is unreachable at boot, the proxy keeps retrying on
its own with backoff.

## Changing target

Three settings in `proxy.env` say which site the proxy serves. Restart after changing them.

| Setting | Default | What it is |
|---|---|---|
| `TARGET_ORIGIN` | `https://narobet.bet` | The site: scheme and host, no path. `/fetch?url=` only accepts URLs on it. |
| `TARGET_HOME_PATH` | `/home` | The page every session loads (warmup and refreshes): `TARGET_ORIGIN` + `TARGET_HOME_PATH`. |
| `TARGET_PARK_PATH` | `/robots.txt` | Where a warm session page then waits: a plain file of the same site, so the site's own scripts stop running (narobet.bet's home page polls its live API every 5 s, ~720 requests an hour). `off` keeps the page on the home page. If it is not a plain file (HTML, 404) the log says so and pages stay on the home page. |
| `TARGET_API_BASE` | `TARGET_ORIGIN` | `/api/fetch?endpoint=/path` calls `TARGET_API_BASE` + `/path`. Set it when the API is on another host or under a fixed path (e.g. `https://narobet.bet/api`); endpoints can't leave it. |

`WARMUP_URL` and `API_ORIGIN` from earlier versions stop the proxy at startup with a message naming
their replacement - delete them from `proxy.env`. Saved cookies of the previous site are not put back
(the log says so); `cookies.json` holds the new site's after the first warmup.

**1. Find the endpoint.** One page load, like a session warmup, straight from this server (the proxy
can keep running):

```bash
node scripts/discover.js            # or: node test.js --discover
```

It lists every XHR/fetch answer of the home page that is JSON and larger than 20 KB - path, method,
size and top-level shape (array length or object keys) - largest first, and prints a ready-made
`curl` line for the first one. `--path /sports` loads another page of the site instead; `--min-kb 0`
lists every JSON answer, small ones included; `--wait-ms 20000` waits longer for data the page loads
late. When nothing JSON shows up, its notes say whether the page gets its data another way (React
Server Components data, or embedded in the HTML). Only GET endpoints under `TARGET_API_BASE` can be
served.

**2. Try it through the proxy** with that `curl` line, or with the end-to-end checks:

```bash
node test.js "/api/<path>?<query>"
```

The proxy passes the endpoint's JSON through as it is; parsing it is up to the caller.

**3. Give it a cache rule** in `proxy.env`, then restart:

```ini
CACHE_SPORTS_PREFIX=/api/sports/fixtures    # the start of the endpoint's path, without the ?query
CACHE_SPORTS_TTL_MS=10000                   # reuse a response this long
CACHE_SPORTS_STALE_MS=120000                # and serve it this much longer while upstream fails (X-Cache: STALE)
```

The prefix is compared with the `?endpoint=` path without its query string, so `?locale=` and
`?device=` variants all fall under the rule (each variant is still cached separately). `GET /health`
lists the active rules under `cache.rules`, and a repeated call answers `X-Cache: HIT`. Endpoints
without a rule are never cached; rules for more endpoints go in `CACHE_RULES` in `proxy.js`.

### narobet.bet's endpoints

Found with discovery on 2026-12-10. Scheduled matches and match results come from the same endpoint,
picked by `status`; both answer `{ fixtures: [...], pagination: { page, limit, total, totalPages } }`,
and every fixture has `homeTeam`, `awayTeam`, `league`, `status`, `kickoffAt`, `homeScore`,
`awayScore`, `minute` and `odds` (scores are `null` until kickoff).

| Data | `?endpoint=` value |
|---|---|
| Scheduled matches | `/api/sports/fixtures?status=SCHEDULED&limit=500&date=2026-12-10&sportSlug=football` |
| Match results | `/api/sports/fixtures?status=FINISHED&limit=500&date=2026-12-09&sportSlug=football` |
| Matches in play | `/api/sports/live` (no cache rule: every call goes upstream) |

`CACHE_SPORTS_PREFIX=/api/sports/fixtures` covers both lists, every day and sport. `date` is a
calendar day in local time, not UTC: at 23:13 UTC on 9 December the site asked for 2026-12-10.
URL-encode the whole `?endpoint=` value (`encodeURIComponent`) - unencoded, everything after its first
`&` is read as a parameter of the proxy's own and never reaches narobet.bet:

```bash
curl -s "127.0.0.1:8080/api/fetch?endpoint=%2Fapi%2Fsports%2Ffixtures%3Fstatus%3DFINISHED%26limit%3D500%26date%3D2026-12-09%26sportSlug%3Dfootball"
```

---

# Operational playbook

The examples use `curl`. In Windows PowerShell type `curl.exe` (plain `curl` is a different command
there). If `PROXY_TOKEN` is set, add `-H "X-Proxy-Token: <token>"` to every call.

## Endpoints

| Endpoint | What it tells you / does |
|---|---|
| `GET /health` | Overall `status`: `ready`, `degraded` (lasting trouble only: every address refused and resting, the 10-minute pause after refusals in a row, the circuit opening a second time, or proxies all benched), `warming`, `down`. A refusal while another address takes over, or a single 403/429 with one address (gate closed 1-3 min, cached data served meanwhile), stays `ready` - see `addresses` and `upstream.backoff` |
| `GET /metrics` | Per-endpoint counters, upstream latency, 403/429 rate, pacing, backoff, circuit breaker, addresses |
| `GET /session/status` | Cloudflare clearance present / expiry, last verified, session age, backoff state |
| `GET /health/addresses` | Every address: status (`healthy`, `resting` after a refusal, `benched` after connection failures), refusals and what the site said, rest time left, its session (also at `/health/proxies`) |
| `POST /health/addresses/rotate[?id=<id>]` | Move calls off an address now (default: the one in use): it rests, or a gateway session / prefix address is replaced |
| `POST /health/addresses/unbench?id=<id>` | End an address's rest or bench now (`all` for every one; also `/health/proxies/<host:port>/unbench`) |
| `POST /health/proxies/reload` | Re-read `proxies.txt` without a restart |
| `POST /session/refresh` | Rebuild the session now (see below) |

`POST` endpoints change state, so they need the header `X-Proxy-Admin: 1`. Without it they answer
`403` - which also stops a web page open on the server from triggering them.

## Addresses: automatic change of address

narobet.bet bans the address calls come from - for 15-25 minutes, with a plain `403 Forbidden` page -
after too many calls (11 Dec 2026). With one address that is an outage: every call waits (see "How
403 / 429 are handled"). With more than one, it is not: the refused address **rests** and the next one
takes over at once, within the same call. `ADDRESSES` in `proxy.env` lists them in order of preference:

| Item | The calls come from |
|---|---|
| `direct` | this server, as its network routes it (Chrome's own connection - IPv6 first when the server has it) |
| `ipv4`, `ipv6` | this server over IPv4 only / IPv6 only |
| `2a02:c207:1:2::10`, `203.0.113.7` | this server, from that address - an extra address on its network interface |
| `2a02:c207:1:2::/64` | this server, from a fresh random address of that prefix each time one is needed (the prefix must reach the server, below) |
| `proxies` | every line of `proxies.txt`: proxies, and rotating gateways - a line with `{session}`, where each new session id is a new exit address (`proxies.example.txt`) |

```ini
ADDRESSES=ipv6,ipv4,proxies
```

- A refused address (a 403/429 that is not a Cloudflare challenge) rests for `ADDRESS_REST_MIN` (25),
  doubling each time it is refused again when it comes back, up to `ADDRESS_REST_MAX_MIN` (240); a
  `Retry-After` that asks for longer is honoured. A 2xx answer ends its run of refusals.
- A generated address (a gateway session, a prefix address) is dropped instead and a fresh one takes
  its place. When `ADDRESS_FRESH_TRIES` (3) fresh ones in a row are refused - the site refuses the whole
  range - it rests like any other address.
- `PROXY_MODE` says how calls spread: `pool` (the default with `ADDRESSES`) - the first available
  address carries every call and an earlier one takes over again once its rest is over; `round-robin` -
  they take turns; `random`.
- `ADDRESS_STANDBY` (1) addresses behind the one in use keep a warm session, so a change of address
  costs no page load: the call that was refused is answered from the next address in well under a second.
- The **call budget** (`UPSTREAM_MAX_CALLS` per `UPSTREAM_WINDOW_MIN`) stays one for all addresses:
  changing address never means more calls to the site, only that a ban is no longer an outage.
- `/health` stays `ready` while an address takes over; it says `degraded` only when every address
  rests (cached data is served meanwhile, as during a pause). Each change is logged:
  `WARN [addresses] direct refused (403, /api/sports/fixtures: text/html, "403 Forbidden") - it rests 25 min; calls move to 2a02:...`,
  and when none is left: `CRITICAL [addresses] every address is resting after refusals ...`.
- Every address has its own browser session and cookies (a Cloudflare clearance only works from the IP
  that earned it). This server's own addresses other than `direct` go through a small relay inside the
  proxy on `127.0.0.1` (Chrome cannot choose the address it sends from); `/health/addresses` shows it.

Without `ADDRESSES`, `PROXY_MODE=direct` (the default) is this server alone, and `pool`, `round-robin`
or `random` use `proxies.txt` with this server as the last resort (`X-Proxy: fallback`), as before.

**Which addresses this server has.** At the server prompt:

```bash
ip -6 addr show scope global
curl -6 -s -o /dev/null -w 'ipv6 %{http_code}\n' https://narobet.bet/robots.txt
curl -4 -s -o /dev/null -w 'ipv4 %{http_code}\n' https://narobet.bet/robots.txt
```

Two `200`s: `ADDRESSES=ipv6,ipv4` gives two addresses at no cost. More from the server's IPv6 block
(a VPS usually comes with a /64): add a few addresses of it to the interface and list them - for example
`ip -6 addr add 2a02:c207:1:2::10/64 dev eth0` (lost at reboot: put them in the server's netplan file to
keep them), then `curl -6 --interface 2a02:c207:1:2::10 -s -o /dev/null -w '%{http_code}\n' https://narobet.bet/robots.txt`
must answer `200`. A whole prefix (`2a02:c207:1:2::/64`) needs it routed to the server
(`sysctl -w net.ipv6.ip_nonlocal_bind=1` and `ip -6 route add local 2a02:c207:1:2::/64 dev lo`) - and,
where the provider only puts the /64 on the link, an NDP proxy such as `ndppd` answering for it; test
with a random address of it as above. If the site bans a whole /64 at once, the addresses of one prefix
go down together, and only IPv4, IPv6 and proxies are really different addresses.

An address whose connections fail (proxy down, no route) is **benched** after `PROXY_FAIL_THRESHOLD` (3)
failures in a row for `PROXY_BENCH_MINUTES` (10), and gets one more try afterwards. Benching only steers
calls to addresses that work: when every address is benched, the one whose bench ends first is still
tried (with `proxies.txt` alone, this server is the last resort instead).

## How to add a proxy

1. Add a line to `proxies.txt` (format in `proxies.example.txt`):
   `http://user:password@host:port` - http or https only, special characters in the password URL-encoded.
   For a provider's rotating gateway, put `{session}` where its sticky-session id goes, e.g.
   `http://customer-USER-sessid-{session}:PASSWORD@gate.provider.example:7777`.
2. First time: add `proxies` to `ADDRESSES` (e.g. `ADDRESSES=ipv6,ipv4,proxies`) - or set `PROXY_MODE=pool`
   (or `round-robin` / `random`) for proxies alone - in `proxy.env`, and restart the service.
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

A refresh loads the target's home page (`TARGET_ORIGIN` + `TARGET_HOME_PATH`) in a new page (that
is traffic to the site: about 30 requests for narobet.bet, see "Lean warmups"), parks it on `TARGET_PARK_PATH`, and swaps
it in when it is ready; requests keep using the old page until then. If the new page fails - the
site refuses it (403/429), or Chrome had to be replaced - the old page keeps serving and the refresh
is tried again later. Sessions also refresh on their own: every `SESSION_MAX_AGE_MIN` (6 h), when
the clearance cookie expires, and when the watchdog finds a page stuck - never while the 403/429
gate is closed.
Only use `resetBackoff=1` after changing something (e.g. a new proxy or a slower pace) - otherwise
the next calls are likely blocked again and the pause starts over.

## How to read /metrics

```bash
curl -s 127.0.0.1:8080/metrics
```

- `totals` and `endpoints["/api/..."]` - per endpoint (by upstream path, without the query string):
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
- `backoff`: `open`, `backoff` (waiting 1 min / 3 min after a refusal) or `paused` (10 minutes), with
  `consecutiveBlocks`, `retryInSec` and `lastBlock.detail` - what the refusal said (endpoint, content
  type, Retry-After, page title or message).
- `circuitBreaker`: `closed` is normal; `open` means repeated network errors, timeouts or 5xx.
- `pacing`: `minIntervalMs`, `jitterMs`, how many calls are `waiting`, and the most recent ones.
- `budget`: the call cap - `maxCalls` per `windowMin`, of which `reservedForPriority` only go to priority calls; how
  many are `used` now and how many calls are `queued` for a slot; `nextFreeInSec` / `nextPriorityFreeInSec` until the
  next slot for each kind; how many calls it has `refused` and how many API calls of loading session pages it has
  `charged` since start (also under `upstream.budget` in `/health`).
- `proxies`: mode, available/benched, and whether calls are falling back to direct.

What to do about common patterns:

| You see | Likely cause | Do |
|---|---|---|
| `WARN [telemetry] ... 403/429 rate` | The site is limiting you | Raise `REQUEST_MIN_INTERVAL_MS`, lengthen cache times, check if one proxy's IP is burned (`/health/proxies`) |
| `CRITICAL [backoff] ... pausing ALL upstream calls` | 3 refusals in a row | Wait out the pause; the `upstream answered 403 (...)` lines say what refused you; investigate before `resetBackoff=1` |
| `upstream4xx` has `404` | An endpoint moved | Compare with `GET /api/observed`, or run `node scripts/discover.js` |
| `upstreamErrors` / `upstreamTimeouts` rising | Network or proxy trouble | `GET /health/proxies` - look for `failing` / `benched` |
| `pacing.waiting` stays high | More uncached calls than the pace allows | Longer cache times, fewer distinct endpoints, or a smaller `REQUEST_MIN_INTERVAL_MS` if the site tolerates it |
| `[budget] 22 calls to the site in the last 5 min (the last 3 of 25 kept for priority calls)` | Callers ask for more than the cap | Normal under load: extra calls get 503 and come again next round; lists still get their slots. Raise `UPSTREAM_MAX_CALLS` only if the site has stopped refusing |
| `budget.queued` stays above 0 | Callers wait for slots | Normal for a few seconds after each read; for longer, callers ask for more than the cap allows |
| `latencyMs.p95` climbing | The site or a proxy is slow | Compare endpoints and proxies |

## The call budget

Pacing spaces calls out; the budget caps how many there are: at most `UPSTREAM_MAX_CALLS` (25) API
calls to the site in any `UPSTREAM_WINDOW_MIN` (5) minutes, whatever the callers ask.

Calls queue for a slot in arrival order, and **priority calls go first**: those whose endpoint starts
with one of `UPSTREAM_PRIORITY_ENDPOINTS` (default `/api/sports/fixtures?` - a whole day's match list,
hundreds of matches with their main prices, where a detail is one match), or that send
`X-Proxy-Priority: high`. `UPSTREAM_RESERVED_CALLS` of the slots (default 3, at most a fifth of the
cap) only ever go to priority calls, so details can never use up what the lists need. Waiting calls
are served one per freed slot instead of racing for it, and a slot booked for a call that then never
went out (no session yet, the 403/429 gate closed, the deadline came) is given back at once. The API
calls a session page makes itself while it loads count too (`charged`): the site counts them as well.

A call that would go over waits in the queue when its slot frees within its time; otherwise nothing is
sent, and it gets a cached copy still inside its rule's normal stale window (`X-Cache: STALE`,
`X-Stale-Reason: upstream call budget used up ...`) or `503` with `Retry-After` - at once, not after
waiting. For Nahubet: its match lists go first and have slots of their own, so its reads go on even
when its results cross-check has used the budget; match details are re-read every 10 minutes or more,
so they get the `503`, Nahubet stops its detail reads for that round (soonest kickoffs come first, so
far-off matches wait) and its last prices keep their real age. The log says `[budget] ...` at most
once a minute.

Why: on 11 Dec 2026, with the session page parked, narobet.bet still banned the server for 15-25
minutes after about 40 calls every 5 minutes - a timed ban that silence did not lift. Its block page
is a plain `403 Forbidden`. Before the queue, waiting calls all woke when a slot freed and one won at
random, so a day's list could lose its slot to one match's detail and fail.

## Lean warmups

A session page only holds the site's origin and cookies for API calls, so it loads the home page
without what it never needs, blocked inside Chrome (DevTools request blocking: a blocked request never
leaves the browser):

- `SESSION_BLOCK_URLS` - for the page's whole life: images (`/_next/image`, `*.png` ...), fonts, media,
  analytics.
- `WARMUP_BLOCK_URLS` - only while it loads, until it is parked: the front-end's page prefetches
  (`?_rsc=`) and the site's data calls for what the home page shows (`/api/sports/*`, `/api/bonus/*`
  ...). The calls that set the session's cookies (`/api/device`, `/api/auth/session`) still go out.
  Lifted before the session serves a call, so `/api/fetch` can ask for any endpoint.

Measured on narobet.bet (11 Dec 2026): a full home page load sent ~100 requests to the site and never
went quiet, so every warmup took its full 15 s of waiting while the page kept polling; with the
blocking, 32 requests (4 of them API calls) and ready in a few seconds, with the same cookies and a
working API call. During a Cloudflare challenge only the data calls stay blocked; the challenge loads
whatever it needs.
`/api/observed` still lists the calls the page wanted to make, as `blocked: true`. Patterns are
comma-separated, `*` matches anything; `off` turns a list off. A pattern that would match the home or
park page itself is left out with a warning. The `[session] #N ready (...)` line says what each
warmup cost: requests sent, how many were API calls, how many were blocked.

## How 403 / 429 are handled

With more than one address, a 403 or 429 rests the address that got it and the next one takes over
(see "Addresses" above); what follows applies when there is only one - and to `direct` as the last
resort behind `proxies.txt`.

Every upstream 403 or 429 closes the gate for **all** upstream calls: 1 minute after the first,
3 minutes after the second in a row, then a 10-minute pause with a `CRITICAL` log from the third on
(`BLOCK_BACKOFF_STEPS_MS`, `BLOCK_PAUSE_MS`). A `Retry-After` in the answer makes a wait longer when
it asks for more (up to 30 min). A refusal of a call that was already on its way when the gate
closed is the same refusal and never raises the count. A home page answering 403/429 during a
session refresh counts as a refusal too, and the current session keeps serving.

Calls arriving while the gate is closed wait if that fits in their 45 s budget; otherwise they get
a cached copy (`X-Cache: STALE`, `Age` header, up to `PAUSE_STALE_MAX_MIN` old) or `503` with
`Retry-After` when nothing is cached. `&fresh=1` never gets stale data. Five upstream 200s in a
row reset the count. While the gate is closed nothing else goes to the site either - no session
refreshes, no browser replacement - unless you force one. Each refusal is logged with what the site
answered (`WARN [backoff] upstream answered 403 (/api/...: text/html, "<page title>")`), which tells
a rate limit from a firewall rule or a Cloudflare page.

Why these steps: narobet.bet refused this proxy in spells of a few minutes (10-11 Dec 2026). With
the earlier 5 s and 15 s steps, the calls right after a refusal were refused too and ran the count
up to the 10-minute pause, so a spell of a few minutes became a 10-15 minute outage for Nahubet;
`/health` also said `degraded` during every short backoff, which Nahubet reported as down. Most of
the traffic then was the session page's own polling, which parking (`TARGET_PARK_PATH`) removes.

## Testing

```bash
npm run test:unit       # the modules on their own (node --test), a few seconds
node test.js --mock     # everything against a fake narobet.bet on 127.0.0.1:9911, no live network calls
                        # (~5 min; also ports 18300-18327 - MOCK_SITE_PORT / MOCK_PORT_BASE move them;
                        # MOCK_ONLY=mockAddressRotation runs one scenario)
node test.js --discover # scripts/discover.js against the live target: the candidate endpoints, never fails
node test.js            # against the running proxy and the live site (about 30 extra upstream calls; the
                        # pacing checks skip themselves while UPSTREAM_MAX_CALLS is under 40)
node test.js --quick    # live, without the pacing checks
```

Without endpoints on the command line, the live run checks the JSON calls under `TARGET_API_BASE`
that the site made during warmup (`GET /api/observed`), and its cache check needs a cache rule
(`CACHE_SPORTS_PREFIX`) that covers one of them.
