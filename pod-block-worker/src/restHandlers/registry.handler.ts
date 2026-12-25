import axios from "axios";
import { createHash } from "crypto";
import { XMLParser } from "fast-xml-parser";
import { z } from "zod";
import { DynamoDBHandler } from "../utils/dynamoDBHandler";
import {
    ApiRequestContext,
    apiCallHandler,
    jsonResponse,
    parseLimit,
} from "../utils/restHandler";
import {
    SafeFetchTextResult,
    safeFetchTextWithMetadata,
} from "../utils/urlValidator";

export interface RegistryPodcastResult {
    podcast_id: string;
    title: string;
    author?: string;
    image_url: string;
    rss_url: string;
    source: "itunes";
}

export interface ParsedFeedEpisode {
    raw_guid: string;
    title: string;
    description: string;
    date_published: string;
    mp3_rss_link: string;
    duration_seconds?: number;
}

export interface ParsedPodcastFeed {
    title: string;
    author?: string;
    description: string;
    image_url?: string;
    rss_url: string;
    episodes: ParsedFeedEpisode[];
}

const CACHE_TTL_MS = 120_000;
const MAX_CACHE_ENTRIES = 100;
const MAX_FEED_LIMIT = 50;
const MAX_DESCRIPTION_CHARS = 8000;
const SHARED_CACHE_FRESH_MS = 5 * 60 * 1000;
const SHARED_CACHE_STALE_FALLBACK_MS = 24 * 60 * 60 * 1000;
const SHARED_CACHE_MAX_EPISODES = 25;
const SHARED_CACHE_ITEM_TTL_SECONDS = 7 * 24 * 3600;
const SHARED_CACHE_DESC_CHARS = 2000;
const PODCAST_TABLE_NAME = process.env.PODCAST_TABLE_NAME || "PodBlock-Podcast";

const ParsedFeedEpisodeSchema = z.object({
    raw_guid: z.string(),
    title: z.string(),
    description: z.string(),
    date_published: z.string(),
    mp3_rss_link: z.string(),
    duration_seconds: z.number().optional(),
});

const CachedFeedRecordSchema = z.object({
    id: z.string(),
    rss_url: z.string(),
    title: z.string(),
    author: z.string().optional(),
    description: z.string(),
    image_url: z.string().optional(),
    episodes: z.array(ParsedFeedEpisodeSchema),
    etag: z.string().optional(),
    last_modified: z.string().optional(),
    fetched_at: z.number(),
    ttl: z.number().optional(),
});

type CachedFeedRecord = z.infer<typeof CachedFeedRecordSchema>;

let defaultPodcastDb: DynamoDBHandler<typeof CachedFeedRecordSchema> | null = null;
function getPodcastCacheDb(): DynamoDBHandler<typeof CachedFeedRecordSchema> {
    if (!defaultPodcastDb) {
        defaultPodcastDb = new DynamoDBHandler(
            CachedFeedRecordSchema,
            PODCAST_TABLE_NAME
        );
    }
    return defaultPodcastDb;
}

export function buildSharedFeedCacheId(rssUrl: string): string {
    return `feed_${createHash("sha256").update(rssUrl).digest("hex").slice(0, 32)}`;
}

interface CacheEntry<T> {
    value: T;
    expiresAt: number;
}

const searchCache = new Map<string, CacheEntry<RegistryPodcastResult[]>>();
const feedCache = new Map<string, CacheEntry<ParsedPodcastFeed>>();

function getCached<T>(
    cache: Map<string, CacheEntry<T>>,
    key: string
): T | undefined {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
        cache.delete(key);
        return undefined;
    }
    return entry.value;
}

function setCached<T>(
    cache: Map<string, CacheEntry<T>>,
    key: string,
    value: T
): void {
    if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) {
            cache.delete(oldestKey);
        }
    }
    cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

export function clearRegistryCache(): void {
    searchCache.clear();
    feedCache.clear();
}

function textValue(val: unknown): string {
    if (typeof val === "string") return val.trim();
    if (typeof val === "number") return String(val);
    if (val && typeof val === "object" && "#text" in val) {
        return String((val as Record<string, unknown>)["#text"] ?? "").trim();
    }
    return "";
}

function stripHtml(raw: string): string {
    return raw.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

export function parseItunesDuration(raw: unknown): number | undefined {
    const str = textValue(raw);
    if (!str) return undefined;
    if (/^\d+(\.\d+)?$/.test(str)) {
        const secs = Math.round(Number(str));
        return secs > 0 ? secs : undefined;
    }
    const parts = str.split(":").map(Number);
    if (parts.some((n) => Number.isNaN(n))) return undefined;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return undefined;
}

function isHttpOrHttpsUrl(rawUrl: string): boolean {
    if (!rawUrl) return false;
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}

export function parseRssFeedXml(
    xml: string,
    rssUrl: string,
    limit: number = 15
): ParsedPodcastFeed {
    const parser = new XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: "@_",
        processEntities: {
            enabled: true,
            maxEntityCount: 50,
            // Omit maxTotalExpansions: fast-xml-parser applies it to built-in XML
            // entities (&amp;, &lt;, etc.) too, which breaks large podcast feeds
            // with hundreds of episodes. Amplification is still capped by
            // maxExpandedLength (which only counts net growth) plus maxEntityCount
            // and maxEntitySize.
            maxExpandedLength: 50000,
            maxEntitySize: 2000,
        },
        isArray: (name) => name === "item",
    });

    const parsed = parser.parse(xml);
    const channel = parsed?.rss?.channel;
    if (!channel) {
        throw new Error("Invalid RSS XML: missing rss.channel");
    }

    const rawImage =
        channel["itunes:image"]?.["@_href"] ??
        textValue(channel.image?.url) ??
        "";
    const safeImageUrl =
        typeof rawImage === "string" && isHttpOrHttpsUrl(rawImage.trim())
            ? rawImage.trim()
            : undefined;

    const items: any[] = Array.isArray(channel.item) ? channel.item : [];
    const episodes: ParsedFeedEpisode[] = [];

    for (const item of items) {
        if (episodes.length >= limit) break;

        const enclosureObj = Array.isArray(item.enclosure)
            ? item.enclosure[0]
            : item.enclosure;
        const enclosureUrl = textValue(enclosureObj?.["@_url"]);
        if (!enclosureUrl || !isHttpOrHttpsUrl(enclosureUrl)) continue;

        const rawGuid = textValue(item.guid) || enclosureUrl;
        const title = textValue(item.title) || "Untitled Episode";
        const rawDesc =
            textValue(item["itunes:summary"]) ||
            textValue(item.description) ||
            textValue(item["content:encoded"]) ||
            "";
        const pubRaw = textValue(item.pubDate);
        const pubDate = pubRaw ? new Date(pubRaw) : new Date();
        const datePublished = Number.isNaN(pubDate.getTime())
            ? new Date().toISOString()
            : pubDate.toISOString();

        episodes.push({
            raw_guid: rawGuid,
            title,
            description: stripHtml(rawDesc).slice(0, MAX_DESCRIPTION_CHARS),
            date_published: datePublished,
            mp3_rss_link: enclosureUrl,
            duration_seconds: parseItunesDuration(item["itunes:duration"]),
        });
    }

    return {
        title: textValue(channel.title) || "Untitled Podcast",
        author: textValue(channel["itunes:author"]) || undefined,
        description: stripHtml(
            textValue(channel.description) || textValue(channel["itunes:summary"])
        ).slice(0, MAX_DESCRIPTION_CHARS),
        image_url: safeImageUrl,
        rss_url: rssUrl,
        episodes,
    };
}

export const SearchPodcastsHandler: apiCallHandler = {
    path: "/podcasts/search",
    method: "GET",
    handle: async (ctx: ApiRequestContext) => {
        try {
            const q = ctx.queryParams?.q?.trim();
            if (!q) {
                return jsonResponse(400, { message: "Missing search query parameter q" });
            }

            const cacheKey = q.toLowerCase();
            const cachedItems = getCached(searchCache, cacheKey);
            if (cachedItems) {
                return jsonResponse(
                    200,
                    { items: cachedItems },
                    { "Cache-Control": "private, max-age=60" }
                );
            }

            const response = await axios.get("https://itunes.apple.com/search", {
                params: {
                    media: "podcast",
                    entity: "podcast",
                    limit: 15,
                    term: q,
                },
                timeout: 8000,
            });

            const results = Array.isArray(response.data?.results)
                ? response.data.results
                : [];

            const items: RegistryPodcastResult[] = results
                .filter(
                    (r: any) =>
                        typeof r.feedUrl === "string" &&
                        r.feedUrl.trim().length > 0 &&
                        r.collectionId !== undefined
                )
                .map((r: any) => ({
                    podcast_id: `itunes_${r.collectionId}`,
                    title: String(r.collectionName || r.trackName || "Untitled"),
                    author:
                        typeof r.artistName === "string" ? r.artistName : undefined,
                    image_url: String(
                        r.artworkUrl600 || r.artworkUrl100 || ""
                    ),
                    rss_url: String(r.feedUrl),
                    source: "itunes" as const,
                }));

            setCached(searchCache, cacheKey, items);
            return jsonResponse(
                200,
                { items },
                { "Cache-Control": "private, max-age=60" }
            );
        } catch (error) {
            console.error("Error searching podcast registry:", error);
            return jsonResponse(502, {
                message: "Failed to search public podcast registry",
            });
        }
    },
};

export interface FetchPodcastFeedDeps {
    cacheDb?: Pick<DynamoDBHandler<typeof CachedFeedRecordSchema>, "read" | "write">;
    fetchFeed?: (
        url: string,
        options: {
            timeoutMs?: number;
            maxBytes?: number;
            headers?: Record<string, string>;
            allowNotModified?: boolean;
        }
    ) => Promise<SafeFetchTextResult>;
    now?: () => number;
}

function toParsedPodcastFeed(record: CachedFeedRecord): ParsedPodcastFeed {
    return {
        title: record.title,
        author: record.author,
        description: record.description,
        image_url: record.image_url,
        rss_url: record.rss_url,
        episodes: record.episodes,
    };
}

async function writeSharedFeedCache(
    cacheDb: Pick<DynamoDBHandler<typeof CachedFeedRecordSchema>, "write">,
    feed: ParsedPodcastFeed,
    meta: { etag?: string; lastModified?: string; fetchedAt: number }
): Promise<void> {
    const compactEpisodes = feed.episodes
        .slice(0, SHARED_CACHE_MAX_EPISODES)
        .map((ep) => ({
            ...ep,
            description: ep.description.slice(0, SHARED_CACHE_DESC_CHARS),
        }));

    const record: CachedFeedRecord = {
        id: buildSharedFeedCacheId(feed.rss_url),
        rss_url: feed.rss_url,
        title: feed.title,
        author: feed.author,
        description: feed.description.slice(0, SHARED_CACHE_DESC_CHARS),
        image_url: feed.image_url,
        episodes: compactEpisodes,
        etag: meta.etag,
        last_modified: meta.lastModified,
        fetched_at: meta.fetchedAt,
        ttl: Math.floor(meta.fetchedAt / 1000) + SHARED_CACHE_ITEM_TTL_SECONDS,
    };

    // Guard against DynamoDB 400KB item size limit on feeds with giant metadata
    if (Buffer.byteLength(JSON.stringify(record), "utf8") > 320_000) {
        return;
    }

    await cacheDb.write(record);
}

export async function fetchAndParsePodcastFeed(
    rssUrl: string,
    limit: number = 15,
    deps: FetchPodcastFeedDeps = {}
): Promise<ParsedPodcastFeed> {
    const clampedLimit = Math.max(1, Math.min(MAX_FEED_LIMIT, limit));
    const nowMs = (deps.now ?? Date.now)();
    const cacheDb = deps.cacheDb ?? getPodcastCacheDb();
    const fetchFeed = deps.fetchFeed ?? safeFetchTextWithMetadata;

    const cachedFeed = getCached(feedCache, rssUrl);
    if (
        cachedFeed &&
        (cachedFeed.episodes.length >= clampedLimit ||
            cachedFeed.episodes.length < SHARED_CACHE_MAX_EPISODES)
    ) {
        return {
            ...cachedFeed,
            episodes: cachedFeed.episodes.slice(0, clampedLimit),
        };
    }

    let dbCached: CachedFeedRecord | null = null;
    if (clampedLimit <= SHARED_CACHE_MAX_EPISODES) {
        try {
            dbCached = await cacheDb.read({ id: buildSharedFeedCacheId(rssUrl) });
        } catch (err) {
            console.warn(`Shared RSS cache read failed for ${rssUrl}:`, err);
        }
    }

    if (
        dbCached &&
        nowMs - dbCached.fetched_at < SHARED_CACHE_FRESH_MS &&
        (dbCached.episodes.length >= clampedLimit ||
            dbCached.episodes.length < SHARED_CACHE_MAX_EPISODES)
    ) {
        const feed = toParsedPodcastFeed(dbCached);
        setCached(feedCache, rssUrl, feed);
        return {
            ...feed,
            episodes: feed.episodes.slice(0, clampedLimit),
        };
    }

    const headers: Record<string, string> = {
        Accept: "application/rss+xml, application/xml, text/xml, */*",
        "User-Agent": "PodBlock/1.0",
    };
    const canUseConditional =
        Boolean(dbCached) && clampedLimit <= SHARED_CACHE_MAX_EPISODES;
    if (canUseConditional && dbCached?.etag) {
        headers["If-None-Match"] = dbCached.etag;
    }
    if (canUseConditional && dbCached?.last_modified) {
        headers["If-Modified-Since"] = dbCached.last_modified;
    }

    let response: SafeFetchTextResult;
    try {
        response = await fetchFeed(rssUrl, {
            timeoutMs: 12_000,
            maxBytes: 25 * 1024 * 1024,
            headers,
            allowNotModified: canUseConditional,
        });
    } catch (err) {
        if (
            dbCached &&
            nowMs - dbCached.fetched_at < SHARED_CACHE_STALE_FALLBACK_MS &&
            clampedLimit <= SHARED_CACHE_MAX_EPISODES
        ) {
            console.warn(
                `Upstream RSS refresh failed for ${rssUrl}; serving cached feed:`,
                err
            );
            const fallbackFeed = toParsedPodcastFeed(dbCached);
            setCached(feedCache, rssUrl, fallbackFeed);
            return {
                ...fallbackFeed,
                episodes: fallbackFeed.episodes.slice(0, clampedLimit),
            };
        }
        throw err;
    }

    if (response.status === 304 && dbCached) {
        const refreshedFeed = toParsedPodcastFeed(dbCached);
        setCached(feedCache, rssUrl, refreshedFeed);
        try {
            await writeSharedFeedCache(cacheDb, refreshedFeed, {
                etag: response.etag ?? dbCached.etag,
                lastModified: response.lastModified ?? dbCached.last_modified,
                fetchedAt: nowMs,
            });
        } catch (err) {
            console.warn(`Shared RSS cache refresh write failed for ${rssUrl}:`, err);
        }
        return {
            ...refreshedFeed,
            episodes: refreshedFeed.episodes.slice(0, clampedLimit),
        };
    }

    const fullFeed = parseRssFeedXml(response.data, rssUrl, MAX_FEED_LIMIT);
    setCached(feedCache, rssUrl, fullFeed);
    try {
        await writeSharedFeedCache(cacheDb, fullFeed, {
            etag: response.etag,
            lastModified: response.lastModified,
            fetchedAt: nowMs,
        });
    } catch (err) {
        console.warn(`Shared RSS cache write failed for ${rssUrl}:`, err);
    }

    return {
        ...fullFeed,
        episodes: fullFeed.episodes.slice(0, clampedLimit),
    };
}

export function createFetchPodcastFeedHandler(
    deps: FetchPodcastFeedDeps = {}
): apiCallHandler {
    return {
        path: "/podcasts/feed",
        method: "GET",
        handle: async (ctx: ApiRequestContext) => {
            try {
                const rssUrl = ctx.queryParams?.rssUrl?.trim();
                if (!rssUrl) {
                    return jsonResponse(400, { message: "Missing rssUrl query parameter" });
                }

                const limit = parseLimit(ctx.queryParams?.limit, 15, MAX_FEED_LIMIT);
                const feed = await fetchAndParsePodcastFeed(rssUrl, limit, deps);
                return jsonResponse(
                    200,
                    feed,
                    { "Cache-Control": "private, max-age=60" }
                );
            } catch (error) {
                console.warn("Failed to load podcast RSS feed:", ctx.queryParams?.rssUrl, error);
                return jsonResponse(400, {
                    message:
                        error instanceof Error
                            ? error.message
                            : "Invalid podcast RSS feed",
                });
            }
        },
    };
}

export const FetchPodcastFeedHandler: apiCallHandler = createFetchPodcastFeedHandler();
