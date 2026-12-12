import { MB_USER_AGENT } from "./utils";
import { itunesFindArtworkUrl } from "./itunes";
import type { VerifiedTracklist } from "./musicbrainz";

async function isReachableImage(url: string): Promise<boolean> {
  try {
    const resp = await fetch(url, {
      method: "HEAD",
      headers: { "User-Agent": MB_USER_AGENT },
      redirect: "follow",
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export async function resolveAlbumCoverArtUrl(albumData: VerifiedTracklist): Promise<string | null> {
  if (albumData.artwork_url) return albumData.artwork_url;

  const candidates: string[] = [];
  if (albumData.release_id) {
    candidates.push(`https://coverartarchive.org/release/${albumData.release_id}/front-500`);
  }
  if (albumData.release_group_id) {
    candidates.push(`https://coverartarchive.org/release-group/${albumData.release_group_id}/front-500`);
  }

  for (const url of candidates) {
    if (await isReachableImage(url)) return url;
  }

  return itunesFindArtworkUrl(albumData.artist, albumData.album);
}
