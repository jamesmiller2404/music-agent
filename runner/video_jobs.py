"""Validated single-video downloads for the Music Agent runner."""

from pathlib import Path
from urllib.parse import urlsplit
from typing import Any, Callable, Optional

import yt_dlp


_ALLOWED_HOSTS = {
    "youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be",
    "twitter.com", "www.twitter.com", "x.com", "www.x.com",
    "facebook.com", "www.facebook.com", "m.facebook.com", "fb.watch",
    "instagram.com", "www.instagram.com",
}
_VIDEO_HEIGHTS = {"best": None, "2160": 2160, "1440": 1440, "1080": 1080,
                  "720": 720, "480": 480, "360": 360}
_AUDIO_BITRATES = {"best": None, "320": 320, "256": 256, "192": 192, "128": 128}


class _SilentLogger:
    def debug(self, _msg: str) -> None:
        pass

    def info(self, _msg: str) -> None:
        pass

    def warning(self, _msg: str) -> None:
        pass

    def error(self, _msg: str) -> None:
        pass


def validate_video_url(value: str) -> str:
    """Accept HTTPS URLs only from explicitly supported public video platforms."""
    if not isinstance(value, str) or not value or len(value) > 2048:
        raise ValueError("Video URL must contain between 1 and 2048 characters.")
    try:
        parsed = urlsplit(value.strip())
        port = parsed.port
    except ValueError as exc:
        raise ValueError("Invalid video URL.") from exc

    host = (parsed.hostname or "").lower()
    netloc = parsed.netloc.lower()
    allowed_authority = netloc in (host, f"{host}:443") and host in _ALLOWED_HOSTS
    if (
        parsed.scheme.lower() != "https"
        or not allowed_authority
        or parsed.username is not None
        or parsed.password is not None
        or port not in (None, 443)
        or not parsed.path
    ):
        raise ValueError(
            "Use an HTTPS video URL from YouTube, X/Twitter, Facebook, or Instagram."
        )
    return value.strip()


def build_format_selector(
    video_quality: str = "best",
    audio_enabled: bool = True,
    audio_quality: str = "best",
) -> str:
    """Build a bounded yt-dlp selector, preferring MP4-compatible formats."""
    if video_quality not in _VIDEO_HEIGHTS:
        raise ValueError("Unsupported video quality.")
    if audio_quality not in _AUDIO_BITRATES:
        raise ValueError("Unsupported audio quality.")

    height = _VIDEO_HEIGHTS[video_quality]
    height_filter = f"[height<={height}]" if height else ""
    if not audio_enabled:
        return (
            f"bestvideo{height_filter}[ext=mp4]/"
            f"bestvideo{height_filter}"
        )

    bitrate = _AUDIO_BITRATES[audio_quality]
    audio_filter = f"[abr<={bitrate}]" if bitrate else ""
    return (
        f"bestvideo{height_filter}[ext=mp4]+bestaudio{audio_filter}[ext=m4a]/"
        f"best{height_filter}[ext=mp4]{audio_filter}/"
        f"bestvideo{height_filter}+bestaudio{audio_filter}/"
        f"best{height_filter}{audio_filter}"
    )


def download_video(
    url: str,
    output_dir: Path,
    *,
    video_quality: str = "best",
    audio_enabled: bool = True,
    audio_quality: str = "best",
    ffmpeg_location: Optional[str] = None,
    on_progress: Optional[Callable[[dict[str, Any]], None]] = None,
) -> Path:
    """Download one video and return its completed output file."""
    safe_url = validate_video_url(url)
    output_dir.mkdir(parents=True, exist_ok=True)

    def progress_hook(data: dict[str, Any]) -> None:
        if not on_progress:
            return
        status = data.get("status")
        if status == "downloading":
            downloaded = float(data.get("downloaded_bytes") or 0)
            total = float(data.get("total_bytes") or data.get("total_bytes_estimate") or 0)
            on_progress({
                "stage": "downloading",
                "percent": min(100.0, round(downloaded / total * 100, 1)) if total else None,
                "downloaded_mb": round(downloaded / (1024 * 1024), 2),
                "total_mb": round(total / (1024 * 1024), 2) if total else None,
                "speed_mbps": round(float(data["speed"]) / (1024 * 1024), 2)
                    if data.get("speed") else None,
                "eta_sec": data.get("eta"),
            })
        elif status == "finished":
            on_progress({
                "stage": "processing",
                "percent": 100.0,
                "speed_mbps": None,
                "eta_sec": None,
            })

    options: dict[str, Any] = {
        "format": build_format_selector(video_quality, audio_enabled, audio_quality),
        "outtmpl": str(output_dir / "%(title).150B [%(id)s].%(ext)s"),
        "noplaylist": True,
        "windowsfilenames": True,
        "trim_file_name": 180,
        "progress_hooks": [progress_hook],
        "quiet": True,
        "no_warnings": True,
        "logger": _SilentLogger(),
        "overwrites": False,
    }
    if audio_enabled:
        options["merge_output_format"] = "mp4"
    if ffmpeg_location:
        options["ffmpeg_location"] = ffmpeg_location

    with yt_dlp.YoutubeDL(options) as ydl:
        ydl.extract_info(safe_url, download=True)

    outputs = [
        path for path in output_dir.iterdir()
        if path.is_file()
        and path.suffix.lower() in {".mp4", ".mkv", ".webm", ".mov", ".avi"}
        and not path.name.endswith((".part", ".ytdl"))
    ]
    if not outputs:
        raise RuntimeError("yt-dlp completed without producing a video file.")
    return max(outputs, key=lambda path: path.stat().st_mtime)
