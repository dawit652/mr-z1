"""StealthScraper: an httpx client that survives 403/429 blocks by rotating proxy + browser profile.

    scraper = StealthScraper(proxies=["http://user:pass@host:port", ...], cookies={"session": "abc"})
    resp = scraper.get("https://example.com/data")

Limits: this only changes HTTP-level identity (headers, IP, cookies). Sites that fingerprint the
TLS handshake or run JavaScript challenges will still tell httpx apart from a real browser.
"""

from __future__ import annotations

import logging
import random
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from datetime import datetime, timezone
from typing import Iterable, Mapping, Optional, Sequence

import httpx
from tenacity import (
    RetryCallState,
    Retrying,
    retry_if_exception_type,
    stop_after_attempt,
    wait_exponential_jitter,
)

log = logging.getLogger("stealth_scraper")

CHROME_VERSION = "143"
FIREFOX_VERSION = "144"


class BlockedError(Exception):
    """The server answered with a block status (403/429)."""

    def __init__(self, response: httpx.Response, retry_after: Optional[float] = None):
        super().__init__(f"{response.status_code} from {response.request.url}")
        self.response = response
        self.retry_after = retry_after


@dataclass(frozen=True)
class BrowserProfile:
    """A coherent header set: the User-Agent never contradicts sec-ch-ua / platform."""

    name: str
    headers: Mapping[str, str]


def _chrome(os_token: str, platform: str) -> BrowserProfile:
    v = CHROME_VERSION
    return BrowserProfile(
        f"chrome-{platform.lower()}",
        {
            "User-Agent": f"Mozilla/5.0 ({os_token}) AppleWebKit/537.36 (KHTML, like Gecko) "
                          f"Chrome/{v}.0.0.0 Safari/537.36",
            "sec-ch-ua": f'"Chromium";v="{v}", "Google Chrome";v="{v}", "Not?A_Brand";v="99"',
            "sec-ch-ua-mobile": "?0",
            "sec-ch-ua-platform": f'"{platform}"',
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,"
                      "image/webp,image/apng,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Accept-Encoding": "gzip, deflate",
            "Upgrade-Insecure-Requests": "1",
            "Sec-Fetch-Dest": "document",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "none",
            "Sec-Fetch-User": "?1",
        },
    )


DEFAULT_PROFILES: Sequence[BrowserProfile] = (
    _chrome("Windows NT 10.0; Win64; x64", "Windows"),
    _chrome("Macintosh; Intel Mac OS X 10_15_7", "macOS"),
    _chrome("X11; Linux x86_64", "Linux"),
    BrowserProfile(
        "firefox-windows",
        {
            "User-Agent": f"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:{FIREFOX_VERSION}.0) "
                          f"Gecko/20100101 Firefox/{FIREFOX_VERSION}.0",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.5",
            "Accept-Encoding": "gzip, deflate",
            "Upgrade-Insecure-Requests": "1",
            "Sec-Fetch-Dest": "document",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "none",
            "Sec-Fetch-User": "?1",
        },
    ),
    BrowserProfile(
        "safari-macos",
        {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 "
                          "(KHTML, like Gecko) Version/18.1 Safari/605.1.15",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Accept-Encoding": "gzip, deflate",
        },
    ),
)


def _parse_retry_after(value: Optional[str]) -> Optional[float]:
    if not value:
        return None
    if value.strip().isdigit():
        return float(value)
    try:
        when = parsedate_to_datetime(value)
        return max(0.0, (when - datetime.now(timezone.utc)).total_seconds())
    except (TypeError, ValueError):
        return None


class StealthScraper:
    """Synchronous scraper with a rotating proxy/profile and a persistent cookie jar.

    Not thread-safe: use one instance per thread.
    """

    BLOCK_STATUSES = frozenset({403, 429})

    def __init__(
        self,
        proxies: Optional[Iterable[str]] = None,
        cookies: Optional[Mapping[str, str] | httpx.Cookies] = None,
        *,
        cookie_domain: str = "",
        profiles: Sequence[BrowserProfile] = DEFAULT_PROFILES,
        max_attempts: int = 4,
        timeout: float = 30.0,
        backoff_initial: float = 0.5,
        backoff_max: float = 10.0,
        raise_on_block: bool = True,
    ) -> None:
        """
        proxies:        proxy URLs (http://user:pass@host:port); empty means direct connection.
        cookies:        dict or httpx.Cookies sent with every request; Set-Cookie responses are
                        merged into the same jar. Pass cookie_domain to scope a plain dict to one
                        host instead of every host the scraper visits.
        raise_on_block: when every attempt is blocked, raise BlockedError (True) or return the
                        last 403/429 response (False).
        """
        self._proxies = list(proxies or [])
        self._profiles = list(profiles)
        self._proxy_index = random.randrange(len(self._proxies)) if self._proxies else 0
        self._profile = random.choice(self._profiles)
        self.max_attempts = max_attempts
        self.timeout = timeout
        self.raise_on_block = raise_on_block
        self._backoff = wait_exponential_jitter(initial=backoff_initial, max=backoff_max)

        jar = httpx.Cookies()
        if isinstance(cookies, httpx.Cookies):
            jar.update(cookies)
        elif cookies:
            for name, value in cookies.items():
                jar.set(name, value, domain=cookie_domain)
        self._client = self._build_client(jar)

    # -- public API ---------------------------------------------------------

    @property
    def cookies(self) -> httpx.Cookies:
        return self._client.cookies

    @property
    def proxy(self) -> Optional[str]:
        return self._proxies[self._proxy_index] if self._proxies else None

    @property
    def profile(self) -> BrowserProfile:
        return self._profile

    def set_cookie(self, name: str, value: str, domain: str = "", path: str = "/") -> None:
        self._client.cookies.set(name, value, domain=domain, path=path)

    def get(self, url: str, **kwargs) -> httpx.Response:
        return self.request("GET", url, **kwargs)

    def post(self, url: str, **kwargs) -> httpx.Response:
        return self.request("POST", url, **kwargs)

    def request(self, method: str, url: str, **kwargs) -> httpx.Response:
        """Send a request, retrying on 403/429 and transport errors with a new proxy + profile."""
        retrying = Retrying(
            retry=retry_if_exception_type((BlockedError, httpx.TransportError)),
            stop=stop_after_attempt(self.max_attempts),
            wait=self._wait,
            before_sleep=self._rotate,
            reraise=True,
        )
        try:
            return retrying(self._send_once, method, url, **kwargs)
        except BlockedError as exc:
            if self.raise_on_block:
                raise
            return exc.response

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> "StealthScraper":
        return self

    def __exit__(self, *exc_info) -> None:
        self.close()

    # -- internals ----------------------------------------------------------

    def _build_client(self, cookies: httpx.Cookies) -> httpx.Client:
        return httpx.Client(
            headers=dict(self._profile.headers),
            cookies=cookies,
            proxy=self.proxy,
            timeout=self.timeout,
            follow_redirects=True,
        )

    def _send_once(self, method: str, url: str, **kwargs) -> httpx.Response:
        response = self._client.request(method, url, **kwargs)
        if response.status_code in self.BLOCK_STATUSES:
            raise BlockedError(response, _parse_retry_after(response.headers.get("Retry-After")))
        return response

    def _wait(self, state: RetryCallState) -> float:
        exc = state.outcome.exception() if state.outcome else None
        if isinstance(exc, BlockedError) and exc.retry_after is not None:
            return min(exc.retry_after, self._backoff.max)
        return self._backoff(state)

    def _rotate(self, state: RetryCallState) -> None:
        """Runs between attempts: new proxy IP, new browser profile, cookies carried over."""
        exc = state.outcome.exception() if state.outcome else None
        old_proxy, old_profile = self.proxy, self._profile

        if len(self._proxies) > 1:
            self._proxy_index = (self._proxy_index + 1) % len(self._proxies)
        if len(self._profiles) > 1:
            self._profile = random.choice([p for p in self._profiles if p is not self._profile])

        cookies = self._client.cookies  # keeps anything the blocked response set
        self._client.close()
        self._client = self._build_client(cookies)

        log.warning(
            "attempt %d failed (%s); proxy %s -> %s, profile %s -> %s",
            state.attempt_number, exc, old_proxy, self.proxy, old_profile.name, self._profile.name,
        )
