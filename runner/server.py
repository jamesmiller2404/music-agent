"""Local Windows Runner for Music Agent Web App (Option B — Cloudflare Tunnel / Workers VPC)."""

import glob
import hmac
import json
import mimetypes
import os
import queue
import re
import secrets
import shutil
import subprocess
import threading
import time
import urllib.request
import zipfile
import zlib
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional

import uvicorn
import yt_dlp
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from pydantic import BaseModel, Field

from indicator import ActivityIndicator, GeminiUsageTracker
from safe_urls import canonicalize_youtube_url, download_cover_jpg, validate_artwork_url, youtube_video_id
from video_jobs import build_format_selector, download_video, validate_video_url

# Load root .env (shares FFMPEG_LOCATION / RUNNER_SECRET cleanly with CLI)
ROOT_DIR = Path(__file__).resolve().parent.parent
load_dotenv(ROOT_DIR / ".env")
load_dotenv(Path(__file__).resolve().parent / ".env")

STAGING_DIR = Path(__file__).resolve().parent / ".staging"
STAGING_DIR.mkdir(parents=True, exist_ok=True)
JOB_TTL_SECONDS = 25 * 60  # Auto-delete remote temp files after 25 minutes
RUNNER_SECRET = (os.environ.get("RUNNER_SECRET") or "").strip()
RUNNER_PORT = int(os.environ.get("RUNNER_PORT", "8787"))
MONITOR_TOKEN = secrets.token_urlsafe(18)
MONITOR_URL = f"http://127.0.0.1:{RUNNER_PORT}/monitor?token={MONITOR_TOKEN}"
USER_AGENT = "MusicAgentRunner/2.0 (https://github.com/local/music-agent)"


class _SilentYdlLogger:
    def debug(self, msg): pass
    def info(self, msg): pass
    def warning(self, msg): pass
    def error(self, msg): pass


def sanitize_filename(name: str) -> str:
    cleaned = re.sub(r'[\\/*?:"<>|]', "", str(name or "")).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    return cleaned or "Untitled"


def find_ffmpeg_location() -> Optional[str]:
    """Auto-detects ffmpeg & ffprobe from FFMPEG_LOCATION, PATH, or common Windows folders (including C:\\ffmpeg*)."""
    exe_ext = ".exe" if os.name == "nt" else ""

    def has_both(d: Optional[str]) -> bool:
        if not d or not os.path.isdir(d):
            return False
        return (
            os.path.isfile(os.path.join(d, f"ffmpeg{exe_ext}"))
            and os.path.isfile(os.path.join(d, f"ffprobe{exe_ext}"))
        )

    env_loc = os.environ.get("FFMPEG_LOCATION")
    if env_loc:
        cand = os.path.expanduser(env_loc.strip().strip('"'))
        if os.path.isfile(cand):
            cand = os.path.dirname(cand)
        if has_both(cand):
            return cand

    ff = shutil.which("ffmpeg")
    fp = shutil.which("ffprobe")
    if ff and fp:
        return os.path.dirname(ff)

    dirs = [
        str(ROOT_DIR),
        r"C:\ffmpeg\bin",
        r"C:\Program Files\ffmpeg\bin",
        r"C:\ProgramData\chocolatey\bin",
    ]
    if os.name == "nt":
        for match in glob.glob(r"C:\ffmpeg*\bin"):
            dirs.append(match)
        local_app = os.environ.get("LOCALAPPDATA")
        if local_app:
            dirs.append(os.path.join(local_app, "Microsoft", "WinGet", "Links"))
            wg = os.path.join(local_app, "Microsoft", "WinGet", "Packages")
            if os.path.isdir(wg):
                for m in glob.glob(os.path.join(wg, "*FFmpeg*", "**", "ffmpeg.exe"), recursive=True):
                    dirs.append(os.path.dirname(m))

    for d in dirs:
        if has_both(d):
            return d
    return None


FFMPEG_DIR = find_ffmpeg_location()


def get_staging_usage_mb() -> float:
    total = 0
    for root, _dirs, files in os.walk(STAGING_DIR):
        for fname in files:
            try:
                total += os.path.getsize(os.path.join(root, fname))
            except OSError:
                pass
    return round(total / (1024 * 1024), 2)


_UPLOAD_DATE_CACHE: dict[str, str] = {}
_UPLOAD_DATE_LOCK = threading.Lock()
_RECORDING_META_CACHE: dict[str, dict[str, Any]] = {}
_RECORDING_META_LOCK = threading.Lock()
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_WATCH_DATE_PATTERNS = [
    re.compile(r'"publishDate"\s*:\s*"(\d{4}-\d{2}-\d{2})'),
    re.compile(r'"uploadDate"\s*:\s*"(\d{4}-\d{2}-\d{2})'),
    re.compile(r'itemprop="datePublished"\s+content="(\d{4}-\d{2}-\d{2})'),
    re.compile(r'itemprop="uploadDate"\s+content="(\d{4}-\d{2}-\d{2})'),
]
_SHORT_DESC_RE = re.compile(r'"shortDescription"\s*:\s*"((?:\\.|[^"\\])*)"')
_DESC_LIVE_RE = re.compile(
    r"\b("
    r"recorded\s+live|filmed\s+live|performed\s+live|captured\s+live|"
    r"live\s+performance|live\s+recording|live\s+session|live\s+version|live\s+video|"
    r"live\s+(?:at|from|in\s+concert|on\s+(?:the\s+|tv|radio|snl|fallon|kimmel|colbert|letterman|conan|jools\s+holland|kexp|bbc))|"
    r"in\s+concert|concert\s+film|mtv\s+unplugged|tiny\s+desk\s+concert|live\s+lounge|"
    r"live\s+album|encore\s+performance"
    r")\b",
    re.IGNORECASE,
)


def _normalize_iso_date(val: Any) -> Optional[str]:
    if val is None:
        return None
    if isinstance(val, (int, float)) and val > 100_000_000:
        try:
            return datetime.fromtimestamp(float(val), tz=timezone.utc).strftime("%Y-%m-%d")
        except (ValueError, OSError, OverflowError):
            return None
    s = str(val).strip()
    if len(s) == 8 and s.isdigit():
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    m = re.match(r"^(\d{4}-\d{2}-\d{2})", s)
    return m.group(1) if m else None


def _fetch_video_upload_date(vid: str) -> Optional[str]:
    if not vid:
        return None
    with _UPLOAD_DATE_LOCK:
        cached = _UPLOAD_DATE_CACHE.get(vid)
    if cached:
        return cached
    url = f"https://www.youtube.com/watch?v={vid}&hl=en"
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
            ),
            "Accept-Language": "en-US,en;q=0.9",
            "Accept-Encoding": "gzip",
            "Cookie": "CONSENT=YES+cb.20210328-17-p0.en+FX+999",
        },
    )
    found: Optional[str] = None
    try:
        with urllib.request.urlopen(req, timeout=3.5) as resp:
            is_gzip = (resp.headers.get("Content-Encoding") or "").lower() == "gzip"
            decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS) if is_gzip else None
            buf = ""
            bytes_read = 0
            # Read in chunks and stop immediately once the date meta/JSON tag appears
            while bytes_read < 750_000:
                chunk = resp.read(32_768)
                if not chunk:
                    break
                bytes_read += len(chunk)
                raw_part = decompressor.decompress(chunk) if decompressor else chunk
                text_part = raw_part.decode("utf-8", errors="ignore")
                if not text_part:
                    continue
                window = buf[-120:] + text_part
                for pat in _WATCH_DATE_PATTERNS:
                    m = pat.search(window)
                    if m:
                        found = m.group(1)
                        break
                if found:
                    break
                buf = window[-120:]
    except Exception:
        return None
    if found:
        with _UPLOAD_DATE_LOCK:
            if len(_UPLOAD_DATE_CACHE) > 2000:
                _UPLOAD_DATE_CACHE.clear()
            _UPLOAD_DATE_CACHE[vid] = found
        return found
    return None


def _enrich_upload_dates(candidates: list[dict]) -> None:
    missing = [c for c in candidates if not c.get("upload_date") and c.get("id")]
    if not missing:
        return
    with ThreadPoolExecutor(max_workers=12) as pool:
        future_map = {pool.submit(_fetch_video_upload_date, c["id"]): c for c in missing}
        for fut, cand in future_map.items():
            try:
                dt = fut.result(timeout=4.5)
                if dt:
                    cand["upload_date"] = dt
            except Exception:
                pass


def _parse_recording_meta_from_desc(desc: str) -> dict[str, Any]:
    low = desc.lower()
    is_art_track = (
        "provided to youtube by" in low and "auto-generated by youtube" in low
    )
    art_track_album: Optional[str] = None
    if is_art_track:
        blocks = [b.strip() for b in re.split(r"\r?\n\s*\r?\n", desc) if b.strip()]
        if len(blocks) >= 3:
            cand_album = blocks[2].splitlines()[0].strip()
            cand_low = cand_album.lower()
            if (
                cand_album
                and len(cand_album) <= 180
                and not cand_album.startswith(("℗", "©", "(P)", "(C)"))
                and not cand_low.startswith(
                    (
                        "released on:",
                        "auto-generated",
                        "composer:",
                        "lyricist:",
                        "producer:",
                        "writer:",
                        "music publisher:",
                        "associated performer:",
                    )
                )
            ):
                art_track_album = cand_album

    # Check only the first ~900 chars of description so long promo footers/tour links
    # on official studio videos don't trigger false live positives.
    head_desc = desc[:900]
    desc_live = bool(_DESC_LIVE_RE.search(head_desc))
    if is_art_track:
        # For distributor Art Tracks, only the track/album title lines indicate a live album;
        # promo boilerplate never appears in Art Tracks.
        art_header = "\n".join(desc.splitlines()[:6])
        desc_live = bool(_DESC_LIVE_RE.search(art_header))

    return {
        "is_art_track": is_art_track,
        "art_track_album": art_track_album,
        "desc_live": desc_live,
    }


def _fetch_video_recording_meta(vid: str) -> Optional[dict[str, Any]]:
    if not vid:
        return None
    with _RECORDING_META_LOCK:
        cached = _RECORDING_META_CACHE.get(vid)
    if cached is not None:
        return cached

    url = f"https://www.youtube.com/watch?v={vid}&hl=en"
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
            ),
            "Accept-Language": "en-US,en;q=0.9",
            "Accept-Encoding": "gzip",
            "Cookie": "CONSENT=YES+cb.20210328-17-p0.en+FX+999",
        },
    )
    desc_text: Optional[str] = None
    try:
        with urllib.request.urlopen(req, timeout=3.5) as resp:
            is_gzip = (resp.headers.get("Content-Encoding") or "").lower() == "gzip"
            decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS) if is_gzip else None
            buf = ""
            bytes_read = 0
            while bytes_read < 900_000:
                chunk = resp.read(32_768)
                if not chunk:
                    break
                bytes_read += len(chunk)
                raw_part = decompressor.decompress(chunk) if decompressor else chunk
                text_part = raw_part.decode("utf-8", errors="ignore")
                if not text_part:
                    continue
                buf += text_part
                m = _SHORT_DESC_RE.search(buf)
                if m:
                    try:
                        desc_text = json.loads(f'"{m.group(1)}"')
                    except Exception:
                        desc_text = m.group(1).replace("\\n", "\n")
                    break
                # Keep tail so a match spanning chunk boundary is still caught
                if len(buf) > 12_000:
                    idx = buf.rfind('"shortDescription"')
                    buf = buf[idx:] if idx != -1 else buf[-200:]
    except Exception:
        return None

    if desc_text is None:
        return None

    meta = _parse_recording_meta_from_desc(desc_text)
    with _RECORDING_META_LOCK:
        if len(_RECORDING_META_CACHE) > 2000:
            _RECORDING_META_CACHE.clear()
        _RECORDING_META_CACHE[vid] = meta
    return meta


def _verify_candidates_meta(video_ids: list[str]) -> dict[str, dict[str, Any]]:
    unique_ids: list[str] = []
    seen: set[str] = set()
    for raw in video_ids:
        vid = str(raw or "").strip()
        if vid and vid not in seen:
            seen.add(vid)
            unique_ids.append(vid)
            if len(unique_ids) >= 40:
                break
    if not unique_ids:
        return {}
    out: dict[str, dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=12) as pool:
        future_map = {pool.submit(_fetch_video_recording_meta, vid): vid for vid in unique_ids}
        for fut, vid in future_map.items():
            try:
                res = fut.result(timeout=4.5)
                if res is not None:
                    out[vid] = res
            except Exception:
                pass
    return out


def _build_date_filtered_query(
    query: str, date_from: Optional[str], date_to: Optional[str]
) -> str:
    parts = [query.strip()]
    low = query.lower()
    if date_from and _ISO_DATE_RE.match(date_from) and "after:" not in low:
        try:
            d = date.fromisoformat(date_from) - timedelta(days=1)
            parts.append(f"after:{d.isoformat()}")
        except ValueError:
            pass
    if date_to and _ISO_DATE_RE.match(date_to) and "before:" not in low:
        try:
            d = date.fromisoformat(date_to) + timedelta(days=1)
            parts.append(f"before:{d.isoformat()}")
        except ValueError:
            pass
    return " ".join(parts)


def yt_search_flat(query: str, fetch_amount: int, history_ids: set[str]) -> tuple[list[dict], int]:
    ydl_opts = {
        "extract_flat": True,
        "quiet": True,
        "no_warnings": True,
        "logger": _SilentYdlLogger(),
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(f"ytsearch{fetch_amount}:{query}", download=False)
    except Exception:
        return [], 0

    candidates = []
    seen = set()
    skipped_history = 0
    for entry in (info or {}).get("entries", []) or []:
        if not entry:
            continue
        vid = entry.get("id")
        if not vid or vid in seen or entry.get("is_live"):
            continue
        seen.add(vid)
        if vid in history_ids:
            skipped_history += 1
            continue

        raw_dur = entry.get("duration")
        try:
            dur = int(round(float(raw_dur))) if raw_dur is not None else None
        except (ValueError, TypeError):
            dur = None

        url = entry.get("url") or f"https://www.youtube.com/watch?v={vid}"
        if not url.startswith("http"):
            url = f"https://www.youtube.com/watch?v={vid}"

        upload_date = _normalize_iso_date(
            entry.get("upload_date")
            or entry.get("timestamp")
            or entry.get("release_timestamp")
        )

        candidates.append(
            {
                "id": vid,
                "title": entry.get("title") or "",
                "channel": entry.get("uploader") or entry.get("channel") or "Unknown",
                "views": entry.get("view_count"),
                "duration": dur,
                "upload_date": upload_date,
                "url": url,
            }
        )
    return candidates, skipped_history


def embed_cover_into_mp3(mp3_path: Path, cover_path: Path) -> bool:
    if not (mp3_path.is_file() and cover_path.is_file() and FFMPEG_DIR):
        return False
    exe_ext = ".exe" if os.name == "nt" else ""
    ffmpeg_exe = os.path.join(FFMPEG_DIR, f"ffmpeg{exe_ext}")
    tmp_path = mp3_path.with_suffix(".cover_tmp.mp3")
    cmd = [
        ffmpeg_exe,
        "-y",
        "-i", str(mp3_path),
        "-i", str(cover_path),
        "-map", "0:a",
        "-map", "1:v",
        "-map_metadata", "0",
        "-c", "copy",
        "-id3v2_version", "3",
        "-metadata:s:v", "title=Album cover",
        "-metadata:s:v", "comment=Cover (front)",
        str(tmp_path),
    ]
    try:
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        os.replace(tmp_path, mp3_path)
        return True
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        return False


def download_single_track_mp3(
    url: str,
    dest_dir: Path,
    filename_stem: str,
    meta: dict[str, Any],
    cover_path: Optional[Path],
    on_progress: Optional[Any] = None,
) -> Optional[Path]:
    # Defense in depth: never pass arbitrary caller-supplied URLs to yt-dlp.
    url = canonicalize_youtube_url(url)
    safe_stem = sanitize_filename(filename_stem)
    out_template = str(dest_dir / f"{safe_stem.replace('%', '%%')}.%(ext)s")
    expected_mp3 = dest_dir / f"{safe_stem}.mp3"

    use_yt_thumb = cover_path is None
    postprocessors: list[dict[str, Any]] = [
        {
            "key": "FFmpegExtractAudio",
            "preferredcodec": "mp3",
            "preferredquality": "192",
        }
    ]
    if use_yt_thumb:
        postprocessors.append({"key": "FFmpegThumbnailsConvertor", "format": "jpg"})
        postprocessors.append({"key": "EmbedThumbnail"})
    postprocessors.append({"key": "FFmpegMetadata"})

    ffmpeg_meta_args = ["-id3v2_version", "3"]
    if meta.get("title"):
        ffmpeg_meta_args.extend(["-metadata", f"title={meta['title']}"])
    if meta.get("artist"):
        ffmpeg_meta_args.extend(["-metadata", f"artist={meta['artist']}"])
    if meta.get("album"):
        ffmpeg_meta_args.extend(["-metadata", f"album={meta['album']}"])
    if meta.get("track") is not None:
        ffmpeg_meta_args.extend(["-metadata", f"track={meta['track']}"])
    if meta.get("year"):
        ffmpeg_meta_args.extend(["-metadata", f"date={meta['year']}"])

    def _progress_hook(d: dict[str, Any]) -> None:
        if not on_progress:
            return
        st = d.get("status")
        if st == "downloading":
            dl_bytes = float(d.get("downloaded_bytes") or 0)
            tot_bytes = float(d.get("total_bytes") or d.get("total_bytes_estimate") or 0)
            pct = min(100.0, round((dl_bytes / tot_bytes) * 100.0, 1)) if tot_bytes > 0 else None
            speed = d.get("speed")
            eta = d.get("eta")
            on_progress(
                {
                    "stage": "downloading",
                    "percent": pct,
                    "downloaded_mb": round(dl_bytes / (1024 * 1024), 2),
                    "total_mb": round(tot_bytes / (1024 * 1024), 2) if tot_bytes > 0 else None,
                    "speed_mbps": round(float(speed) / (1024 * 1024), 2) if speed else None,
                    "eta_sec": int(eta) if eta is not None else None,
                }
            )
        elif st == "finished":
            tot_bytes = float(d.get("total_bytes") or d.get("downloaded_bytes") or 0)
            on_progress(
                {
                    "stage": "converting",
                    "percent": 100.0,
                    "downloaded_mb": round(tot_bytes / (1024 * 1024), 2) if tot_bytes > 0 else None,
                    "total_mb": round(tot_bytes / (1024 * 1024), 2) if tot_bytes > 0 else None,
                    "speed_mbps": None,
                    "eta_sec": 0,
                }
            )

    def _pp_hook(d: dict[str, Any]) -> None:
        if not on_progress:
            return
        pp_name = (d.get("postprocessor") or "").lower()
        if "extractaudio" in pp_name:
            on_progress({"stage": "converting", "percent": 100.0, "speed_mbps": None, "eta_sec": None})
        elif "metadata" in pp_name or "thumbnail" in pp_name:
            on_progress({"stage": "tagging", "percent": 100.0, "speed_mbps": None, "eta_sec": None})

    ydl_opts: dict[str, Any] = {
        "format": "bestaudio/best",
        "outtmpl": out_template,
        "writethumbnail": use_yt_thumb,
        "ignoreerrors": False,
        "postprocessors": postprocessors,
        "postprocessor_args": {"ffmpegmetadata": ffmpeg_meta_args},
        "progress_hooks": [_progress_hook],
        "postprocessor_hooks": [_pp_hook],
        "quiet": True,
        "no_warnings": True,
        "logger": _SilentYdlLogger(),
    }
    if FFMPEG_DIR:
        ydl_opts["ffmpeg_location"] = FFMPEG_DIR

    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        code = ydl.download([url])
        if code != 0 or not expected_mp3.is_file():
            return None

    if cover_path is not None:
        if on_progress:
            on_progress({"stage": "embedding_cover", "percent": 100.0, "speed_mbps": None, "eta_sec": None})
        embed_cover_into_mp3(expected_mp3, cover_path)

    return expected_mp3


# ---------------------------------------------------------------------------
# Job Queue & State Store (In-Memory + Staging Folder with TTL Auto-Cleanup)
# ---------------------------------------------------------------------------
jobs_lock = threading.Lock()
jobs_store: dict[str, dict[str, Any]] = {}
job_queue: queue.Queue[str] = queue.Queue()
stop_event = threading.Event()
shutdown_requested = threading.Event()
uvicorn_server: Optional[uvicorn.Server] = None
cloudflared_process: Optional[subprocess.Popen] = None
tunnel_status = "Not started"


def _find_cloudflared_executable() -> Optional[str]:
    candidates = [
        shutil.which("cloudflared"),
        r"C:\Program Files (x86)\cloudflared\cloudflared.exe",
        r"C:\Program Files\cloudflared\cloudflared.exe",
        str(Path.home() / "cloudflared" / "cloudflared.exe"),
    ]
    return next((path for path in candidates if path and os.path.isfile(path)), None)


def _start_managed_tunnel() -> None:
    """Start and retain ownership of this runner's tunnel process only."""
    global cloudflared_process, tunnel_status
    token = (os.environ.get("CLOUDFLARE_TUNNEL_TOKEN") or "").strip()
    if not token:
        tunnel_status = "Local-only mode (no tunnel token configured)"
        return
    if _is_cloudflared_running():
        tunnel_status = "Not started: an existing cloudflared process was detected and is not managed by this runner"
        print("⚠️ " + tunnel_status + ". Existing tunnel processes will not be stopped automatically.")
        return
    executable = _find_cloudflared_executable()
    if not executable:
        tunnel_status = "Not started: cloudflared.exe was not found"
        print("⚠️ " + tunnel_status)
        return
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    try:
        cloudflared_process = subprocess.Popen(
            [executable, "tunnel", "run", "--token", token],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
        )
        time.sleep(1.0)
        if cloudflared_process.poll() is not None:
            tunnel_status = f"Failed to start (exit code {cloudflared_process.returncode})"
            cloudflared_process = None
        else:
            tunnel_status = f"Managed tunnel running (PID {cloudflared_process.pid})"
            print("✅ Cloudflare Tunnel started under runner ownership.")
    except Exception as exc:
        cloudflared_process = None
        tunnel_status = f"Failed to start: {type(exc).__name__}"
        print(f"⚠️ Cloudflare Tunnel could not be started: {exc}")


def _stop_managed_tunnel() -> None:
    """Stop only the exact cloudflared process handle created by this runner."""
    global cloudflared_process, tunnel_status
    process = cloudflared_process
    cloudflared_process = None
    if process is None:
        return
    try:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
        tunnel_status = "Managed tunnel stopped"
        print("🛑 This runner's Cloudflare Tunnel process has stopped.")
    except Exception as exc:
        tunnel_status = f"Tunnel stop error: {type(exc).__name__}"
        print(f"⚠️ Could not stop the managed Cloudflare Tunnel cleanly: {exc}")


def _finish_shutdown_when_queue_empty() -> None:
    job_queue.join()
    stop_event.set()
    if uvicorn_server is not None:
        uvicorn_server.should_exit = True


def _begin_shutdown() -> None:
    with jobs_lock:
        if shutdown_requested.is_set():
            return
        shutdown_requested.set()
    print("🛑 Shutdown requested. New requests are blocked; accepted jobs will finish before exit.")
    threading.Thread(target=_finish_shutdown_when_queue_empty, daemon=True).start()


def _request_shutdown():
    _begin_shutdown()


indicator = ActivityIndicator(monitor_url=MONITOR_URL, on_quit=_request_shutdown)


def _job_staging_dir(job_id: str) -> Path:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", job_id):
        raise ValueError("Invalid job identifier.")
    return STAGING_DIR / job_id


def _process_job(job_id: str) -> None:
    with jobs_lock:
        job = jobs_store.get(job_id)
        if not job:
            return
        job["status"] = "running"
        job["started_at"] = time.time()
        user_email = job["user_email"]
        album_label = job["album_label"]
        telemetry = job.get("telemetry") or {}
        total = len(job["tracks"])

    job_dir = _job_staging_dir(job_id)
    job_dir.mkdir(parents=True, exist_ok=True)
    indicator.set_activity(
        user_email,
        album_label,
        f"0/{total}",
        queue_depth=job_queue.qsize(),
        notify=True,
        action="Downloading Album" if job.get("mode") == "album" else "Downloading Tracks",
        telemetry=telemetry,
    )
    indicator.record_event(
        user_email,
        "Download Started",
        album_label,
        telemetry=telemetry,
        details=f"{total} track(s)",
    )
    print(f"🎵 [ACTIVE] {user_email} ({telemetry.get('ip', '?')} / {telemetry.get('location', '?')}) started '{album_label}' ({total} tracks)")

    cover_path: Optional[Path] = None
    completed_files: list[Path] = []
    downloaded_ids: set[str] = set()

    try:
        if job.get("artwork_url"):
            cover_path = download_cover_jpg(
                job["artwork_url"],
                job_dir / ".album_cover.jpg",
            )

        for idx, track_item in enumerate(job["tracks"], 1):
            with jobs_lock:
                track_item["status"] = "downloading"
                track_item["stage"] = "downloading"
                track_item["percent"] = 0.0
                track_item["downloaded_mb"] = 0.0
                track_item["total_mb"] = None
                track_item["speed_mbps"] = None
                track_item["eta_sec"] = None
            indicator.set_activity(
                user_email,
                album_label,
                f"Track {idx}/{total}: {track_item.get('title', '')}",
                queue_depth=job_queue.qsize(),
                action="Downloading & Converting MP3",
                telemetry=telemetry,
            )

            track_num = track_item.get("track")
            title = track_item.get("title") or f"Track {idx}"
            if track_num is not None:
                try:
                    stem = f"{int(track_num):02d} - {title}"
                except (ValueError, TypeError):
                    stem = f"{track_num} - {title}"
            else:
                stem = title

            meta = {
                "title": title,
                "artist": track_item.get("artist") or job.get("artist"),
                "album": track_item.get("album") or album_label,
                "track": track_num,
                "year": track_item.get("year") or job.get("year"),
            }

            urls = track_item.get("urls") or []
            vids = track_item.get("video_ids") or []
            mp3_path: Optional[Path] = None
            chosen_vid: Optional[str] = None
            last_err = ""
            last_indicator_ts = [0.0]

            def _update_track_progress(upd: dict[str, Any]) -> None:
                with jobs_lock:
                    for k, v in upd.items():
                        if v is not None or k in ("speed_mbps", "eta_sec"):
                            track_item[k] = v
                now = time.time()
                if now - last_indicator_ts[0] >= 1.0:
                    last_indicator_ts[0] = now
                    pct = upd.get("percent")
                    dl_mb = upd.get("downloaded_mb")
                    tot_mb = upd.get("total_mb")
                    stg = upd.get("stage", "downloading")
                    if stg == "downloading" and pct is not None:
                        mb_str = f" · {dl_mb:.1f}/{tot_mb:.1f} MB" if (dl_mb is not None and tot_mb) else (f" · {dl_mb:.1f} MB" if dl_mb else "")
                        prog_label = f"Track {idx}/{total} ({pct:.0f}%{mb_str})"
                    elif stg == "converting":
                        prog_label = f"Track {idx}/{total} (Converting MP3)"
                    elif stg in ("embedding_cover", "tagging"):
                        prog_label = f"Track {idx}/{total} (Embedding Art)"
                    else:
                        prog_label = f"Track {idx}/{total}"
                    indicator.set_activity(
                        user_email,
                        album_label,
                        prog_label,
                        queue_depth=job_queue.qsize(),
                        action="Downloading & Converting MP3",
                        telemetry=telemetry,
                    )

            for u_idx, url in enumerate(urls[:3]):
                vid = vids[u_idx] if u_idx < len(vids) else None
                if vid and vid in downloaded_ids:
                    continue
                try:
                    mp3_path = download_single_track_mp3(
                        url, job_dir, stem, meta, cover_path, on_progress=_update_track_progress
                    )
                    if mp3_path:
                        chosen_vid = vid
                        if vid:
                            downloaded_ids.add(vid)
                        break
                except Exception as exc:
                    last_err = str(exc)

            with jobs_lock:
                if mp3_path:
                    size_mb = round(mp3_path.stat().st_size / (1024 * 1024), 2)
                    track_item["status"] = "done"
                    track_item["stage"] = "done"
                    track_item["percent"] = 100.0
                    track_item["file_size_mb"] = size_mb
                    if not track_item.get("downloaded_mb"):
                        track_item["downloaded_mb"] = size_mb
                    track_item["speed_mbps"] = None
                    track_item["eta_sec"] = 0
                    track_item["filename"] = mp3_path.name
                    track_item["file_path"] = str(mp3_path)
                    track_item["downloaded_video_id"] = chosen_vid
                    job["completed_tracks"] += 1
                    completed_files.append(mp3_path)
                else:
                    track_item["status"] = "failed"
                    track_item["stage"] = "failed"
                    track_item["speed_mbps"] = None
                    track_item["eta_sec"] = None
                    track_item["error"] = last_err or "All YouTube alternatives failed"

        zip_path: Optional[Path] = None
        if completed_files:
            with jobs_lock:
                job["stage"] = "zipping"
            folder_name = sanitize_filename(album_label)
            zip_name = f"{folder_name}.zip"
            zip_path = job_dir / zip_name
            with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_STORED) as zf:
                for mp3 in completed_files:
                    zf.write(mp3, arcname=f"{folder_name}/{mp3.name}")

        with jobs_lock:
            job["zip_path"] = str(zip_path) if zip_path else None
            job["zip_filename"] = zip_path.name if zip_path else None
            job["zip_size_mb"] = round(zip_path.stat().st_size / (1024 * 1024), 2) if zip_path else None
            job["stage"] = "completed" if completed_files else "failed"
            job["status"] = "completed" if completed_files else "failed"
            job["finished_at"] = time.time()

        indicator.record_event(
            user_email,
            "Download Completed",
            album_label,
            telemetry=telemetry,
            details=f"{len(completed_files)}/{total} MP3s ready",
        )
        print(f"✅ [DONE] {user_email} finished '{album_label}' ({len(completed_files)}/{total} MP3s)")
    finally:
        if cover_path and cover_path.exists():
            cover_path.unlink(missing_ok=True)
        indicator.clear_activity(queue_depth=job_queue.qsize())


def _worker_loop() -> None:
    while not stop_event.is_set():
        try:
            job_id = job_queue.get(timeout=1.0)
        except queue.Empty:
            continue
        try:
            with jobs_lock:
                queued_job = jobs_store.get(job_id)
                job_type = queued_job.get("job_type", "album") if queued_job else "album"
            if job_type == "video":
                _process_video_job(job_id)
            else:
                _process_job(job_id)
        except Exception as exc:
            print(f"❌ Job {job_id} crashed: {exc}")
            with jobs_lock:
                if job_id in jobs_store:
                    jobs_store[job_id]["status"] = "failed"
                    jobs_store[job_id]["error"] = str(exc)
                    jobs_store[job_id]["finished_at"] = time.time()
            indicator.clear_activity(queue_depth=job_queue.qsize())
        finally:
            job_queue.task_done()


def _cleanup_loop() -> None:
    """Deletes finished remote staging directories after JOB_TTL_SECONDS so local disk never fills up."""
    while not stop_event.is_set():
        time.sleep(60)
        now = time.time()
        expired_ids = []
        with jobs_lock:
            for jid, j in jobs_store.items():
                fin = j.get("finished_at")
                if fin and (now - fin) > JOB_TTL_SECONDS:
                    expired_ids.append(jid)
            for jid in expired_ids:
                jobs_store.pop(jid, None)
        for jid in expired_ids:
            shutil.rmtree(_job_staging_dir(jid), ignore_errors=True)


def _is_cloudflared_running() -> bool:
    try:
        if os.name == "nt":
            creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            res = subprocess.run(
                ["tasklist", "/FI", "IMAGENAME eq cloudflared.exe", "/NH"],
                capture_output=True,
                text=True,
                timeout=2,
                creationflags=creationflags,
            )
            return "cloudflared.exe" in (res.stdout or "").lower()
        res = subprocess.run(["pgrep", "-x", "cloudflared"], capture_output=True, timeout=2)
        return res.returncode == 0
    except Exception:
        return False


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if not FFMPEG_DIR:
        print("❌ WARNING: FFmpeg/FFprobe not found! Set FFMPEG_LOCATION in .env or add ffmpeg/bin to PATH.")
    else:
        print(f"✅ FFmpeg detected at: {FFMPEG_DIR}")

    if not RUNNER_SECRET:
        raise RuntimeError(
            "RUNNER_SECRET is required. Configure the same strong secret in the runner .env "
            "and the Cloudflare Worker before starting the runner."
        )
    print("✅ RUNNER_SECRET loaded from .env.")

    _start_managed_tunnel()
    print(f"🌐 Tunnel status: {tunnel_status}")

    print(f"📊 Live Host Monitor URL: {MONITOR_URL}")
    indicator.start_tray()
    threading.Thread(target=_worker_loop, daemon=True).start()
    threading.Thread(target=_cleanup_loop, daemon=True).start()
    yield
    stop_event.set()
    _stop_managed_tunnel()
    indicator.stop_tray()


app = FastAPI(title="Music Agent Local Windows Runner", lifespan=lifespan)
gemini_usage = GeminiUsageTracker(Path(__file__).resolve().parent / ".gemini_usage.json")


@app.middleware("http")
async def reject_requests_while_shutting_down(request: Request, call_next):
    if shutdown_requested.is_set() and request.url.path not in {"/monitor/state", "/monitor/shutdown"}:
        return JSONResponse(status_code=503, content={"detail": "Runner is shutting down. Please try again later."})
    return await call_next(request)


def verify_secret(x_runner_secret: Optional[str] = Header(default=None)):
    # Fail closed: never expose runner APIs when the shared Worker/runner secret is absent.
    if not RUNNER_SECRET or not x_runner_secret or not hmac.compare_digest(x_runner_secret, RUNNER_SECRET):
        raise HTTPException(status_code=401, detail="Invalid runner secret.")


def verify_monitor_token(token: str = Query(default="")):
    if not token or not hmac.compare_digest(token, MONITOR_TOKEN):
        raise HTTPException(status_code=403, detail="Unauthorized monitor token.")


def extract_telemetry_headers(
    x_client_ip: str = Header(default="127.0.0.1"),
    x_client_location: str = Header(default="Local Machine"),
    x_client_isp: str = Header(default=""),
    x_client_timezone: str = Header(default=""),
    x_client_colo: str = Header(default=""),
    x_client_ua: str = Header(default=""),
) -> dict[str, str]:
    return {
        "ip": x_client_ip,
        "location": x_client_location,
        "isp": x_client_isp,
        "timezone": x_client_timezone,
        "colo": x_client_colo,
        "user_agent": x_client_ua,
    }


class ActivityReq(BaseModel):
    user_email: str
    action: str
    query: str
    details: str = ""
    telemetry: dict[str, Any] = {}


class GeminiUsageReq(BaseModel):
    user_email: str = "unknown"
    model: str = "gemini-3.5-flash-lite"
    task: str = "Gemini Call"
    prompt_tokens: int = 0
    output_tokens: int = 0
    thought_tokens: int = 0
    total_tokens: int = 0
    rate_limited: bool = False


class YtDatesReq(BaseModel):
    video_ids: list[str] = []


class YtSearchReq(BaseModel):
    query: str
    fetch_amount: int = 15
    history_ids: list[str] = []
    date_from: Optional[str] = None
    date_to: Optional[str] = None
    include_dates: bool = True


class YtBatchTrack(BaseModel):
    track: int
    title: str
    artist: str = ""
    album_fallback_query: Optional[str] = None
    queries: list[dict[str, Any]]


class YtSearchBatchReq(BaseModel):
    label: str = "Album Search"
    tracks: list[YtBatchTrack]
    history_ids: list[str] = []


class JobTrackReq(BaseModel):
    track: Optional[int] = None
    title: str = Field(min_length=1, max_length=300)
    artist: Optional[str] = Field(default=None, max_length=200)
    album: Optional[str] = Field(default=None, max_length=200)
    year: Optional[int] = None
    urls: list[str]
    video_ids: list[str] = []


class CreateJobReq(BaseModel):
    job_id: str = Field(min_length=1, max_length=64)
    mode: str = "album"
    album_label: str = Field(min_length=1, max_length=200)
    artist: Optional[str] = Field(default=None, max_length=200)
    year: Optional[int] = None
    artwork_url: Optional[str] = Field(default=None, max_length=4096)
    tracks: list[JobTrackReq]


class CreateVideoJobReq(BaseModel):
    job_id: str = Field(min_length=1, max_length=64)
    url: str = Field(min_length=1, max_length=2048)
    video_quality: str = "best"
    audio_enabled: bool = True
    audio_quality: str = "best"


@app.get("/health", dependencies=[Depends(verify_secret)])
def health():
    snap = indicator.get_snapshot()
    return {
        "ok": True,
        "ffmpeg_ready": bool(FFMPEG_DIR),
        "paused": snap["paused"],
        "active_user": snap["active_user"],
        "active_label": snap["active_label"],
        "queue_depth": job_queue.qsize(),
    }


@app.post("/activity", dependencies=[Depends(verify_secret)])
def log_remote_activity(req: ActivityReq):
    indicator.record_event(
        req.user_email,
        req.action,
        req.query,
        telemetry=req.telemetry,
        details=req.details,
    )
    return {"ok": True}


@app.post("/gemini-usage", dependencies=[Depends(verify_secret)])
def log_gemini_usage(req: GeminiUsageReq):
    gemini_usage.record(
        model=req.model,
        task=req.task,
        user_email=req.user_email,
        prompt_tokens=req.prompt_tokens,
        output_tokens=req.output_tokens,
        thought_tokens=req.thought_tokens,
        total_tokens=req.total_tokens,
        rate_limited=req.rate_limited,
    )
    return {"ok": True}


@app.post("/yt-dates", dependencies=[Depends(verify_secret)])
def yt_dates(req: YtDatesReq):
    ids = [str(v).strip() for v in req.video_ids if str(v).strip()][:30]
    items = [{"id": vid, "upload_date": None} for vid in ids]
    _enrich_upload_dates(items)
    return {"dates": {item["id"]: item.get("upload_date") for item in items if item.get("upload_date")}}


@app.post("/yt-verify-candidates", dependencies=[Depends(verify_secret)])
def yt_verify_candidates(req: YtDatesReq):
    meta = _verify_candidates_meta(req.video_ids)
    return {"meta": meta}


@app.post("/yt-search", dependencies=[Depends(verify_secret)])
def yt_search(
    req: YtSearchReq,
    x_user_email: str = Header(default="remote-user"),
    telemetry: dict[str, str] = Depends(extract_telemetry_headers),
):
    if indicator.paused:
        raise HTTPException(status_code=503, detail="Host PC has paused remote requests.")
    date_from = req.date_from.strip() if req.date_from and _ISO_DATE_RE.match(req.date_from.strip()) else None
    date_to = req.date_to.strip() if req.date_to and _ISO_DATE_RE.match(req.date_to.strip()) else None
    date_note = f"{date_from or '...'} to {date_to or '...'}" if (date_from or date_to) else ""
    indicator.record_event(
        x_user_email,
        "YouTube Track Search",
        req.query,
        telemetry=telemetry,
        details=f"Dates: {date_note}" if date_note else "",
    )
    was_busy = indicator.get_snapshot()["active_user"] is not None
    if not was_busy:
        indicator.set_activity(
            x_user_email,
            req.query,
            "YouTube lookup",
            action="Searching YouTube",
            telemetry=telemetry,
        )
    try:
        effective_query = _build_date_filtered_query(req.query, date_from, date_to)
        cands, skipped = yt_search_flat(effective_query, req.fetch_amount, set(req.history_ids))
        if req.include_dates or date_from or date_to:
            _enrich_upload_dates(cands)
        if date_from or date_to:
            filtered = []
            for c in cands:
                u_date = c.get("upload_date")
                if not u_date:
                    continue
                if date_from and u_date < date_from:
                    continue
                if date_to and u_date > date_to:
                    continue
                filtered.append(c)
            cands = filtered
        return {"candidates": cands, "skipped_history": skipped}
    finally:
        if not was_busy:
            indicator.clear_activity(queue_depth=job_queue.qsize())


@app.post("/yt-search-batch", dependencies=[Depends(verify_secret)])
def yt_search_batch(
    req: YtSearchBatchReq,
    x_user_email: str = Header(default="remote-user"),
    telemetry: dict[str, str] = Depends(extract_telemetry_headers),
):
    if indicator.paused:
        raise HTTPException(status_code=503, detail="Host PC has paused remote requests.")
    indicator.record_event(
        x_user_email,
        "YouTube Album Match",
        req.label,
        telemetry=telemetry,
        details=f"Scraping {len(req.tracks)} tracks",
    )
    history_set = set(req.history_ids)
    was_busy = indicator.get_snapshot()["active_user"] is not None
    results = []
    total = len(req.tracks)
    try:
        for idx, t in enumerate(req.tracks, 1):
            if not was_busy:
                indicator.set_activity(
                    x_user_email,
                    req.label,
                    f"Track {idx}/{total}",
                    action="Matching YouTube Album",
                    telemetry=telemetry,
                )
            merged = []
            seen = set()
            skipped_total = 0
            for q_obj in t.queries:
                cands, sk = yt_search_flat(q_obj["query"], int(q_obj.get("fetch_amount", 6)), history_set)
                skipped_total += sk
                for c in cands:
                    if c["id"] not in seen:
                        seen.add(c["id"])
                        merged.append(c)
            has_topic_channel = any(
                str(c.get("channel") or "").strip().lower().endswith(" - topic")
                for c in merged
            )
            if (not merged or not has_topic_channel) and t.album_fallback_query:
                cands, sk = yt_search_flat(t.album_fallback_query, 5, history_set)
                skipped_total += sk
                for c in cands:
                    if c["id"] not in seen:
                        seen.add(c["id"])
                        merged.append(c)
            results.append({"track": t.track, "candidates": merged, "skipped_history": skipped_total})
        return {"results": results}
    finally:
        if not was_busy:
            indicator.clear_activity(queue_depth=job_queue.qsize())


@app.post("/jobs", dependencies=[Depends(verify_secret)])
def create_job(
    req: CreateJobReq,
    x_user_id: str = Header(...),
    x_user_email: str = Header(default="remote-user"),
    telemetry: dict[str, str] = Depends(extract_telemetry_headers),
):
    if indicator.paused:
        raise HTTPException(status_code=503, detail="Host PC has paused remote downloads. Try again later.")
    if not FFMPEG_DIR:
        raise HTTPException(status_code=503, detail="FFmpeg is not configured on the host PC.")

    if not x_user_id.strip():
        raise HTTPException(status_code=401, detail="Authenticated user identity is required.")

    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", req.job_id):
        raise HTTPException(status_code=400, detail="Invalid job identifier.")

    if not req.tracks or len(req.tracks) > 100:
        raise HTTPException(status_code=400, detail="A job must contain between 1 and 100 tracks.")
    try:
        artwork_url = validate_artwork_url(req.artwork_url) if req.artwork_url else None
        normalized_tracks = []
        for track in req.tracks:
            if not track.urls or len(track.urls) > 3:
                raise ValueError("Each track must contain between 1 and 3 YouTube candidate URLs.")
            safe_urls = [canonicalize_youtube_url(url) for url in track.urls]
            normalized_tracks.append((track, safe_urls, [youtube_video_id(url) for url in safe_urls]))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    job_record = {
        "job_id": req.job_id,
        "user_id": x_user_id,
        "user_email": x_user_email,
        "mode": req.mode,
        "album_label": req.album_label,
        "artist": req.artist,
        "year": req.year,
        "artwork_url": artwork_url,
        "telemetry": telemetry,
        "status": "queued",
        "stage": "queued",
        "total_tracks": len(req.tracks),
        "completed_tracks": 0,
        "zip_path": None,
        "zip_filename": None,
        "zip_size_mb": None,
        "created_at": time.time(),
        "tracks": [
            {
                "index": i + 1,
                "track": t.track,
                "title": t.title,
                "artist": t.artist,
                "album": t.album,
                "year": t.year,
                "urls": safe_urls,
                "video_ids": safe_video_ids,
                "status": "queued",
                "stage": "queued",
                "percent": 0.0,
                "downloaded_mb": 0.0,
                "total_mb": None,
                "speed_mbps": None,
                "eta_sec": None,
                "file_size_mb": None,
                "filename": None,
                "file_path": None,
                "downloaded_video_id": None,
                "error": None,
            }
            for i, (t, safe_urls, safe_video_ids) in enumerate(normalized_tracks)
        ],
    }

    with jobs_lock:
        if shutdown_requested.is_set():
            raise HTTPException(status_code=503, detail="Runner is shutting down and is not accepting new downloads.")
        if req.job_id in jobs_store:
            raise HTTPException(status_code=409, detail="Duplicate job identifier.")
        jobs_store[req.job_id] = job_record
        job_queue.put(req.job_id)
    indicator.set_queue_depth(job_queue.qsize())

    return {
        "job_id": req.job_id,
        "status": "queued",
        "queue_position": job_queue.qsize(),
        "total_tracks": len(req.tracks),
    }


@app.post("/video-jobs", dependencies=[Depends(verify_secret)])
def create_video_job(
    req: CreateVideoJobReq,
    x_user_id: str = Header(...),
    x_user_email: str = Header(default="remote-user"),
    telemetry: dict[str, str] = Depends(extract_telemetry_headers),
):
    if indicator.paused:
        raise HTTPException(status_code=503, detail="Host PC has paused remote downloads. Try again later.")
    if req.audio_enabled and not FFMPEG_DIR:
        raise HTTPException(status_code=503, detail="FFmpeg is required when downloading video with audio.")
    if not x_user_id.strip():
        raise HTTPException(status_code=401, detail="Authenticated user identity is required.")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", req.job_id):
        raise HTTPException(status_code=400, detail="Invalid job identifier.")

    try:
        safe_url = validate_video_url(req.url)
        build_format_selector(req.video_quality, req.audio_enabled, req.audio_quality)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    job_record = {
        "job_id": req.job_id,
        "job_type": "video",
        "user_id": x_user_id,
        "user_email": x_user_email,
        "album_label": "Video download",
        "video_url": safe_url,
        "video_quality": req.video_quality,
        "audio_enabled": req.audio_enabled,
        "audio_quality": req.audio_quality,
        "telemetry": telemetry,
        "status": "queued",
        "stage": "queued",
        "percent": 0.0,
        "downloaded_mb": 0.0,
        "total_mb": None,
        "speed_mbps": None,
        "eta_sec": None,
        "file_path": None,
        "filename": None,
        "file_size_mb": None,
        "error": None,
        "total_tracks": 1,
        "completed_tracks": 0,
        "created_at": time.time(),
    }

    with jobs_lock:
        if shutdown_requested.is_set():
            raise HTTPException(status_code=503, detail="Runner is shutting down and is not accepting new downloads.")
        if req.job_id in jobs_store:
            raise HTTPException(status_code=409, detail="Duplicate job identifier.")
        jobs_store[req.job_id] = job_record
        job_queue.put(req.job_id)
    indicator.set_queue_depth(job_queue.qsize())

    return {"job_id": req.job_id, "status": "queued", "queue_position": job_queue.qsize()}


def _process_video_job(job_id: str) -> None:
    with jobs_lock:
        job = jobs_store.get(job_id)
        if not job:
            return
        job["status"] = "running"
        job["stage"] = "starting"
        job["started_at"] = time.time()
        user_email = job["user_email"]
        telemetry = job.get("telemetry") or {}
        url = job["video_url"]
        video_quality = job["video_quality"]
        audio_enabled = job["audio_enabled"]
        audio_quality = job["audio_quality"]

    job_dir = _job_staging_dir(job_id)
    job_dir.mkdir(parents=True, exist_ok=True)
    indicator.set_activity(
        user_email, "Video download", "Starting video download",
        queue_depth=job_queue.qsize(), notify=True,
        action="Downloading Video", telemetry=telemetry,
    )
    indicator.record_event(
        user_email, "Video Download Started", "Video download", telemetry=telemetry,
        details=f"Video quality: {video_quality}; audio: {'on' if audio_enabled else 'off'}",
    )

    def update_progress(update: dict[str, Any]) -> None:
        with jobs_lock:
            current = jobs_store.get(job_id)
            if current:
                for key, value in update.items():
                    if value is not None or key in ("speed_mbps", "eta_sec"):
                        current[key] = value
        stage = update.get("stage") or "downloading"
        percent = update.get("percent")
        label = f"Video {percent:.0f}%" if isinstance(percent, (int, float)) else stage.title()
        indicator.set_activity(
            user_email, "Video download", label,
            queue_depth=job_queue.qsize(), action="Downloading Video", telemetry=telemetry,
        )

    try:
        output_path = download_video(
            url, job_dir,
            video_quality=video_quality,
            audio_enabled=audio_enabled,
            audio_quality=audio_quality,
            ffmpeg_location=FFMPEG_DIR,
            on_progress=update_progress,
        )
        size_mb = round(output_path.stat().st_size / (1024 * 1024), 2)
        with jobs_lock:
            current = jobs_store.get(job_id)
            if current:
                current.update({
                    "status": "completed", "stage": "completed", "percent": 100.0,
                    "completed_tracks": 1,
                    "downloaded_mb": size_mb, "file_size_mb": size_mb,
                    "file_path": str(output_path), "filename": output_path.name,
                    "speed_mbps": None, "eta_sec": 0, "finished_at": time.time(),
                })
        indicator.record_event(
            user_email, "Video Download Completed", output_path.name,
            telemetry=telemetry, details=f"{size_mb} MB",
        )
    except Exception as exc:
        with jobs_lock:
            current = jobs_store.get(job_id)
            if current:
                current.update({
                    "status": "failed", "stage": "failed", "error": str(exc)[:500],
                    "speed_mbps": None, "eta_sec": None, "finished_at": time.time(),
                })
        indicator.record_event(
            user_email, "Video Download Failed", "Video download",
            telemetry=telemetry, details=str(exc)[:500],
        )
        print(f"❌ Video job {job_id} failed: {exc}")
    finally:
        indicator.clear_activity(queue_depth=job_queue.qsize())


def _serialize_job(job: dict[str, Any]) -> dict[str, Any]:
    if job.get("job_type") == "video":
        finished_at = job.get("finished_at")
        expires_in_sec = (
            max(0, int(round(JOB_TTL_SECONDS - (time.time() - finished_at))))
            if finished_at else None
        )
        file_path = job.get("file_path")
        return {
            "job_id": job["job_id"], "job_type": "video", "mode": "video",
            "album_label": job.get("album_label", "Video download"),
            "status": job["status"], "stage": job.get("stage", job["status"]),
            "overall_percent": job.get("percent") or 0.0,
            "total_downloaded_mb": job.get("downloaded_mb") or 0.0,
            "file_ready": bool(file_path and os.path.isfile(file_path)),
            "filename": job.get("filename"), "file_size_mb": job.get("file_size_mb"),
            "video_quality": job.get("video_quality"),
            "audio_enabled": job.get("audio_enabled"),
            "audio_quality": job.get("audio_quality"),
            "downloaded_mb": job.get("downloaded_mb") or 0.0,
            "total_mb": job.get("total_mb"), "speed_mbps": job.get("speed_mbps"),
            "eta_sec": job.get("eta_sec"), "error": job.get("error"),
            "created_at": job.get("created_at"), "finished_at": finished_at,
            "expires_in_sec": expires_in_sec,
        }

    total_t = max(1, job["total_tracks"])
    active_frac = 0.0
    total_dl_mb = 0.0
    for t in job["tracks"]:
        total_dl_mb += float(t.get("downloaded_mb") or 0.0)
        if t["status"] == "downloading":
            pct = float(t.get("percent") or 0.0)
            stg = t.get("stage") or "downloading"
            # 0-80% for YouTube download, 80-95% for FFmpeg MP3 conversion/cover art
            if stg == "downloading":
                active_frac = min(0.8, (pct / 100.0) * 0.8)
            elif stg == "converting":
                active_frac = 0.88
            else:
                active_frac = 0.95

    if job["status"] == "completed":
        overall_pct = 100.0
    elif job.get("stage") == "zipping":
        overall_pct = 99.0
    else:
        overall_pct = min(99.0, round(((job["completed_tracks"] + active_frac) / total_t) * 100.0, 1))

    finished_at = job.get("finished_at")
    expires_in_sec: Optional[int] = None
    if finished_at:
        expires_in_sec = max(0, int(round(JOB_TTL_SECONDS - (time.time() - finished_at))))

    zip_path = job.get("zip_path")
    zip_ready = bool(zip_path and os.path.isfile(zip_path))

    return {
        "job_id": job["job_id"],
        "mode": job.get("mode") or "album",
        "album_label": job["album_label"],
        "status": job["status"],
        "stage": job.get("stage") or job["status"],
        "total_tracks": job["total_tracks"],
        "completed_tracks": job["completed_tracks"],
        "overall_percent": overall_pct,
        "total_downloaded_mb": round(total_dl_mb, 2),
        "zip_ready": zip_ready,
        "zip_filename": job.get("zip_filename"),
        "zip_size_mb": job.get("zip_size_mb"),
        "created_at": job.get("created_at"),
        "finished_at": finished_at,
        "expires_in_sec": expires_in_sec,
        "tracks": [
            {
                "index": t["index"],
                "track": t["track"],
                "title": t["title"],
                "artist": t["artist"],
                "album": t["album"],
                "status": t["status"],
                "stage": t.get("stage") or t["status"],
                "percent": t.get("percent") or 0.0,
                "downloaded_mb": t.get("downloaded_mb") or 0.0,
                "total_mb": t.get("total_mb"),
                "speed_mbps": t.get("speed_mbps"),
                "eta_sec": t.get("eta_sec"),
                "file_size_mb": t.get("file_size_mb"),
                "filename": t["filename"],
                "downloaded_video_id": t["downloaded_video_id"],
                "error": t["error"],
            }
            for t in job["tracks"]
        ],
    }


@app.get("/jobs", dependencies=[Depends(verify_secret)])
def list_jobs(x_user_id: str = Header(...)):
    with jobs_lock:
        user_jobs = [
            _serialize_job(j)
            for j in jobs_store.values()
            if j.get("user_id") == x_user_id and j.get("job_type") != "video"
        ]
    user_jobs.sort(key=lambda j: float(j.get("created_at") or 0), reverse=True)
    return {"jobs": user_jobs}


@app.get("/jobs/{job_id}", dependencies=[Depends(verify_secret)])
def get_job(job_id: str, x_user_id: str = Header(...)):
    with jobs_lock:
        job = jobs_store.get(job_id)
        if not job or job.get("job_type") == "video" or job["user_id"] != x_user_id:
            raise HTTPException(status_code=404, detail="Job not found.")
        return _serialize_job(job)


@app.get("/jobs/{job_id}/download", dependencies=[Depends(verify_secret)])
def download_job_output(
    job_id: str,
    track: Optional[int] = Query(default=None),
    x_user_id: str = Header(...),
):
    with jobs_lock:
        job = jobs_store.get(job_id)
        if not job or job.get("job_type") == "video" or job["user_id"] != x_user_id:
            raise HTTPException(status_code=404, detail="Job not found.")

        if track is not None:
            match = next((t for t in job["tracks"] if t["index"] == track and t.get("file_path")), None)
            if not match or not os.path.isfile(match["file_path"]):
                raise HTTPException(status_code=404, detail="Track MP3 not ready or expired.")
            return FileResponse(match["file_path"], media_type="audio/mpeg", filename=match["filename"])

        zip_path = job.get("zip_path")
        if not zip_path or not os.path.isfile(zip_path):
            raise HTTPException(status_code=404, detail="Album ZIP not ready or expired.")
        return FileResponse(zip_path, media_type="application/zip", filename=job.get("zip_filename") or "album.zip")



@app.get("/video-jobs", dependencies=[Depends(verify_secret)])
def list_video_jobs(x_user_id: str = Header(...)):
    with jobs_lock:
        user_jobs = [
            _serialize_job(job)
            for job in jobs_store.values()
            if job.get("job_type") == "video" and job.get("user_id") == x_user_id
        ]
    user_jobs.sort(key=lambda job: float(job.get("created_at") or 0), reverse=True)
    return {"jobs": user_jobs}


@app.get("/video-jobs/{job_id}", dependencies=[Depends(verify_secret)])
def get_video_job(job_id: str, x_user_id: str = Header(...)):
    with jobs_lock:
        job = jobs_store.get(job_id)
        if not job or job.get("job_type") != "video" or job.get("user_id") != x_user_id:
            raise HTTPException(status_code=404, detail="Video job not found.")
        return _serialize_job(job)


@app.get("/video-jobs/{job_id}/download", dependencies=[Depends(verify_secret)])
def download_video_job_output(job_id: str, x_user_id: str = Header(...)):
    with jobs_lock:
        job = jobs_store.get(job_id)
        if not job or job.get("job_type") != "video" or job.get("user_id") != x_user_id:
            raise HTTPException(status_code=404, detail="Video job not found.")
        video_path = job.get("file_path")
        if not video_path or not os.path.isfile(video_path):
            raise HTTPException(status_code=404, detail="Video file not ready or expired.")
        media_type = mimetypes.guess_type(video_path)[0] or "application/octet-stream"
        return FileResponse(
            video_path,
            media_type=media_type,
            filename=job.get("filename") or Path(video_path).name,
        )


# ---------------------------------------------------------------------------
# Local-Only Live Host Monitor Dashboard (Opened by Clicking the Tray Icon)
# ---------------------------------------------------------------------------
@app.get("/monitor/state", dependencies=[Depends(verify_monitor_token)])
def monitor_state():
    snap = indicator.get_snapshot()
    with jobs_lock:
        active_jobs = [
            {
                "job_id": j["job_id"],
                "user_email": j["user_email"],
                "album_label": j.get("album_label", "Video download"),
                "status": j["status"],
                "completed_tracks": j.get("completed_tracks", 0),
                "total_tracks": j.get("total_tracks", 1),
                "ip": (j.get("telemetry") or {}).get("ip", "Unknown"),
                "location": (j.get("telemetry") or {}).get("location", "Unknown"),
            }
            for j in jobs_store.values()
        ]
    return {
        **snap,
        "ffmpeg_dir": FFMPEG_DIR or "NOT FOUND",
        "staging_mb": get_staging_usage_mb(),
        "port": RUNNER_PORT,
        "jobs": active_jobs,
        "gemini_usage": gemini_usage.get_snapshot(),
        "shutting_down": shutdown_requested.is_set(),
        "tunnel_status": tunnel_status,
    }


@app.post("/monitor/shutdown", dependencies=[Depends(verify_monitor_token)])
def monitor_shutdown():
    _begin_shutdown()
    return {"shutting_down": True, "message": "Accepted jobs are draining. The runner and its managed tunnel will stop when they finish."}


@app.post("/monitor/toggle-pause", dependencies=[Depends(verify_monitor_token)])
def monitor_toggle_pause():
    return {"paused": indicator.toggle_paused()}


@app.post("/monitor/clear-log", dependencies=[Depends(verify_monitor_token)])
def monitor_clear_log():
    indicator.clear_history()
    return {"cleared": True}


@app.post("/monitor/reset-gemini-usage", dependencies=[Depends(verify_monitor_token)])
def monitor_reset_gemini_usage():
    gemini_usage.reset()
    return {"reset": True}


@app.get("/monitor", response_class=HTMLResponse, dependencies=[Depends(verify_monitor_token)])
def monitor_dashboard():
    return HTMLResponse(
        f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Music Agent — Live Host Monitor</title>
<style>
  :root {{ --bg:#0b0f17; --card:#131a27; --card2:#1b2436; --border:#27334a; --text:#eef2ff; --muted:#94a3b8; --green:#22c55e; --amber:#f59e0b; --red:#ef4444; --accent:#6366f1; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; font-family:Inter,Segoe UI,sans-serif; background:var(--bg); color:var(--text); padding:20px; }}
  .wrap {{ max-width:1080px; margin:0 auto; }}
  .header {{ display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; padding:16px 20px; background:var(--card); border:1px solid var(--border); border-radius:12px; margin-bottom:16px; }}
  .pill {{ display:inline-flex; align-items:center; gap:8px; padding:6px 12px; border-radius:999px; font-weight:700; font-size:.85rem; background:var(--card2); border:1px solid var(--border); }}
  .dot {{ width:10px; height:10px; border-radius:50%; }}
  .dot.idle {{ background:var(--green); }}
  .dot.active {{ background:var(--amber); box-shadow:0 0 10px var(--amber); }}
  .dot.paused {{ background:var(--muted); }}
  .btn {{ padding:8px 14px; border-radius:9px; border:1px solid var(--border); background:var(--card2); color:var(--text); font-weight:600; cursor:pointer; }}
  .btn:hover {{ border-color:var(--accent); }}
  .btn.primary {{ background:var(--accent); border-color:var(--accent); }}
  .btn.danger {{ background:#7f1d1d; border-color:#991b1b; }}
  .btn:disabled {{ opacity:.55; cursor:not-allowed; }}
  .grid {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); gap:12px; margin-bottom:16px; }}
  .stat {{ background:var(--card); border:1px solid var(--border); border-radius:12px; padding:14px 16px; }}
  .stat-label {{ font-size:.78rem; color:var(--muted); text-transform:uppercase; letter-spacing:.05em; }}
  .stat-val {{ font-size:1.25rem; font-weight:700; margin-top:4px; word-break:break-word; }}
  .card {{ background:var(--card); border:1px solid var(--border); border-radius:12px; padding:18px; margin-bottom:16px; }}
  .card h2 {{ margin:0 0 12px; font-size:1.05rem; }}
  .kv-grid {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:10px; }}
  .kv {{ background:var(--card2); border:1px solid var(--border); border-radius:9px; padding:10px 12px; }}
  .kv small {{ display:block; color:var(--muted); font-size:.76rem; margin-bottom:3px; }}
  table {{ width:100%; border-collapse:collapse; font-size:.86rem; }}
  th, td {{ text-align:left; padding:9px 10px; border-bottom:1px solid var(--border); vertical-align:top; }}
  th {{ color:var(--muted); font-weight:600; font-size:.78rem; text-transform:uppercase; }}
  .tag {{ display:inline-block; padding:2px 8px; border-radius:999px; font-size:.75rem; font-weight:600; background:rgba(99,102,241,.2); color:#c7d2fe; }}
  .tag.warn {{ background:rgba(239,68,68,.2); color:#fecaca; }}
  .muted {{ color:var(--muted); }}
  .quota-grid {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:12px; }}
  .quota-box {{ background:var(--card2); border:1px solid var(--border); border-radius:10px; padding:12px 14px; }}
  .quota-head {{ display:flex; justify-content:space-between; align-items:baseline; gap:8px; font-size:.8rem; color:var(--muted); }}
  .quota-val {{ font-size:1.05rem; font-weight:700; color:var(--text); margin:4px 0 7px; }}
  .bar-bg {{ width:100%; height:7px; border-radius:999px; background:#0b0f17; border:1px solid var(--border); overflow:hidden; }}
  .bar-fill {{ height:100%; border-radius:999px; background:var(--green); transition:width .3s ease; }}
  .bar-fill.warn {{ background:var(--amber); }}
  .bar-fill.danger {{ background:var(--red); }}
  .card-head {{ display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:12px; }}
  .card-head h2 {{ margin:0; }}
  a {{ color:#a5b4fc; text-decoration:none; }}
  a:hover {{ text-decoration:underline; }}
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    <div>
      <div style="font-weight:700;font-size:1.15rem">Music Agent — Live Host PC Monitor</div>
      <div class="muted" style="font-size:.82rem">Auto-refreshing every 2s · Loopback Only (127.0.0.1)</div>
    </div>
    <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
      <span id="statusPill" class="pill"><span id="statusDot" class="dot idle"></span><span id="statusText">IDLE</span></span>
      <button id="pauseBtn" class="btn primary" onclick="togglePause()">Pause Remote Downloads</button>
      <button class="btn" onclick="clearLog()">Clear Activity Log</button>
      <button id="shutdownBtn" class="btn danger" onclick="shutdownRunner()">Shut Down Runner</button>
    </div>
  </div>

  <div class="grid">
    <div class="stat"><div class="stat-label">Runner Uptime</div><div id="uptime" class="stat-val">—</div></div>
    <div class="stat"><div class="stat-label">Queued Jobs</div><div id="qdepth" class="stat-val">0</div></div>
    <div class="stat"><div class="stat-label">Temp Staging Size</div><div id="staging" class="stat-val">0 MB</div></div>
    <div class="stat"><div class="stat-label">FFmpeg Status</div><div id="ffmpeg" class="stat-val" style="font-size:.85rem">—</div></div>
  </div>

  <div class="card">
    <div class="card-head">
      <div>
        <h2>Gemini API Token &amp; Quota Usage</h2>
        <div id="geminiMeta" class="muted" style="font-size:.8rem;margin-top:2px">Tracking actual tokens reported by Gemini · Daily counters reset midnight Pacific Time</div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <a class="btn" href="https://aistudio.google.com/rate-limit" target="_blank" rel="noreferrer" style="font-size:.82rem;padding:6px 11px">AI Studio Limits ↗</a>
        <button class="btn" onclick="resetGemini()" style="font-size:.82rem;padding:6px 11px">Reset Counters</button>
      </div>
    </div>
    <div id="geminiWarn" style="display:none;margin-bottom:12px"></div>
    <div id="geminiGrid" class="quota-grid"></div>
    <div id="geminiLastCall" class="muted" style="font-size:.82rem;margin-top:10px"></div>
  </div>

  <div class="card">
    <h2>Current Active Session</h2>
    <div id="activeBox" class="muted">No active remote search or download right now.</div>
  </div>

  <div class="card">
    <h2>Recent Activity &amp; Searches (IP, Location, Search Terms)</h2>
    <div style="overflow-x:auto">
      <table>
        <thead>
          <tr>
            <th>Time</th>
            <th>User</th>
            <th>Action</th>
            <th>Search Term / Album</th>
            <th>IP Address</th>
            <th>Location / ISP</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody id="logBody">
          <tr><td colspan="7" class="muted">Waiting for activity...</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</div>

<script>
const TOKEN = {MONITOR_TOKEN!r};
function esc(s) {{
  return String(s ?? "").replace(/[&<>"']/g, m => ({{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}})[m]);
}}
function fmtUptime(sec) {{
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h > 0 ? `${{h}}h ${{m}}m ${{s}}s` : m > 0 ? `${{m}}m ${{s}}s` : `${{s}}s`;
}}
async function togglePause() {{
  await fetch(`/monitor/toggle-pause?token=${{encodeURIComponent(TOKEN)}}`, {{ method: "POST" }});
  refresh();
}}
async function clearLog() {{
  await fetch(`/monitor/clear-log?token=${{encodeURIComponent(TOKEN)}}`, {{ method: "POST" }});
  refresh();
}}
async function resetGemini() {{
  await fetch(`/monitor/reset-gemini-usage?token=${{encodeURIComponent(TOKEN)}}`, {{ method: "POST" }});
  refresh();
}}
function fmtNum(n) {{
  return Number(n || 0).toLocaleString();
}}
function barClass(pct) {{
  return pct >= 85 ? "bar-fill danger" : pct >= 60 ? "bar-fill warn" : "bar-fill";
}}
async function shutdownRunner() {{
  if (!confirm("Shut down Music Agent? New requests will be blocked; accepted jobs will finish first, then the runner and its managed Cloudflare Tunnel will stop.")) return;
  const btn = document.getElementById("shutdownBtn");
  btn.disabled = true;
  btn.textContent = "Draining jobs...";
  try {{
    const response = await fetch("/monitor/shutdown?token=" + encodeURIComponent(TOKEN), {{ method: "POST" }});
    if (!response.ok) throw new Error("Shutdown request failed");
  }} catch (error) {{
    btn.disabled = false;
    btn.textContent = "Shut Down Runner";
    alert("Could not request shutdown. The runner is still running.");
  }}
}}
async function refresh() {{
  try {{
    const r = await fetch(`/monitor/state?token=${{encodeURIComponent(TOKEN)}}`);
    if (!r.ok) return;
    const d = await r.json();
    const isActive = Boolean(d.active_user);
    const state = isActive ? "active" : (d.paused ? "paused" : "idle");
    document.getElementById("statusDot").className = "dot " + state;
    document.getElementById("statusText").textContent = d.shutting_down ? "SHUTTING DOWN" : (isActive ? "ACTIVE" : (d.paused ? "PAUSED" : "ONLINE / IDLE"));
    if (d.shutting_down) {{ const b = document.getElementById("shutdownBtn"); b.disabled = true; b.textContent = "Draining jobs..."; document.getElementById("pauseBtn").disabled = true; }}
    document.getElementById("pauseBtn").textContent = d.paused ? "Resume Remote Downloads" : "Pause Remote Downloads";
    document.getElementById("uptime").textContent = fmtUptime(d.uptime_sec || 0);
    document.getElementById("qdepth").textContent = String(d.queue_depth || 0);
    document.getElementById("staging").textContent = `${{d.staging_mb ?? 0}} MB`;
    document.getElementById("ffmpeg").textContent = d.ffmpeg_dir || "NOT FOUND";

    const gu = d.gemini_usage || null;
    if (gu) {{
      const lim = gu.limits || {{ rpm: 15, tpm: 250000, rpd: 1000, tpd: 1000000 }};
      document.getElementById("geminiMeta").textContent =
        `Model: ${{gu.model || "gemini-3.5-flash-lite"}} · Pacific Day: ${{gu.day_pt || "—"}} · Customize limits in .env (GEMINI_LIMIT_RPM/TPM/RPD/TPD)`;
      const warnEl = document.getElementById("geminiWarn");
      if (gu.rate_limits_today > 0) {{
        warnEl.style.display = "block";
        warnEl.innerHTML = `<span class="tag warn">⚠️ ${{gu.rate_limits_today}} rate-limit (429) hit(s) today · Last: ${{esc(gu.last_rate_limit_ts || "")}}</span>`;
      }} else {{
        warnEl.style.display = "none";
      }}
      const items = [
        {{
          label: "Requests / Min (RPM)",
          used: gu.rpm_used || 0,
          limit: lim.rpm || 15,
          sub: "Rolling 60s window"
        }},
        {{
          label: "Input Tokens / Min (TPM)",
          used: gu.tpm_used || 0,
          limit: lim.tpm || 250000,
          sub: "Rolling 60s window"
        }},
        {{
          label: "Requests Today (RPD)",
          used: gu.requests_today || 0,
          limit: lim.rpd || 1000,
          sub: "Resets midnight PT"
        }},
        {{
          label: "Total Tokens Today",
          used: gu.total_tokens_today || 0,
          limit: lim.tpd || 1000000,
          sub: `In: ${{fmtNum(gu.prompt_tokens_today)}} · Out: ${{fmtNum(gu.output_tokens_today)}} · Thought: ${{fmtNum(gu.thought_tokens_today)}}`
        }},
      ];
      document.getElementById("geminiGrid").innerHTML = items.map(it => {{
        const pct = Math.min(100, Math.round((it.used / Math.max(1, it.limit)) * 100));
        return `
          <div class="quota-box">
            <div class="quota-head"><span>${{esc(it.label)}}</span><strong>${{pct}}%</strong></div>
            <div class="quota-val">${{fmtNum(it.used)}} <span class="muted" style="font-size:.82rem;font-weight:500">/ ${{fmtNum(it.limit)}}</span></div>
            <div class="bar-bg"><div class="${{barClass(pct)}}" style="width:${{pct}}%"></div></div>
            <div class="muted" style="font-size:.75rem;margin-top:6px">${{esc(it.sub)}}</div>
          </div>`;
      }}).join("");

      const lc = gu.last_call;
      document.getElementById("geminiLastCall").textContent = lc
        ? `Last Gemini call (${{lc.ts}}): ${{lc.task}} by ${{lc.user}} — ${{fmtNum(lc.prompt_tokens)}} in + ${{fmtNum(lc.output_tokens)}} out + ${{fmtNum(lc.thought_tokens)}} thought = ${{fmtNum(lc.total_tokens)}} tokens${{lc.rate_limited ? " [429 RATE LIMITED]" : ""}}`
        : "No Gemini API calls recorded yet today.";
    }}

    const activeBox = document.getElementById("activeBox");
    if (isActive) {{
      const tel = d.active_telemetry || {{}};
      activeBox.innerHTML = `
        <div class="kv-grid">
          <div class="kv"><small>User</small><strong>${{esc(d.active_user)}}</strong></div>
          <div class="kv"><small>Action</small><strong>${{esc(d.active_action || "Working")}}</strong></div>
          <div class="kv"><small>Search Term / Album</small><strong>${{esc(d.active_label || "—")}}</strong></div>
          <div class="kv"><small>Progress</small><strong>${{esc(d.progress_text || "In progress")}} (${{fmtUptime(d.active_duration_sec || 0)}})</strong></div>
          <div class="kv"><small>Client IP</small><strong>${{esc(tel.ip || "Unknown")}}</strong></div>
          <div class="kv"><small>Geographical Location</small><strong>${{esc(tel.location || "Unknown")}}${{tel.timezone ? " · " + esc(tel.timezone) : ""}}</strong></div>
          <div class="kv"><small>Network / ISP</small><strong>${{esc(tel.isp || "Unknown")}}${{tel.colo ? " (CF PoP: " + esc(tel.colo) + ")" : ""}}</strong></div>
          <div class="kv"><small>Device / Browser</small><span style="font-size:.78rem">${{esc(tel.user_agent || "Unknown")}}</span></div>
        </div>`;
    }} else {{
      activeBox.innerHTML = `<span class="muted">No active remote search or download right now.</span>`;
    }}

    const rows = d.recent_events || [];
    const tbody = document.getElementById("logBody");
    if (rows.length === 0) {{
      tbody.innerHTML = `<tr><td colspan="7" class="muted">No activity recorded yet since runner started.</td></tr>`;
    }} else {{
      tbody.innerHTML = rows.map(ev => `
        <tr>
          <td class="muted" style="white-space:nowrap">${{esc(ev.ts)}}</td>
          <td><strong>${{esc(ev.user_email)}}</strong></td>
          <td><span class="tag">${{esc(ev.action)}}</span></td>
          <td>${{esc(ev.query)}}</td>
          <td style="font-family:monospace">${{esc(ev.ip)}}</td>
          <td>${{esc(ev.location)}}${{ev.isp ? `<div class="muted" style="font-size:.76rem">${{esc(ev.isp)}}</div>` : ""}}</td>
          <td class="muted">${{esc(ev.details)}}</td>
        </tr>`).join("");
    }}
  }} catch (e) {{}}
}}
refresh();
setInterval(refresh, 2000);
</script>
</body>
</html>"""
    )


if __name__ == "__main__":
    print(f"🚀 Starting Music Agent Local Runner on http://127.0.0.1:{RUNNER_PORT}")
    uvicorn_server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=RUNNER_PORT, log_level="warning")
    )
    uvicorn_server.run()
