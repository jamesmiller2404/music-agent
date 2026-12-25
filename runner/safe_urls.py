"""Strict URL validation and bounded, DNS-pinned artwork downloads for the local runner."""

from __future__ import annotations

import http.client
import ipaddress
import io
import re
import socket
import ssl
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Optional

from PIL import Image

_ARTWORK_HOST_SUFFIXES = ("coverartarchive.org", "mzstatic.com", "archive.org")
_YOUTUBE_HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"}
_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_MAX_ARTWORK_BYTES = 10 * 1024 * 1024
_MAX_ARTWORK_PIXELS = 25_000_000
_MAX_REDIRECTS = 4
_REQUEST_TIMEOUT_SECONDS = 15


def _parsed_https_url(url: str):
    if not isinstance(url, str) or not url or len(url) > 4096:
        raise ValueError("URL is missing or too long.")
    if any(ord(char) < 32 or char == "\\" for char in url):
        raise ValueError("URL contains invalid characters.")
    try:
        parsed = urllib.parse.urlsplit(url)
        port = parsed.port
    except ValueError as exc:
        raise ValueError("URL is malformed.") from exc
    if parsed.scheme.lower() != "https" or not parsed.hostname:
        raise ValueError("Only HTTPS URLs are allowed.")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("URLs containing credentials are not allowed.")
    if port not in (None, 443):
        raise ValueError("Non-standard URL ports are not allowed.")
    try:
        host = parsed.hostname.encode("idna").decode("ascii").lower().rstrip(".")
    except UnicodeError as exc:
        raise ValueError("URL hostname is invalid.") from exc
    if not host or "%" in host:
        raise ValueError("URL hostname is invalid.")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        raise ValueError("IP-address URLs are not allowed.")
    return parsed, host


def validate_artwork_url(url: str) -> str:
    """Validate an artwork URL against the providers used by this application."""
    parsed, host = _parsed_https_url(url)
    if not any(host == suffix or host.endswith("." + suffix) for suffix in _ARTWORK_HOST_SUFFIXES):
        raise ValueError("Artwork URL host is not an approved image provider.")
    return urllib.parse.urlunsplit(("https", host, parsed.path or "/", parsed.query, ""))


def canonicalize_youtube_url(url: str) -> str:
    """Accept only supported YouTube video URL forms and return a canonical watch URL."""
    parsed, host = _parsed_https_url(url)
    if host not in _YOUTUBE_HOSTS:
        raise ValueError("Track URL must be a YouTube video URL.")

    video_id = None
    if host == "youtu.be":
        parts = [part for part in parsed.path.split("/") if part]
        if len(parts) == 1:
            video_id = parts[0]
    elif parsed.path == "/watch":
        values = urllib.parse.parse_qs(parsed.query, keep_blank_values=True).get("v", [])
        if len(values) == 1:
            video_id = values[0]
    else:
        match = re.fullmatch(r"/(?:shorts|embed|live)/([A-Za-z0-9_-]{11})/?", parsed.path)
        if match:
            video_id = match.group(1)

    if not video_id or not _VIDEO_ID_RE.fullmatch(video_id):
        raise ValueError("Track URL does not identify a valid YouTube video.")
    return f"https://www.youtube.com/watch?v={video_id}"


def youtube_video_id(canonical_url: str) -> str:
    """Return the video ID from a URL already canonicalized by canonicalize_youtube_url."""
    return urllib.parse.parse_qs(urllib.parse.urlsplit(canonical_url).query)["v"][0]


def _resolve_public_ip(host: str, port: int) -> str:
    """Resolve once and return a globally routable address to pin the HTTPS connection to."""
    try:
        answers = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise ValueError("Artwork host could not be resolved.") from exc
    addresses = []
    for answer in answers:
        raw_ip = answer[4][0].split("%", 1)[0]
        try:
            address = ipaddress.ip_address(raw_ip)
        except ValueError as exc:
            raise ValueError("Artwork host resolved to an invalid address.") from exc
        if not address.is_global:
            raise ValueError("Artwork host resolved to a non-public address.")
        if raw_ip not in addresses:
            addresses.append(raw_ip)
    if not addresses:
        raise ValueError("Artwork host has no public address.")
    return addresses[0]


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host: str, *, pinned_ip: str, **kwargs):
        self._pinned_ip = pinned_ip
        super().__init__(host, **kwargs)

    def connect(self):
        # The socket connects to the already-validated IP, while TLS still verifies
        # the original hostname (certificate validation and SNI remain enabled).
        sock = socket.create_connection(
            (self._pinned_ip, self.port), self.timeout, self.source_address
        )
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class _PinnedHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, pinned_ip: str):
        super().__init__(context=ssl.create_default_context())
        self._pinned_ip = pinned_ip

    def https_open(self, request):
        return self.do_open(
            lambda host, **kwargs: _PinnedHTTPSConnection(
                host, pinned_ip=self._pinned_ip, **kwargs
            ),
            request,
            context=self._context,
            check_hostname=self._check_hostname,
        )


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, newurl):
        return None


def _open_pinned_artwork_url(url: str):
    parsed, host = _parsed_https_url(url)
    if not any(host == suffix or host.endswith("." + suffix) for suffix in _ARTWORK_HOST_SUFFIXES):
        raise ValueError("Artwork redirect target is not an approved image provider.")
    pinned_ip = _resolve_public_ip(host, 443)
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        _NoRedirectHandler(),
        _PinnedHTTPSHandler(pinned_ip),
    )
    request = urllib.request.Request(
        url,
        headers={"User-Agent": "MusicAgentRunner/2.0", "Accept": "image/*"},
    )
    try:
        return opener.open(request, timeout=_REQUEST_TIMEOUT_SECONDS)
    except urllib.error.HTTPError as response:
        # urllib represents redirects as HTTPError when automatic redirects are disabled.
        if response.code in (301, 302, 303, 307, 308):
            return response
        response.close()
        raise


def download_cover_jpg(url: str, dest_path: Path) -> Optional[Path]:
    """Download an approved image with redirect/DNS checks, size limits, and image decoding."""
    if not url:
        return None
    try:
        current_url = validate_artwork_url(url)
        response = None
        for redirect_count in range(_MAX_REDIRECTS + 1):
            response = _open_pinned_artwork_url(current_url)
            status = getattr(response, "status", getattr(response, "code", 200))
            if status in (301, 302, 303, 307, 308):
                location = response.headers.get("Location")
                response.close()
                if not location or redirect_count >= _MAX_REDIRECTS:
                    return None
                current_url = validate_artwork_url(urllib.parse.urljoin(current_url, location))
                continue
            if status != 200:
                response.close()
                return None
            break
        else:
            return None

        with response:
            content_type = response.headers.get_content_type().lower()
            if content_type not in {"image/jpeg", "image/png", "image/webp"}:
                return None
            content_length = response.headers.get("Content-Length")
            if content_length:
                try:
                    if int(content_length) > _MAX_ARTWORK_BYTES:
                        return None
                except ValueError:
                    return None

            chunks = bytearray()
            while len(chunks) <= _MAX_ARTWORK_BYTES:
                chunk = response.read(min(64 * 1024, _MAX_ARTWORK_BYTES + 1 - len(chunks)))
                if not chunk:
                    break
                chunks.extend(chunk)
            if len(chunks) > _MAX_ARTWORK_BYTES or len(chunks) < 128:
                return None

        # Decode and re-encode so mislabeled, malformed, or oversized images are rejected.
        expected_formats = {
            "image/jpeg": "JPEG",
            "image/png": "PNG",
            "image/webp": "WEBP",
        }

        with Image.open(io.BytesIO(chunks)) as source:
            if source.format != expected_formats[content_type]:
                return None
            if source.width < 1 or source.height < 1 or source.width * source.height > _MAX_ARTWORK_PIXELS:
                return None
            source.verify()
        with Image.open(io.BytesIO(chunks)) as source:
            image = source.convert("RGB")
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            image.save(dest_path, format="JPEG", quality=90, optimize=True)
        return dest_path
    except Exception:
        return None
