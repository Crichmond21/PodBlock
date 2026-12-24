import {
  AdFlag,
  AdFlagIssueType,
  AdminUsageResponse,
  AdminUser,
  AudioVariant,
  EpisodeAudioResponse,
  EpisodeDetail,
  EpisodeSummary,
  FeedEpisodeItem,
  FlaggedEpisodeSummary,
  MeResponse,
  PodcastFeedPreview,
  PodcastSearchResult,
  RssFeedEpisode,
  SavedPodcast,
  SavedPodcastSource,
  UserRole,
} from "../types";
import { clearTokens, getValidIdToken, hasCachedSession } from "./cognito";

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

let unauthorizedListener: (() => void) | null = null;

export function setUnauthorizedListener(listener: (() => void) | null): void {
  unauthorizedListener = listener;
}

function getApiBaseUrl(): string {
  const base = (import.meta.env.VITE_API_URL || "").trim().replace(/\/+$/, "");
  if (!base) {
    throw new ApiError(500, "VITE_API_URL is not configured.");
  }
  return base;
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const baseUrl = getApiBaseUrl();
  let token = await getValidIdToken(false);

  if (!token) {
    if (!hasCachedSession()) {
      clearTokens();
      unauthorizedListener?.();
      throw new ApiError(401, "Session expired. Please sign in again.");
    }
    throw new ApiError(
      503,
      "Unable to refresh session right now. Check your connection and try again."
    );
  }

  const isIdempotentGet =
    !options.method || options.method.toUpperCase() === "GET";
  const maxTransientRetries = isIdempotentGet ? 2 : 0;

  const doRequest = (bearer: string) => {
    const headers = new Headers(options.headers);
    headers.set("Authorization", `Bearer ${bearer}`);
    if (options.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    return fetch(`${baseUrl}${path}`, {
      ...options,
      headers,
    });
  };

  let res: Response | null = null;
  let lastFetchErr: unknown = null;
  for (let attempt = 0; attempt <= maxTransientRetries; attempt++) {
    try {
      res = await doRequest(token);
      if (
        attempt < maxTransientRetries &&
        (res.status === 429 || res.status >= 500)
      ) {
        const delayMs = 250 * (attempt + 1) + Math.floor(Math.random() * 200);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      break;
    } catch (err) {
      lastFetchErr = err;
      if (attempt < maxTransientRetries) {
        const delayMs = 250 * (attempt + 1) + Math.floor(Math.random() * 200);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }

  if (!res) {
    throw lastFetchErr instanceof Error
      ? lastFetchErr
      : new ApiError(502, "Network request failed.");
  }

  if (res.status === 401) {
    const refreshedToken = await getValidIdToken(true);
    if (refreshedToken) {
      res = await doRequest(refreshedToken);
    } else if (hasCachedSession()) {
      throw new ApiError(
        503,
        "Unable to verify session right now. Check your connection and try again."
      );
    }
  }

  if (res.status === 401) {
    clearTokens();
    unauthorizedListener?.();
    throw new ApiError(401, "Session expired. Please sign in again.");
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  let parsed: Record<string, unknown> | null = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const code =
      parsed && typeof parsed.code === "string" ? parsed.code : undefined;
    const message =
      (parsed && typeof parsed.message === "string" && parsed.message) ||
      `Request failed with status ${res.status}`;
    throw new ApiError(res.status, message, code);
  }

  return (parsed ?? {}) as T;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function normalizeSource(value: unknown): SavedPodcastSource {
  if (value === "podcastindex" || value === "itunes" || value === "rss") {
    return value;
  }
  return "podcastindex";
}

function normalizeRssEpisode(raw: Record<string, unknown>): RssFeedEpisode | null {
  const rawGuid =
    asString(raw.raw_guid) || asString(raw.guid) || asString(raw.id);
  const title = asString(raw.title);
  const mp3Link =
    asString(raw.mp3_rss_link) ||
    asString(raw.audio_url) ||
    asString(raw.enclosure_url) ||
    asString(raw.enclosureUrl) ||
    asString(raw.url);

  if (!rawGuid || !title || !mp3Link) {
    return null;
  }

  const datePublished =
    asString(raw.date_published) ||
    asString(raw.published_at) ||
    asString(raw.pubDate) ||
    asString(raw.date) ||
    new Date().toISOString();

  return {
    raw_guid: rawGuid,
    title,
    description: asString(raw.description) || asString(raw.summary),
    date_published: datePublished,
    mp3_rss_link: mp3Link,
    duration_seconds:
      typeof raw.duration_seconds === "number" ? raw.duration_seconds : null,
  };
}

export function getMe(): Promise<MeResponse> {
  return apiFetch<MeResponse>("/me");
}

export interface MyFeedResponse {
  subscriptions: SavedPodcast[];
  items: FeedEpisodeItem[];
  warnings: string[];
}

export async function getMyFeed(
  episodesPerPodcast = 10
): Promise<MyFeedResponse> {
  const res = await apiFetch<Partial<MyFeedResponse>>(
    `/me/feed?episodesPerPodcast=${episodesPerPodcast}`
  );
  return {
    subscriptions: Array.isArray(res.subscriptions) ? res.subscriptions : [],
    items: Array.isArray(res.items) ? res.items : [],
    warnings: Array.isArray(res.warnings) ? res.warnings : [],
  };
}

export async function listMyPodcasts(limit = 50): Promise<SavedPodcast[]> {
  const res = await apiFetch<{ items?: SavedPodcast[] }>(
    `/me/podcasts?limit=${limit}`
  );
  return Array.isArray(res.items) ? res.items : [];
}

export interface SubscribePodcastPayload {
  title: string;
  author?: string;
  description?: string;
  image_url: string;
  rss_url: string;
  source: SavedPodcastSource;
}

export async function subscribePodcast(
  podcastId: string,
  payload: SubscribePodcastPayload
): Promise<SavedPodcast> {
  const res = await apiFetch<{ podcast: SavedPodcast }>(
    `/me/podcasts/${encodeURIComponent(podcastId)}`,
    {
      method: "PUT",
      body: JSON.stringify(payload),
    }
  );
  return res.podcast;
}

export function unsubscribePodcast(podcastId: string): Promise<void> {
  return apiFetch<void>(`/me/podcasts/${encodeURIComponent(podcastId)}`, {
    method: "DELETE",
  });
}

export async function searchPodcasts(
  query: string
): Promise<PodcastSearchResult[]> {
  const res = await apiFetch<Record<string, unknown>>(
    `/podcasts/search?q=${encodeURIComponent(query)}`
  );
  const rawList = Array.isArray(res)
    ? res
    : Array.isArray(res.items)
      ? res.items
      : Array.isArray(res.results)
        ? res.results
        : Array.isArray(res.podcasts)
          ? res.podcasts
          : [];

  return rawList
    .map((item): PodcastSearchResult | null => {
      if (!item || typeof item !== "object") return null;
      const r = item as Record<string, unknown>;
      const podcastId = asString(r.podcast_id) || asString(r.id);
      const title = asString(r.title) || asString(r.name);
      const rssUrl =
        asString(r.rss_url) || asString(r.feedUrl) || asString(r.url);
      const imageUrl =
        asString(r.image_url) ||
        asString(r.artworkUrl) ||
        asString(r.image) ||
        rssUrl;
      if (!podcastId || !title || !rssUrl) return null;
      return {
        podcast_id: podcastId,
        title,
        author: asString(r.author) || asString(r.artistName) || undefined,
        description: asString(r.description) || undefined,
        image_url: imageUrl,
        rss_url: rssUrl,
        source: normalizeSource(r.source),
      };
    })
    .filter((item): item is PodcastSearchResult => item !== null);
}

export async function fetchPodcastFeed(
  rssUrl: string,
  limit = 10
): Promise<PodcastFeedPreview> {
  const res = await apiFetch<Record<string, unknown>>(
    `/podcasts/feed?rssUrl=${encodeURIComponent(rssUrl)}&limit=${limit}`
  );

  const podcastMeta =
    res.podcast && typeof res.podcast === "object"
      ? (res.podcast as Record<string, unknown>)
      : res;

  const rawEpisodes = Array.isArray(res.episodes)
    ? res.episodes
    : Array.isArray(res.items)
      ? res.items
      : [];

  const episodes = rawEpisodes
    .map((ep) =>
      ep && typeof ep === "object"
        ? normalizeRssEpisode(ep as Record<string, unknown>)
        : null
    )
    .filter((ep): ep is RssFeedEpisode => ep !== null);

  return {
    podcast_id:
      asString(podcastMeta.podcast_id) || asString(podcastMeta.id) || undefined,
    title:
      asString(podcastMeta.title) ||
      asString(podcastMeta.name) ||
      "Untitled Podcast",
    author:
      asString(podcastMeta.author) ||
      asString(podcastMeta.artistName) ||
      undefined,
    description: asString(podcastMeta.description) || undefined,
    image_url:
      asString(podcastMeta.image_url) ||
      asString(podcastMeta.artworkUrl) ||
      asString(podcastMeta.image) ||
      rssUrl,
    rss_url:
      asString(podcastMeta.rss_url) || asString(podcastMeta.feedUrl) || rssUrl,
    source: podcastMeta.source ? normalizeSource(podcastMeta.source) : "rss",
    episodes,
  };
}

export async function listPodcastEpisodes(
  podcastId: string,
  limit = 50
): Promise<EpisodeSummary[]> {
  const res = await apiFetch<{ items?: EpisodeSummary[] }>(
    `/podcasts/${encodeURIComponent(podcastId)}/episodes?limit=${limit}`
  );
  return Array.isArray(res.items) ? res.items : [];
}

export interface ProcessEpisodePayload {
  podcast_id: string;
  podcast_title?: string;
  raw_guid: string;
  title: string;
  description: string;
  date_published: string;
  mp3_rss_link: string;
}

export function processEpisode(
  payload: ProcessEpisodePayload
): Promise<EpisodeSummary> {
  return apiFetch<EpisodeSummary>("/episodes/process", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function getEpisodeDetail(episodeId: string): Promise<EpisodeDetail> {
  return apiFetch<EpisodeDetail>(
    `/episodes/${encodeURIComponent(episodeId)}`
  );
}

export function getEpisodeAudio(
  episodeId: string,
  variant: AudioVariant = "clean"
): Promise<EpisodeAudioResponse> {
  return apiFetch<EpisodeAudioResponse>(
    `/episodes/${encodeURIComponent(episodeId)}/audio?variant=${encodeURIComponent(variant)}`
  );
}

export async function listAdminUsers(): Promise<AdminUser[]> {
  const res = await apiFetch<{ items?: AdminUser[] }>("/admin/users");
  return Array.isArray(res.items) ? res.items : [];
}

export interface InviteAdminUserResult {
  user: AdminUser;
  invite_email_sent: boolean;
  invite_email_error?: string;
}

export async function inviteAdminUser(
  email: string,
  role: UserRole
): Promise<InviteAdminUserResult> {
  const res = await apiFetch<InviteAdminUserResult>("/admin/users", {
    method: "POST",
    body: JSON.stringify({ email: email.trim().toLowerCase(), role }),
  });
  return res;
}

export async function approveAdminUser(userId: string): Promise<AdminUser> {
  const res = await apiFetch<{ user: AdminUser }>(
    `/admin/users/${encodeURIComponent(userId)}/approve`,
    { method: "POST" }
  );
  return res.user;
}

export async function revokeAdminUser(userId: string): Promise<AdminUser> {
  const res = await apiFetch<{ user: AdminUser }>(
    `/admin/users/${encodeURIComponent(userId)}/revoke`,
    { method: "POST" }
  );
  return res.user;
}

export interface FlagEpisodeAdPayload {
  interval_index?: number;
  start_seconds?: number;
  end_seconds?: number;
  issue_type: AdFlagIssueType;
  note?: string;
}

export async function flagEpisodeAd(
  episodeId: string,
  payload: FlagEpisodeAdPayload
): Promise<AdFlag> {
  const res = await apiFetch<{ flag: AdFlag }>(
    `/episodes/${encodeURIComponent(episodeId)}/flags`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    }
  );
  return res.flag;
}

export async function listAdminFlags(): Promise<FlaggedEpisodeSummary[]> {
  const res = await apiFetch<{ items?: FlaggedEpisodeSummary[] }>("/admin/flags");
  return Array.isArray(res.items) ? res.items : [];
}

export async function resolveAdminFlag(
  episodeId: string,
  flagId: string
): Promise<AdFlag[]> {
  const res = await apiFetch<{ remaining_flags?: AdFlag[] }>(
    `/admin/episodes/${encodeURIComponent(episodeId)}/flags/${encodeURIComponent(flagId)}`,
    { method: "DELETE" }
  );
  return Array.isArray(res.remaining_flags) ? res.remaining_flags : [];
}

export function getAdminUsage(signal?: AbortSignal): Promise<AdminUsageResponse> {
  return apiFetch<AdminUsageResponse>("/admin/usage", { signal });
}
