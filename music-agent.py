import argparse
import glob
import os
import json
import shutil
import subprocess
import sys
import re
import datetime
import time
import urllib.request
import urllib.parse
import urllib.error
import yt_dlp
from google import genai
from google.genai import types
from dotenv import load_dotenv

MODEL_NAME = "gemini-3.5-flash-lite"
LONG_TRACK_THRESHOLD_SEC = 600  # 10 minutes
ALBUM_TRACK_BATCH_SIZE = 8

MB_BASE_URL = "https://musicbrainz.org/ws/2"
MB_USER_AGENT = "MusicAgentCLI/2.0 (https://github.com/local/music-agent)"
ITUNES_BASE_URL = "https://itunes.apple.com"
_LAST_MB_REQUEST_TIME = 0.0

EXCLUDED_MB_SECONDARY_TYPES = {
    "Live",
    "Compilation",
    "Remix",
    "DJ-mix",
    "Mixtape/Street",
    "Interview",
    "Audio drama",
    "Spokenword",
    "Audiobook",
    "Demo",
}

FULL_ALBUM_KEYWORDS_RE = re.compile(
    r"(?i)\b("
    r"full\s+album|full\s+soundtrack|complete\s+soundtrack|"
    r"full\s+ost|complete\s+ost|entire\s+album|entire\s+soundtrack|"
    r"full\s+score|complete\s+score|all\s+tracks|album\s+completo|"
    r"soundtrack\s+full|ost\s+full|\d+\s*hour(?:s)?\s+(?:of|mix|loop)"
    r")\b"
)

MEANINGFUL_EDITION_RE = re.compile(
    r"(?i)\b("
    r"\d+(?:st|nd|rd|th)\s+anniversary|anniversary|"
    r"collector'?s(?:\s+edition)?|special\s+edition|super\s+deluxe|deluxe|"
    r"expanded|complete(?:\s+score)?|archival|legacy|ultimate|bonus|"
    r"remaster(?:ed)?|re-?record(?:ed)?|taylor'?s\s+version|"
    r"director'?s\s+cut|unplugged|acoustic|orchestral|instrumental|mono|stereo\s+mix"
    r")\b"
)

BOOTLEG_TITLE_RE = re.compile(
    r"(?i)\b(disc\s*\d+|cd\s*\d+|bootleg|rehearsal|soundcheck|broadcast|fm\s+radio)\b"
)

NON_OFFICIAL_JUNK_TERMS = [
    (r"\bcover\b", "cover"),
    (r"\bparod(?:y|ies)\b", "parody"),
    (r"\bkaraoke\b", "karaoke"),
    (r"\binstrumental\b", "instrumental"),
    (r"\bpreset\b", "preset"),
    (r"\btutorial\b", "tutorial"),
    (r"\blesson\b", "lesson"),
    (r"\bhow\s+to\s+play\b", "how to play"),
    (r"\bbacking\s+track\b", "backing track"),
    (r"\breaction\b", "reaction"),
    (r"\btribute\b", "tribute"),
    (r"\bnightcore\b", "nightcore"),
    (r"\b8-?bit\b", "8-bit"),
    (r"\bchiptune\b", "chiptune"),
    (r"\bslowed\b", "slowed"),
    (r"\bsped\s+up\b", "sped up"),
    (r"\b5\.1\b", "5.1"),
    (r"\bsurround\b", "surround"),
    (r"\bisolated\b", "isolated"),
    (r"\bmultitrack\b", "multitrack"),
    (r"\bmashup\b", "mashup"),
    (r"\bremix\b", "remix"),
    (r"\bacoustic\b", "acoustic"),
    (r"\blive\s+(?:at|in|from|on)\b", "live"),
    (r"\bconcert\b", "concert"),
    (r"\bbootleg\b", "bootleg"),
    (r"\bdrum\s+cam\b", "drum"),
    (r"\bguitar\s+tone\b", "guitar tone"),
    (r"\bplaythrough\b", "playthrough"),
    (r"\bmade\s+famous\s+by\b", "made famous"),
    (r"\bin\s+the\s+style\s+of\b", "style of"),
    (r"\boriginally\s+performed\s+by\b", "originally performed"),
    (r"\ball[\s-]?star\s+jam\b", "jam"),
    (r"\bjam\s+session\b", "jam"),
    (r"\bschool\s+of\s+rock\b", "school"),
    (r"\bhigh\s+school\b", "high school"),
    (r"\bmiddle\s+school\b", "middle school"),
    (r"\btalent\s+show\b", "talent show"),
    (r"\brecital\b", "recital"),
    (r"\baudition\b", "audition"),
    (r"\brehearsal\b", "rehearsal"),
    (r"\bband\s+practice\b", "practice"),
    (r"\bopen\s+mic\b", "open mic"),
]

TRUSTED_LABEL_CHANNELS = {
    "watertower music",
    "sony soundtracks",
    "walt disney records",
    "disneymusicvevo",
    "back lot music",
    "milan records",
    "lakeshore records",
    "universal pictures",
    "universal music group",
    "rhino",
    "atlantic records",
    "columbia records",
    "epic records",
    "warner records",
    "decca records",
    "deutsche grammophon",
    "netflix music",
    "sony classical",
}


class _SilentYdlLogger:
    """Suppresses noisy yt-dlp Python deprecation/debug spam during metadata scraping."""

    def debug(self, msg):
        pass

    def info(self, msg):
        pass

    def warning(self, msg):
        pass

    def error(self, msg):
        pass


def format_views(views):
    """Formats a view count concisely (e.g. 12.4M, 840K, 512)."""
    if views is None:
        return "? views"
    try:
        v = int(views)
    except (ValueError, TypeError):
        return "? views"
    if v >= 1_000_000:
        return f"{v / 1_000_000:.1f}M views"
    if v >= 1_000:
        return f"{v / 1_000:.1f}K views"
    return f"{v} views"


def is_non_official_junk(title, channel, official_track_title="", album_title=""):
    """Rejects obvious fan covers, parodies, guitar presets, 5.1 mixes, and tutorials unless part of the official title."""
    combined_yt = f"{title or ''} {channel or ''}".lower()
    official_context = f"{official_track_title or ''} {album_title or ''}".lower()

    for pattern, allow_word in NON_OFFICIAL_JUNK_TERMS:
        if re.search(pattern, combined_yt) and allow_word not in official_context:
            return True
    return False


def _tokenize_title_words(text):
    """Normalizes a song title into comparable lowercase words (& -> and, drops punctuation)."""
    s = (text or "").lower().replace("&", " and ")
    s = re.sub(r"['’]", "", s)
    s = re.sub(r"[^a-z0-9]+", " ", s).strip()
    return s.split()


def title_matches_track(yt_title, official_track_title):
    """Ensures a YouTube video title actually corresponds to the requested track (prevents wrong-song matches)."""
    # Strip trailing parenthetical qualifiers like "(Live)" or "(2006 Remaster)" from official title for core match
    core_official = re.sub(r"\s*[\(\[][^\)\]]*[\)\]]\s*", " ", official_track_title or "").strip()
    track_words = _tokenize_title_words(core_official or official_track_title)
    if not track_words:
        return True

    yt_words = set(_tokenize_title_words(yt_title))
    if not yt_words:
        return False

    stop_words = {"the", "a", "an", "of", "in", "on", "to", "and", "at", "by", "for"}
    sig_words = [w for w in track_words if w not in stop_words and len(w) >= 2]
    check_words = sig_words if sig_words else track_words

    matched = sum(1 for w in check_words if w in yt_words)
    ratio = matched / len(check_words)
    if len(check_words) <= 2:
        return matched == len(check_words)
    return ratio >= 0.6


def find_ffmpeg_location(custom_path=None):
    """Locates a directory containing both ffmpeg and ffprobe (PATH, env var, CLI flag, or common Windows paths)."""
    exe_ext = ".exe" if os.name == "nt" else ""

    def _dir_has_both(dir_path):
        if not dir_path or not os.path.isdir(dir_path):
            return False
        return (
            os.path.isfile(os.path.join(dir_path, f"ffmpeg{exe_ext}"))
            and os.path.isfile(os.path.join(dir_path, f"ffprobe{exe_ext}"))
        )

    # 1. Explicit CLI flag or environment variable
    for candidate in (custom_path, os.environ.get("FFMPEG_LOCATION")):
        if not candidate:
            continue
        candidate = os.path.expanduser(candidate.strip().strip('"'))
        if os.path.isfile(candidate):
            candidate = os.path.dirname(candidate)
        if _dir_has_both(candidate):
            return candidate

    # 2. System PATH
    ffmpeg_path = shutil.which("ffmpeg")
    ffprobe_path = shutil.which("ffprobe")
    if ffmpeg_path and ffprobe_path:
        return os.path.dirname(ffmpeg_path)

    # 3. Common Windows installation locations (local folder, WinGet, Scoop, Chocolatey, C:\ffmpeg)
    candidate_dirs = [
        os.getcwd(),
        os.path.join(os.getcwd(), "bin"),
        os.path.join(os.getcwd(), "ffmpeg", "bin"),
        r"C:\ffmpeg\bin",
        r"C:\Program Files\ffmpeg\bin",
        r"C:\Program Files (x86)\ffmpeg\bin",
        r"C:\ProgramData\chocolatey\bin",
    ]
    local_app = os.environ.get("LOCALAPPDATA")
    if local_app:
        candidate_dirs.append(os.path.join(local_app, "Microsoft", "WinGet", "Links"))
        winget_pkgs = os.path.join(local_app, "Microsoft", "WinGet", "Packages")
        if os.path.isdir(winget_pkgs):
            for match in glob.glob(os.path.join(winget_pkgs, "*FFmpeg*", "**", f"ffmpeg{exe_ext}"), recursive=True):
                candidate_dirs.append(os.path.dirname(match))
    user_prof = os.environ.get("USERPROFILE")
    if user_prof:
        candidate_dirs.append(os.path.join(user_prof, "scoop", "shims"))
        candidate_dirs.append(os.path.join(user_prof, "scoop", "apps", "ffmpeg", "current", "bin"))

    for d in candidate_dirs:
        if _dir_has_both(d):
            return d

    return None


def download_binary_file(url, dest_path, timeout=15):
    """Downloads a binary file (e.g., cover art JPG) to dest_path; returns True on valid image download."""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": MB_USER_AGENT})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            content_type = (resp.headers.get("Content-Type") or "").lower()
            data = resp.read()
            if len(data) < 1024:
                return False
            if content_type and not ("image" in content_type or "octet-stream" in content_type):
                return False
            with open(dest_path, "wb") as f:
                f.write(data)
            return True
    except Exception:
        return False


def fetch_album_cover_art(album_data, dest_jpg_path):
    """Fetches ONE official album cover image (JPG) from iTunes or Cover Art Archive for uniform MP3 embedding."""
    urls_to_try = []

    if album_data.get("artwork_url"):
        urls_to_try.append(album_data["artwork_url"])
    if album_data.get("release_id"):
        urls_to_try.append(f"https://coverartarchive.org/release/{album_data['release_id']}/front-500")
    if album_data.get("release_group_id"):
        urls_to_try.append(f"https://coverartarchive.org/release-group/{album_data['release_group_id']}/front-500")

    for url in urls_to_try:
        if download_binary_file(url, dest_jpg_path):
            return dest_jpg_path

    # Fallback: quick iTunes artwork lookup by artist + album
    artist = album_data.get("artist") or ""
    album = album_data.get("album") or ""
    if artist or album:
        params = urllib.parse.urlencode({"term": f"{artist} {album}".strip(), "entity": "album", "limit": 3, "country": "US"})
        data = http_get_json(f"{ITUNES_BASE_URL}/search?{params}", is_musicbrainz=False)
        for item in (data or {}).get("results", []) or []:
            art = item.get("artworkUrl100")
            if art:
                hi_res = re.sub(r"\d+x\d+bb\.", "600x600bb.", art)
                if download_binary_file(hi_res, dest_jpg_path):
                    return dest_jpg_path

    return None


def embed_cover_art_into_mp3(mp3_path, cover_jpg_path, ffmpeg_dir):
    """Losslessly embeds an official album cover JPG into an MP3 file's ID3v2 APIC frame."""
    if not (mp3_path and os.path.isfile(mp3_path) and cover_jpg_path and os.path.isfile(cover_jpg_path)):
        return False
    exe_ext = ".exe" if os.name == "nt" else ""
    ffmpeg_exe = os.path.join(ffmpeg_dir, f"ffmpeg{exe_ext}") if ffmpeg_dir else "ffmpeg"
    tmp_path = f"{mp3_path}.cover_tmp.mp3"
    cmd = [
        ffmpeg_exe,
        "-y",
        "-i", mp3_path,
        "-i", cover_jpg_path,
        "-map", "0:a",
        "-map", "1:v",
        "-map_metadata", "0",
        "-c", "copy",
        "-id3v2_version", "3",
        "-metadata:s:v", "title=Album cover",
        "-metadata:s:v", "comment=Cover (front)",
        tmp_path,
    ]
    try:
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        os.replace(tmp_path, mp3_path)
        return True
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        return False


def get_channel_authenticity_tier(channel, artist_names):
    """Classifies a YouTube channel: 0 = Official Topic/Artist/VEVO/Label, 1 = other."""
    ch = (channel or "").strip()
    ch_low = ch.lower()
    if not ch_low:
        return 2

    if ch_low.endswith(" - topic") or ch_low.endswith("vevo"):
        return 0
    if ch_low in TRUSTED_LABEL_CHANNELS:
        return 0

    norm_ch = re.sub(r"[^a-z0-9]+", "", ch_low)
    for artist in artist_names:
        norm_art = re.sub(r"[^a-z0-9]+", "", (artist or "").lower())
        if norm_art and len(norm_art) >= 3:
            if norm_ch == norm_art or norm_ch == f"{norm_art}official" or norm_ch == f"{norm_art}music":
                return 0
    return 1


def extract_gemini_text(response):
    """Safely reads only non-thought text parts from Gemini responses without triggering thought_signature warnings."""
    try:
        candidates = getattr(response, "candidates", None) or []
        if candidates:
            content = getattr(candidates[0], "content", None)
            parts = getattr(content, "parts", None) or []
            text_chunks = [
                p.text for p in parts
                if getattr(p, "text", None) and not getattr(p, "thought", False)
            ]
            if text_chunks:
                return "".join(text_chunks).strip()
    except Exception:
        pass
    return (getattr(response, "text", None) or "").strip()


# =============================================================================
# General Formatting & Utility Helpers
# =============================================================================

def sanitize_filename(name):
    """Removes characters invalid in Windows/POSIX file and folder names."""
    cleaned = re.sub(r'[\\/*?:"<>|]', "", str(name or "")).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    return cleaned or "Untitled"


def format_duration(seconds):
    """Formats a duration in seconds as M:SS or H:MM:SS."""
    if seconds is None:
        return "??:??"
    try:
        total = int(round(float(seconds)))
    except (ValueError, TypeError):
        return "??:??"
    if total < 0:
        return "??:??"
    hours, rem = divmod(total, 3600)
    mins, secs = divmod(rem, 60)
    if hours > 0:
        return f"{hours}:{mins:02d}:{secs:02d}"
    return f"{mins}:{secs:02d}"


def normalize_title_key(title):
    """Creates a normalized comparison key to catch obvious duplicate titles across channels."""
    if not title:
        return ""
    cleaned = re.sub(
        r"(?i)[\[\(].*?(official|lyric|video|audio|music|visualizer|remaster|hd|hq|4k|topic).*?[\]\)]",
        "",
        title,
    )
    cleaned = re.sub(r"[^a-z0-9]+", " ", cleaned.lower()).strip()
    return cleaned


def extract_year(date_str):
    """Extracts a 4-digit year integer from an ISO/partial date string, or None."""
    if not date_str:
        return None
    m = re.match(r"^(\d{4})", str(date_str).strip())
    return int(m.group(1)) if m else None


def is_likely_full_album_video(title, duration, expected_track_duration=None):
    """Detects whether a YouTube result is likely a full-album/soundtrack compilation rather than a single track."""
    title_str = title or ""
    if FULL_ALBUM_KEYWORDS_RE.search(title_str):
        return True

    if duration is not None:
        try:
            dur = int(round(float(duration)))
        except (ValueError, TypeError):
            dur = None

        if dur is not None:
            if expected_track_duration and expected_track_duration > 0:
                if dur > max(1200, int(expected_track_duration * 2.5)):
                    return True
            else:
                if dur >= 1500:
                    return True

    return False


def parse_track_selection(selection_str, max_track):
    """Parses user track selection like '1-5, 8, 12-14' into a sorted set of 1-based track indices."""
    selected = set()
    for part in selection_str.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            bounds = part.split("-", 1)
            try:
                start = int(bounds[0].strip())
                end = int(bounds[1].strip())
            except ValueError:
                return None
            if start > end:
                start, end = end, start
            for n in range(max(1, start), min(max_track, end) + 1):
                selected.add(n)
        else:
            try:
                n = int(part)
            except ValueError:
                return None
            if 1 <= n <= max_track:
                selected.add(n)
    return selected if selected else None


def load_download_history(archive_path):
    """Reads the yt-dlp archive file into a Python set for fast checking."""
    if not os.path.exists(archive_path):
        return set()
    with open(archive_path, "r", encoding="utf-8", errors="ignore") as f:
        return {line.strip().split()[-1] for line in f if line.strip()}


# =============================================================================
# Authoritative Music Metadata APIs (MusicBrainz + iTunes — Free, No API Keys)
# =============================================================================

def escape_mb_lucene(text):
    """Escapes Lucene special characters for MusicBrainz search queries."""
    if not text:
        return ""
    escaped = re.sub(r'([+\-&|!(){}\[\]^"~*?:\\/])', r"\\\1", str(text).strip())
    return escaped


def format_mb_artist_credit(artist_credit):
    """Formats MusicBrainz artist-credit list into a clean artist string."""
    if not isinstance(artist_credit, list):
        return ""
    parts = []
    for item in artist_credit:
        if isinstance(item, dict):
            name = item.get("name") or (item.get("artist") or {}).get("name") or ""
            joinphrase = item.get("joinphrase") or ""
            parts.append(f"{name}{joinphrase}")
        elif isinstance(item, str):
            parts.append(item)
    return "".join(parts).strip()


def http_get_json(url, headers=None, timeout=15, retries=3, is_musicbrainz=False):
    """Performs an HTTP GET returning parsed JSON with polite MusicBrainz rate limiting and retries."""
    global _LAST_MB_REQUEST_TIME

    req_headers = {"Accept": "application/json", "User-Agent": MB_USER_AGENT}
    if headers:
        req_headers.update(headers)

    for attempt in range(retries):
        if is_musicbrainz:
            elapsed = time.time() - _LAST_MB_REQUEST_TIME
            if elapsed < 1.05:
                time.sleep(1.05 - elapsed)
            _LAST_MB_REQUEST_TIME = time.time()

        try:
            req = urllib.request.Request(url, headers=req_headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                body = resp.read().decode("utf-8", errors="replace")
                return json.loads(body)
        except urllib.error.HTTPError as e:
            if e.code in (429, 503) and attempt < retries - 1:
                time.sleep(1.5 * (attempt + 1))
                continue
            return None
        except Exception:
            if attempt < retries - 1:
                time.sleep(1.0)
                continue
            return None
    return None


def mb_search_release_groups(album_query, artist_query=None, limit=8):
    """Searches MusicBrainz release-groups (albums/soundtracks)."""
    terms = []
    if album_query:
        terms.append(f"releasegroup:({escape_mb_lucene(album_query)})")
    if artist_query:
        terms.append(f"artist:({escape_mb_lucene(artist_query)})")
    if not terms:
        return []

    query = " AND ".join(terms)
    params = urllib.parse.urlencode({"query": query, "limit": limit, "fmt": "json"})
    data = http_get_json(f"{MB_BASE_URL}/release-group?{params}", is_musicbrainz=True)
    rgs = (data or {}).get("release-groups", []) or []

    # Broaden search without artist constraint if strict query returned very few matches
    if len(rgs) < 2 and album_query and artist_query:
        broad_params = urllib.parse.urlencode(
            {"query": f"releasegroup:({escape_mb_lucene(album_query)})", "limit": limit, "fmt": "json"}
        )
        broad_data = http_get_json(f"{MB_BASE_URL}/release-group?{broad_params}", is_musicbrainz=True)
        seen = {rg.get("id") for rg in rgs}
        for rg in (broad_data or {}).get("release-groups", []) or []:
            if rg.get("id") and rg.get("id") not in seen:
                rgs.append(rg)
                seen.add(rg["id"])

    # Prefer Albums & Soundtracks over Singles/Bootlegs
    album_rgs = [
        rg for rg in rgs
        if (rg.get("primary-type") or "").lower() in ("album", "ep", "")
        and not any(st in ("Live", "DJ-mix", "Interview", "Audio drama") for st in (rg.get("secondary-types") or []))
    ]
    return album_rgs if album_rgs else rgs


def mb_fetch_distinct_editions_for_rg(rg_id, rg_title="", rg_artist="", rg_year=None):
    """Fetches official releases (editions/reissues) for a MusicBrainz release-group with pagination and regional dedup."""
    releases = []
    for offset in (0, 100, 200):
        params = urllib.parse.urlencode(
            {
                "release-group": rg_id,
                "status": "official",
                "inc": "media artist-credits",
                "limit": 100,
                "offset": offset,
                "fmt": "json",
            }
        )
        data = http_get_json(f"{MB_BASE_URL}/release?{params}", is_musicbrainz=True)
        batch = (data or {}).get("releases", []) or []
        releases.extend(batch)
        total_count = int((data or {}).get("release-count") or 0)
        if len(releases) >= total_count or len(batch) < 100:
            break

    # Fallback without status=official if official filter yielded nothing
    if not releases:
        params_any = urllib.parse.urlencode(
            {"release-group": rg_id, "inc": "media artist-credits", "limit": 100, "fmt": "json"}
        )
        data = http_get_json(f"{MB_BASE_URL}/release?{params_any}", is_musicbrainz=True)
        releases = (data or {}).get("releases", []) or []

    # Collapse regional pressings (e.g., US/UK/DE copies of the exact same track count & edition)
    groups = {}
    for rel in releases:
        rel_id = rel.get("id")
        if not rel_id:
            continue
        media = rel.get("media") or []
        track_count = sum(int(m.get("track-count") or 0) for m in media)
        if track_count == 0:
            continue

        disambig = (rel.get("disambiguation") or "").strip()
        rel_title = (rel.get("title") or rg_title or "").strip()
        rel_year = extract_year(rel.get("date")) or rg_year
        country = (rel.get("country") or "").upper()
        formats = sorted({m.get("format") for m in media if m.get("format")})
        format_str = " / ".join(formats) if formats else "Release"
        disc_count = len(media)

        # Group key collapses physical/collector pressings (CD vs Vinyl vs Japan vs Picture Disc vs DSD)
        # that have the EXACT same track count, unless they carry a genuine musical edition marker.
        norm_title = re.sub(r"[^a-z0-9]+", " ", rel_title.lower()).strip()
        edition_matches = MEANINGFUL_EDITION_RE.findall(f"{rel_title} {disambig}")
        edition_bucket = " ".join(sorted({m.lower() for m in edition_matches}))
        group_key = (norm_title, track_count, disc_count, edition_bucket)

        # Score representative release within the same edition group
        score = 0
        if rel.get("date"):
            score += 4
        if country in ("US", "XW"):
            score += 3
        elif country in ("GB", "CA", "XE"):
            score += 2
        if any(f in ("CD", "Digital Media") for f in formats):
            score += 2
        if edition_bucket:
            score += 2

        artist_name = format_mb_artist_credit(rel.get("artist-credit")) or rg_artist or "Unknown Artist"
        if edition_bucket:
            clean_ed_label = disambig if MEANINGFUL_EDITION_RE.search(disambig) else edition_bucket.title()
        else:
            clean_ed_label = f"Standard Edition ({track_count} tracks)"

        entry = {
            "option_id": f"mb:{rel_id}",
            "source": "MusicBrainz",
            "release_id": rel_id,
            "release_group_id": rg_id,
            "artist": artist_name,
            "album": rel_title,
            "edition": clean_ed_label,
            "year": rel_year,
            "track_count": track_count,
            "disc_count": disc_count,
            "format": format_str,
            "country": country,
            "_score": score,
        }

        existing = groups.get(group_key)
        if not existing:
            entry["_min_year"] = rel_year or 9999
            groups[group_key] = entry
        else:
            min_yr = min(existing.get("_min_year", 9999), rel_year or 9999)
            existing_year = existing.get("year") or 9999
            curr_year = rel_year or 9999
            if (score > existing["_score"]) or (score == existing["_score"] and curr_year < existing_year):
                entry["_min_year"] = min_yr
                groups[group_key] = entry
            else:
                existing["_min_year"] = min_yr

    editions = list(groups.values())
    for e in editions:
        # For the standard/original edition, display the earliest release year (e.g. 1976 rather than a 1983 CD repress)
        min_yr = e.pop("_min_year", 9999)
        if e.get("edition", "").startswith("Standard Edition"):
            if rg_year:
                e["year"] = rg_year
            elif min_yr < 9999:
                e["year"] = min_yr
        e.pop("_score", None)
    editions.sort(key=lambda e: (e.get("year") or 9999, -(e.get("track_count") or 0)))
    return editions


def mb_fetch_release_tracklist(release_id):
    """Fetches the exact, authoritative tracklist and millisecond durations for a MusicBrainz release MBID."""
    params = urllib.parse.urlencode({"inc": "recordings artist-credits", "fmt": "json"})
    data = http_get_json(f"{MB_BASE_URL}/release/{release_id}?{params}", is_musicbrainz=True)
    if not isinstance(data, dict) or not data.get("media"):
        return None

    album_title = data.get("title") or "Unknown Album"
    artist_name = format_mb_artist_credit(data.get("artist-credit")) or "Unknown Artist"
    year = extract_year(data.get("date"))
    disambig = (data.get("disambiguation") or "").strip()

    tracks = []
    seq_num = 1
    media_list = data.get("media") or []
    multi_disc = len(media_list) > 1

    for disc_idx, medium in enumerate(media_list, 1):
        for tr in medium.get("tracks") or []:
            recording = tr.get("recording") or {}
            title = (tr.get("title") or recording.get("title") or "").strip()
            if not title:
                continue
            length_ms = tr.get("length") or recording.get("length")
            duration_sec = int(round(length_ms / 1000.0)) if length_ms else None
            track_artist = format_mb_artist_credit(tr.get("artist-credit")) or artist_name
            tracks.append(
                {
                    "track": seq_num,
                    "disc": disc_idx if multi_disc else 1,
                    "title": title,
                    "artist": track_artist,
                    "duration_sec": duration_sec,
                }
            )
            seq_num += 1

    if not tracks:
        return None

    return {
        "source": "MusicBrainz",
        "release_id": release_id,
        "album": album_title,
        "edition": disambig or (f"{year} Release" if year else "Official Release"),
        "year": year,
        "artist": artist_name,
        "tracks": tracks,
    }


def itunes_search_albums(query, limit=10):
    """Searches iTunes for official albums/soundtracks (free, fast, no API key)."""
    if not query:
        return []
    params = urllib.parse.urlencode({"term": query, "entity": "album", "limit": limit, "country": "US"})
    data = http_get_json(f"{ITUNES_BASE_URL}/search?{params}", is_musicbrainz=False)
    results = []
    seen_ids = set()
    for item in (data or {}).get("results", []) or []:
        cid = item.get("collectionId")
        if not cid or cid in seen_ids:
            continue
        seen_ids.add(cid)
        track_count = item.get("trackCount") or 0
        if track_count < 2:
            continue
        results.append(
            {
                "option_id": f"itunes:{cid}",
                "source": "iTunes",
                "collection_id": cid,
                "artist": item.get("artistName") or "Unknown Artist",
                "album": item.get("collectionName") or "Unknown Album",
                "edition": "Digital Release",
                "year": extract_year(item.get("releaseDate")),
                "track_count": int(track_count),
                "disc_count": 1,
                "format": "Digital",
                "country": "US",
            }
        )
    return results


def itunes_fetch_album_tracklist(collection_id):
    """Fetches the exact official tracklist and millisecond durations for an iTunes collectionId."""
    params = urllib.parse.urlencode({"id": collection_id, "entity": "song", "country": "US"})
    data = http_get_json(f"{ITUNES_BASE_URL}/lookup?{params}", is_musicbrainz=False)
    raw_results = (data or {}).get("results", []) or []
    if not raw_results:
        return None

    collection_info = next((r for r in raw_results if r.get("wrapperType") == "collection"), {})
    song_rows = [
        r for r in raw_results
        if r.get("wrapperType") == "track" and (r.get("kind") in ("song", None))
    ]
    if not song_rows:
        return None

    song_rows.sort(key=lambda r: (int(r.get("discNumber") or 1), int(r.get("trackNumber") or 0)))

    album_title = collection_info.get("collectionName") or song_rows[0].get("collectionName") or "Unknown Album"
    artist_name = collection_info.get("artistName") or song_rows[0].get("artistName") or "Unknown Artist"
    year = extract_year(collection_info.get("releaseDate") or song_rows[0].get("releaseDate"))

    tracks = []
    for seq_num, row in enumerate(song_rows, 1):
        title = (row.get("trackName") or "").strip()
        if not title:
            continue
        ms = row.get("trackTimeMillis")
        duration_sec = int(round(ms / 1000.0)) if ms else None
        tracks.append(
            {
                "track": seq_num,
                "disc": int(row.get("discNumber") or 1),
                "title": title,
                "artist": row.get("artistName") or artist_name,
                "duration_sec": duration_sec,
            }
        )

    if not tracks:
        return None

    raw_art = collection_info.get("artworkUrl100") or song_rows[0].get("artworkUrl100")
    artwork_url = re.sub(r"\d+x\d+bb\.", "600x600bb.", raw_art) if raw_art else None

    return {
        "source": "iTunes",
        "collection_id": collection_id,
        "artwork_url": artwork_url,
        "album": album_title,
        "edition": f"{year} Digital Release" if year else "Digital Release",
        "year": year,
        "artist": artist_name,
        "tracks": tracks,
    }


def mb_fetch_artist_discography(artist_query):
    """Looks up an artist on MusicBrainz and returns their verified official studio albums & soundtracks."""
    params = urllib.parse.urlencode(
        {"query": f'artist:"{escape_mb_lucene(artist_query)}"', "limit": 5, "fmt": "json"}
    )
    data = http_get_json(f"{MB_BASE_URL}/artist?{params}", is_musicbrainz=True)
    artists = (data or {}).get("artists", []) or []

    if not artists:
        params_broad = urllib.parse.urlencode({"query": escape_mb_lucene(artist_query), "limit": 5, "fmt": "json"})
        data = http_get_json(f"{MB_BASE_URL}/artist?{params_broad}", is_musicbrainz=True)
        artists = (data or {}).get("artists", []) or []

    if not artists:
        return None

    top_artist = artists[0]
    artist_id = top_artist.get("id")
    artist_name = top_artist.get("name") or artist_query

    # Fetch BOTH Soundtracks and Studio Albums separately with pagination (MusicBrainz sorts plain
    # Albums before Soundtracks and prolific composers like John Williams have 300+ release-groups).
    all_rgs = []
    seen_rg_ids = set()
    for rg_type in ("soundtrack", "album"):
        for offset in (0, 100, 200):
            rg_params = urllib.parse.urlencode(
                {
                    "artist": artist_id,
                    "type": rg_type,
                    "limit": 100,
                    "offset": offset,
                    "fmt": "json",
                }
            )
            rg_data = http_get_json(f"{MB_BASE_URL}/release-group?{rg_params}", is_musicbrainz=True)
            batch = (rg_data or {}).get("release-groups", []) or []
            for rg in batch:
                rg_id = rg.get("id")
                if rg_id and rg_id not in seen_rg_ids:
                    seen_rg_ids.add(rg_id)
                    all_rgs.append(rg)
            total_count = int((rg_data or {}).get("release-group-count") or 0)
            if (offset + len(batch)) >= total_count or len(batch) < 100:
                break

    albums = []
    seen_titles = set()
    for rg in all_rgs:
        sec_types = set(rg.get("secondary-types") or [])
        if sec_types & EXCLUDED_MB_SECONDARY_TYPES:
            continue
        title = (rg.get("title") or "").strip()
        if not title or BOOTLEG_TITLE_RE.search(title):
            continue
        norm = normalize_title_key(title)
        if norm in seen_titles:
            continue
        seen_titles.add(norm)
        year = extract_year(rg.get("first-release-date"))
        albums.append(
            {
                "title": title,
                "year": year,
                "release_group_id": rg.get("id"),
                "is_soundtrack": "Soundtrack" in sec_types,
            }
        )

    # Undated release-groups are almost always untagged live bootlegs when the artist has dated albums
    dated_albums = [a for a in albums if a.get("year") is not None]
    if dated_albums:
        albums = dated_albums

    albums.sort(key=lambda a: (a.get("year") or 9999, a.get("title", "").lower()))
    return {
        "source": "MusicBrainz",
        "artist_id": artist_id,
        "artist_name": artist_name,
        "albums": albums,
    }


def itunes_fetch_artist_discography(artist_query):
    """Fallback discography lookup via iTunes Search + Lookup APIs."""
    params = urllib.parse.urlencode({"term": artist_query, "entity": "musicArtist", "limit": 5, "country": "US"})
    data = http_get_json(f"{ITUNES_BASE_URL}/search?{params}", is_musicbrainz=False)
    artists = (data or {}).get("results", []) or []
    if not artists:
        return None

    top_artist = artists[0]
    artist_id = top_artist.get("artistId")
    artist_name = top_artist.get("artistName") or artist_query

    lookup_params = urllib.parse.urlencode({"id": artist_id, "entity": "album", "limit": 100, "country": "US"})
    lookup_data = http_get_json(f"{ITUNES_BASE_URL}/lookup?{lookup_params}", is_musicbrainz=False)
    rows = [r for r in ((lookup_data or {}).get("results", []) or []) if r.get("wrapperType") == "collection"]

    albums = []
    seen_titles = set()
    for r in rows:
        title = (r.get("collectionName") or "").strip()
        if not title or (r.get("trackCount") or 0) < 3:
            continue
        norm = normalize_title_key(title)
        if norm in seen_titles:
            continue
        seen_titles.add(norm)
        albums.append(
            {
                "title": title,
                "year": extract_year(r.get("releaseDate")),
                "collection_id": r.get("collectionId"),
                "is_soundtrack": "soundtrack" in (r.get("primaryGenreName") or "").lower(),
            }
        )

    albums.sort(key=lambda a: (a.get("year") or 9999, a.get("title", "").lower()))
    return {
        "source": "iTunes",
        "artist_name": artist_name,
        "albums": albums,
    }


def fetch_db_editions_for_query(album_search, artist_search=None, release_group_id=None, alternate_queries=None):
    """Gathers real, authoritative edition options from MusicBrainz and iTunes."""
    db_editions = []
    seen_option_ids = set()

    # 1. MusicBrainz lookup (even with a preselected release_group_id, also check sister release-groups
    #    because Collector's / 40th / 45th Anniversary editions are sometimes separate release-groups!)
    print(f"📚 Searching MusicBrainz & iTunes for editions of '{album_search}'...")
    rgs_to_inspect = []
    seen_rg_ids = set()

    if release_group_id:
        rgs_to_inspect.append(
            {"id": release_group_id, "title": album_search, "artist": artist_search or "", "year": None}
        )
        seen_rg_ids.add(release_group_id)

    searched_rgs = mb_search_release_groups(album_search, artist_query=artist_search, limit=8)
    if alternate_queries and len(searched_rgs) < 3:
        seen_search_ids = {rg.get("id") for rg in searched_rgs}
        for alt in alternate_queries[:2]:
            for rg in mb_search_release_groups(alt, artist_query=artist_search, limit=5):
                if rg.get("id") and rg.get("id") not in seen_search_ids:
                    searched_rgs.append(rg)
                    seen_search_ids.add(rg["id"])

    for rg in searched_rgs:
        rg_id = rg.get("id")
        if rg_id and rg_id not in seen_rg_ids:
            seen_rg_ids.add(rg_id)
            rgs_to_inspect.append(
                {
                    "id": rg_id,
                    "title": rg.get("title") or album_search,
                    "artist": format_mb_artist_credit(rg.get("artist-credit")) or artist_search or "",
                    "year": extract_year(rg.get("first-release-date")),
                }
            )

    # Inspect up to 5 release-groups and up to 15 editions per group so newer Anniversary/Collector editions aren't cut off
    for rg_info in rgs_to_inspect[:5]:
        mb_eds = mb_fetch_distinct_editions_for_rg(
            rg_info["id"], rg_title=rg_info["title"], rg_artist=rg_info["artist"], rg_year=rg_info["year"]
        )
        for ed in mb_eds[:15]:
            if ed["option_id"] not in seen_option_ids:
                db_editions.append(ed)
                seen_option_ids.add(ed["option_id"])

    # 2. iTunes lookup (fast, clean mainstream & modern digital releases)
    itunes_term = f"{artist_search} {album_search}".strip() if artist_search else album_search
    for ed in itunes_search_albums(itunes_term, limit=8):
        if ed["option_id"] not in seen_option_ids:
            db_editions.append(ed)
            seen_option_ids.add(ed["option_id"])

    # Try alternate query if very few hits were found
    if len(db_editions) < 2 and alternate_queries:
        for alt in alternate_queries[:2]:
            for ed in itunes_search_albums(alt, limit=5):
                if ed["option_id"] not in seen_option_ids:
                    db_editions.append(ed)
                    seen_option_ids.add(ed["option_id"])
            if len(db_editions) >= 4:
                break

    return db_editions


def fetch_verified_tracklist(selected_option):
    """Fetches the exact verified tracklist from MusicBrainz or iTunes using the selected option's real ID."""
    option_id = selected_option.get("option_id", "")
    if option_id.startswith("mb:"):
        mbid = option_id.split(":", 1)[1]
        print("📚 Fetching exact official tracklist from MusicBrainz...")
        return mb_fetch_release_tracklist(mbid)
    if option_id.startswith("itunes:"):
        cid = option_id.split(":", 1)[1]
        print("📚 Fetching exact official tracklist from iTunes...")
        return itunes_fetch_album_tracklist(cid)
    return None


# =============================================================================
# Gemini AI Coordinator (Intent Parsing, Grounded Summarization & YT Matching)
# =============================================================================

def call_gemini_json(prompt, timeout_ms=60000, temperature=0.15, max_output_tokens=2048, retries=3):
    """Calls Gemini expecting a raw JSON response with auto-retry and quota handling."""
    client = genai.Client(http_options={"timeout": timeout_ms})

    for attempt in range(retries):
        try:
            response = client.models.generate_content(
                model=MODEL_NAME,
                contents=prompt,
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                    temperature=temperature,
                    max_output_tokens=max_output_tokens,
                ),
            )
            raw_text = extract_gemini_text(response)
            if raw_text.startswith("```"):
                raw_text = re.sub(r"^```(?:json)?\s*", "", raw_text)
                raw_text = re.sub(r"\s*```$", "", raw_text)
            return json.loads(raw_text)

        except Exception as e:
            error_str = str(e)
            if "429" in error_str or "quota" in error_str.lower():
                print("\n❌ API Quota Exceeded. You have hit your daily request limit.")
                print("Upgrade your Google AI Studio plan to Pay-as-you-go to continue.")
                return None

            print(f"⚠️ API attempt {attempt + 1} failed: {e}")
            if attempt < retries - 1:
                print("🔄 Retrying in 2 seconds...")
                time.sleep(2)
            else:
                print("❌ AI request failed after multiple attempts.")
                return None


def ask_ai_to_parse_album_query(raw_query, conversation_history=None):
    """Uses Gemini ONLY to normalize messy user input into clean MusicBrainz/iTunes search parameters."""
    history_block = ""
    if conversation_history:
        formatted = "\n".join(f"- {turn['role']}: {turn['content']}" for turn in conversation_history)
        history_block = f"\nConversation so far:\n{formatted}\n"

    prompt = f"""
    Convert the user's album/soundtrack request into clean database search terms for MusicBrainz and iTunes.
    User query: "{raw_query}"
    {history_block}

    RULES:
    1. Extract the clean album/soundtrack title into "album_search".
    2. Extract the artist/composer into "artist_search" ONLY if unambiguously known or specified by the user. If the title has multiple famous composers/artists (e.g. "Dune" could be Toto 1984 or Hans Zimmer 2021) and the user didn't specify which, set "artist_search": null so the database returns ALL of them!
    3. Provide up to 2 short "alternate_queries" if the album is commonly titled differently in databases (e.g., "Star Wars: A New Hope" is often listed simply as "Star Wars" in 1977 releases).
    4. Extract any edition/year preference the user mentioned into "edition_preference" (or null).

    Return ONLY a raw JSON object:
    {{
      "album_search": "Clean Album Name",
      "artist_search": "Artist or Composer or null",
      "alternate_queries": ["Optional Alternate Title"],
      "edition_preference": "Optional edition/year hint or null"
    }}
    """
    res = call_gemini_json(prompt, timeout_ms=25000, temperature=0.1, max_output_tokens=512)
    if isinstance(res, dict) and res.get("album_search"):
        return res
    return {
        "album_search": raw_query,
        "artist_search": None,
        "alternate_queries": [],
        "edition_preference": None,
    }


def ask_ai_to_resolve_artist_name(raw_query):
    """Resolves typos or franchise names (e.g. 'Star Wars' -> 'John Williams') before querying MusicBrainz."""
    prompt = f"""
    The user wants to browse the official discography for: "{raw_query}".
    1. Correct any spelling mistakes in the artist/composer name.
    2. If the query is a movie/franchise (e.g. "Star Wars", "Interstellar"), identify the primary composer (e.g. "John Williams", "Hans Zimmer").

    Return ONLY a raw JSON object:
    {{
      "artist_name": "Official Artist or Composer Name",
      "note": "Optional brief note if resolved from a franchise, otherwise null"
    }}
    """
    res = call_gemini_json(prompt, timeout_ms=20000, temperature=0.1, max_output_tokens=256)
    if isinstance(res, dict) and res.get("artist_name"):
        return res
    return {"artist_name": raw_query, "note": None}


def ask_ai_to_curate_db_editions(album_query, db_editions, conversation_history=None):
    """Grounded edition curation: Gemini organizes ONLY real MusicBrainz/iTunes releases (never invents editions)."""
    history_block = ""
    if conversation_history:
        formatted = "\n".join(f"- {turn['role']}: {turn['content']}" for turn in conversation_history)
        history_block = f"\nConversation so far with the user:\n{formatted}\n"

    mb_slice = [e for e in db_editions if e.get("source") == "MusicBrainz"][:35]
    itunes_slice = [e for e in db_editions if e.get("source") == "iTunes"][:10]
    curated_input = mb_slice + itunes_slice

    compact_db = [
        {
            "option_id": e["option_id"],
            "source": e["source"],
            "artist": e["artist"],
            "album": e["album"],
            "edition": e["edition"],
            "year": e["year"],
            "track_count": e["track_count"],
            "disc_count": e.get("disc_count", 1),
            "format": e.get("format", ""),
        }
        for e in curated_input
    ]

    prompt = f"""
    The user wants to download a complete album/soundtrack matching: "{album_query}".
    {history_block}

    Below are REAL, VERIFIED releases fetched directly from MusicBrainz and iTunes:
    {json.dumps(compact_db, indent=2)}

    CRITICAL GROUNDING RULES:
    1. You MUST ONLY select from the exact "option_id" values provided above. NEVER invent a release or change track counts/years.
    2. Remove irrelevant matches (wrong artist/movie/tribute/karaoke/covers) and COLLAPSE IDENTICAL-TRACKLIST PRESSINGS! Do NOT list multiple collector/format pressings (CD vs Vinyl vs Picture Disc vs Japan Pressing vs DSD vs Digital) that all have the exact same standard track count (e.g., five different 8-track pressings of Boston's 1976 debut MUST be collapsed into ONE single standard 8-track option!).
    3. ONLY keep multiple options when they are GENUINELY DIFFERENT musically:
       - Different works/movies/composers (e.g., Dune 1984 Toto vs. Dune 2021 Hans Zimmer vs. Dune: Part Two).
       - Different tracklists or bonus/expanded content (e.g., 8-track Original vs. 10-track Expanded/Deluxe; 1977 Original vs. 1998 Collector's Edition vs. 40th Anniversary 2-CD vs. 45th Anniversary 2-CD; 1977 Star Wars vs. 1997 Special Edition).
       - Distinct re-recordings (e.g., Original vs. Taylor's Version).
    4. Return ALL genuinely distinct editions (up to 10; often just 1-2 for a standard studio album, or 3-8 for soundtracks with Collector's / Anniversary / Special Editions). DO NOT drop major Collector's or Anniversary reissues!
    5. For "search_qualifier": leave it EMPTY "" for standard/original albums! ONLY set a short qualifier when YouTube needs it to distinguish between two different recordings of the SAME track title (e.g., "1997 Special Edition", "Taylor's Version", or "2021" for Dune). NEVER put "Original", "Digital Release", or a standard album year like "1976" in search_qualifier.
    6. Write a helpful, concise "clarifying_question" to help the user pick (or confirm if only 1 canonical edition exists).

    Return ONLY a raw JSON object:
    {{
      "clarifying_question": "Short helpful question for the user",
      "options": [
        {{
          "option_id": "exact option_id from input",
          "edition_label": "Clean human-readable edition label (e.g. 'Original Album', '2006 Expanded Edition', '1997 Special Edition')",
          "notes": "1 concise sentence explaining what distinguishes this real database release",
          "search_qualifier": ""
        }}
      ]
    }}
    """
    return call_gemini_json(prompt, timeout_ms=45000, temperature=0.1, max_output_tokens=2048)


def ask_ai_for_fallback_tracklist(album_query):
    """Last-resort fallback ONLY when neither MusicBrainz nor iTunes has the album."""
    prompt = f"""
    The music databases returned no results for "{album_query}".
    Provide your best-effort official tracklist for this album.

    Return ONLY a raw JSON object:
    {{
      "album": "Official Album Name",
      "edition": "Standard Edition",
      "year": 2000,
      "artist": "Correct Artist or Composer",
      "tracks": [
        {{"track": 1, "title": "First Song", "duration_sec": 240}}
      ]
    }}
    """
    res = call_gemini_json(prompt, timeout_ms=60000, temperature=0.1, max_output_tokens=4096)
    if isinstance(res, dict) and res.get("tracks"):
        res["source"] = "AI Estimate (Unverified)"
        return res
    return None


# =============================================================================
# YouTube Scraping, Curation & Verification
# =============================================================================

def search_youtube_candidates(query, archive_path, fetch_amount=15, exclude_ids=None, quiet_log=False):
    """Fast metadata extraction from YouTube, skipping live streams, duplicates, and already-downloaded IDs."""
    history = load_download_history(archive_path)
    exclude_set = set(exclude_ids or [])

    ydl_opts = {
        "extract_flat": True,
        "quiet": True,
        "no_warnings": True,
        "logger": _SilentYdlLogger(),
    }

    if not quiet_log:
        print(f"🔍 Scraping YouTube for '{query}'...")

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(f"ytsearch{fetch_amount}:{query}", download=False)
    except Exception as e:
        if not quiet_log:
            print(f"⚠️ YouTube search failed for '{query}': {e}")
        return [], 0

    candidates = []
    seen_ids = set()
    skipped_history = 0

    for entry in (info or {}).get("entries", []) or []:
        if not entry:
            continue
        video_id = entry.get("id")
        if not video_id or video_id in seen_ids or video_id in exclude_set:
            continue
        seen_ids.add(video_id)

        if entry.get("is_live"):
            continue

        if video_id in history:
            skipped_history += 1
            continue

        raw_duration = entry.get("duration")
        try:
            duration = int(round(float(raw_duration))) if raw_duration is not None else None
        except (ValueError, TypeError):
            duration = None

        url = entry.get("url") or f"https://www.youtube.com/watch?v={video_id}"
        if not url.startswith("http"):
            url = f"https://www.youtube.com/watch?v={video_id}"

        candidates.append(
            {
                "id": video_id,
                "title": entry.get("title") or "",
                "channel": entry.get("uploader") or entry.get("channel") or "Unknown",
                "views": entry.get("view_count"),
                "duration": duration,
                "url": url,
            }
        )

    return candidates, skipped_history


def get_candidate_metadata(query, archive_path, target_amount=5, allow_long=False):
    """Phase 1 (default search mode): Fast metadata extraction without prompting before deduplication."""
    fetch_amount = max(15, target_amount * 5)
    candidates, _ = search_youtube_candidates(query, archive_path, fetch_amount=fetch_amount, quiet_log=False)
    pool_size = max(15, target_amount * 3)
    return candidates[:pool_size]


def ask_ai_to_filter(candidates, user_intent, target_amount=5):
    """Phase 2 (default search mode): Curate and STRICTLY deduplicate YouTube candidates."""
    compact_candidates = [
        {
            "id": c["id"],
            "title": c["title"],
            "channel": c["channel"],
            "views": c["views"],
            "duration_sec": c["duration"],
            "duration_str": format_duration(c["duration"]),
            "url": c["url"],
        }
        for c in candidates
    ]

    prompt = f"""
    The user wants music matching this intent: "{user_intent}".
    Here is a JSON list of YouTube search results:
    {json.dumps(compact_candidates, indent=2)}

    CRITICAL CURATION & DEDUPLICATION RULES:
    1. Evaluate titles, channels, views, and durations. Filter out live streams, irrelevant covers, tutorials, reactions, or low-quality uploads.
    2. Prioritize official audio, "Topic" channels, official artist/composer/label channels, and high-view trusted uploads.
    3. STRICT DEDUPLICATION: NEVER select two URLs that represent the same song, the same soundtrack, or the same full-album compilation — EVEN IF they are uploaded by different channels with slightly different titles or durations.
    4. FULL SOUNDTRACK / FULL ALBUM DUPLICATES: If multiple results are long (30-90+ minute) uploads of the same full album or soundtrack (e.g., multiple re-uploads of the Dune 74-minute soundtrack), collapse ALL of them and return AT MOST ONE (the single highest-quality/most official upload). Do NOT fill up to {target_amount} tracks with duplicate copies! Return fewer items if fewer unique items exist.
    5. Determine whether the user's intent looks like they are searching for a specific album or soundtrack (so we can offer them Complete Album Mode with verified individual tracks).

    Return ONLY a raw JSON object with this exact structure:
    {{
      "looks_like_album": true,
      "album_suggestion": "Suggested Official Album/Soundtrack Name by Artist (or null)",
      "dedup_note": "Brief 1-sentence note if duplicate uploads or full-album copies were collapsed, otherwise null",
      "selected": [
        {{
          "id": "exact video id from input",
          "url": "exact url from input",
          "is_full_album": false,
          "reason": "Brief reason this upload was chosen"
        }}
      ]
    }}
    """

    print("🧠 Asking Gemini to curate and deduplicate the best tracks...")
    result = call_gemini_json(prompt, timeout_ms=30000, temperature=0.15, max_output_tokens=2048)

    candidate_by_id = {c["id"]: c for c in candidates}
    candidate_by_url = {c["url"]: c for c in candidates}

    if not isinstance(result, dict) or not isinstance(result.get("selected"), list):
        print("🔄 Falling back to deduplicated top search results...")
        fallback_selected = []
        seen_keys = set()
        full_album_taken = False
        for c in candidates:
            is_full = is_likely_full_album_video(c["title"], c["duration"])
            if is_full and full_album_taken:
                continue
            key = normalize_title_key(c["title"])
            if key and key in seen_keys:
                continue
            seen_keys.add(key)
            if is_full:
                full_album_taken = True
            fallback_selected.append({**c, "is_full_album": is_full, "reason": "Top search result"})
            if len(fallback_selected) >= target_amount:
                break
        return {
            "looks_like_album": False,
            "album_suggestion": None,
            "dedup_note": "Used fallback deduplication after AI error.",
            "selected": fallback_selected,
        }

    validated = []
    seen_ids = set()
    seen_title_keys = set()
    full_album_count = 0

    for item in result.get("selected", []):
        if not isinstance(item, dict):
            continue
        cand = candidate_by_id.get(item.get("id")) or candidate_by_url.get(item.get("url"))
        if not cand or cand["id"] in seen_ids:
            continue

        is_full = bool(item.get("is_full_album")) or is_likely_full_album_video(cand["title"], cand["duration"])
        title_key = normalize_title_key(cand["title"])

        if title_key and title_key in seen_title_keys:
            continue
        if is_full and full_album_count >= 1:
            continue

        seen_ids.add(cand["id"])
        if title_key:
            seen_title_keys.add(title_key)
        if is_full:
            full_album_count += 1

        validated.append(
            {
                **cand,
                "is_full_album": is_full,
                "reason": item.get("reason", ""),
            }
        )
        if len(validated) >= target_amount:
            break

    return {
        "looks_like_album": bool(result.get("looks_like_album")),
        "album_suggestion": result.get("album_suggestion"),
        "dedup_note": result.get("dedup_note"),
        "selected": validated,
    }


def ask_ai_to_match_album_tracks(album_data, batch_entries, already_used_ids=None):
    """Uses Gemini in batches to match each verified DB track (with exact DB duration) to its exact YouTube upload."""
    used_list = sorted(already_used_ids or [])
    payload = []
    for entry in batch_entries:
        expected_dur = entry.get("duration_sec")
        cand_rows = []
        for c in entry["candidates"]:
            cand_rows.append(
                {
                    "id": c["id"],
                    "title": c["title"],
                    "channel": c["channel"],
                    "is_official_channel": c.get("auth_tier", 1) == 0,
                    "views": c["views"],
                    "views_str": format_views(c["views"]),
                    "duration_str": format_duration(c["duration"]),
                }
            )
        payload.append(
            {
                "track": entry["track"],
                "title": entry["title"],
                "track_artist": entry.get("artist") or album_data.get("artist"),
                "reference_duration_str": format_duration(expected_dur),
                "candidates": cand_rows,
            }
        )

    prompt = f"""
    We are downloading verified individual tracks for this album:
    - Artist / Composer: {album_data.get("artist")}
    - Album: {album_data.get("album")}
    - Edition: {album_data.get("edition")}
    - Year: {album_data.get("year")}

    Already used YouTube video IDs (MUST NOT be reused): {json.dumps(used_list)}

    Below is a list of tracks and pre-ranked YouTube search candidates:
    {json.dumps(payload, indent=2)}

    CRITICAL MATCHING & QUALITY RULES (IN STRICT PRIORITY ORDER):
    1. OFFICIAL AUDIO & AUTHENTIC ARTIST UPLOADS FIRST: ALWAYS prioritize candidates with "is_official_channel": true (official Artist channel, "Artist - Topic", VEVO, or major soundtrack label) AND high view counts.
    2. DO NOT BE STRICT ON TRACK LENGTH: YouTube track durations are unreliable and frequently differ from album database durations by 15-60+ seconds (due to intros, outros, silence, remasters, or music video edits). NEVER reject a genuine official Artist/Topic upload because its duration doesn't match "reference_duration_str" closely! Use duration ONLY to reject full-album compilations (30-90 min) or tiny clips (< 45s).
    3. STRICTLY REJECT: covers, student/school performances (e.g., School of Rock, recitals), amateur low-view (< 1,000 views) recordings when looking for a well-known artist, parodies, karaoke, instrumental covers, 5.1/surround mixes, guitar presets, and live bootlegs (unless the track itself is a live track and performed by the actual artist).
    4. STRICT DEDUPLICATION: NEVER assign the same video ID to two different tracks, and NEVER reuse any ID from the already-used list.
    5. Return up to 3 valid ranked IDs ("selected_ids": [best, fallback1, fallback2]) per track. If NO candidate is genuinely performed by the right artist, return "selected_ids": [] and explain why in "reason".

    Return ONLY a raw JSON object:
    {{
      "matches": [
        {{
          "track": 1,
          "selected_ids": ["best_video_id", "fallback_video_id"],
          "confidence": "high",
          "reason": "Short note (e.g. Official Artist upload, 18.8M views)"
        }}
      ]
    }}
    """

    return call_gemini_json(prompt, timeout_ms=60000, temperature=0.1, max_output_tokens=2048)


def ask_ai_to_pick_best_full_album(album_data, full_album_candidates):
    """Picks the SINGLE best full-album YouTube upload when individual tracks are unavailable."""
    compact = [
        {
            "id": c["id"],
            "title": c["title"],
            "channel": c["channel"],
            "views": c["views"],
            "duration_str": format_duration(c["duration"]),
        }
        for c in full_album_candidates[:10]
    ]
    prompt = f"""
    Individual track uploads were not available on YouTube for:
    - Artist: {album_data.get("artist")}
    - Album: {album_data.get("album")}
    - Edition: {album_data.get("edition")} ({album_data.get("year")})

    From these full-album YouTube uploads, pick the SINGLE BEST upload (highest quality, most authentic/complete for this edition):
    {json.dumps(compact, indent=2)}

    Return ONLY a raw JSON object:
    {{
      "best_id": "exact video id or null",
      "reason": "Short explanation"
    }}
    """
    res = call_gemini_json(prompt, timeout_ms=30000, temperature=0.1, max_output_tokens=512)
    if isinstance(res, dict) and res.get("best_id"):
        for c in full_album_candidates:
            if c["id"] == res["best_id"]:
                return c, res.get("reason", "")
    best = max(full_album_candidates, key=lambda c: c.get("views") or 0)
    return best, "Highest-viewed full-album upload"


# =============================================================================
# Interactive Album Clarification & Tracklist Verification (DB-Grounded)
# =============================================================================

def clarify_album_intent(album_query, show_metadata=False, preselected_rg_id=None, preselected_artist=None):
    """Grounded communication phase: queries real MusicBrainz/iTunes releases and lets the user pick or clarify."""
    conversation_history = []
    active_rg_id = preselected_rg_id
    active_artist = preselected_artist

    while True:
        if active_rg_id:
            parsed = {
                "album_search": album_query,
                "artist_search": active_artist,
                "alternate_queries": [],
                "edition_preference": None,
            }
        else:
            parsed = ask_ai_to_parse_album_query(album_query, conversation_history)
            if show_metadata:
                print("\n📋 Parsed Search Parameters:")
                print(json.dumps(parsed, indent=2))

        db_editions = fetch_db_editions_for_query(
            album_search=parsed.get("album_search") or album_query,
            artist_search=parsed.get("artist_search"),
            release_group_id=active_rg_id,
            alternate_queries=parsed.get("alternate_queries"),
        )

        # After first attempt with a preselected release-group, clear it if the user clarifies to something else
        active_rg_id = None

        if not db_editions:
            print(f"\n⚠️ No matching releases found in MusicBrainz or iTunes for '{album_query}'.")
            reply = input("Type a clearer artist/album name, 'ai' for unverified AI estimate, or 'q' to quit: ").strip()
            if not reply or reply.lower() == "q":
                return None
            if reply.lower() == "ai":
                return {"option_id": "ai_fallback", "album": album_query}
            conversation_history.append({"role": "User", "content": reply})
            continue

        if show_metadata:
            print(f"\n📋 Raw Database Editions ({len(db_editions)} found):")
            print(json.dumps(db_editions[:15], indent=2))
            print("-" * 50)

        print("🧠 Organizing verified database editions...")
        curated = ask_ai_to_curate_db_editions(album_query, db_editions, conversation_history)

        db_by_id = {e["option_id"]: e for e in db_editions}
        presented_options = []
        question = None

        if isinstance(curated, dict) and isinstance(curated.get("options"), list):
            question = curated.get("clarifying_question")
            seen = set()
            for opt in curated["options"]:
                oid = opt.get("option_id") if isinstance(opt, dict) else None
                if oid in db_by_id and oid not in seen:
                    seen.add(oid)
                    real_ed = dict(db_by_id[oid])
                    real_ed["edition_label"] = opt.get("edition_label") or real_ed["edition"]
                    real_ed["notes"] = opt.get("notes") or ""
                    real_ed["search_qualifier"] = (opt.get("search_qualifier") or "").strip()
                    presented_options.append(real_ed)

        # Fallback if AI curation returned nothing valid: display top verified DB results directly
        if not presented_options:
            for real_ed in db_editions[:6]:
                ed_copy = dict(real_ed)
                ed_copy["edition_label"] = ed_copy["edition"]
                ed_copy["notes"] = f"{ed_copy.get('format', '')} ({ed_copy.get('country') or 'Intl'})".strip()
                ed_copy["search_qualifier"] = ""
                presented_options.append(ed_copy)

        print("\n💿 Verified Album / Edition Options (from MusicBrainz & iTunes):")
        if question:
            print(f"💬 Agent: {question}\n")

        for idx, ed in enumerate(presented_options, 1):
            year = ed.get("year") or "????"
            artist = ed.get("artist", "Unknown Artist")
            album = ed.get("album", "Unknown Album")
            label = ed.get("edition_label") or ed.get("edition") or "Standard"
            tcount = ed.get("track_count")
            tcount_str = f"{tcount} tracks" if tcount else "tracks unknown"
            src = ed.get("source", "DB")
            notes = ed.get("notes", "")
            print(f"   {idx}. [{year}] {album} — {label} (by {artist}, {tcount_str}) [{src}]")
            if notes:
                print(f"      ↳ {notes}")

        print("-" * 55)
        if len(presented_options) == 1:
            prompt_msg = "Press Enter or '1' to confirm, type a clarification to search again, or 'q' to quit: "
        else:
            prompt_msg = f"Select an edition (1-{len(presented_options)}), type a clarification to refine search, or 'q' to quit: "

        user_reply = input(prompt_msg).strip()
        if user_reply.lower() == "q":
            print("❌ Album download cancelled.")
            return None

        if len(presented_options) == 1 and user_reply.lower() in ("", "y", "yes", "1"):
            return presented_options[0]

        if not user_reply:
            print(f"❌ Please enter a number (1-{len(presented_options)}), type a clarification, or 'q' to quit.")
            continue

        try:
            choice_idx = int(user_reply) - 1
            if 0 <= choice_idx < len(presented_options):
                return presented_options[choice_idx]
            print(f"❌ Please enter a number between 1 and {len(presented_options)}, or type a clarification.")
            continue
        except ValueError:
            shown_summary = ", ".join(
                f"{i}. [{e.get('year')}] {e.get('album')} - {e.get('edition_label')} ({e.get('artist')}, {e.get('track_count')} tracks)"
                for i, e in enumerate(presented_options, 1)
            )
            conversation_history.append({"role": "Agent", "content": f"Presented verified editions: {shown_summary}"})
            conversation_history.append({"role": "User", "content": user_reply})


def confirm_verified_tracklist(selected_option, show_metadata=False):
    """Fetches and displays the authoritative DB tracklist; lets the user confirm, pick a subset, or change edition."""
    if selected_option.get("option_id") == "ai_fallback":
        print("⚠️ Falling back to unverified AI tracklist estimate...")
        album_data = ask_ai_for_fallback_tracklist(selected_option.get("album", ""))
    else:
        album_data = fetch_verified_tracklist(selected_option)
        if album_data:
            # Preserve curated human-friendly edition label, release_group_id (for cover art), and YouTube qualifier
            if selected_option.get("edition_label"):
                album_data["edition"] = selected_option["edition_label"]
            if selected_option.get("release_group_id"):
                album_data["release_group_id"] = selected_option["release_group_id"]
            if selected_option.get("year") and not album_data.get("year"):
                album_data["year"] = selected_option["year"]
            album_data["search_qualifier"] = selected_option.get("search_qualifier", "")

    if not isinstance(album_data, dict) or not album_data.get("tracks"):
        print("❌ Failed to load tracklist from the music database.")
        action = input("Press 'e' to pick another edition, or 'q' to quit: ").strip().lower()
        return "CHANGE_EDITION" if action == "e" else None

    if show_metadata:
        print(f"\n📋 Verified Tracklist ({album_data.get('source')}):")
        print(json.dumps(album_data, indent=2))
        print("-" * 55)

    all_tracks = list(album_data["tracks"])

    while True:
        tracks = album_data["tracks"]
        album_name = album_data.get("album", "Unknown Album")
        edition_name = album_data.get("edition", "")
        year = album_data.get("year")
        artist_name = album_data.get("artist", "Unknown Artist")
        source = album_data.get("source", "Database")

        edition_tag = f" [{year} - {edition_name}]" if (year and edition_name) else (
            f" [{edition_name}]" if edition_name else (f" [{year}]" if year else "")
        )
        print(f"\n🎸 Album: '{album_name}'{edition_tag} by {artist_name}")
        print(f"💿 Official Tracklist ({len(tracks)} tracks — Verified via {source}):")
        for idx_fallback, t in enumerate(tracks, 1):
            t_num = t.get("track") if t.get("track") is not None else idx_fallback
            dur_str = format_duration(t.get("duration_sec"))
            print(f"   {str(t_num):>2}. {t.get('title')}  [{dur_str}]")

        print("-" * 55)
        choice = input("Confirm this tracklist? [y]es / [s]elect specific tracks / [e]dition change / [n]o: ").strip().lower()

        if choice in ("y", "yes"):
            return album_data
        if choice in ("e", "edition"):
            return "CHANGE_EDITION"
        if choice in ("n", "no", "q", "quit"):
            print("❌ Download cancelled.")
            return None
        if choice in ("s", "select"):
            sel_str = input(f"Enter track numbers/ranges to keep (e.g. '1-5, 8, 12' or 'all' to reset 1-{len(all_tracks)}): ").strip().lower()
            if sel_str == "all":
                album_data["tracks"] = list(all_tracks)
                continue
            selected_nums = parse_track_selection(sel_str, len(all_tracks))
            if not selected_nums:
                print("❌ Invalid track selection. Try e.g. '1-5, 8, 10'.")
                continue
            album_data["tracks"] = [t for i, t in enumerate(all_tracks, 1) if (t.get("track") or i) in selected_nums]
            print(f"✅ Filtered to {len(album_data['tracks'])} selected track(s).")
        else:
            print("❌ Please enter y, s, e, or n.")


# =============================================================================
# MP3 Downloader & Album / Discography Workflows
# =============================================================================

def download_mp3s(
    urls,
    download_folder,
    archive_path,
    track_meta=None,
    ignore_errors=True,
    ffmpeg_location=None,
    cover_art_path=None,
):
    """Phase 3: Download the curated URLs as MP3s with clean titles, embedded cover art, and accurate ID3 tags."""
    if not urls:
        print("❌ No URLs to download.")
        return False

    if not track_meta:
        print("\n✅ Starting downloads. (Audio conversion may take a minute for large files...)\n")

    def clean_metadata(info_dict):
        title = info_dict.get("title", "")
        dirty_patterns = r"(?i)[\[\(].*?(official|lyric|video|audio|music|visualizer|remaster).*?[\]\)]"
        clean_title = re.sub(dirty_patterns, "", title)
        clean_title = re.sub(r"\s+", " ", clean_title).strip(" -|")
        info_dict["title"] = track_meta.get("title") if (track_meta and track_meta.get("title")) else clean_title

        if track_meta:
            if track_meta.get("track") is not None:
                info_dict["track_number"] = track_meta.get("track")
            if track_meta.get("album"):
                info_dict["album"] = track_meta.get("album")
            if track_meta.get("artist"):
                info_dict["artist"] = track_meta.get("artist")

        return None

    expected_mp3_path = None
    if track_meta and track_meta.get("track") is not None:
        official_title = track_meta.get("title")
        if official_title:
            safe_title = sanitize_filename(official_title)
            title_part = safe_title.replace("%", "%%")
        else:
            safe_title = None
            title_part = "%(title)s"

        try:
            track_num = int(track_meta.get("track"))
            filename_template = f"{track_num:02d} - {title_part}.%(ext)s"
            if safe_title:
                expected_mp3_path = os.path.join(download_folder, f"{track_num:02d} - {safe_title}.mp3")
        except (ValueError, TypeError):
            filename_template = f"{track_meta.get('track')} - {title_part}.%(ext)s"
            if safe_title:
                expected_mp3_path = os.path.join(download_folder, f"{track_meta.get('track')} - {safe_title}.mp3")
    elif track_meta and track_meta.get("title"):
        safe_title = sanitize_filename(track_meta["title"])
        filename_template = f"{safe_title.replace('%', '%%')}.%(ext)s"
        expected_mp3_path = os.path.join(download_folder, f"{safe_title}.mp3")
    else:
        filename_template = "%(title)s.%(ext)s"

    # When we already have a single official album cover JPG, skip yt-dlp's random per-video .webp thumbnails!
    use_yt_thumbnail = not (cover_art_path and expected_mp3_path)

    postprocessors = [
        {
            "key": "FFmpegExtractAudio",
            "preferredcodec": "mp3",
            "preferredquality": "192",
        }
    ]
    if use_yt_thumbnail:
        # Convert YouTube .webp thumbnails to .jpg before embedding into MP3 ID3 tags
        postprocessors.append({"key": "FFmpegThumbnailsConvertor", "format": "jpg"})
        postprocessors.append({"key": "EmbedThumbnail"})
    postprocessors.append({"key": "FFmpegMetadata"})

    ydl_opts = {
        "format": "bestaudio/best",
        "outtmpl": os.path.join(download_folder, filename_template),
        "download_archive": archive_path,
        "writethumbnail": use_yt_thumbnail,
        "match_filter": clean_metadata,
        "ignoreerrors": ignore_errors,
        "postprocessors": postprocessors,
        "quiet": False,
        "no_warnings": True,
    }

    if ffmpeg_location:
        ydl_opts["ffmpeg_location"] = ffmpeg_location

    if track_meta:
        ffmpeg_meta_args = []
        if track_meta.get("title"):
            ffmpeg_meta_args.extend(["-metadata", f"title={track_meta['title']}"])
        if track_meta.get("artist"):
            ffmpeg_meta_args.extend(["-metadata", f"artist={track_meta['artist']}"])
        if track_meta.get("album"):
            ffmpeg_meta_args.extend(["-metadata", f"album={track_meta['album']}"])
        if track_meta.get("track") is not None:
            ffmpeg_meta_args.extend(["-metadata", f"track={track_meta['track']}"])
        if track_meta.get("year"):
            ffmpeg_meta_args.extend(["-metadata", f"date={track_meta['year']}"])
        if ffmpeg_meta_args:
            ydl_opts["postprocessor_args"] = {"ffmpegmetadata": ["-id3v2_version", "3"] + ffmpeg_meta_args}

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            error_code = ydl.download(urls)
            if error_code != 0:
                return False
        if cover_art_path and expected_mp3_path and os.path.isfile(expected_mp3_path):
            embed_cover_art_into_mp3(expected_mp3_path, cover_art_path, ffmpeg_location)
        return True
    except KeyboardInterrupt:
        print("\n🛑 Download interrupted by user. Exiting gracefully.")
        sys.exit(0)
    except Exception as e:
        if not ignore_errors:
            raise e
        print(f"\n⚠️ Skipping track due to download error: {e}")
        return False


def download_album(
    album_query,
    root_folder,
    archive_path,
    show_metadata=False,
    allow_long=False,
    preselected_rg_id=None,
    preselected_artist=None,
    ffmpeg_location=None,
):
    """Full grounded album workflow: DB edition clarification -> exact DB tracklist -> AI YouTube verification & dedup -> download."""
    # Phase 1 & 2: Grounded edition selection + exact tracklist confirmation
    while True:
        selected_option = clarify_album_intent(
            album_query,
            show_metadata=show_metadata,
            preselected_rg_id=preselected_rg_id,
            preselected_artist=preselected_artist,
        )
        # Only use preselected_rg_id on the initial pass
        preselected_rg_id = None
        if not selected_option:
            return

        album_data = confirm_verified_tracklist(selected_option, show_metadata=show_metadata)
        if album_data == "CHANGE_EDITION":
            continue
        if not album_data:
            return
        break

    album_name = album_data.get("album", "Unknown Album")
    edition_name = (album_data.get("edition") or "").strip()
    year = album_data.get("year")
    artist_name = album_data.get("artist", "Unknown Artist")
    search_qualifier = (album_data.get("search_qualifier") or "").strip()
    tracks = album_data.get("tracks", [])

    # Build a distinct album label & folder name so different editions don't collide
    edition_suffix = ""
    if edition_name and edition_name.lower() not in (
        "standard",
        "standard edition",
        "original",
        "original release",
        "official release",
        "digital release",
    ):
        if str(year or "") and str(year) in edition_name:
            edition_suffix = f" ({edition_name})"
        elif year:
            edition_suffix = f" ({year} - {edition_name})"
        else:
            edition_suffix = f" ({edition_name})"
    elif year:
        edition_suffix = f" ({year})"

    album_tag_name = f"{album_name}{edition_suffix}"
    safe_folder_name = sanitize_filename(f"Album_{album_tag_name}")
    session_folder = os.path.join(root_folder, safe_folder_name)

    # Phase 3: Scrape YouTube candidates for every verified track, prioritizing official Topic/Artist uploads
    print(f"\n🔍 Searching YouTube for all {len(tracks)} verified tracks of '{album_tag_name}'...")
    scraped_entries = []
    full_album_pool = {}

    # Only use search_qualifier as an ADDITIVE query when it identifies a truly distinct recording
    # (never let generic edition words like "2006 Expanded Edition" or "Deluxe" pollute the main search!)
    clean_qualifier = search_qualifier
    if clean_qualifier and re.search(
        r"(?i)\b(original|standard|digital|official|release|expanded|deluxe|bonus|remaster(?:ed)?|anniversary)\b",
        clean_qualifier,
    ):
        clean_qualifier = ""

    for idx_fallback, t in enumerate(tracks, 1):
        track_num = t.get("track") if t.get("track") is not None else idx_fallback
        track_title = t.get("title", "")
        track_artist = t.get("artist") or artist_name
        expected_dur = t.get("duration_sec")

        # Always run clean, UNQUALIFIED queries first so Official Artist & Topic uploads are reliably found
        yt_track_title = re.sub(r"\s*/\s*", " ", track_title).strip()
        base_query = f"{track_artist} {yt_track_title}".strip()
        official_audio_query = f"{base_query} Official Audio"

        search_queries = [(official_audio_query, 6), (base_query, 7)]
        if clean_qualifier:
            search_queries.append((f"{base_query} {clean_qualifier}", 4))

        merged_raw = []
        seen_raw_ids = set()
        skipped_hist = 0

        for q, fetch_n in search_queries:
            cands, hist_count = search_youtube_candidates(q, archive_path, fetch_amount=fetch_n, quiet_log=True)
            skipped_hist += hist_count
            for c in cands:
                if c["id"] not in seen_raw_ids:
                    seen_raw_ids.add(c["id"])
                    merged_raw.append(c)

        # Fallback query including album name if nothing clean was found (helpful for generic track titles like "Prologue")
        if not merged_raw and album_name.lower() != track_artist.lower():
            fb_cands, fb_hist = search_youtube_candidates(
                f"{track_artist} {album_name} {yt_track_title}", archive_path, fetch_amount=6, quiet_log=True
            )
            skipped_hist += fb_hist
            for c in fb_cands:
                if c["id"] not in seen_raw_ids:
                    seen_raw_ids.add(c["id"])
                    merged_raw.append(c)

        track_candidates = []
        artist_check_list = [track_artist, artist_name]
        for c in merged_raw:
            if is_likely_full_album_video(c["title"], c["duration"], expected_dur):
                full_album_pool[c["id"]] = c
                continue
            # Reject tiny Shorts / preview clips (< 45s) when track is longer than 2 minutes
            if expected_dur and expected_dur >= 120 and c.get("duration") is not None and c["duration"] < 45:
                continue
            if is_non_official_junk(c["title"], c["channel"], track_title, album_name):
                continue
            if not title_matches_track(c["title"], track_title):
                continue
            c["auth_tier"] = get_channel_authenticity_tier(c["channel"], artist_check_list)
            track_candidates.append(c)

        # Rank by: Official channel first -> Coarse duration sanity (not strict seconds!) -> Highest views
        def _rank_key(c):
            tier = c.get("auth_tier", 1)
            dur = c.get("duration")
            if expected_dur and dur is not None:
                # Any upload within +/- 60s or 50%-180% of reference duration is treated equally (duration is coarse only)
                min_ok = min(expected_dur - 60, expected_dur * 0.5)
                max_ok = max(expected_dur + 60, expected_dur * 1.8)
                coarse_ok = 0 if (min_ok <= dur <= max_ok) else 1
            else:
                coarse_ok = 0
            views = c.get("views") or 0
            return (tier, coarse_ok, -views)

        track_candidates.sort(key=_rank_key)

        scraped_entries.append(
            {
                "track": track_num,
                "title": track_title,
                "artist": track_artist,
                "duration_sec": expected_dur,
                "candidates": track_candidates[:8],
                "skipped_history": skipped_hist,
            }
        )
        official_hits = sum(1 for c in track_candidates if c.get("auth_tier") == 0)
        if track_candidates:
            status_note = f"{len(track_candidates)} candidate(s) ({official_hits} official)"
        elif skipped_hist > 0:
            status_note = "already in history"
        else:
            status_note = "no valid individual track upload found"
        print(f"   Track {str(track_num):>2}: {track_title} [{format_duration(expected_dur)}] -> {status_note}")

    # Phase 4: Batch AI verification & strict cross-track deduplication
    print("\n🧠 Asking Gemini to verify authentic artist matches and prevent duplicates...")
    used_video_ids = set()
    track_plan = []

    entries_with_candidates = [e for e in scraped_entries if e["candidates"]]
    ai_matches_by_track = {}

    for start in range(0, len(entries_with_candidates), ALBUM_TRACK_BATCH_SIZE):
        batch = entries_with_candidates[start : start + ALBUM_TRACK_BATCH_SIZE]
        batch_result = ask_ai_to_match_album_tracks(album_data, batch, already_used_ids=used_video_ids)
        if show_metadata and batch_result:
            print(f"\n📋 Batch {start // ALBUM_TRACK_BATCH_SIZE + 1} AI Verification:")
            print(json.dumps(batch_result, indent=2))

        if isinstance(batch_result, dict) and isinstance(batch_result.get("matches"), list):
            for m in batch_result["matches"]:
                if isinstance(m, dict) and m.get("track") is not None:
                    ai_matches_by_track[str(m["track"])] = m

        for e in batch:
            m = ai_matches_by_track.get(str(e["track"]))
            if m and m.get("selected_ids"):
                used_video_ids.add(m["selected_ids"][0])

    # Build final deduplicated download plan
    assigned_primary_ids = set()
    matched_count = 0
    unmatched_count = 0
    already_downloaded_count = 0

    for e in scraped_entries:
        cand_by_id = {c["id"]: c for c in e["candidates"]}
        m = ai_matches_by_track.get(str(e["track"]))
        ranked_candidates = []
        reason = ""

        if m and isinstance(m.get("selected_ids"), list):
            reason = m.get("reason", "")
            for vid in m["selected_ids"]:
                if vid in cand_by_id and vid not in assigned_primary_ids:
                    ranked_candidates.append(cand_by_id[vid])
        elif e["candidates"] and m is None:
            reason = "Fallback top official/duration match (AI batch unavailable)"
            for c in e["candidates"]:
                if c["id"] not in assigned_primary_ids:
                    ranked_candidates.append(c)
                    if len(ranked_candidates) >= 3:
                        break

        # Guardrail: if Gemini picked a non-official fan upload (or rejected an official studio upload over
        # a minor duration difference), promote/rescue a verified Official Artist/Topic upload from the pool.
        is_live_track = "live" in e["title"].lower()
        needs_official_rescue = (not ranked_candidates and not is_live_track) or (
            ranked_candidates and ranked_candidates[0].get("auth_tier", 1) > 0
        )
        if needs_official_rescue:
            expected_dur = e.get("duration_sec")
            for c in e["candidates"]:
                if c.get("auth_tier") != 0 or c["id"] in assigned_primary_ids:
                    continue
                if not is_live_track and "live" in c["title"].lower():
                    continue
                if expected_dur and c.get("duration") is not None:
                    min_ok = min(expected_dur - 60, expected_dur * 0.5)
                    max_ok = max(expected_dur + 60, expected_dur * 1.8)
                    if not (min_ok <= c["duration"] <= max_ok):
                        continue
                ranked_candidates = [c] + [rc for rc in ranked_candidates if rc["id"] != c["id"]]
                break

        if ranked_candidates:
            assigned_primary_ids.add(ranked_candidates[0]["id"])
            matched_count += 1
            status = "matched"
        elif e["skipped_history"] > 0 and not e["candidates"]:
            already_downloaded_count += 1
            status = "already_downloaded"
        else:
            unmatched_count += 1
            status = "unmatched"

        track_plan.append(
            {
                "track": e["track"],
                "title": e["title"],
                "artist": e["artist"],
                "duration_sec": e["duration_sec"],
                "ranked_candidates": ranked_candidates[:3],
                "status": status,
                "reason": reason,
            }
        )

    # Phase 5: If individual tracks couldn't be found but full-album uploads exist, offer ONE single upload
    if matched_count == 0 and full_album_pool:
        print(f"\n⚠️ Could not find individual track uploads for '{album_tag_name}'.")
        print(f"ℹ️ Found {len(full_album_pool)} full-album compilation upload(s) on YouTube.")
        best_full, full_reason = ask_ai_to_pick_best_full_album(album_data, list(full_album_pool.values()))
        print("\n💿 Recommended SINGLE full-album upload (avoiding duplicates):")
        print(f"   Title:    {best_full['title']}")
        print(f"   Channel:  {best_full['channel']}")
        print(f"   Duration: {format_duration(best_full['duration'])}")
        if full_reason:
            print(f"   Reason:   {full_reason}")

        confirm_full = input("\nDownload this ONE full-album audio file instead? [y/n]: ").strip().lower()
        if confirm_full == "y":
            os.makedirs(session_folder, exist_ok=True)
            print(f"\n📁 Album target: {session_folder}")
            meta = {
                "title": album_tag_name,
                "album": album_tag_name,
                "artist": artist_name,
                "year": year,
            }
            download_mp3s(
                [best_full["url"]],
                session_folder,
                archive_path,
                track_meta=meta,
                ignore_errors=True,
                ffmpeg_location=ffmpeg_location,
            )
            print("\n🎉 Full-album download complete!")
        else:
            print("❌ Download cancelled.")
        return

    # Phase 6: Present pre-download review summary
    print(
        f"\n📋 Verified Download Plan for '{album_tag_name}' "
        f"({matched_count} ready, {already_downloaded_count} already downloaded, {unmatched_count} unmatched):"
    )
    long_tracks = []
    for item in track_plan:
        tnum = item["track"]
        ttitle = item["title"]
        official_dur = format_duration(item["duration_sec"])
        if item["status"] == "matched":
            best = item["ranked_candidates"][0]
            yt_dur = format_duration(best["duration"])
            badge = "[Official] " if best.get("auth_tier") == 0 else ""
            views_str = format_views(best.get("views"))
            print(f"   {str(tnum):>2}. {ttitle} (official {official_dur})")
            print(f"       ↳ [{yt_dur}] {badge}{best['title']} — {best['channel']} ({views_str})")
            if best["duration"] and best["duration"] > LONG_TRACK_THRESHOLD_SEC:
                long_tracks.append(item)
        elif item["status"] == "already_downloaded":
            print(f"   {str(tnum):>2}. {ttitle}  ⏭️ Already downloaded (in .download_history.txt)")
        else:
            note = f" ({item['reason']})" if item["reason"] else ""
            print(f"   {str(tnum):>2}. {ttitle}  ❌ No valid individual upload found{note}")

    if matched_count == 0:
        print("\nℹ️ Nothing new to download.")
        return

    # Handle tracks over 10 minutes cleanly (respecting --allow-long)
    if long_tracks and not allow_long:
        print(f"\n⏳ {len(long_tracks)} matched track(s) are longer than 10 minutes:")
        for item in list(long_tracks):
            best = item["ranked_candidates"][0]
            confirm = input(
                f"   Allow Track {item['track']} '{item['title']}' ({format_duration(best['duration'])})? [y/n]: "
            ).strip().lower()
            if confirm != "y":
                item["status"] = "skipped_long"
                matched_count -= 1
                print("   ⏭️ Skipped.")

    if matched_count == 0:
        print("\nℹ️ No tracks selected for download.")
        return

    final_confirm = input(f"\nProceed with downloading {matched_count} verified track(s)? [y/n]: ").strip().lower()
    if final_confirm != "y":
        print("❌ Download cancelled.")
        return

    # Phase 7: Execute downloads with unified official album cover art and verified fallback alternatives
    os.makedirs(session_folder, exist_ok=True)
    print(f"\n📁 Album target: {session_folder}")

    cover_tmp_path = os.path.join(session_folder, ".album_cover.jpg")
    cover_art_path = fetch_album_cover_art(album_data, cover_tmp_path)
    if cover_art_path:
        print("🖼️  Fetched official album cover art (will embed uniformly into every MP3).")
    else:
        print("ℹ️  No official album cover art found; will convert & embed YouTube thumbnails as JPG.")

    downloaded_ids_this_run = set()
    succeeded = 0

    try:
        for item in track_plan:
            if item["status"] != "matched":
                continue

            track_num = item["track"]
            track_title = item["title"]
            print(f"\n🎵 Downloading Track {track_num}: {track_title}")

            meta = {
                "track": track_num,
                "title": track_title,
                "album": album_tag_name,
                "artist": item.get("artist") or artist_name,
                "year": year,
            }

            success = False
            for i, candidate in enumerate(item["ranked_candidates"]):
                if candidate["id"] in downloaded_ids_this_run:
                    continue
                print(f"   ▶️ Attempt {i + 1}: {candidate['title']} ({format_duration(candidate['duration'])})")
                try:
                    if download_mp3s(
                        [candidate["url"]],
                        session_folder,
                        archive_path,
                        track_meta=meta,
                        ignore_errors=False,
                        ffmpeg_location=ffmpeg_location,
                        cover_art_path=cover_art_path,
                    ):
                        downloaded_ids_this_run.add(candidate["id"])
                        succeeded += 1
                        success = True
                        break
                except Exception as e:
                    err_msg = str(e)
                    if any(k in err_msg.lower() for k in ("ffmpeg", "ffprobe", "postprocessing")):
                        print(f"\n❌ FFmpeg post-processing failed: {err_msg}")
                        print("   Aborting album download so raw .webm/.webp files aren't left behind.")
                        return
                    print(f"   ⚠️ Upload unavailable ({err_msg}). Trying next verified alternative...")

            if not success:
                print(f"❌ Exhausted all verified alternatives for '{track_title}'. Skipping to next track.")
    finally:
        if os.path.exists(cover_tmp_path):
            try:
                os.remove(cover_tmp_path)
            except OSError:
                pass

    print(f"\n🎉 Album download complete! ({succeeded}/{matched_count} tracks downloaded)")


def interactive_album_search(
    initial_query,
    root_folder,
    archive_path,
    show_metadata=False,
    allow_long=False,
    ffmpeg_location=None,
):
    """Fetches a verified discography from MusicBrainz (fallback iTunes) and launches edition-aware album download."""
    query = initial_query

    while True:
        resolved = ask_ai_to_resolve_artist_name(query)
        artist_search = resolved.get("artist_name") or query
        if resolved.get("note"):
            print(f"💬 Agent: {resolved['note']}")

        print(f"📚 Looking up official discography for '{artist_search}' on MusicBrainz...")
        disco = mb_fetch_artist_discography(artist_search)
        if not disco or not disco.get("albums"):
            print("📚 Checking iTunes for discography...")
            disco = itunes_fetch_artist_discography(artist_search)

        if not disco or not disco.get("albums"):
            print(f"\n❌ Could not find official discography matching '{query}' in MusicBrainz or iTunes.")
            query = input("Let's try again. Enter artist/composer name (or 'q' to quit): ").strip()
            if not query or query.lower() == "q":
                return
            continue

        artist = disco["artist_name"]
        albums = disco["albums"]
        source = disco["source"]

        print(f"\n🎸 Found Artist: {artist} (Verified via {source})")
        print(f"💿 Official Studio Albums & Soundtracks ({len(albums)} found):")
        for i, album_obj in enumerate(albums, 1):
            title = album_obj.get("title", "Unknown")
            year = album_obj.get("year") or "????"
            tag = " [Soundtrack]" if album_obj.get("is_soundtrack") else ""
            print(f"   {i:>2}. [{year}] {title}{tag}")

        print("-" * 50)
        confirm = input("Is this the artist you meant? [y/n/q]: ").strip().lower()

        if confirm == "y":
            print("\nℹ️  Select an album below to view all its editions (Original, Collector's, Anniversary, Remastered, etc.).")
            visible_albums = list(albums)
            while True:
                choice = input(
                    f"\nEnter album number (1-{len(visible_albums)}), type a keyword to filter (e.g. 'close encounters'), 'all' to reset, or 'q' to quit: "
                ).strip()
                if choice.lower() == "q":
                    return
                if choice.lower() == "all":
                    visible_albums = list(albums)
                    print(f"\n💿 Showing all {len(visible_albums)} albums & soundtracks:")
                    for i, album_obj in enumerate(visible_albums, 1):
                        title = album_obj.get("title", "Unknown")
                        year = album_obj.get("year") or "????"
                        tag = " [Soundtrack]" if album_obj.get("is_soundtrack") else ""
                        print(f"   {i:>3}. [{year}] {title}{tag}")
                    continue

                try:
                    choice_idx = int(choice) - 1
                    if 0 <= choice_idx < len(visible_albums):
                        selected_obj = visible_albums[choice_idx]
                        selected_title = selected_obj.get("title")
                        rg_id = selected_obj.get("release_group_id")
                        download_album(
                            selected_title,
                            root_folder,
                            archive_path,
                            show_metadata=show_metadata,
                            allow_long=allow_long,
                            preselected_rg_id=rg_id,
                            preselected_artist=artist,
                            ffmpeg_location=ffmpeg_location,
                        )
                        return
                    else:
                        print(f"❌ Invalid number. Enter 1-{len(visible_albums)} or a filter keyword.")
                except ValueError:
                    kw = choice.lower()
                    filtered = [a for a in albums if kw in (a.get("title") or "").lower()]
                    if not filtered:
                        print(f"❌ No albums matched '{choice}'. Try another keyword or 'all'.")
                        continue
                    visible_albums = filtered
                    print(f"\n🔎 Filtered to {len(visible_albums)} matching album(s) for '{choice}':")
                    for i, album_obj in enumerate(visible_albums, 1):
                        title = album_obj.get("title", "Unknown")
                        year = album_obj.get("year") or "????"
                        tag = " [Soundtrack]" if album_obj.get("is_soundtrack") else ""
                        print(f"   {i:>3}. [{year}] {title}{tag}")

        elif confirm == "q":
            return
        else:
            query = input("\nLet's try again. Enter the correct artist/composer name: ").strip()
            if not query or query.lower() == "q":
                return


def main():
    load_dotenv()

    parser = argparse.ArgumentParser(description="AI-Agent CLI to curate and download music from YouTube.")
    parser.add_argument("query", type=str, nargs="?", help="The type of music, album, or artist to search for.")
    parser.add_argument("-n", "--number", type=int, default=5, help="Number of tracks to download (default: 5).")
    parser.add_argument("-m", "--show-metadata", action="store_true", help="Display raw metadata from databases and AI.")
    parser.add_argument("--clear-history", action="store_true", help="Erase the download history.")
    parser.add_argument("--album", action="store_true", help="Download a complete album with verified MusicBrainz/iTunes editions & tracklist.")
    parser.add_argument("--list-albums", action="store_true", help="Interactively look up an artist's verified discography.")
    parser.add_argument("--allow-long", action="store_true", help="Automatically allow tracks longer than 10 minutes without prompting.")
    parser.add_argument("--ffmpeg-location", type=str, default=None, help="Path to directory containing ffmpeg and ffprobe executables.")
    args = parser.parse_args()

    base_dir = os.getcwd()
    root_folder = os.path.join(base_dir, "Downloads")
    os.makedirs(root_folder, exist_ok=True)
    archive_path = os.path.join(base_dir, ".download_history.txt")

    if args.clear_history:
        if os.path.exists(archive_path):
            confirm = input("⚠️ Are you sure you want to erase ALL download history? This cannot be undone. [y/N]: ")
            if confirm.lower().strip() == "y":
                os.remove(archive_path)
                print("✅ Download history has been successfully erased.")
            else:
                print("❌ Operation cancelled. History was kept.")
        else:
            print("ℹ️ No download history file found to clear.")
        if not args.query:
            return

    if not args.query:
        print("❌ Error: You must provide a search query.\n")
        parser.print_help()
        return

    if not os.environ.get("GEMINI_API_KEY"):
        print("❌ Error: GEMINI_API_KEY environment variable is not set.")
        print("Please create a .env file with your key: GEMINI_API_KEY=your_key_here")
        sys.exit(1)

    ffmpeg_location = find_ffmpeg_location(args.ffmpeg_location)
    if not ffmpeg_location:
        print("❌ Error: FFmpeg and FFprobe were not found on your system PATH.")
        print("   FFmpeg is required to convert audio to MP3 and embed album cover art (without it, only raw .webm/.webp files download).")
        print("\n   Install FFmpeg on Windows by running:")
        print("     winget install Gyan.FFmpeg")
        print("   Then restart your terminal, or pass: --ffmpeg-location \"C:\\path\\to\\ffmpeg\\bin\"")
        sys.exit(1)

    if args.list_albums:
        interactive_album_search(
            args.query, root_folder, archive_path, args.show_metadata, args.allow_long, ffmpeg_location=ffmpeg_location
        )
        return

    if args.album:
        download_album(
            args.query,
            root_folder,
            archive_path,
            args.show_metadata,
            allow_long=args.allow_long,
            ffmpeg_location=ffmpeg_location,
        )
        return

    # Default curated track search mode
    candidates = get_candidate_metadata(args.query, archive_path, target_amount=args.number, allow_long=args.allow_long)

    if not candidates:
        print("❌ No search results found (or all matches were already downloaded).")
        return

    if args.show_metadata:
        print("\n📋 Raw Metadata Sent to AI:")
        print(json.dumps(candidates, indent=2))
        print("-" * 50 + "\n")

    curated = ask_ai_to_filter(candidates, args.query, target_amount=args.number)
    selected = curated.get("selected", [])

    if not selected:
        print(f"❌ No suitable standalone music tracks were found on YouTube for '{args.query}'.")
        suggestion = curated.get("album_suggestion") or args.query
        switch = input(
            f"💡 Would you like to search for '{suggestion}' in Complete Album Mode (editions & official tracklist)? [y/n]: "
        ).strip().lower()
        if switch in ("y", "yes"):
            download_album(
                args.query,
                root_folder,
                archive_path,
                args.show_metadata,
                allow_long=args.allow_long,
                ffmpeg_location=ffmpeg_location,
            )
        return

    if curated.get("dedup_note"):
        print(f"\n🧹 Deduplication note: {curated['dedup_note']}")

    print(f"\n🎵 Curated Selection ({len(selected)} unique item(s)):")
    for idx, item in enumerate(selected, 1):
        full_tag = " [Full Album/OST]" if item.get("is_full_album") else ""
        print(f"   {idx}. [{format_duration(item.get('duration'))}] {item['title']} — {item['channel']}{full_tag}")

    # If the query looks like an album/soundtrack, offer Complete Album Mode before downloading
    if curated.get("looks_like_album") or any(item.get("is_full_album") for item in selected):
        suggestion = curated.get("album_suggestion") or args.query
        print(f"\n💡 This looks like an album or soundtrack request ('{suggestion}').")
        print("   1. Download the curated unique item(s) listed above")
        print("   2. Switch to Complete Album Mode (choose verified edition & download individual tracks)")
        print("   q. Cancel")
        while True:
            mode_choice = input("Choose an option [1/2/q]: ").strip().lower()
            if mode_choice == "1":
                break
            if mode_choice == "2":
                download_album(
                    args.query,
                    root_folder,
                    archive_path,
                    args.show_metadata,
                    allow_long=args.allow_long,
                    ffmpeg_location=ffmpeg_location,
                )
                return
            if mode_choice in ("q", "n", "quit", "cancel"):
                print("❌ Download cancelled.")
                return
            print("❌ Please enter 1, 2, or q.")

    # Confirm tracks over 10 minutes once on the deduplicated selection (unless --allow-long)
    approved_urls = []
    for item in selected:
        dur = item.get("duration")
        if not args.allow_long and dur and dur > LONG_TRACK_THRESHOLD_SEC:
            print(f"\n⏳ Long track: '{item['title']}' ({format_duration(dur)})")
            confirm = input("   Do you want to download this track? [y/n]: ").strip().lower()
            if confirm != "y":
                print("   ⏭️ Skipped.")
                continue
        approved_urls.append(item["url"])

    if not approved_urls:
        print("\nℹ️ No tracks approved for download.")
        return

    date_str = datetime.datetime.now().strftime("%Y-%m-%d")
    safe_query = sanitize_filename(args.query)
    session_folder = os.path.join(root_folder, f"{date_str}_{safe_query}")
    os.makedirs(session_folder, exist_ok=True)
    print(f"\n📁 Session target: {session_folder}")

    download_mp3s(approved_urls, session_folder, archive_path, ffmpeg_location=ffmpeg_location)
    print("\n🎉 All downloads complete!")


if __name__ == "__main__":
    main()
