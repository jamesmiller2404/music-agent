export const MODEL_NAME = "gemini-3.5-flash-lite";
export const LONG_TRACK_THRESHOLD_SEC = 600; // 10 minutes
export const ALBUM_TRACK_BATCH_SIZE = 8;
export const MB_USER_AGENT = "MusicAgentWeb/2.0 (https://github.com/local/music-agent)";

export const EXCLUDED_MB_SECONDARY_TYPES = new Set([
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
]);

export const FULL_ALBUM_KEYWORDS_RE =
  /\b(full\s+album|full\s+soundtrack|complete\s+soundtrack|full\s+ost|complete\s+ost|entire\s+album|entire\s+soundtrack|full\s+score|complete\s+score|all\s+tracks|album\s+completo|soundtrack\s+full|ost\s+full|\d+\s*hour(?:s)?\s+(?:of|mix|loop))\b/i;

export const MEANINGFUL_EDITION_RE =
  /\b(\d+(?:st|nd|rd|th)\s+anniversary|anniversary|collector'?s(?:\s+edition)?|special\s+edition|super\s+deluxe|deluxe|expanded|complete(?:\s+score)?|archival|legacy|ultimate|bonus|remaster(?:ed)?|re-?record(?:ed)?|taylor'?s\s+version|director'?s\s+cut|unplugged|acoustic|orchestral|instrumental|mono|stereo\s+mix)\b/gi;

export const BOOTLEG_TITLE_RE =
  /\b(disc\s*\d+|cd\s*\d+|bootleg|rehearsal|soundcheck|broadcast|fm\s+radio)\b/i;

const NON_OFFICIAL_JUNK_TERMS: Array<[RegExp, string]> = [
  [/\bcover\b/, "cover"],
  [/\bparod(?:y|ies)\b/, "parody"],
  [/\bkaraoke\b/, "karaoke"],
  [/\binstrumental\b/, "instrumental"],
  [/\bpreset\b/, "preset"],
  [/\btutorial\b/, "tutorial"],
  [/\blesson\b/, "lesson"],
  [/\bhow\s+to\s+play\b/, "how to play"],
  [/\bbacking\s+track\b/, "backing track"],
  [/\breaction\b/, "reaction"],
  [/\btribute\b/, "tribute"],
  [/\bnightcore\b/, "nightcore"],
  [/\b8-?bit\b/, "8-bit"],
  [/\bchiptune\b/, "chiptune"],
  [/\bslowed\b/, "slowed"],
  [/\bsped\s+up\b/, "sped up"],
  [/\b5\.1\b/, "5.1"],
  [/\bsurround\b/, "surround"],
  [/\bisolated\b/, "isolated"],
  [/\bmultitrack\b/, "multitrack"],
  [/\bmashup\b/, "mashup"],
  [/\bremix\b/, "remix"],
  [/\bacoustic\b/, "acoustic"],
  [/\blive\s+(?:at|in|from|on)\b/, "live"],
  [/\bconcert\b/, "concert"],
  [/\bbootleg\b/, "bootleg"],
  [/\bdrum\s+cam\b/, "drum"],
  [/\bguitar\s+tone\b/, "guitar tone"],
  [/\bplaythrough\b/, "playthrough"],
  [/\bmade\s+famous\s+by\b/, "made famous"],
  [/\bin\s+the\s+style\s+of\b/, "style of"],
  [/\boriginally\s+performed\s+by\b/, "originally performed"],
  [/\ball[\s-]?star\s+jam\b/, "jam"],
  [/\bjam\s+session\b/, "jam"],
  [/\bschool\s+of\s+rock\b/, "school"],
  [/\bhigh\s+school\b/, "high school"],
  [/\bmiddle\s+school\b/, "middle school"],
  [/\btalent\s+show\b/, "talent show"],
  [/\brecital\b/, "recital"],
  [/\baudition\b/, "audition"],
  [/\brehearsal\b/, "rehearsal"],
  [/\bband\s+practice\b/, "practice"],
  [/\bopen\s+mic\b/, "open mic"],
];

const TRUSTED_LABEL_CHANNELS = new Set([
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
]);

export function sanitizeFilename(name: string): string {
  const cleaned = String(name || "")
    .replace(/[\\/*?:"<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "Untitled";
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds) || seconds < 0) {
    return "??:??";
  }
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatViews(views: number | null | undefined): string {
  if (views === null || views === undefined || Number.isNaN(views)) return "? views";
  if (views >= 1_000_000) return `${(views / 1_000_000).toFixed(1)}M views`;
  if (views >= 1_000) return `${(views / 1_000).toFixed(1)}K views`;
  return `${Math.round(views)} views`;
}

export function normalizeTitleKey(title: string): string {
  if (!title) return "";
  return title
    .replace(/[\[(].*?(official|lyric|video|audio|music|visualizer|remaster|hd|hq|4k|topic).*?[\])]/gi, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function extractYear(dateStr: string | null | undefined): number | null {
  if (!dateStr) return null;
  const match = String(dateStr).trim().match(/^(\d{4})/);
  return match ? Number(match[1]) : null;
}

export function isLikelyFullAlbumVideo(
  title: string,
  duration: number | null | undefined,
  expectedTrackDuration?: number | null
): boolean {
  if (FULL_ALBUM_KEYWORDS_RE.test(title || "")) return true;
  if (duration !== null && duration !== undefined && Number.isFinite(duration)) {
    const dur = Math.round(duration);
    if (expectedTrackDuration && expectedTrackDuration > 0) {
      if (dur > Math.max(1200, Math.round(expectedTrackDuration * 2.5))) return true;
    } else if (dur >= 1500) {
      return true;
    }
  }
  return false;
}

export function isNonOfficialJunk(
  title: string,
  channel: string,
  officialTrackTitle = "",
  albumTitle = ""
): boolean {
  const combinedYt = `${title || ""} ${channel || ""}`.toLowerCase();
  const officialContext = `${officialTrackTitle || ""} ${albumTitle || ""}`.toLowerCase();
  for (const [pattern, allowWord] of NON_OFFICIAL_JUNK_TERMS) {
    if (pattern.test(combinedYt) && !officialContext.includes(allowWord)) {
      return true;
    }
  }
  return false;
}

function tokenizeTitleWords(text: string): string[] {
  return (text || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

export function titleMatchesTrack(ytTitle: string, officialTrackTitle: string): boolean {
  const coreOfficial = (officialTrackTitle || "").replace(/\s*[\[(][^)\]]*[\])]\s*/g, " ").trim();
  const trackWords = tokenizeTitleWords(coreOfficial || officialTrackTitle);
  if (trackWords.length === 0) return true;

  const ytWords = new Set(tokenizeTitleWords(ytTitle));
  if (ytWords.size === 0) return false;

  const stopWords = new Set(["the", "a", "an", "of", "in", "on", "to", "and", "at", "by", "for"]);
  const sigWords = trackWords.filter((w) => !stopWords.has(w) && w.length >= 2);
  const checkWords = sigWords.length > 0 ? sigWords : trackWords;

  const matched = checkWords.filter((w) => ytWords.has(w)).length;
  if (checkWords.length <= 2) return matched === checkWords.length;
  return matched / checkWords.length >= 0.6;
}

export function getChannelAuthenticityTier(channel: string, artistNames: string[]): number {
  const chLow = (channel || "").trim().toLowerCase();
  if (!chLow) return 2;
  if (chLow.endsWith(" - topic") || chLow.endsWith("vevo")) return 0;
  if (TRUSTED_LABEL_CHANNELS.has(chLow)) return 0;

  const normCh = chLow.replace(/[^a-z0-9]+/g, "");
  for (const artist of artistNames) {
    const normArt = (artist || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (normArt.length >= 3) {
      if (normCh === normArt || normCh === `${normArt}official` || normCh === `${normArt}music`) {
        return 0;
      }
    }
  }
  return 1;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
