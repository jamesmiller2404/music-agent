import argparse
import os
import json
import sys
import re
import datetime
import time
import yt_dlp
from google import genai
from google.genai import types
from dotenv import load_dotenv

def load_download_history(archive_path):
    """Reads the yt-dlp archive file into a Python set for fast checking."""
    if not os.path.exists(archive_path):
        return set()
    with open(archive_path, 'r') as f:
        return {line.strip().split()[-1] for line in f if line.strip()}

def get_candidate_metadata(query, archive_path, target_amount=5, allow_long=False):
    """Phase 1: Fast metadata extraction and pre-filtering with interactive time limits."""
    fetch_amount = target_amount * 5 
    history = load_download_history(archive_path)
    
    ydl_opts = {
        'extract_flat': True,
        'quiet': True,
        'no_warnings': True
    }
    
    # Only print the scraping message if we aren't fetching a single track for an album
    if target_amount > 1:
        print(f"🔍 Scraping YouTube for '{query}'...")
        
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(f"ytsearch{fetch_amount}:{query}", download=False)
        
    candidates = []
    pool_size = target_amount * 3
    
    for entry in info.get('entries', []):
        video_id = entry.get('id')
        duration = entry.get('duration')
        
        # Always throw out live streams and previously downloaded tracks
        if entry.get('is_live') or (video_id in history):
            continue
            
        # INTERACTIVE TIME LIMIT: Prompt the user if the video exceeds 10 minutes (600s)
        if duration and duration > 600:
            mins, secs = divmod(duration, 60)
            print(f"\n⏳ Found a long track: '{entry.get('title')}' ({mins}:{secs:02d})")
            confirm = input("   Do you want to allow this track? [y/n]: ").strip().lower()
            if confirm != 'y':
                print("   ⏭️ Skipped.")
                continue
            else:
                print("   ✅ Allowed.")
                
        candidates.append({
            'title': entry.get('title'),
            'channel': entry.get('uploader'),
            'views': entry.get('view_count'),
            'duration': duration,
            'url': entry.get('url')
        })
        
        # Stop processing once we have enough candidates to send to Gemini
        if len(candidates) >= pool_size:
            break
            
    return candidates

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
                model='gemini-3.5-flash-lite',
                contents=prompt,
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                    temperature=0.2 
                )
            )
            return json.loads(response.text)
            
        except Exception as e:
            error_str = str(e)
            if "429" in error_str or "quota" in error_str.lower():
                print("\n❌ API Quota Exceeded. You have hit your daily request limit.")
                print("Upgrade your Google AI Studio plan to Pay-as-you-go to continue.")
                return []
                
            print(f"⚠️ API attempt {attempt + 1} failed: {e}")
            if attempt < retries - 1:
                print("🔄 Retrying in 2 seconds...")
                time.sleep(2)
            else:
                print("❌ AI filtering failed after multiple attempts.")
                print("🔄 Falling back to top search results...")
                return [c['url'] for c in candidates[:target_amount]]

def ask_ai_for_tracklist(album_query, retries=3):
    """Uses Gemini to figure out the artist and retrieve an album's official tracklist."""
    client = genai.Client(http_options={'timeout': 120000}) 
    
    prompt = f"""
    The user wants to download the album or soundtrack matching this query: "{album_query}".
    
    CRITICAL RULES:
    1. If the user only provided an album name (e.g., "Third Stage" or "Interstellar Soundtrack"), cross-reference and identify the correct primary artist or composer.
    2. Identify the official album title.
    3. Include every single track on the official album, including all intros, outros, skits, and interludes. Do not skip anything.

    Return ONLY a raw JSON object with this exact structure:
    {{
      "album": "Official Album Name",
      "artist": "Correct Artist or Composer",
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
                model='gemini-3.5-flash-lite',
                contents=prompt,
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                    temperature=0.1,
                    max_output_tokens=1000 
                )
            )
            return json.loads(response.text)
            
        except Exception as e:
            error_str = str(e)
            if "429" in error_str or "quota" in error_str.lower():
                print("\n❌ API Quota Exceeded. You have hit your daily request limit.")
                print("Upgrade your Google AI Studio plan to Pay-as-you-go to continue.")
                return {}
                
            print(f"⚠️ API attempt {attempt + 1} failed: {e}")
            if attempt < retries - 1:
                print("🔄 Retrying in 2 seconds...")
                time.sleep(2)
            else:
                print("❌ AI tracklist lookup failed after multiple attempts.")
                return {}

def ask_ai_for_discography(artist_query, retries=3):
    """Uses Gemini to identify artists, composers, or franchises and return their official albums/soundtracks."""
    client = genai.Client(http_options={'timeout': 60000}) 
    
    prompt = f"""
    The user is searching for the discography of an entity matching: "{artist_query}".
    
    CRITICAL RULES:
    1. Identify the correct, official name of the artist. 
    2. IF the query is a movie, TV show, video game, or franchise (e.g., "Star Wars", "Interstellar"), identify the primary composer (e.g., "John Williams") OR treat the franchise itself as the entity.
    3. List all of their official studio albums or official movie soundtracks in chronological order, including the release year.
    4. Do NOT include live concerts, unofficial compilations, or bootlegs.
    5. If the entity cannot be identified at all, return "corrected_artist_name": null.

    Return ONLY a raw JSON object with this exact structure:
    {{
      "corrected_artist_name": "Corrected Name or Composer",
      "albums": [
        {{"title": "First Album or Soundtrack", "year": 1977}},
        {{"title": "Second Album or Soundtrack", "year": 1980}}
      ]
    }}
    """
    
    print(f"🧠 Asking Gemini to look up the discography for '{artist_query}'...")
    
    for attempt in range(retries):
        try:
            response = client.models.generate_content(
                model='gemini-3.5-flash-lite',
                contents=prompt,
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                    temperature=0.2,
                    max_output_tokens=1500 
                )
            )
            return json.loads(response.text)
            
        except Exception as e:
            error_str = str(e)
            if "429" in error_str or "quota" in error_str.lower():
                print("\n❌ API Quota Exceeded. You have hit your daily request limit.")
                print("Upgrade your Google AI Studio plan to Pay-as-you-go to continue.")
                return {}
                
            print(f"⚠️ API attempt {attempt + 1} failed: {e}")
            if attempt < retries - 1:
                print("🔄 Retrying in 2 seconds...")
                time.sleep(2)
            else:
                print("❌ AI discography lookup failed.")
                return {}

def download_mp3s(urls, download_folder, archive_path, track_meta=None, ignore_errors=True):
    """Phase 3: Download the curated URLs as MP3s with clean titles and track numbers."""
    if not urls:
        print("❌ No URLs to download.")
        return False

    if not track_meta:
        print(f"\n✅ Starting downloads. (Audio conversion may take a minute for large files...)\n")
    
    def clean_metadata(info_dict):
        title = info_dict.get('title', '')
        dirty_patterns = r'(?i)[\[\(].*?(official|lyric|video|audio|music|visualizer|remaster).*?[\]\)]'
        clean_title = re.sub(dirty_patterns, '', title)
        clean_title = re.sub(r'\s+', ' ', clean_title).strip(' -|')
        info_dict['title'] = clean_title
        
        if track_meta:
            info_dict['track_number'] = track_meta.get('track')
            info_dict['album'] = track_meta.get('album')
            info_dict['artist'] = track_meta.get('artist')
            track_meta['title'] = clean_title  # NEW: Save the cleaned title
            
        return None

    if track_meta and track_meta.get('track'):
        try:
            track_num = int(track_meta.get('track'))
            filename_template = f"{track_num:02d} - %(title)s.%(ext)s"
        except (ValueError, TypeError):
            filename_template = f"{track_meta.get('track')} - %(title)s.%(ext)s"
    else:
        filename_template = "%(title)s.%(ext)s"

    ydl_opts = {
        'format': 'bestaudio/best',
        'outtmpl': os.path.join(download_folder, filename_template),
        'download_archive': archive_path,
        'writethumbnail': True, 
        'match_filter': clean_metadata,
        'ignoreerrors': ignore_errors,  # Dynamic error handling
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

#   --- Force FFmpeg to embed strict ID3 tags ---
    if track_meta:
        ydl_opts['postprocessor_args'] = {
            'default': [
                '-metadata', f"title={track_meta.get('title', '')}",
                '-metadata', f"artist={track_meta.get('artist', '')}",
                '-metadata', f"album={track_meta.get('album', '')}",
                '-metadata', f"track={track_meta.get('track', '')}"
            ]
        }
    # --------------------------------------------------------

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            error_code = ydl.download(urls)
            return error_code == 0
    except KeyboardInterrupt:
        print("\n🛑 Download interrupted by user. Exiting gracefully.")
        sys.exit(0)
    except Exception as e:
        if not ignore_errors:
            raise e # Throw it up to the album retry loop
        print(f"\n⚠️ Skipping track due to download error: {e}")
        return False

def download_album(album_query, root_folder, archive_path, show_metadata=False, skip_confirm=False, allow_long=False):
    """Handles the full process of looking up an album tracklist and downloading it with auto-retry."""
    album_data = ask_ai_for_tracklist(album_query)
    if not album_data or "tracks" not in album_data:
        print("❌ Could not determine album tracklist. Exiting.")
        return
        
    album_name = album_data.get("album", "Unknown Album")
    artist_name = album_data.get("artist", "Unknown Artist")
    tracks = album_data.get("tracks", [])
        
    if show_metadata:
        print("\n📋 Album Tracklist Generated by AI:")
        print(json.dumps(album_data, indent=2))
        print("-" * 50)
        
    print(f"\n🎸 Found Album: '{album_name}' by {artist_name}")
    print(f"💿 Tracklist ({len(tracks)} tracks):")
    for t in tracks:
        print(f"   {t.get('track')}. {t.get('title')}")
        
    if not skip_confirm:
        confirm = input("\nIs this the album you meant? [y/n]: ").strip().lower()
        if confirm != 'y':
            print("❌ Download cancelled.")
            return
            
    print(f"\n✅ Starting download for '{album_name}'...")
    
    safe_album = re.sub(r'[\\/*?:"<>|]', "", album_name).strip()
    session_folder = os.path.join(root_folder, f"Album_{safe_album}")
    os.makedirs(session_folder, exist_ok=True)
    print(f"📁 Album target: {session_folder}")
    
    for t in tracks:
        track_num = t.get("track")
        track_title = t.get("title")
        
        print(f"\n🎵 Fetching Track {track_num}: {track_title}")
        track_query = f"{artist_name} {album_name} {track_title} official audio"
        
        # Scrape the top 3 alternative uploads for this song
        candidates = get_candidate_metadata(track_query, archive_path, target_amount=1, allow_long=allow_long) 
        
        if not candidates:
            print(f"❌ Could not find any valid uploads for '{track_title}'. Skipping.")
            continue
            
        meta = {
            "track": track_num,
            "album": album_name,
            "artist": artist_name
        }
        
        success = False
        # Try downloading each alternative until one works
        for i, candidate in enumerate(candidates[:3]):
            url = candidate['url']
            print(f"   ▶️ Attempt {i+1} using: {candidate['title']}")
            
            try:
                # ignore_errors=False forces yt-dlp to throw an exception if the link is dead
                if download_mp3s([url], session_folder, archive_path, track_meta=meta, ignore_errors=False):
                    success = True
                    break 
            except Exception:
                print(f"   ⚠️ Upload unavailable. Searching for alternative...")
                
        if not success:
            print(f"❌ Exhausted all alternatives for '{track_title}'. Skipping to next track.")
    
    print("\n🎉 Album download complete!")

def interactive_album_search(initial_query, root_folder, archive_path, show_metadata=False, allow_long=False):
    """Handles finding an artist, listing albums with years, and triggering a download."""
    query = initial_query
    
    while True:
        data = ask_ai_for_discography(query)
        artist = data.get("corrected_artist_name")
        albums = data.get("albums", [])
        
        if not artist or not albums:
            print(f"\n❌ Could not identify any artist matching '{query}'.")
            query = input("Let's try again. Enter artist name (or 'q' to quit): ").strip()
            if query.lower() == 'q':
                return
            continue

        print(f"\n🎸 Found Artist: {artist}")
        print("💿 Official Studio Albums:")
        for i, album_obj in enumerate(albums, 1):
            # Extract title and year from the new JSON dictionary structure
            title = album_obj.get("title", "Unknown")
            year = album_obj.get("year", "????")
            print(f"   {i}. [{year}] {title}")
            
        print("-" * 40)
        confirm = input(f"Is this the artist you meant? [y/n/q]: ").strip().lower()
        
        if confirm == 'y':
            while True:
                choice = input(f"\nEnter the number of the album to download (1-{len(albums)}, or 'q' to quit): ").strip()
                if choice.lower() == 'q':
                    return
                
                try:
                    choice_idx = int(choice) - 1
                    if 0 <= choice_idx < len(albums):
                        # Get just the title string to send to the downloader
                        selected_title = albums[choice_idx].get("title")
                        combined_query = f"{artist} {selected_title}"
                        download_album(combined_query, root_folder, archive_path, show_metadata, skip_confirm=True, allow_long=allow_long)
                        return 
                    else:
                        print("❌ Invalid number. Try again.")
                except ValueError:
                    print("❌ Please enter a valid number.")
                    
        elif confirm == 'q':
            return
        else:
            query = input("\nLet's try again. Enter the correct artist name: ").strip()

def main():
    load_dotenv()

    parser = argparse.ArgumentParser(description="AI-Agent CLI to curate and download music from YouTube.")
    parser.add_argument("query", type=str, nargs="?", help="The type of music, album, or artist to search for.")
    parser.add_argument("-n", "--number", type=int, default=5, help="Number of tracks to download (default: 5).")
    parser.add_argument("-m", "--show-metadata", action="store_true", help="Display the raw metadata being sent to the AI.")
    parser.add_argument("--clear-history", action="store_true", help="Erase the download history.")
    parser.add_argument("--album", action="store_true", help="Download a complete album by having the AI generate the tracklist.")
    parser.add_argument("--list-albums", action="store_true", help="Interactively look up and list all official albums by an artist.")
    parser.add_argument("--allow-long", action="store_true", help="Automatically allow tracks longer than 10 minutes without prompting.")
    args = parser.parse_args()

    base_dir = os.getcwd()
    root_folder = os.path.join(base_dir, "Downloads")
    os.makedirs(root_folder, exist_ok=True)
    archive_path = os.path.join(base_dir, ".download_history.txt")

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

    if args.list_albums:
        interactive_album_search(args.query, root_folder, archive_path, args.show_metadata, args.allow_long)
        return

    if args.album:
        download_album(args.query, root_folder, archive_path, args.show_metadata, skip_confirm=False, allow_long=args.allow_long)
        return

    date_str = datetime.datetime.now().strftime("%Y-%m-%d")
    safe_query = re.sub(r'[\\/*?:"<>|]', "", args.query).strip()
    session_folder = os.path.join(root_folder, f"{date_str}_{safe_query}")
    os.makedirs(session_folder, exist_ok=True)
    print(f"\n📁 Session target: {session_folder}")

    candidates = get_candidate_metadata(args.query, archive_path, target_amount=args.number, allow_long=args.allow_long)
    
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