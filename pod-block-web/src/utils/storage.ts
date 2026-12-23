import {
  AudioVariant,
  FeedEpisodeItem,
  MeResponse,
  PlayerTrack,
  SavedPodcast,
} from "../types";

export type ThemePreference = "light" | "dark";

const THEME_KEY = "podblock_theme";
const SPEED_KEY = "podblock_playback_speed";
const ME_CACHE_KEY = "podblock_cache_me";
const POSITION_PREFIX = "podblock_pos_";
const TRACK_CACHE_PREFIX = "podblock_last_track_";
const AUTOQUEUE_PREFIX = "podblock_autoqueue_";
const SUBS_CACHE_PREFIX = "podblock_cache_subs_";
const FEED_CACHE_PREFIX = "podblock_cache_feed_";
const MAX_CACHED_FEED_ITEMS = 120;

export function getStoredTheme(): ThemePreference | null {
  try {
    const val = localStorage.getItem(THEME_KEY);
    return val === "light" || val === "dark" ? val : null;
  } catch {
    return null;
  }
}

export function setStoredTheme(theme: ThemePreference): void {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // ignore storage errors
  }
}

export function getSystemTheme(): ThemePreference {
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }
  return "light";
}

export function getSavedPlaybackPosition(
  episodeId: string,
  variant: AudioVariant = "clean"
): number {
  try {
    const raw =
      localStorage.getItem(`${POSITION_PREFIX}${episodeId}_${variant}`) ??
      (variant === "clean"
        ? localStorage.getItem(`${POSITION_PREFIX}${episodeId}`)
        : null);
    if (!raw) return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function savePlaybackPosition(
  episodeId: string,
  seconds: number,
  variant: AudioVariant = "clean"
): void {
  try {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    localStorage.setItem(
      `${POSITION_PREFIX}${episodeId}_${variant}`,
      String(Math.floor(seconds))
    );
  } catch {
    // ignore storage errors
  }
}

export function getCachedSubscriptions(userId: string): SavedPodcast[] | null {
  try {
    const raw = localStorage.getItem(`${SUBS_CACHE_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedPodcast[]) : null;
  } catch {
    return null;
  }
}

export function saveCachedSubscriptions(
  userId: string,
  items: SavedPodcast[]
): void {
  try {
    localStorage.setItem(
      `${SUBS_CACHE_PREFIX}${userId}`,
      JSON.stringify(items)
    );
  } catch {
    // ignore storage errors
  }
}

export function getCachedMe(): MeResponse | null {
  try {
    const raw = localStorage.getItem(ME_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as MeResponse;
    return parsed && typeof parsed.user_id === "string" ? parsed : null;
  } catch {
    return null;
  }
}

export function saveCachedMe(me: MeResponse): void {
  try {
    localStorage.setItem(ME_CACHE_KEY, JSON.stringify(me));
  } catch {
    // ignore storage errors
  }
}

export function clearCachedMe(): void {
  try {
    localStorage.removeItem(ME_CACHE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function getCachedFeedItems(userId: string): FeedEpisodeItem[] | null {
  try {
    const raw = localStorage.getItem(`${FEED_CACHE_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as FeedEpisodeItem[]) : null;
  } catch {
    return null;
  }
}

export function saveCachedFeedItems(
  userId: string,
  items: FeedEpisodeItem[]
): void {
  try {
    localStorage.setItem(
      `${FEED_CACHE_PREFIX}${userId}`,
      JSON.stringify(items.slice(0, MAX_CACHED_FEED_ITEMS))
    );
  } catch {
    // ignore storage errors
  }
}

export function getUtcDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export function getAutoQueuedIdsForToday(userId: string): Set<string> {
  const key = `${AUTOQUEUE_PREFIX}${userId}_${getUtcDateKey()}`;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.map(String)) : new Set();
  } catch {
    return new Set();
  }
}

export function markAutoQueuedIdsForToday(userId: string, ids: string[]): void {
  if (ids.length === 0) return;
  const key = `${AUTOQUEUE_PREFIX}${userId}_${getUtcDateKey()}`;
  try {
    const existing = getAutoQueuedIdsForToday(userId);
    for (const id of ids) existing.add(id);
    localStorage.setItem(key, JSON.stringify(Array.from(existing)));
  } catch {
    // ignore storage errors
  }
}

export function getStoredPlaybackSpeed(): number {
  try {
    const raw = localStorage.getItem(SPEED_KEY);
    if (!raw) return 1;
    const val = Number(raw);
    return Number.isFinite(val) && val >= 0.5 && val <= 3 ? val : 1;
  } catch {
    return 1;
  }
}

export function setStoredPlaybackSpeed(speed: number): void {
  try {
    localStorage.setItem(SPEED_KEY, String(speed));
  } catch {
    // ignore storage errors
  }
}

export function getLastPlayedTrack(userId: string): PlayerTrack | null {
  try {
    const raw = localStorage.getItem(`${TRACK_CACHE_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PlayerTrack>;
    if (
      typeof parsed.episode_id === "string" &&
      typeof parsed.podcast_id === "string" &&
      typeof parsed.title === "string"
    ) {
      return {
        episode_id: parsed.episode_id,
        podcast_id: parsed.podcast_id,
        podcast_title: parsed.podcast_title ?? "",
        podcast_image_url: parsed.podcast_image_url ?? "",
        title: parsed.title,
        duration_seconds:
          typeof parsed.duration_seconds === "number"
            ? parsed.duration_seconds
            : null,
        variant: parsed.variant === "original" ? "original" : "clean",
        mp3_rss_link: parsed.mp3_rss_link,
        has_clean_audio: parsed.has_clean_audio,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function saveLastPlayedTrack(
  userId: string,
  track: PlayerTrack | null
): void {
  try {
    const key = `${TRACK_CACHE_PREFIX}${userId}`;
    if (!track) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(track));
    }
  } catch {
    // ignore storage errors
  }
}
