"""Runnable demo: a local dummy endpoint that blocks the first request with a 403.

    python example.py
"""

import json
import logging
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

from stealth_scraper import StealthScraper

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

seen_user_agents: list[str] = []


class DummyEndpoint(BaseHTTPRequestHandler):
    def do_GET(self):
        seen_user_agents.append(self.headers["User-Agent"])
        blocked = len(seen_user_agents) == 1  # block the first hit only
        body = json.dumps({
            "attempt": len(seen_user_agents),
            "user_agent": self.headers["User-Agent"],
            "sec_ch_ua": self.headers.get("sec-ch-ua"),
            "accept_language": self.headers["Accept-Language"],
            "cookie": self.headers.get("Cookie"),
        }).encode()
        self.send_response(403 if blocked else 200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


server = HTTPServer(("127.0.0.1", 0), DummyEndpoint)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}/data"

# With real proxies:  proxies=["http://user:pass@10.0.0.1:8000", "http://user:pass@10.0.0.2:8000"]
# With no proxies the scraper still rotates the browser profile on each retry.
with StealthScraper(cookies={"session_id": "abc123", "consent": "1"}, backoff_initial=0.1) as scraper:
    response = scraper.get(url)
    print(response.status_code, json.dumps(response.json(), indent=2))
    print("first attempt UA :", seen_user_agents[0])
    print("retry UA         :", seen_user_agents[1])

server.shutdown()
