import argparse
import os
import json
import sys
import yt_dlp
from google import genai
from google.genai import types
import re
import datetime
import time
from dotenv import load_dotenv

def load_download_history(archive_path):
    """Reads the yt-dlp archive file into a Python set for fast checking."""
    if not os.path.exists(archive_path):
        return set()
    with open(archive_path, 'r') as f:
        # yt-dlp writes lines like "youtube abc123xyz"
        # This extracts just the video ID at the end
        return {line.strip().split()[-1] for line in f if line.strip()}

def get_candidate_metadata(query, archive_path, target_amount=5):
    """Phase 1: Fast metadata extraction and pre-filtering."""
    fetch_amount = target_amount * 5 
    
    # Load the history so we know what to avoid
    history = load_download_history(archive_path)
    
    ydl_opts = {
        'extract_flat': True,
        'quiet': True,
        'no_warnings': True
    }
    
    print(f"🔍 Scraping YouTube for '{query}'...")
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(f"ytsearch{fetch_amount}:{query}", download=False)
        
    candidates = []
    for entry in info.get('entries', []):
        video_id = entry.get('id')
        duration = entry.get('duration')
        
        # PRE-FILTER: Throw out live streams, long videos, AND previously downloaded tracks
        if entry.get('is_live') or (duration and duration > 600) or (video_id in history):
            continue
            
        candidates.append({
            'title': entry.get('title'),
            'channel': entry.get('uploader'),
            'views': entry.get('view_count'),
            'duration': duration,
            'url': entry.get('url')
        })
        
    pool_size = target_amount * 3
    return candidates[:pool_size]

def ask_ai_to_filter(candidates, user_intent, target_amount=5, retries=3):
    """Phase 2: Send metadata to Gemini to curate the best URLs with auto-retry."""
    client = genai.Client(http_options={'timeout': 15000})
    
    prompt = f"""
    The user wants music matching this intent: "{user_intent}".
    Here is a JSON list of YouTube search results:
    {json.dumps(candidates, indent=2)}
    
    Evaluate the titles, channels, and views. Filter out live streams, irrelevant covers, 
    or low-quality uploads. Prioritize official audio, highly viewed tracks, or trusted channels.
    Return ONLY a raw JSON array containing the 'url' string of the best {target_amount} tracks.
    """
    
    print("🧠 Asking Gemini to curate the best tracks...")
    
    for attempt in range(retries):
        try:
            response = client.models.generate_content(
                model='gemini-4-hydrogen',
                contents=prompt,
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                    temperature=0.2 
                )
            )
            
            approved_urls = json.loads(response.text)
            return approved_urls
            
        except Exception as e:
            print(f"⚠️ API attempt {attempt + 1} failed: {e}")
            if attempt < retries - 1:
                print("🔄 Retrying in 2 seconds...")
                time.sleep(2)
            else:
                print("❌ AI filtering failed after multiple attempts.")
                print("🔄 Falling back to top search results...")
                # If all 3 retries fail, return the top raw URLs so the script can still download something
                return [c['url'] for c in candidates[:target_amount]]

def download_mp3s(urls, download_folder, archive_path, track_meta=None):
    """Phase 3: Download the curated URLs as MP3s with clean titles and track numbers."""
    if not urls:
        print("❌ No URLs to download.")
        return

    def clean_metadata(info_dict):
        # 1. Clean the title of fluff words
        title = info_dict.get('title', '')
        dirty_patterns = r'(?i)[\[\(].*?(official|lyric|video|audio|music|visualizer).*?[\]\)]'
        clean_title = re.sub(dirty_patterns, '', title)
        clean_title = re.sub(r'\s+', ' ', clean_title).strip(' -|')
        info_dict['title'] = clean_title
        
        # 2. INJECT CUSTOM METADATA FOR FFMPEG
        if track_meta:
            info_dict['track_number'] = track_meta.get('track')
            info_dict['album'] = track_meta.get('album')
            info_dict['artist'] = track_meta.get('artist')
            
        return None

    # Prefix the filename with the track number if available (e.g., "01 - Amanda.mp3")
    if track_meta and track_meta.get('track'):
        filename_template = f"{track_meta.get('track'):02d} - %(title)s.%(ext)s"
    else:
        filename_template = "%(title)s.%(ext)s"

    ydl_opts = {
        'format': 'bestaudio/best',
        'outtmpl': os.path.join(download_folder, filename_template),
        'download_archive': archive_path,
        'writethumbnail': True, 
        'match_filter': clean_metadata,
        'postprocessors': [
            {
                'key': 'FFmpegExtractAudio',
                'preferredcodec': 'mp3',
                'preferredquality': '192',
            },
            {
                'key': 'EmbedThumbnail',
            },
            {
                'key': 'FFmpegMetadata',
            }
        ],
        'quiet': False,
        'no_warnings': True
    }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            ydl.download(urls)
    except KeyboardInterrupt:
        print("\n🛑 Download interrupted by user. Exiting gracefully.")

def ask_ai_for_tracklist(album_query, retries=3):
    """Uses Gemini to act as a music librarian and retrieve an album's official tracklist."""
    client = genai.Client(http_options={'timeout': 120000})
    
    prompt = f"""
    The user wants to download the album matching this query: "{album_query}".
    Identify the correct artist and official album.
    Return ONLY a raw JSON object with this exact structure:
    {{
      "album": "Official Album Name",
      "artist": "Artist Name",
      "tracks": [
        {{"track": 1, "title": "First Song"}},
        {{"track": 2, "title": "Second Song"}}
      ]
    }}
    """
    
    print(f"🧠 Asking Gemini for the official tracklist for '{album_query}'...")
    
    for attempt in range(retries):
        try:
            response = client.models.generate_content(
                model='gemini-4-hydrogen',
                contents=prompt,
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                    temperature=0.1,
                    max_output_tokens=1000 
                )
            )
            return json.loads(response.text)
            
        except Exception as e:
            print(f"⚠️ API attempt {attempt + 1} failed: {e}")
            if attempt < retries - 1:
                print("🔄 Retrying in 2 seconds...")
                time.sleep(2)
            else:
                print("❌ AI tracklist lookup failed after multiple attempts.")
                return {}

def main():
    load_dotenv()

    if not os.environ.get("GEMINI_API_KEY"):
        print(" Error: GEMINI_API_KEY environment variable is not set.")
        sys.exit(1)
        
    parser = argparse.ArgumentParser(description="AI-Agent CLI to curate and download music from YouTube.")
    
    # 1. Change 'query' to optional by adding nargs="?"
    parser.add_argument("query", type=str, nargs="?", help="The type of music or specific song to search for.")
    parser.add_argument("-n", "--number", type=int, default=5, help="Number of tracks to download (default: 5).")
    parser.add_argument("-m", "--show-metadata", action="store_true", help="Display the raw metadata being sent to the AI.")
    
    # 2. Add the clear history flag
    parser.add_argument("--clear-history", action="store_true", help="Erase the download history so previous tracks can be downloaded again.")
    parser.add_argument("--album", action="store_true", help="Download a complete album by having the AI generate the tracklist.")
    
    args = parser.parse_args()

    root_folder = os.getcwd()
    archive_path = os.path.join(root_folder, ".download_history.txt")

    # --- ALBUM LOGIC ---
    if args.album:
        album_data = ask_ai_for_tracklist(args.query)
        if not album_data or "tracks" not in album_data:
            print("❌ Could not determine album tracklist. Exiting.")
            return
            
        album_name = album_data.get("album", "Unknown Album")
        artist_name = album_data.get("artist", "Unknown Artist")
        tracks = album_data.get("tracks", [])
            
        if args.show_metadata:
            print("\n📋 Album Tracklist Generated by AI:")
            print(json.dumps(album_data, indent=2))
            print("-" * 50 + "\n")
            
        print(f"\n✅ AI identified {len(tracks)} tracks for '{album_name}'. Starting download...")
        
        safe_album = re.sub(r'[\\/*?:"<>|]', "", album_name).strip()
        session_folder = os.path.join(root_folder, f"Album_{safe_album}")
        os.makedirs(session_folder, exist_ok=True)
        print(f"📁 Album target: {session_folder}")
        
        # Download tracks one by one to inject specific track numbers
        for t in tracks:
            track_num = t.get("track")
            track_title = t.get("title")
            
            print(f"\n🎵 Fetching Track {track_num}: {track_title}")
            
            search_query = [f"ytsearch1:{artist_name} {track_title} official audio"]
            
            # Build the custom metadata package for this specific track
            meta = {
                "track": track_num,
                "album": album_name,
                "artist": artist_name
            }
            
            download_mp3s(search_query, session_folder, archive_path, track_meta=meta)
        
        print("\n🎉 Album download complete!")
        return
    # -----------------------    

    # 3. Intercept the flow to handle history clearing
    if args.clear_history:
        if os.path.exists(archive_path):
            confirm = input("⚠️ Are you sure you want to erase ALL download history? This cannot be undone. [y/N]: ")
            if confirm.lower().strip() == 'y':
                os.remove(archive_path)
                print("✅ Download history has been successfully erased.")
            else:
                print("❌ Operation cancelled. History was kept.")
        else:
            print("ℹ️ No download history file found to clear.")
            
        # If the user only wanted to clear history and didn't provide a search query, exit gracefully
        if not args.query:
            return

    # Catch users who forget the search query and aren't clearing history
    if not args.query:
        print("❌ Error: You must provide a search query (e.g., python music_agent.py \"latin pop\")")
        return

    if not os.environ.get("GEMINI_API_KEY"):
        print("❌ Error: GEMINI_API_KEY environment variable is not set.")
        print("Run: export GEMINI_API_KEY='your_key_here'")
        sys.exit(1)

    date_str = datetime.datetime.now().strftime("%Y-%m-%d")
    safe_query = re.sub(r'[\\/*?:"<>|]', "", args.query).strip()
    folder_name = f"{date_str}_{safe_query}"
    
    session_folder = os.path.join(root_folder, folder_name)
    os.makedirs(session_folder, exist_ok=True)
    print(f"\n📁 Session target: {session_folder}")

    candidates = get_candidate_metadata(args.query, archive_path, target_amount=args.number)
    
    if not candidates:
        print("❌ No search results found (or all matches were already downloaded).")
        return
        
    if args.show_metadata:
        print("\n📋 Raw Metadata Sent to AI:")
        print(json.dumps(candidates, indent=2))
        print("-" * 50 + "\n")
        
    approved_urls = ask_ai_to_filter(candidates, args.query, target_amount=args.number)
    
    download_mp3s(approved_urls, session_folder, archive_path)
    
    print("\n🎉 All downloads complete!")

if __name__ == "__main__":
    main()