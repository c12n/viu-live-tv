#!/usr/bin/env python3
"""Viu Live TV PWA server.

Serves the static PWA and a small same-origin proxy for the Viu API.
The Viu API sends no CORS headers, so a browser app cannot call it
directly; this proxy forwards the fixed set of endpoints the app uses,
with the same User-Agent as the native apps. It also proxies HLS
playlists and segments for streams that browsers cannot play directly
(plain HTTP streams on an HTTPS page, or missing CORS headers).

No credentials or tokens are stored or logged. The sign-in token lives
only in the browser and is passed through per request.

Copyright (c) 2026 c12n Apps | MIT License
"""

import gzip
import http.client
import secrets
import hashlib
import ipaddress
import json
import os
import re
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("VIU_PWA_PORT", "8931"))
API_BASE = "https://api.viu.rs"
USER_AGENT = "viutvapp/1.12 LH"

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
}

# Short-lived caches: EPG responses per token+tag, token validity checks.
_cache = {}
_cache_lock = threading.Lock()

# Short-lived stream handles: rewritten playlist URLs carry an opaque
# handle instead of the account token. Handles live only in memory.
_handles = {}
_handles_lock = threading.Lock()
HANDLE_TTL = 1800


def issue_handle(token):
    handle = secrets.token_urlsafe(24)
    with _handles_lock:
        now = time.time()
        for key in [k for k, exp in _handles.items() if exp < now]:
            del _handles[key]
        _handles[handle] = now + HANDLE_TTL
    return handle, HANDLE_TTL


def handle_ok(handle):
    if not handle:
        return False
    with _handles_lock:
        exp = _handles.get(handle)
        return bool(exp and exp > time.time())


def cache_get(key, ttl):
    with _cache_lock:
        hit = _cache.get(key)
        if hit and time.time() - hit[0] < ttl:
            return hit[1]
    return None


def cache_put(key, value):
    with _cache_lock:
        if len(_cache) > 64:
            _cache.clear()
        _cache[key] = (time.time(), value)


class _SafeRedirect(urllib.request.HTTPRedirectHandler):
    """Re-validate every redirect target (SSRF guard for stream proxy)."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not public_host(newurl):
            raise urllib.error.HTTPError(
                newurl, 403, "redirect to non-public host blocked", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


BLOCKED_NETS = [ipaddress.ip_network(cidr) for cidr in (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8",
    "169.254.0.0/16", "0.0.0.0/8", "100.64.0.0/10",
    "192.0.0.0/24", "198.51.100.0/24", "203.0.113.0/24",
    "198.18.0.0/15", "240.0.0.0/4", "255.255.255.255/32",
    "::1/128", "::/128", "fc00::/7", "fe80::/10", "64:ff9b::/96",
)]


def resolve_public(url):
    """Resolve once, validate every address, return (parts, [ips]).

    The caller connects to one of these exact IPs, so a second DNS
    lookup at connect time cannot rebind to an internal address."""
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return None, []
    if parts.port is not None and parts.port not in (80, 443, 8080, 8443):
        return None, []
    try:
        infos = socket.getaddrinfo(parts.hostname, None)
    except Exception:
        return None, []
    ips = []
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        mapped = getattr(ip, "ipv4_mapped", None)
        if mapped is not None:
            ip = mapped
        if any(ip in net for net in BLOCKED_NETS if ip.version == net.version):
            return None, []
        if str(ip) not in ips:
            ips.append(str(ip))
    return (parts, ips) if ips else (None, [])


def pinned_open(url, headers=None, timeout=30, max_redirects=5):
    """GET url connecting only to pre-validated IPs (TLS SNI and cert
    checks still use the hostname). Follows redirects manually,
    re-validating and re-pinning every hop."""
    current = url
    for _hop in range(max_redirects + 1):
        parts, ips = resolve_public(current)
        if not parts:
            raise ValueError("stream host blocked")
        port = parts.port or (443 if parts.scheme == "https" else 80)
        path = parts.path or "/"
        if parts.query:
            path += "?" + parts.query
        last_exc = None
        resp = None
        for ip in ips:
            try:
                raw = socket.create_connection((ip, port), timeout=timeout)
                if parts.scheme == "https":
                    ctx = ssl.create_default_context()
                    raw = ctx.wrap_socket(raw, server_hostname=parts.hostname)
                conn = http.client.HTTPConnection(parts.hostname, port,
                                                  timeout=timeout)
                conn.sock = raw
                host_header = parts.hostname
                if parts.port:
                    host_header += ":" + str(parts.port)
                conn.putrequest("GET", path, skip_host=True,
                                skip_accept_encoding=True)
                conn.putheader("Host", host_header)
                conn.putheader("User-Agent", USER_AGENT)
                conn.putheader("Accept-Encoding", "identity")
                for key, value in (headers or {}).items():
                    conn.putheader(key, value)
                conn.endheaders()
                resp = conn.getresponse()
                break
            except Exception as exc:
                last_exc = exc
                resp = None
        if resp is None:
            raise last_exc or ValueError("connect failed")
        if resp.status in (301, 302, 303, 307, 308):
            location = resp.headers.get("Location")
            resp.read()
            resp.close()
            if not location:
                raise ValueError("redirect without location")
            current = urllib.parse.urljoin(current, location)
            continue
        return resp, current
    raise ValueError("too many redirects")


def fetch(url, method="GET", body=None, timeout=30):
    req = urllib.request.Request(url, data=body, method=method)
    req.add_header("User-Agent", USER_AGENT)
    if body is not None:
        req.add_header("Content-Type", "application/json")
    ctx = ssl.create_default_context()
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
        data = resp.read(32 * 1024 * 1024 + 1)
        if len(data) > 32 * 1024 * 1024:
            raise ValueError("upstream response too large")
        return resp.status, resp.headers.get_content_type(), data


def token_ok(token):
    """Validate a token against checkservice, cached for 5 minutes."""
    if not token or len(token) < 8 or len(token) > 512:
        return False
    key = "tok:" + hashlib.sha256(token.encode()).hexdigest()
    cached = cache_get(key, 300)
    if cached is not None:
        return cached
    try:
        status, _ct, data = fetch(
            API_BASE + "/api/4/checkservice/" + urllib.parse.quote(token, safe="")
        )
        text = data.decode("utf-8", "replace").strip().lstrip("\ufeff")
        if status == 200 and text.startswith("{"):
            parsed = json.loads(text)
            # checkservice success shape is {"message1","message2","message3"}
            # with NO error key (verified live 2026-10-26); failure is
            # {"error":"4",...}. Accept either documented success shape.
            ok = str(parsed.get("error")) == "0" or "message1" in parsed
            cache_put(key, ok)  # definitive answer only
            return ok
    except Exception:
        pass  # transient failure: do not cache a lockout
    return False


def public_host(url):
    """True when the URL is http(s) and resolves only to public IPs."""
    parts, ips = resolve_public(url)
    return bool(parts and ips)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"  # no keep-alive: prevents request smuggling
    server_version = "ViuPWA/1.0"

    def log_message(self, fmt, *args):
        pass  # never log request lines: they can carry tokens

    # -- helpers ------------------------------------------------------
    def send_bytes(self, status, body, content_type, cache="no-store"):
        if isinstance(body, str):
            body = body.encode("utf-8")
        use_gzip = (
            len(body) > 1024
            and "gzip" in (self.headers.get("Accept-Encoding") or "")
            and (content_type.startswith("text/") or "json" in content_type
                 or "javascript" in content_type)
        )
        if use_gzip:
            body = gzip.compress(body, 6)
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
        if content_type.startswith("text/") or "json" in content_type \
                or "javascript" in content_type:
            self.send_header("Vary", "Accept-Encoding")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, status, obj):
        self.send_bytes(status, json.dumps(obj), "application/json")

    def read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 65536:
            return b""
        return self.rfile.read(length)

    def proxy_api(self, url, method="GET", body=None, cache_ttl=0, cache_key=None):
        if cache_ttl and cache_key:
            hit = cache_get(cache_key, cache_ttl)
            if hit is not None:
                self.send_bytes(200, hit, "application/json")
                return
        try:
            status, _ct, data = fetch(url, method=method, body=body)
        except urllib.error.HTTPError as exc:
            data = exc.read() if exc.fp else b""
            status = exc.code
        except Exception as exc:
            self.send_json(502, {"error": "proxy", "message": str(exc)[:200]})
            return
        if data.startswith(b"\xef\xbb\xbf"):
            data = data[3:]
        if cache_ttl and cache_key and status == 200:
            stripped = data.strip()
            if stripped.startswith(b"[") and len(stripped) > 2:
                cache_put(cache_key, data)
        self.send_bytes(status, data, "application/json")

    # -- routing ------------------------------------------------------
    def do_GET(self):
        self.route()

    def do_HEAD(self):
        self.route()

    def do_POST(self):
        self.route()

    def route(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        def q(name):
            values = query.get(name)
            if values:
                return values[0]
            if name in ("token", "t"):
                return self.headers.get("X-Viu-Token") or ""
            return ""

        try:
            if path == "/proxy/authenticate" and self.command == "POST":
                self.proxy_api(API_BASE + "/api/4/authenticate",
                               method="POST", body=self.read_body())
            elif path == "/proxy/tags":
                token = q("token")
                url = API_BASE + "/epg_tags.php?token=" + urllib.parse.quote(token, safe="")
                key = "tags:" + hashlib.sha256(token.encode()).hexdigest()
                self.proxy_api(url, cache_ttl=300, cache_key=key)
            elif path == "/proxy/epg":
                token = q("token")
                tag = q("tag")
                url = API_BASE + "/epgjson.php?token=" + urllib.parse.quote(token, safe="")
                if tag:
                    url += "&tag=" + urllib.parse.quote(tag, safe="")
                key = "epg:" + hashlib.sha256((token + "|" + tag).encode()).hexdigest()
                ttl = 0 if tag.upper() == "FAVORITES" else 300
                self.proxy_api(url, cache_ttl=ttl, cache_key=key)
            elif path == "/proxy/account":
                token = q("token")
                self.proxy_api(API_BASE + "/api/4/accountinfo/"
                               + urllib.parse.quote(token, safe=""))
            elif path.startswith("/proxy/links/"):
                stream_id = path.rsplit("/", 1)[-1]
                if not stream_id.isdigit():
                    self.send_json(400, {"error": "bad stream id"})
                    return
                token = q("token")
                self.proxy_api(API_BASE + "/api/4/live-tv/links/" + stream_id
                               + "/" + urllib.parse.quote(token, safe=""))
            elif path == "/proxy/favorite" and self.command == "POST":
                token = q("token")
                action = "save" if q("action") != "remove" else "remove"
                self.proxy_api(API_BASE + "/api/4/" + action
                               + "/stream/favorite/"
                               + urllib.parse.quote(token, safe=""),
                               method="POST", body=self.read_body())
            elif path == "/proxy/stream-handle":
                token = q("token")
                if not token_ok(token):
                    self.send_json(401, {"error": "sign in required"})
                else:
                    handle, ttl = issue_handle(token)
                    self.send_json(200, {"handle": handle, "ttl": ttl})
            elif path == "/proxy/stream":
                directives = {k: query[k][0] for k in query
                              if k in ("_HLS_msn", "_HLS_part", "_HLS_skip")}
                self.proxy_stream(q("url"), q("t"), directives)
            elif path == "/healthz":
                self.send_json(200, {"ok": True, "app": "viu-live-tv-pwa"})
            elif path.startswith("/proxy/"):
                self.send_json(404, {"error": "unknown proxy endpoint"})
            else:
                self.serve_static(path)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:
            try:
                self.send_json(500, {"error": "server", "message": str(exc)[:200]})
            except Exception:
                pass

    def proxy_stream(self, url, token, directives=None):
        # token here is the opaque stream handle, never the account token
        if not url or not handle_ok(token):
            self.send_json(401, {"error": "sign in required"})
            return
        if not public_host(url):
            self.send_json(400, {"error": "bad stream url"})
            return
        if directives:
            sep = "&" if "?" in url else "?"
            url = url + sep + urllib.parse.urlencode(directives)
        range_header = self.headers.get("Range")
        extra = {}
        if range_header and not urllib.parse.urlsplit(url).path.lower().endswith((".m3u8", ".m3u")):
            extra["Range"] = range_header
        try:
            resp, final_url = pinned_open(url, headers=extra, timeout=30)
        except ValueError:
            self.send_json(403, {"error": "stream host blocked"})
            return
        except Exception as exc:
            self.send_json(502, {"error": "stream fetch failed",
                                 "message": str(exc)[:200]})
            return
        if resp.status >= 400:
            status = resp.status
            resp.close()
            self.send_json(status, {"error": "stream fetch failed"})
            return
        content_type = (resp.headers.get_content_type() or "").lower()
        path_lower = urllib.parse.urlsplit(final_url).path.lower()
        is_playlist = (
            "mpegurl" in content_type
            or path_lower.endswith((".m3u8", ".m3u"))
        )
        if not is_playlist and content_type in ("text/plain", "application/octet-stream", ""):
            peek = resp.read(16)
            if peek.lstrip().startswith(b"#EXTM3U"):
                is_playlist = True
                rest = resp.read(4 * 1024 * 1024)
                text = (peek + rest).decode("utf-8", "replace")
                rewritten = self.rewrite_playlist(text, final_url, token)
                resp.close()
                self.send_bytes(200, rewritten, "application/vnd.apple.mpegurl")
                return
            # not a playlist: replay peeked bytes in the segment path
            resp._peeked = peek
        if is_playlist:
            with resp:
                raw = resp.read(4 * 1024 * 1024 + 1)
            if len(raw) > 4 * 1024 * 1024:
                self.send_json(502, {"error": "playlist too large"})
                return
            text = raw.decode("utf-8", "replace")
            if not text.lstrip().startswith("#EXTM3U"):
                self.send_json(502, {"error": "not a playlist"})
                return
            rewritten = self.rewrite_playlist(text, final_url, token)
            self.send_bytes(200, rewritten,
                            "application/vnd.apple.mpegurl")
            return
        # Segments and keys: stream through, media types only.
        allowed = content_type.startswith(("video/", "audio/", "image/")) or content_type in (
            "application/octet-stream", "application/vnd.apple.mpegurl",
            "application/x-mpegurl", "binary/octet-stream", "")
        if not allowed:
            resp.close()
            self.send_json(415, {"error": "unsupported stream type"})
            return
        self.send_response(resp.status)
        self.send_header("Content-Type", content_type or "application/octet-stream")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "sandbox")
        length = resp.headers.get("Content-Length")
        if length:
            self.send_header("Content-Length", length)
        content_range = resp.headers.get("Content-Range")
        if content_range:
            self.send_header("Content-Range", content_range)
        self.send_header("Cache-Control", "no-store")
        if not length:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if self.command == "HEAD":
            resp.close()
            return
        try:
            with resp:
                peeked = getattr(resp, "_peeked", b"")
                if peeked:
                    self.wfile.write(peeked)
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except Exception:
            self.close_connection = True
            raise ConnectionResetError("stream interrupted")

    def rewrite_playlist(self, text, base_url, token):
        def proxied(uri):
            absolute = urllib.parse.urljoin(base_url, uri.strip())
            return ("/proxy/stream?url=" + urllib.parse.quote(absolute, safe="")
                    + "&t=" + urllib.parse.quote(token, safe=""))

        out = []
        for line in text.splitlines():
            stripped = line.strip()
            if not stripped:
                out.append(line)
            elif stripped.startswith("#"):
                # Rewrite URI="..." attributes (keys, alternate renditions).
                line = re.sub(r'URI="([^"]+)"',
                              lambda m: 'URI="' + proxied(m.group(1)) + '"',
                              line)
                out.append(line)
            else:
                out.append(proxied(stripped))
        return "\n".join(out) + "\n"

    def serve_static(self, path):
        if path in ("/", ""):
            path = "/index.html"
        rel = urllib.parse.unquote(path).lstrip("/")
        full = os.path.normpath(os.path.join(ROOT, rel))
        if os.path.commonpath([ROOT, full]) != ROOT or not os.path.isfile(full):
            # SPA fallback for app routes, 404 for asset-looking paths.
            if "." in os.path.basename(rel):
                self.send_json(404, {"error": "not found"})
                return
            full = os.path.join(ROOT, "index.html")
            rel = "index.html"
        ext = os.path.splitext(full)[1].lower()
        if ext not in MIME:
            self.send_json(404, {"error": "not found"})
            return
        content_type = MIME[ext]
        with open(full, "rb") as fh:
            data = fh.read()
        if rel in ("index.html", "sw.js", "manifest.webmanifest"):
            cache = "no-cache"
        elif rel.startswith("vendor/") or rel.startswith("icons/"):
            cache = "public, max-age=604800, immutable"
        else:
            cache = "public, max-age=3600"
        self.send_bytes(200, data, content_type, cache=cache)


def main():
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.daemon_threads = True
    print("Viu Live TV PWA listening on port %d" % PORT, flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()
