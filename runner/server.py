"""Local Windows Runner for Music Agent Web App (Option B — Cloudflare Tunnel / Workers VPC)."""

import glob
import hmac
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
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Optional

import uvicorn
import yt_dlp
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.responses import FileResponse, HTMLResponse
from pydantic import BaseModel

from indicator import ActivityIndicator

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

        candidates.append(
            {
                "id": vid,
                "title": entry.get("title") or "",
                "channel": entry.get("uploader") or entry.get("channel") or "Unknown",
                "views": entry.get("view_count"),
                "duration": dur,
                "url": url,
            }
        )
    return candidates, skipped_history


def download_cover_jpg(url: str, dest_path: Path) -> Optional[Path]:
    if not url:
        return None
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = resp.read()
            if len(data) < 1024:
                return None
            dest_path.write_bytes(data)
            return dest_path
    except Exception:
        return None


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


def _request_shutdown():
    stop_event.set()
    os._exit(0)


indicator = ActivityIndicator(monitor_url=MONITOR_URL, on_quit=_request_shutdown)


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

    job_dir = STAGING_DIR / job_id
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
    if job.get("artwork_url"):
        cover_path = download_cover_jpg(job["artwork_url"], job_dir / ".album_cover.jpg")

    completed_files: list[Path] = []
    downloaded_ids: set[str] = set()

    try:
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
            zip_name = f"{sanitize_filename(album_label)}.zip"
            zip_path = job_dir / zip_name
            with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_STORED) as zf:
                for mp3 in completed_files:
                    zf.write(mp3, arcname=mp3.name)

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
            shutil.rmtree(STAGING_DIR / jid, ignore_errors=True)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if not FFMPEG_DIR:
        print("❌ WARNING: FFmpeg/FFprobe not found! Set FFMPEG_LOCATION in .env or add ffmpeg/bin to PATH.")
    else:
        print(f"✅ FFmpeg detected at: {FFMPEG_DIR}")

    print(f"📊 Live Host Monitor URL: {MONITOR_URL}")
    indicator.start_tray()
    threading.Thread(target=_worker_loop, daemon=True).start()
    threading.Thread(target=_cleanup_loop, daemon=True).start()
    yield
    stop_event.set()
    indicator.stop_tray()


app = FastAPI(title="Music Agent Local Windows Runner", lifespan=lifespan)


def verify_secret(x_runner_secret: Optional[str] = Header(default=None)):
    if RUNNER_SECRET:
        if not x_runner_secret or not hmac.compare_digest(x_runner_secret, RUNNER_SECRET):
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


class YtSearchReq(BaseModel):
    query: str
    fetch_amount: int = 15
    history_ids: list[str] = []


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
    title: str
    artist: Optional[str] = None
    album: Optional[str] = None
    year: Optional[int] = None
    urls: list[str]
    video_ids: list[str] = []


class CreateJobReq(BaseModel):
    job_id: str
    user_email: str
    mode: str = "album"
    album_label: str
    artist: Optional[str] = None
    year: Optional[int] = None
    artwork_url: Optional[str] = None
    tracks: list[JobTrackReq]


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


@app.post("/yt-search", dependencies=[Depends(verify_secret)])
def yt_search(
    req: YtSearchReq,
    x_user_email: str = Header(default="remote-user"),
    telemetry: dict[str, str] = Depends(extract_telemetry_headers),
):
    if indicator.paused:
        raise HTTPException(status_code=503, detail="Host PC has paused remote requests.")
    indicator.record_event(x_user_email, "YouTube Track Search", req.query, telemetry=telemetry)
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
        cands, skipped = yt_search_flat(req.query, req.fetch_amount, set(req.history_ids))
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
            if not merged and t.album_fallback_query:
                cands, sk = yt_search_flat(t.album_fallback_query, 6, history_set)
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
    telemetry: dict[str, str] = Depends(extract_telemetry_headers),
):
    if indicator.paused:
        raise HTTPException(status_code=503, detail="Host PC has paused remote downloads. Try again later.")
    if not FFMPEG_DIR:
        raise HTTPException(status_code=503, detail="FFmpeg is not configured on the host PC.")

    job_record = {
        "job_id": req.job_id,
        "user_email": req.user_email,
        "mode": req.mode,
        "album_label": req.album_label,
        "artist": req.artist,
        "year": req.year,
        "artwork_url": req.artwork_url,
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
                "urls": t.urls,
                "video_ids": t.video_ids,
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
            for i, t in enumerate(req.tracks)
        ],
    }

    with jobs_lock:
        jobs_store[req.job_id] = job_record
    job_queue.put(req.job_id)
    indicator.set_queue_depth(job_queue.qsize())

    return {
        "job_id": req.job_id,
        "status": "queued",
        "queue_position": job_queue.qsize(),
        "total_tracks": len(req.tracks),
    }


@app.get("/jobs/{job_id}", dependencies=[Depends(verify_secret)])
def get_job(job_id: str, x_user_email: str = Header(default="remote-user")):
    with jobs_lock:
        job = jobs_store.get(job_id)
        if not job or job["user_email"] != x_user_email:
            raise HTTPException(status_code=404, detail="Job not found.")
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

        return {
            "job_id": job["job_id"],
            "album_label": job["album_label"],
            "status": job["status"],
            "stage": job.get("stage") or job["status"],
            "total_tracks": job["total_tracks"],
            "completed_tracks": job["completed_tracks"],
            "overall_percent": overall_pct,
            "total_downloaded_mb": round(total_dl_mb, 2),
            "zip_ready": bool(job.get("zip_path")),
            "zip_filename": job.get("zip_filename"),
            "zip_size_mb": job.get("zip_size_mb"),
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


@app.get("/jobs/{job_id}/download", dependencies=[Depends(verify_secret)])
def download_job_output(
    job_id: str,
    track: Optional[int] = Query(default=None),
    x_user_email: str = Header(default="remote-user"),
):
    with jobs_lock:
        job = jobs_store.get(job_id)
        if not job or job["user_email"] != x_user_email:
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
                "album_label": j["album_label"],
                "status": j["status"],
                "completed_tracks": j["completed_tracks"],
                "total_tracks": j["total_tracks"],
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
    }


@app.post("/monitor/toggle-pause", dependencies=[Depends(verify_monitor_token)])
def monitor_toggle_pause():
    return {"paused": indicator.toggle_paused()}


@app.post("/monitor/clear-log", dependencies=[Depends(verify_monitor_token)])
def monitor_clear_log():
    indicator.clear_history()
    return {"cleared": True}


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
  .muted {{ color:var(--muted); }}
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
    </div>
  </div>

  <div class="grid">
    <div class="stat"><div class="stat-label">Runner Uptime</div><div id="uptime" class="stat-val">—</div></div>
    <div class="stat"><div class="stat-label">Queued Jobs</div><div id="qdepth" class="stat-val">0</div></div>
    <div class="stat"><div class="stat-label">Temp Staging Size</div><div id="staging" class="stat-val">0 MB</div></div>
    <div class="stat"><div class="stat-label">FFmpeg Status</div><div id="ffmpeg" class="stat-val" style="font-size:.85rem">—</div></div>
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
async function refresh() {{
  try {{
    const r = await fetch(`/monitor/state?token=${{encodeURIComponent(TOKEN)}}`);
    if (!r.ok) return;
    const d = await r.json();
    const isActive = Boolean(d.active_user);
    const state = isActive ? "active" : (d.paused ? "paused" : "idle");
    document.getElementById("statusDot").className = "dot " + state;
    document.getElementById("statusText").textContent = isActive ? "ACTIVE" : (d.paused ? "PAUSED" : "ONLINE / IDLE");
    document.getElementById("pauseBtn").textContent = d.paused ? "Resume Remote Downloads" : "Pause Remote Downloads";
    document.getElementById("uptime").textContent = fmtUptime(d.uptime_sec || 0);
    document.getElementById("qdepth").textContent = String(d.queue_depth || 0);
    document.getElementById("staging").textContent = `${{d.staging_mb ?? 0}} MB`;
    document.getElementById("ffmpeg").textContent = d.ffmpeg_dir || "NOT FOUND";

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
    uvicorn.run(app, host="127.0.0.1", port=RUNNER_PORT, log_level="warning")
